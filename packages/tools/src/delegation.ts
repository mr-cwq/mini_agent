import {
  type AgentEvent,
  addUsage,
  buildSubagentPrompt,
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  type DelegationHost,
  type DelegationKind,
  emptyUsage,
  type Message,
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
  explore: { kind: "read-only", tools: createReadOnlyTools },
  reviewer: { kind: "read-only", tools: createReadOnlyTools },
  planner: { kind: "read-only", tools: createReadOnlyTools },
  implementer: { kind: "exclusive", tools: createImplementerTools },
};

/** One subagent run requested by a delegating tool. */
export interface DelegationRequest {
  type: SubagentType;
  prompt: string;
  workspaceRoot: string;
  /** Parent session id; when absent, no subagent transcript is written. */
  sessionId?: string;
  /** The parent task call: names the transcript and attributes approvals. */
  toolCallId: string;
}

/**
 * The parent-run wiring one delegation needs. This is the seam #36 replaces
 * with a shared Run execution context; the Delegation runner itself owns
 * budgets, cancellation, scheduling, reminders, transcripts, and envelopes.
 */
export interface DelegationContext {
  host: DelegationHost;
}

/**
 * Run one subagent to a terminal outcome and return its tagged envelope. The
 * envelope carries the transcript path when the parent has a session.
 */
export async function runDelegation(
  request: DelegationRequest,
  context: DelegationContext,
): Promise<SubagentTaskResult> {
  const { type, prompt, workspaceRoot, sessionId, toolCallId } = request;
  const host = context.host;
  const behavior = SUBAGENT_BEHAVIOR[type];
  const submission: { result?: SubagentResult } = {};
  const transcript =
    sessionId === undefined
      ? undefined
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
    host.emit({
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
  ): Promise<SubagentTaskResult> => {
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
    return envelope;
  };

  const executeDelegation = async (): Promise<SubagentTaskResult> => {
    emitProgress("started", prompt);

    const maxTokens =
      host.subagentBudget?.maxTokens ?? DEFAULT_SUBAGENT_MAX_TOKENS;
    const timeoutMs =
      host.subagentBudget?.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
    const startedAt = Date.now();
    const controller = new AbortController();

    const abortForBudget = (kind: SubagentBudgetKind): void => {
      if (budget.exceededBy !== undefined) {
        return;
      }
      budget.exceededBy = kind;
      controller.abort(new Error(`Subagent ${kind} budget exceeded.`));
    };
    const onParentAbort = (): void => controller.abort(host.signal.reason);
    host.signal.addEventListener("abort", onParentAbort, { once: true });
    if (host.signal.aborted) {
      onParentAbort();
    }
    const timer = setTimeout(() => abortForBudget("time"), timeoutMs);

    const recordUsage = (usage: Usage): void => {
      budget.usage = addUsage(budget.usage, usage);
      if (transcript) {
        void transcript.recordUsage(usage);
      }
      if (budget.exceededBy !== undefined || host.signal.aborted) {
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
        permissionMode: host.permissions.mode,
      });

      const runChild = (
        childPrompt: string,
        initialMessages?: Message[],
        maxSteps?: number,
      ) =>
        runAgent(childPrompt, {
          provider: host.subagentProvider ?? host.provider,
          model: host.subagentModel ?? host.model,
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
          },
          permissions: host.permissions,
          workspaceRoot,
          sessionId,
          signal: controller.signal,
          ...(initialMessages !== undefined ? { initialMessages } : {}),
          ...(maxSteps !== undefined
            ? { maxSteps }
            : host.maxSteps !== undefined
              ? { maxSteps: host.maxSteps }
              : {}),
          ...(host.approvalRules ? { approvalRules: host.approvalRules } : {}),
          ...(host.approver ? { approver: host.approver } : {}),
          ...(host.onApprovalResolved
            ? { onApprovalResolved: host.onApprovalResolved }
            : {}),
          ...(host.checkpoint ? { checkpoint: host.checkpoint } : {}),
          ...(host.compaction ? { compaction: host.compaction } : {}),
          ...(host.maxAttempts !== undefined
            ? { maxAttempts: host.maxAttempts }
            : {}),
          ...(host.retryBaseDelayMs !== undefined
            ? { retryBaseDelayMs: host.retryBaseDelayMs }
            : {}),
          ...(host.temperature !== undefined
            ? { temperature: host.temperature }
            : {}),
          ...(host.maxOutputTokens !== undefined
            ? { maxOutputTokens: host.maxOutputTokens }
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
        !host.signal.aborted &&
        budget.exceededBy === undefined
      ) {
        if (result.reason === "cancelled") {
          return await finish(
            errorEnvelope(
              new Error(
                "Subagent run was cancelled before submitting a result.",
              ),
            ),
          );
        }
        result = await runChild(REMINDER_PROMPT, result.messages, 1);
      }

      const envelope: SubagentTaskResult = host.signal.aborted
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

      return await finish(envelope);
    } catch (error) {
      const envelope: SubagentTaskResult = host.signal.aborted
        ? cancelledEnvelope()
        : budget.exceededBy !== undefined
          ? budgetEnvelope()
          : errorEnvelope(error);
      return await finish(envelope);
    } finally {
      clearTimeout(timer);
      host.signal.removeEventListener("abort", onParentAbort);
    }
  };

  try {
    return await host.delegationScheduler.run(
      behavior.kind,
      executeDelegation,
      host.signal,
    );
  } catch (error) {
    return await finish(
      host.signal.aborted ? cancelledEnvelope() : errorEnvelope(error),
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
