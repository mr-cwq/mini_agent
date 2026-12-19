import { setTimeout as sleep } from "node:timers/promises";
import type {
  ApprovalPreview,
  ApprovalRequest,
  ApprovalResolution,
  ApprovalScope,
  SubagentApproval,
} from "./approval.js";
import { ruleForRequest } from "./approval-rules.js";
import { CheckpointError, type CheckpointOutcome } from "./checkpoint.js";
import { composeCompactedSystem } from "./compaction.js";
import {
  type DelegationRecordSink,
  DelegationRuntime,
} from "./delegation/runtime.js";
import { ProviderError } from "./errors.js";
import type { AgentEvent, CompactionEvent } from "./events.js";
import type {
  DelegationContext,
  RunCheckpoint,
  RunExecutionContext,
} from "./execution-context.js";
import { MAX_CITATIONS_PER_MESSAGE } from "./limits.js";
import { describeMediaPart } from "./media-artifacts.js";
import type { ProviderRequest } from "./provider.js";
import {
  isMediaContentPart,
  normalizeCitations,
  projectMessagesForProvider,
  providerMetadataSchema,
} from "./provider-schemas.js";
import {
  type PreparedToolCall,
  parseToolArguments,
  type Tool,
  type ToolContext,
  type ToolResult,
  toToolDefinition,
} from "./tool.js";
import type {
  Citation,
  ContentPart,
  Message,
  ProviderMetadata,
  ReasoningPart,
  TextPart,
  TodoItem,
  ToolCallPart,
  ToolDefinition,
  ToolResultPart,
  Usage,
} from "./types.js";
import { addUsage, emptyUsage } from "./usage.js";

const DEFAULT_MAX_STEPS = 50;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_CONCURRENT_READ_ONLY_TOOLS = 4;
const MAX_TOOL_RESULT_CHARS = 100_000;

/**
 * One Run's inputs: the shared execution context plus the values that belong
 * to this Run alone. A delegated child Run receives the same execution context
 * and supplies its own per-run values.
 */
export interface AgentOptions {
  execution: RunExecutionContext;
  tools: Tool[];
  sessionId?: string;
  initialMessages?: Message[];
  system?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  onMessage?: (message: Message) => void;
  onUsage?: (usage: Usage) => void;
  onTodoUpdated?: (todos: TodoItem[]) => void;
  /** Attributes approvals requested by a subagent run to its parent task call. */
  approvalAttribution?: SubagentApproval;
  onApprovalResolved?: (resolution: ApprovalResolution) => void;
  onCheckpointCreated?: (outcome: CheckpointOutcome) => void;
  onCompaction?: (event: CompactionEvent) => void;
  /** 0 for the orchestrator, 1 for a delegated child Run. */
  delegationDepth?: number;
  /** The session sink for graph records owned by this Run. */
  onDelegationRecord?: DelegationRecordSink;
}

export interface AgentRunResult {
  messages: Message[];
  reason: "completed" | "max_steps" | "cancelled";
  usage: Usage;
  system?: string;
}

interface StreamState {
  emitted: boolean;
}

interface ToolCallEntry {
  index: number;
  call: ToolCallPart;
  tool: Tool;
}

interface PreparedToolEntry extends ToolCallEntry {
  args: unknown;
  approval: "allow" | "needs_approval";
}

interface ApprovalOutcome {
  allowed: boolean;
  reason?: string;
}

/**
 * Memoizes the run's checkpoint so the orchestrator and every subagent share
 * one snapshot. The creator owns the creation event and callback.
 */
class RunCheckpointGate implements RunCheckpoint {
  private pending: Promise<CheckpointOutcome> | undefined;

  constructor(
    private readonly inner: RunCheckpoint,
    private readonly onCreated: (outcome: CheckpointOutcome) => void,
  ) {}

  createCheckpoint(): Promise<CheckpointOutcome> {
    if (!this.pending) {
      this.pending = this.inner.createCheckpoint().then(
        (outcome) => {
          this.onCreated(outcome);
          return outcome;
        },
        (error: unknown) => {
          this.pending = undefined;
          throw error;
        },
      );
    }
    return this.pending;
  }
}

