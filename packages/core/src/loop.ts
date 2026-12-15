import { setTimeout as sleep } from "node:timers/promises";
import type {
  ApprovalPreview,
  ApprovalRequest,
  ApprovalResolution,
  ApprovalScope,
  Approver,
  SubagentApproval,
} from "./approval.js";
import { type ApprovalRuleStore, ruleForRequest } from "./approval-rules.js";
import { CheckpointError, type CheckpointOutcome } from "./checkpoint.js";
import { type Compaction, composeCompactedSystem } from "./compaction.js";
import { DelegationScheduler } from "./delegation.js";
import { ProviderError } from "./errors.js";
import type { AgentEvent, CompactionEvent } from "./events.js";
import type { PermissionPolicy } from "./permissions.js";
import type { LLMProvider, ProviderRequest } from "./provider.js";
import type { SubagentBudget } from "./subagent.js";
import {
  type DelegationHost,
  type PreparedToolCall,
  parseToolArguments,
  type RunCheckpoint,
  type Tool,
  type ToolContext,
  type ToolResult,
  toToolDefinition,
} from "./tool.js";
import type {
  ContentPart,
  Message,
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

export interface AgentOptions {
  provider: LLMProvider;
  model: string;
  subagentProvider?: LLMProvider;
  subagentModel?: string;
  subagentBudget?: SubagentBudget;
  tools: Tool[];
  permissions: PermissionPolicy;
  workspaceRoot: string;
  sessionId?: string;
  initialMessages?: Message[];
  system?: string;
  maxSteps?: number;
  signal?: AbortSignal;
  temperature?: number;
  maxOutputTokens?: number;
  onEvent?: (event: AgentEvent) => void;
  onMessage?: (message: Message) => void;
  onUsage?: (usage: Usage) => void;
  onTodoUpdated?: (todos: TodoItem[]) => void;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  approver?: Approver;
  approvalRules?: ApprovalRuleStore;
  /** Attributes approvals requested by a subagent run to its parent task call. */
  approvalAttribution?: SubagentApproval;
  onApprovalResolved?: (resolution: ApprovalResolution) => void;
  onCheckpointCreated?: (outcome: CheckpointOutcome) => void;
  checkpoint?: RunCheckpoint;
  compaction?: Compaction;
  onCompaction?: (event: CompactionEvent) => void;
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
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const retryBaseDelayMs =
    options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;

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

  const delegations = new DelegationScheduler();
  const checkpoint = options.checkpoint
    ? options.checkpoint instanceof RunCheckpointGate
      ? options.checkpoint
      : new RunCheckpointGate(options.checkpoint, (outcome) => {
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
        options.compaction?.shouldCompact({
          messages,
          system,
          ...(lastInputTokens !== undefined ? { lastInputTokens } : {}),
        })
      ) {
        const result = await options.compaction.compact({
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
        delegations,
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

  const pending = new Map<
    number,
    { id?: string; name?: string; arguments: string }
  >();
  const completed = new Map<number, ToolCallPart>();
  const started = new Set<number>();

  const startIfPossible = (index: number, id?: string, name?: string): void => {
    if (started.has(index) || !id || !name) {
      return;
    }
    started.add(index);
    emitEvent({ type: "tool_call_start", id, name });
  };

  const request: ProviderRequest = {
    model: options.model,
    messages: [...messages],
    tools: toolDefinitions,
    system,
    temperature: options.temperature,
    maxOutputTokens: options.maxOutputTokens,
    signal: options.signal,
  };

  let text = "";
  let usage = emptyUsage();

  for await (const event of options.provider.stream(request)) {
    switch (event.type) {
      case "text_delta": {
        text += event.text;
        emitEvent({ type: "text_delta", text: event.text });
        break;
      }
      case "tool_call_delta": {
        const entry = pending.get(event.index) ?? { arguments: "" };
        if (event.id) {
          entry.id = event.id;
        }
        if (event.name) {
          entry.name = event.name;
        }
        if (event.argumentsDelta) {
          entry.arguments += event.argumentsDelta;
        }
        pending.set(event.index, entry);
        startIfPossible(event.index, entry.id, entry.name);
        break;
      }
      case "tool_call_end": {
        const call: ToolCallPart = {
          type: "tool_call",
          id: event.id,
          name: event.name,
          arguments: event.arguments,
        };
        completed.set(event.index, call);
        pending.delete(event.index);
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
        break;
      }
    }
  }

  for (const [index, entry] of pending) {
    if (completed.has(index)) {
      continue;
    }
    const id = entry.id ?? `call_${index}`;
    const name = entry.name ?? "";
    const call: ToolCallPart = {
      type: "tool_call",
      id,
      name,
      arguments: entry.arguments,
    };
    completed.set(index, call);
    startIfPossible(index, id, name);
    emitEvent({ type: "tool_call_end", id, name, arguments: entry.arguments });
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

  const parts: ContentPart[] = [];
  if (text !== "") {
    parts.push({ type: "text", text });
  }
  for (const index of [...completed.keys()].sort((a, b) => a - b)) {
    const call = completed.get(index);
    if (call) {
      parts.push(call);
    }
  }

  return { message: { role: "assistant", parts }, usage };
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
  delegations: DelegationScheduler,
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

    const decision = options.permissions.evaluate(tool);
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
        delegations,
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
      delegations,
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

    if (options.permissions.mode === "auto" && !checkpoint) {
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

      if (!outcome.complete && options.permissions.mode === "auto") {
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

  if (options.approvalRules?.matches(request)) {
    recordApproval(options, emit, { request, outcome: "allowed-by-rule" });
    return { allowed: true };
  }

  if (!options.approver) {
    recordApproval(options, emit, { request, outcome: "denied" });
    return {
      allowed: false,
      reason: `Tool "${entry.tool.name}" requires approval, but no approval handler is configured.`,
    };
  }

  emit({ type: "approval_requested", request });
  const decision = await options.approver.request(request);

  if (decision.scope === "deny") {
    recordApproval(options, emit, { request, outcome: "denied" });
    return { allowed: false, reason: `User denied "${entry.tool.name}".` };
  }

  let scope: Exclude<ApprovalScope, "deny"> = decision.scope;
  if (scope !== "once" && !options.approvalRules) {
    scope = "once";
  }

  if (options.approvalRules) {
    const rule = ruleForRequest(request);
    if (scope === "session") {
      options.approvalRules.addSessionRule(rule);
    }
    if (scope === "workspace") {
      await options.approvalRules.addWorkspaceRule(rule);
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
  delegations: DelegationScheduler,
): ToolContext {
  const delegation: DelegationHost = {
    provider: options.provider,
    model: options.model,
    ...(options.subagentProvider
      ? { subagentProvider: options.subagentProvider }
      : {}),
    ...(options.subagentModel !== undefined
      ? { subagentModel: options.subagentModel }
      : {}),
    permissions: options.permissions,
    signal,
    emit,
    ...(options.approvalRules ? { approvalRules: options.approvalRules } : {}),
    ...(options.approver ? { approver: options.approver } : {}),
    ...(options.onApprovalResolved
      ? { onApprovalResolved: options.onApprovalResolved }
      : {}),
    ...(checkpoint ? { checkpoint } : {}),
    delegationScheduler: delegations,
    ...(options.compaction ? { compaction: options.compaction } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.maxAttempts !== undefined
      ? { maxAttempts: options.maxAttempts }
      : {}),
    ...(options.retryBaseDelayMs !== undefined
      ? { retryBaseDelayMs: options.retryBaseDelayMs }
      : {}),
    ...(options.temperature !== undefined
      ? { temperature: options.temperature }
      : {}),
    ...(options.maxOutputTokens !== undefined
      ? { maxOutputTokens: options.maxOutputTokens }
      : {}),
    ...(options.subagentBudget
      ? { subagentBudget: options.subagentBudget }
      : {}),
  };

  return {
    workspaceRoot: options.workspaceRoot,
    signal,
    permissions: options.permissions,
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
          return part.content;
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
