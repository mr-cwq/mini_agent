import {
  type AgentEvent,
  AttemptCheckpoint,
  addUsage,
  buildSubagentPrompt,
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  type DelegationContext,
  type DelegationExecutionFacts,
  type DelegationFailureCode,
  type DelegationKind,
  type DelegationLease,
  delegationKindFor,
  emptyUsage,
  type GraphNodeKey,
  type Message,
  type RunExecutionContext,
  runAgent,
  type SubagentBudgetKind,
  type SubagentResult,
  type SubagentTaskResult,
  SubagentTranscript,
  type SubagentType,
  type Tool,
  type Usage,
} from "@mini-agent/core";
import { createImplementerTools } from "./implementer.js";
import { createReadOnlyTools } from "./read-only.js";
import { createSubmitResultTool } from "./submit-result.js";

const MAX_PROGRESS_CHARS = 160;
const REMINDER_PROMPT =
  "You have not called submit_result. Call submit_result now with the best summary and findings you can provide; do not continue investigating.";

const SUBAGENT_BEHAVIOR: Record<
  SubagentType,
  { kind: DelegationKind; tools: () => Tool[] }
> = {
  explore: { kind: delegationKindFor("explore"), tools: createReadOnlyTools },
  reviewer: { kind: delegationKindFor("reviewer"), tools: createReadOnlyTools },
  planner: { kind: delegationKindFor("planner"), tools: createReadOnlyTools },
  implementer: {
    kind: delegationKindFor("implementer"),
    tools: createImplementerTools,
  },
};

/** One subagent run requested by a delegating tool. */
export interface DelegationRequest {
  type: SubagentType;
  prompt: string;
  /** Parent session id; when absent, no subagent transcript is written. */
  sessionId?: string;
  /** The parent task call: names the transcript and attributes approvals. */
  toolCallId: string;
  /** Graph-node identity; selects the plan/node transcript layout. */
  graphNode?: GraphNodeKey;
  /**
   * Worktree execution root for an isolated graph implementer. When present,
   * the child Run resolves its tools, prompt, transcript, shell cwd, and
   * checkpoint against this root and drops the parent approval rules.
   */
  executionRoot?: string;
  /**
   * When true, the caller keeps ownership of `lease` after this execution so
   * implementer exclusivity spans the following apply. The engine releases it.
   */
  holdLease?: boolean;
}

export type { DelegationContext } from "@mini-agent/core";

/**
 * Run one subagent to a terminal outcome and return its tagged envelope. The
 * envelope carries the transcript path when the parent has a session.
 *
 * The child Run is built from the shared execution context; only the
 * per-delegation attribution and its own abort signal are added here.
 */
export async function runDelegation(
  request: DelegationRequest,
  context: DelegationContext,
): Promise<SubagentTaskResult> {
  return (await runDelegationExecution(request, context)).envelope;
}

/**
 * Run one subagent and expose the execution facts a graph needs: usage,
 * transcript, budget dimension, and a stable failure code. `runDelegation`
 * remains the unchanged `task` adapter.
 *
 * A caller that already holds capacity for the delegation's kind passes the
 * lease and execution runs under it instead of entering the Run's scheduler
 * queue again. Ownership transfers to this call: the lease is released on every
 * path, including transcript setup failures and a kind mismatch.
 */
export async function runDelegationExecution(
  request: DelegationRequest,
  context: DelegationContext,
  lease?: DelegationLease,
): Promise<DelegationExecutionFacts> {
  const behavior = SUBAGENT_BEHAVIOR[request.type];
  if (lease !== undefined && lease.kind !== behavior.kind) {
    if (request.holdLease !== true) {
      lease.release();
    }
    const message = `A ${lease.kind} lease cannot run a ${behavior.kind} delegation.`;
    return {
      envelope: { status: "error", error: message },
      usage: emptyUsage(),
      failure: { code: "subagent_error", message },
    };
  }

  try {
    return await runDelegationUnderLease(request, context, behavior, lease);
  } finally {
    if (request.holdLease !== true) {
      lease?.release();
    }
  }
}

type DelegationBehavior = (typeof SUBAGENT_BEHAVIOR)[SubagentType];