export async function runAgent(
  prompt: string,
  options: AgentOptions,
): Promise<AgentRunResult> {
  const { execution } = options;
  const maxSteps = execution.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxAttempts = Math.max(
    1,
    execution.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  );
  const retryBaseDelayMs =
    execution.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;

  const messages: Message[] = [...(options.initialMessages ?? [])];
  let system = options.system;
  let lastInputTokens: number | undefined;
  let usage = emptyUsage();

  const emit = (event: AgentEvent): void => {
    options.onEvent?.(event);
  };
  const append = (message: Message): void => {
    messages.push(message);
    options.onMessage?.(message);
  };

  append({ role: "user", parts: [{ type: "text", text: prompt }] });

  const delegationRuntime = new DelegationRuntime({
    depth: options.delegationDepth ?? 0,
    ...(options.onDelegationRecord
      ? { recordSink: options.onDelegationRecord }
      : {}),
  });
  const checkpoint = execution.checkpoint
    ? execution.checkpoint instanceof RunCheckpointGate
      ? execution.checkpoint
      : new RunCheckpointGate(execution.checkpoint, (outcome) => {
          emit({ type: "checkpoint_created", outcome });
          options.onCheckpointCreated?.(outcome);
        })
    : undefined;

  const toolDefinitions = options.tools.map(toToolDefinition);
  const toolsByName = new Map(options.tools.map((tool) => [tool.name, tool]));

  try {
    for (let step = 0; step < maxSteps; step += 1) {
      throwIfAborted(options.signal);

      if (
        execution.compaction?.shouldCompact({
          messages,
          system,
          ...(lastInputTokens !== undefined ? { lastInputTokens } : {}),
        })
      ) {
        const result = await execution.compaction.compact({
          messages,
          system,
          ...(options.signal ? { signal: options.signal } : {}),
        });

        messages.length = 0;
        messages.push(...result.keptMessages);
        system = composeCompactedSystem(options.system, result.summary);
        lastInputTokens = undefined;

        const event: CompactionEvent = {
          type: "compaction",
          summary: result.summary,
          coveredCount: result.coveredCount,
          keptMessages: result.keptMessages,
        };
        emit(event);
        options.onCompaction?.(event);
        usage = addUsage(usage, result.usage);
        emit({ type: "usage", usage: result.usage });
        options.onUsage?.(result.usage);
      }

      const state: StreamState = { emitted: false };
      let outcome: { message: Message; usage: Usage } | undefined;
      let attempt = 0;

      while (!outcome) {
        try {
          outcome = await streamOnce(
            options,
            messages,
            toolDefinitions,
            system,
            emit,
            state,
          );
        } catch (error) {
          attempt += 1;
          const canRetry =
            attempt < maxAttempts &&
            !state.emitted &&
            !options.signal?.aborted &&
            isRetryable(error);

          if (!canRetry) {
            throw error;
          }

          await sleep(
            retryDelay(error, attempt, retryBaseDelayMs),
            undefined,
            options.signal ? { signal: options.signal } : {},
          );
        }
      }

      usage = addUsage(usage, outcome.usage);
      lastInputTokens = outcome.usage.inputTokens;
      emit({ type: "usage", usage: outcome.usage });
      options.onUsage?.(outcome.usage);
      append(outcome.message);

      const toolCalls = outcome.message.parts.filter(
        (part): part is ToolCallPart => part.type === "tool_call",
      );

      if (toolCalls.length === 0) {
        emit({ type: "done", reason: "completed" });
        return { messages, reason: "completed", usage, system };
      }

      const batch = await executeToolCalls(
        toolCalls,
        toolsByName,
        options,
        emit,
        checkpoint,
        delegationRuntime,
      );
      append({ role: "tool", parts: batch.parts });

      if (batch.terminal) {
        emit({ type: "done", reason: "completed" });
        return { messages, reason: "completed", usage, system };
      }
    }

    emit({ type: "done", reason: "max_steps" });
    return { messages, reason: "max_steps", usage, system };
  } catch (error) {
    if (options.signal?.aborted || isAbortError(error)) {
      emit({ type: "done", reason: "cancelled" });
      return { messages, reason: "cancelled", usage, system };
    }

    emit({
      type: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
    throw error;
  }
}

async function streamOnce(
  options: AgentOptions,
  messages: Message[],
  toolDefinitions: ToolDefinition[],
  system: string | undefined,
  emit: (event: AgentEvent) => void,
  state: StreamState,
): Promise<{ message: Message; usage: Usage }> {
  const emitEvent = (event: AgentEvent): void => {
    state.emitted = true;
    emit(event);
  };

  const parts: ContentPart[] = [];
  const toolCalls = new Map<
    number,
    { part: ToolCallPart; id?: string; name?: string; arguments: string }
  >();
  const toolCallIndexes = new Map<ToolCallPart, number>();
  const started = new Set<number>();
  const ended = new Set<number>();
  let activeText: TextPart | undefined;
  let activeReasoning: ReasoningPart | undefined;
  let messageProviderMetadata: ProviderMetadata | undefined;

  const startIfPossible = (index: number, id?: string, name?: string): void => {
    if (started.has(index) || !id || !name) {
      return;
    }
    started.add(index);
    emitEvent({ type: "tool_call_start", id, name });
  };

  const getOrCreateToolEntry = (
    index: number,
    id?: string,
    name?: string,
  ): { part: ToolCallPart; id?: string; name?: string; arguments: string } => {
    let entry = toolCalls.get(index);
    if (!entry) {
      const part: ToolCallPart = {
        type: "tool_call",
        id: id ?? "",
        name: name ?? "",
        arguments: "",
      };
      entry = { part, arguments: "" };
      toolCalls.set(index, entry);
      toolCallIndexes.set(part, index);
      parts.push(part);
    }
    if (id) {
      entry.id = id;
      entry.part.id = id;
    }
    if (name) {
      entry.name = name;
      entry.part.name = name;
    }
    return entry;
  };

  const request: ProviderRequest = {
    model: options.execution.model,
    messages: projectMessagesForProvider(messages, {
      adapter: options.execution.provider.name,
      model: options.execution.model,
    }),
    tools: toolDefinitions,
    system,
    temperature: options.execution.temperature,
    maxOutputTokens: options.execution.maxOutputTokens,
    signal: options.signal,
  };

  let text = "";
  let usage = emptyUsage();
  const citations: Citation[] = [];

  for await (const event of options.execution.provider.stream(request)) {
    switch (event.type) {
      case "text_delta": {
        activeReasoning = undefined;
        if (activeText === undefined) {
          const part: TextPart = { type: "text", text: event.text };
          parts.push(part);
          activeText = part;
        } else {
          activeText.text += event.text;
        }
        text += event.text;
        emitEvent({ type: "text_delta", text: event.text });
        break;
      }
      case "reasoning_delta": {
        activeText = undefined;
        if (activeReasoning === undefined) {
          const part: ReasoningPart = {
            type: "reasoning",
            text: event.text,
          };
          parts.push(part);
          activeReasoning = part;
        } else {
          activeReasoning.text = (activeReasoning.text ?? "") + event.text;
        }
        emitEvent({ type: "reasoning_delta", text: event.text });
        break;
      }
      case "reasoning_end": {
        activeText = undefined;
        const metadata = safeProviderMetadata(event.providerMetadata);
        if (activeReasoning === undefined) {
          const part: ReasoningPart = { type: "reasoning" };
          if (event.summary !== undefined) {
            part.summary = event.summary;
          }
          if (metadata !== undefined) {
            part.providerMetadata = metadata;
          }
          parts.push(part);
        } else {
          if (event.summary !== undefined) {
            activeReasoning.summary = event.summary;
          }
          if (metadata !== undefined) {
            activeReasoning.providerMetadata = metadata;
          }
        }
        activeReasoning = undefined;
        emitEvent({
          type: "reasoning_end",
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
        });
        break;
      }
      case "citations": {
        // Citations are semantic output for retry safety even if every entry
        // is dropped during normalization.
        state.emitted = true;
        const normalized = normalizeCitations(event.citations, {
          limit: MAX_CITATIONS_PER_MESSAGE - citations.length,
        });
        if (normalized.length > 0) {
          citations.push(...normalized);
          const target =
            activeText ??
            parts.findLast((part): part is TextPart => part.type === "text");
          if (target !== undefined) {
            target.citations = [...(target.citations ?? []), ...normalized];
          } else {
            const part: TextPart = {
              type: "text",
              text: "",
              citations: normalized,
            };
            parts.push(part);
            activeText = part;
            activeReasoning = undefined;
          }
          emitEvent({ type: "citations", citations: normalized });
        }
        break;
      }
      case "tool_call_delta": {
        activeText = undefined;
        activeReasoning = undefined;
        const entry = getOrCreateToolEntry(event.index, event.id, event.name);
        if (event.argumentsDelta) {
          entry.arguments += event.argumentsDelta;
          entry.part.arguments = entry.arguments;
        }
        startIfPossible(event.index, entry.id, entry.name);
        break;
      }
      case "tool_call_end": {
        activeText = undefined;
        activeReasoning = undefined;
        const entry = getOrCreateToolEntry(event.index, event.id, event.name);
        entry.part.id = event.id;
        entry.part.name = event.name;
        entry.arguments = event.arguments;
        entry.part.arguments = event.arguments;
        ended.add(event.index);
        startIfPossible(event.index, event.id, event.name);
        emitEvent({
          type: "tool_call_end",
          id: event.id,
          name: event.name,
          arguments: event.arguments,
        });
        break;
      }
      case "usage": {
        usage = event.usage;
        break;
      }
      case "done": {
        const metadata = safeProviderMetadata(event.providerMetadata);
        if (metadata !== undefined) {
          messageProviderMetadata = metadata;
        }
        break;
      }
    }
  }

  const pendingIndices = [...toolCalls.keys()]
    .filter((index) => !ended.has(index))
    .sort((a, b) => a - b);
  for (const index of pendingIndices) {
    const entry = toolCalls.get(index);
    if (!entry) {
      continue;
    }
    const id = entry.id ?? `call_${index}`;
    const name = entry.name ?? "";
    entry.part.id = id;
    entry.part.name = name;
    ended.add(index);
    startIfPossible(index, id, name);
    emitEvent({ type: "tool_call_end", id, name, arguments: entry.arguments });
  }

  // Keep contiguous tool calls in stable index order while preserving the
  // emission position of each content block among reasoning and text parts.
  for (let start = 0; start < parts.length; ) {
    if (parts[start]?.type !== "tool_call") {
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < parts.length && parts[end]?.type === "tool_call") {
      end += 1;
    }
    if (end - start > 1) {
      const run = parts
        .slice(start, end)
        .sort(
          (left, right) =>
            (toolCallIndexes.get(left as ToolCallPart) ?? 0) -
            (toolCallIndexes.get(right as ToolCallPart) ?? 0),
        );
      parts.splice(start, end - start, ...run);
    }
    start = end;
  }

  if (
    usage.totalTokens === 0 &&
    (usage.inputTokens > 0 || usage.outputTokens > 0)
  ) {
    usage = {
      ...usage,
      totalTokens: usage.inputTokens + usage.outputTokens,
    };
  }
  if (usage.totalTokens === 0) {
    usage = estimateUsage(messages, text);
  }

  const message: Message = { role: "assistant", parts };
  if (messageProviderMetadata !== undefined) {
    message.providerMetadata = messageProviderMetadata;
  }
  return { message, usage };
}

function safeProviderMetadata(
  metadata: ProviderMetadata | undefined,
): ProviderMetadata | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const parsed = providerMetadataSchema.safeParse(metadata);
  return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
}

interface ToolBatchOutcome {
  parts: ToolResultPart[];
  terminal: boolean;
}

async function executeToolCalls(
  calls: ToolCallPart[],
  toolsByName: Map<string, Tool>,
  options: AgentOptions,
  emit: (event: AgentEvent) => void,
  checkpoint: RunCheckpoint | undefined,
  runtime: DelegationRuntime,
): Promise<ToolBatchOutcome> {
  const results: Array<ToolResultPart | undefined> = new Array(calls.length);
  const readOnlyEntries: PreparedToolEntry[] = [];
  const serialEntries: PreparedToolEntry[] = [];
  const signal = options.signal ?? new AbortController().signal;
  let terminal = false;

  calls.forEach((call, index) => {
    const tool = toolsByName.get(call.name);
    if (!tool) {
      results[index] = finishResult(
        call,
        `Unknown tool: ${call.name}`,
        true,
        emit,
      );
      return;
    }

    const parsed = parseToolArguments(tool, call.arguments);
    if (!parsed.ok) {
      results[index] = finishResult(call, parsed.error, true, emit);
      return;
    }

    const decision = options.execution.permissions.evaluate(tool);
    if (decision.outcome === "deny") {
      results[index] = finishResult(
        call,
        decision.reason ?? `Tool "${call.name}" is not permitted.`,
        true,
        emit,
      );
      return;
    }

    const entry: PreparedToolEntry = {
      index,
      call,
      tool,
      args: parsed.value,
      approval: decision.outcome,
    };

    if (tool.readOnly && decision.outcome === "allow") {
      readOnlyEntries.push(entry);
    } else {
      serialEntries.push(entry);
    }
  });

  await runConcurrently(
    readOnlyEntries,
    MAX_CONCURRENT_READ_ONLY_TOOLS,
    async (entry) => {
      const context = createToolContext(
        entry,
        options,
        signal,
        emit,
        checkpoint,
        runtime,
      );
      const outcome = await executeOne(
        entry,
        context,
        undefined,
        options,
        emit,
      );
      results[entry.index] = outcome.part;
      terminal = terminal || outcome.terminal;
    },
  );

  for (const entry of serialEntries) {
    throwIfAborted(signal);

    const context = createToolContext(
      entry,
      options,
      signal,
      emit,
      checkpoint,
      runtime,
    );

    let prepared: PreparedToolCall | undefined;
    if (!entry.tool.readOnly) {
      try {
        prepared = await entry.tool.prepare(entry.args, context);
      } catch (error) {
        results[entry.index] = finishResult(
          entry.call,
          toolErrorMessage(entry.tool, error),
          true,
          emit,
        );
        continue;
      }
    }

    if (entry.approval === "needs_approval") {
      const preview: ApprovalPreview = prepared?.preview ?? {
        kind: "tool",
        summary: entry.tool.name,
      };
      const approval = await resolveApproval(entry, preview, options, emit);
      if (!approval.allowed) {
        results[entry.index] = finishResult(
          entry.call,
          approval.reason ?? `Approval denied for "${entry.tool.name}".`,
          true,
          emit,
        );
        continue;
      }
    }

    if (options.execution.permissions.mode === "auto" && !checkpoint) {
      results[entry.index] = finishResult(
        entry.call,
        `Tool "${entry.tool.name}" cannot run in auto mode because checkpoint support is not available.`,
        true,
        emit,
      );
      continue;
    }

    if (checkpoint) {
      const outcome = await checkpoint.createCheckpoint();

      if (!outcome.complete && options.execution.permissions.mode === "auto") {
        throw new CheckpointError(
          outcome.reason ??
            "Checkpoint is incomplete; refusing to continue in auto mode.",
        );
      }
    }

    const outcome = await executeOne(entry, context, prepared, options, emit);
    results[entry.index] = outcome.part;
    terminal = terminal || outcome.terminal;
  }

  const parts = results.map((result, index) => {
    if (result) {
      return result;
    }
    return finishResult(
      calls[index] as ToolCallPart,
      "Tool execution produced no result.",
      true,
      emit,
    );
  });

  return { parts, terminal };
}

async function resolveApproval(
  entry: PreparedToolEntry,
  preview: ApprovalPreview,
  options: AgentOptions,
  emit: (event: AgentEvent) => void,
): Promise<ApprovalOutcome> {
  const request = buildApprovalRequest(entry, preview, options);

  const { approvalRules, approver } = options.execution;

  if (approvalRules?.matches(request)) {
    recordApproval(options, emit, { request, outcome: "allowed-by-rule" });
    return { allowed: true };
  }

  if (!approver) {
    recordApproval(options, emit, { request, outcome: "denied" });
    return {
      allowed: false,
      reason: `Tool "${entry.tool.name}" requires approval, but no approval handler is configured.`,
    };
  }

  emit({ type: "approval_requested", request });
  const decision = await approver.request(request);

  if (decision.scope === "deny") {
    recordApproval(options, emit, { request, outcome: "denied" });
    return { allowed: false, reason: `User denied "${entry.tool.name}".` };
  }

  let scope: Exclude<ApprovalScope, "deny"> = decision.scope;
  if (scope !== "once" && !approvalRules) {
    scope = "once";
  }

  if (approvalRules) {
    const rule = ruleForRequest(request);
    if (scope === "session") {
      approvalRules.addSessionRule(rule);
    }
    if (scope === "workspace") {
      await approvalRules.addWorkspaceRule(rule);
    }
  }

  recordApproval(options, emit, { request, outcome: "allowed", scope });
  return { allowed: true };
}

function recordApproval(
  options: AgentOptions,
  emit: (event: AgentEvent) => void,
  resolution: ApprovalResolution,
): void {
  emit({ type: "approval_resolved", resolution });
  options.onApprovalResolved?.(resolution);
}

function buildApprovalRequest(
  entry: PreparedToolEntry,
  preview: ApprovalPreview,
  options: AgentOptions,
): ApprovalRequest {
  return {
    toolName: entry.tool.name,
    callId: entry.call.id,
    preview,
    ...(options.approvalAttribution
      ? { subagent: options.approvalAttribution }
      : {}),
  };
}

interface ToolExecutionOutcome {
  part: ToolResultPart;
  terminal: boolean;
}

function createToolContext(
  entry: PreparedToolEntry,
  options: AgentOptions,
  signal: AbortSignal,
  emit: (event: AgentEvent) => void,
  checkpoint: RunCheckpoint | undefined,
  runtime: DelegationRuntime,
): ToolContext {
  const { execution } = options;
  // A child Run shares the parent's memoized checkpoint gate, so the first
  // state-changing call in any delegation creates the run's one snapshot.
  const sharedExecution: RunExecutionContext =
    checkpoint === execution.checkpoint
      ? execution
      : { ...execution, checkpoint };

  const delegation: DelegationContext = {
    execution: sharedExecution,
    signal,
    runtime,
    emit,
    ...(options.onApprovalResolved
      ? { onApprovalResolved: options.onApprovalResolved }
      : {}),
  };

  return {
    workspaceRoot: execution.workspaceRoot,
    signal,
    sessionId: options.sessionId,
    toolCallId: entry.call.id,
    delegation,
  };
}

async function executeOne(
  entry: PreparedToolEntry,
  context: ToolContext,
  prepared: PreparedToolCall | undefined,
  options: AgentOptions,
  emit: (event: AgentEvent) => void,
): Promise<ToolExecutionOutcome> {
  throwIfAborted(context.signal);

  try {
    let result: ToolResult;
    if (prepared) {
      result = await prepared.execute();
    } else if (entry.tool.readOnly) {
      result = await entry.tool.execute(entry.args, context);
    } else {
      throw new Error(`Tool "${entry.tool.name}" was not prepared.`);
    }

    if (result.todos) {
      emit({ type: "todo_updated", todos: result.todos });
      options.onTodoUpdated?.(result.todos);
    }
    return {
      part: finishResult(
        entry.call,
        truncateToolResult(result.content),
        result.isError ?? false,
        emit,
      ),
      terminal: result.terminal ?? false,
    };
  } catch (error) {
    if (isAbortError(error) || context.signal.aborted) {
      throw error;
    }
    return {
      part: finishResult(
        entry.call,
        toolErrorMessage(entry.tool, error),
        true,
        emit,
      ),
      terminal: false,
    };
  }
}

function toolErrorMessage(tool: Tool, error: unknown): string {
  return `Tool "${tool.name}" failed: ${
    error instanceof Error ? error.message : String(error)
  }`;
}

function finishResult(
  call: ToolCallPart,
  content: string,
  isError: boolean,
  emit: (event: AgentEvent) => void,
): ToolResultPart {
  emit({
    type: "tool_result",
    toolCallId: call.id,
    name: call.name,
    content,
    isError,
  });
  return { type: "tool_result", toolCallId: call.id, content, isError };
}

async function runConcurrently<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) {
        return;
      }
      await worker(items[current] as T);
    }
  });
  await Promise.all(workers);
}