async function runDelegationUnderLease(
  request: DelegationRequest,
  context: DelegationContext,
  behavior: DelegationBehavior,
  lease: DelegationLease | undefined,
): Promise<DelegationExecutionFacts> {
  const { type, prompt, sessionId, toolCallId, graphNode, executionRoot } =
    request;
  const { execution, signal, runtime, emit } = context;
  const isolated = executionRoot !== undefined;
  const workspaceRoot = isolated ? executionRoot : execution.workspaceRoot;
  const nodeCheckpoint =
    isolated && execution.permissions.mode === "auto"
      ? new AttemptCheckpoint({ workspaceRoot })
      : undefined;
  const submission: { result?: SubagentResult } = {};
  const transcript =
    sessionId === undefined
      ? undefined
      : graphNode !== undefined
        ? await SubagentTranscript.createForGraphNode({
            workspaceRoot,
            sessionId,
            subagentType: type,
            prompt,
            ...graphNode,
          })
        : await SubagentTranscript.create({
            workspaceRoot,
            sessionId,
            toolCallId,
            subagentType: type,
            prompt,
          });
  const transcriptPath = transcript?.relativePath;

  const emitProgress = (
    phase: Extract<AgentEvent, { type: "subagent_event" }>["phase"],
    message: string,
  ): void => {
    emit({
      type: "subagent_event",
      toolCallId,
      subagentType: type,
      phase,
      message: truncate(firstLine(message)),
    });
  };

  const recordedMessages: Message[] = [];
  const budget: { exceededBy?: SubagentBudgetKind; usage: Usage } = {
    usage: emptyUsage(),
  };

  const cancelledEnvelope = (): SubagentTaskResult => ({
    status: "cancelled",
    error: "Subagent cancelled because the parent run was cancelled.",
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  });

  const errorEnvelope = (error: unknown): SubagentTaskResult => ({
    status: "error",
    error: `Subagent failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  });

  const finish = async (
    envelope: SubagentTaskResult,
    failureCode?: DelegationFailureCode,
  ): Promise<DelegationExecutionFacts> => {
    if (transcript) {
      await transcript.recordResult(envelope);
      await transcript.flush();
    }
    emitProgress(
      envelope.status === "completed" ? "completed" : "error",
      envelope.status === "completed"
        ? envelope.summary
        : envelope.status === "budget_exceeded"
          ? `Subagent ${budget.exceededBy ?? "resource"} budget exceeded.`
          : envelope.error,
    );
    return {
      envelope,
      usage: budget.usage,
      ...(transcriptPath !== undefined ? { transcriptPath } : {}),
      ...(budget.exceededBy !== undefined
        ? { budgetExceededBy: budget.exceededBy }
        : {}),
      ...(failureCode !== undefined
        ? {
            failure: {
              code: failureCode,
              message:
                envelope.status === "error"
                  ? envelope.error
                  : "Subagent failed.",
            },
          }
        : {}),
    };
  };

  const executeDelegation = async (): Promise<DelegationExecutionFacts> => {
    emitProgress("started", prompt);

    const maxTokens =
      execution.subagentBudget?.maxTokens ?? DEFAULT_SUBAGENT_MAX_TOKENS;
    const timeoutMs =
      execution.subagentBudget?.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
    const startedAt = Date.now();
    const controller = new AbortController();

    const abortForBudget = (kind: SubagentBudgetKind): void => {
      if (budget.exceededBy !== undefined) {
        return;
      }
      budget.exceededBy = kind;
      controller.abort(new Error(`Subagent ${kind} budget exceeded.`));
    };
    const onParentAbort = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", onParentAbort, { once: true });
    if (signal.aborted) {
      onParentAbort();
    }
    const timer = setTimeout(() => abortForBudget("time"), timeoutMs);

    const recordUsage = (usage: Usage): void => {
      budget.usage = addUsage(budget.usage, usage);
      if (transcript) {
        void transcript.recordUsage(usage);
      }
      if (budget.exceededBy !== undefined || signal.aborted) {
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        abortForBudget("time");
      } else if (budget.usage.totalTokens >= maxTokens) {
        abortForBudget("tokens");
      }
    };

    const partialResult = (): { summary: string; findings: string[] } => {
      const texts: string[] = [];
      for (const message of recordedMessages) {
        if (message.role !== "assistant") {
          continue;
        }
        for (const part of message.parts) {
          const text = part.type === "text" ? part.text.trim() : "";
          if (text !== "") {
            texts.push(text);
          }
        }
      }
      const exceededBy = budget.exceededBy ?? "time";
      const summary =
        texts.at(-1) ??
        `Subagent exceeded its ${exceededBy === "tokens" ? "token" : "time"} budget before submitting a result.`;
      return { summary, findings: texts.slice(0, -1) };
    };

    const budgetEnvelope = (): SubagentTaskResult => {
      const partial = partialResult();
      return {
        status: "budget_exceeded",
        summary: partial.summary,
        findings: partial.findings,
        ...(transcriptPath !== undefined ? { transcriptPath } : {}),
      };
    };

    try {
      const system = await buildSubagentPrompt(type, {
        workspaceRoot,
        permissionMode: execution.permissions.mode,
      });

      const childExecution = (
        maxSteps: number | undefined,
      ): RunExecutionContext => {
        const child: RunExecutionContext = {
          ...execution,
          provider: execution.subagentProvider ?? execution.provider,
          model: execution.subagentModel ?? execution.model,
          ...(maxSteps !== undefined ? { maxSteps } : {}),
        };
        if (isolated) {
          child.workspaceRoot = workspaceRoot;
          child.approvalRules = undefined;
          child.checkpoint = nodeCheckpoint;
        }
        return child;
      };

      const runChild = (
        childPrompt: string,
        initialMessages?: Message[],
        maxSteps?: number,
      ) =>
        runAgent(childPrompt, {
          execution: childExecution(maxSteps),
          system,
          tools: [
            ...behavior.tools(),
            createSubmitResultTool((result) => {
              submission.result = result;
            }),
          ],
          approvalAttribution: {
            type,
            taskCallId: toolCallId,
            ...(graphNode !== undefined
              ? { nodeId: graphNode.nodeId, planId: graphNode.planId }
              : {}),
          },
          sessionId,
          delegationDepth: context.runtime.depth + 1,
          signal: controller.signal,
          ...(initialMessages !== undefined ? { initialMessages } : {}),
          ...(context.onApprovalResolved
            ? { onApprovalResolved: context.onApprovalResolved }
            : {}),
          onEvent: (event) => {
            if (event.type === "tool_call_start") {
              emitProgress("tool_call", `▸ ${event.name}`);
            } else if (event.type === "error") {
              emitProgress("error", event.error.message);
            }
          },
          onMessage: (message) => {
            recordedMessages.push(message);
            if (transcript) {
              void transcript.recordMessage(message);
            }
          },
          onUsage: recordUsage,
        });

      let result = await runChild(prompt);

      if (
        submission.result === undefined &&
        !signal.aborted &&
        budget.exceededBy === undefined
      ) {
        if (result.reason === "cancelled") {
          return await finish(
            errorEnvelope(
              new Error(
                "Subagent run was cancelled before submitting a result.",
              ),
            ),
            "missing_subagent_result",
          );
        }
        result = await runChild(REMINDER_PROMPT, result.messages, 1);
      }

      const envelope: SubagentTaskResult = signal.aborted
        ? cancelledEnvelope()
        : budget.exceededBy !== undefined
          ? budgetEnvelope()
          : submission.result !== undefined
            ? {
                status: "completed",
                ...submission.result,
                ...(transcriptPath !== undefined ? { transcriptPath } : {}),
              }
            : result.reason === "cancelled"
              ? {
                  status: "error",
                  error:
                    "Subagent run was cancelled before submitting a result.",
                  ...(transcriptPath !== undefined ? { transcriptPath } : {}),
                }
              : {
                  status: "error",
                  error: "Subagent finished without calling submit_result.",
                  ...(transcriptPath !== undefined ? { transcriptPath } : {}),
                };

      return await finish(
        envelope,
        envelope.status === "error" ? "missing_subagent_result" : undefined,
      );
    } catch (error) {
      const envelope: SubagentTaskResult = signal.aborted
        ? cancelledEnvelope()
        : budget.exceededBy !== undefined
          ? budgetEnvelope()
          : errorEnvelope(error);
      return await finish(
        envelope,
        envelope.status === "error" ? "subagent_error" : undefined,
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onParentAbort);
    }
  };

  try {
    return lease === undefined
      ? await runtime.run(behavior.kind, executeDelegation, signal)
      : await executeDelegation();
  } catch (error) {
    return await finish(
      signal.aborted ? cancelledEnvelope() : errorEnvelope(error),
      signal.aborted ? undefined : "subagent_error",
    );
  }
}

function firstLine(value: string): string {
  return value.split(/\r?\n/, 1)[0] ?? "";
}

function truncate(value: string): string {
  return value.length > MAX_PROGRESS_CHARS
    ? `${value.slice(0, MAX_PROGRESS_CHARS - 3)}...`
    : value;
}