function truncateToolResult(content: string): string {
  if (content.length <= MAX_TOOL_RESULT_CHARS) {
    return content;
  }
  const removed = content.length - MAX_TOOL_RESULT_CHARS;
  return `${content.slice(0, MAX_TOOL_RESULT_CHARS)}\n… [truncated ${removed} characters]`;
}

function estimateUsage(messages: Message[], output: string): Usage {
  const input = messages
    .map((message) =>
      message.parts
        .map((part) => {
          if (part.type === "text") {
            return part.text;
          }
          if (part.type === "tool_call") {
            return `${part.name} ${part.arguments}`;
          }
          if (part.type === "tool_result") {
            const attachments = (part.attachments ?? [])
              .map(describeMediaPart)
              .join(" ");
            return attachments === ""
              ? part.content
              : `${part.content}\n${attachments}`;
          }
          if (isMediaContentPart(part)) {
            return describeMediaPart(part);
          }
          return "";
        })
        .join("\n"),
    )
    .join("\n");

  const inputTokens = Math.ceil(input.length / 4);
  const outputTokens = Math.ceil(output.length / 4);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    source: "estimated",
  };
}

function isRetryable(error: unknown): boolean {
  return error instanceof ProviderError && error.retryable;
}

function retryDelay(
  error: unknown,
  attempt: number,
  baseDelay: number,
): number {
  if (error instanceof ProviderError && error.retryAfterMs !== undefined) {
    return error.retryAfterMs;
  }
  const exponential = baseDelay * 2 ** (attempt - 1);
  const jitter = Math.floor(Math.random() * baseDelay);
  return Math.min(10_000, exponential + jitter);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  throw new DOMException("The operation was aborted.", "AbortError");
}
