import {
  type AgentEvent,
  addUsage,
  buildSubagentPrompt,
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  type DelegationKind,
  emptyUsage,
  type Message,
  type ReadOnlyTool,
  runAgent,
  SUBAGENT_TYPES,
  type SubagentBudgetKind,
  type SubagentResult,
  type SubagentTaskResult,
  SubagentTranscript,
  type SubagentType,
  type Tool,
  type Usage,
} from "@mini-agent/core";
import { z } from "zod";
import { createImplementerTools } from "./implementer.js";
import { createReadOnlyTools } from "./read-only.js";
import { createSubmitResultTool } from "./submit-result.js";

const schema = z.object({
  type: z
    .enum(SUBAGENT_TYPES)
    .describe(
      "The subagent type: explore to search, reviewer to inspect code or changes for defects, planner to produce an implementation plan, or implementer to carry out bounded changes.",
    ),
  prompt: z
    .string()
    .min(1)
    .describe(
      "The bounded task, including relevant workspace paths and context",
    ),
});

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

export const taskTool: ReadOnlyTool = {
  name: "task",
  description:
    "Delegate a bounded task to a subagent with a fresh context: explore to search, reviewer to inspect code or changes for defects, planner to produce an implementation plan, or implementer to carry out bounded changes. Read-only subagents run in parallel; implementers run exclusively. The subagent must call submit_result; the tool returns its structured result and transcript path.",
  schema,
  readOnly: true,
  async execute(args, context) {
    const parsed = schema.parse(args);
    const host = context.delegation;

    if (!host) {
      return {
        content: JSON.stringify({
          status: "error",
          error: "The task tool requires an active delegation context.",
        }),
        isError: true,
      };
    }

    const behavior = SUBAGENT_BEHAVIOR[parsed.type];
    const sessionId = context.sessionId;
    const toolCallId = context.toolCallId ?? "delegation";
    const submission: { result?: SubagentResult } = {};
    const transcript =
      sessionId === undefined
        ? undefined
        : await SubagentTranscript.create({
            workspaceRoot: context.workspaceRoot,
            sessionId,
            toolCallId,
            subagentType: parsed.type,
            prompt: parsed.prompt,
          });
    const transcriptPath = transcript?.relativePath;

    const emitProgress = (
      phase: Extract<AgentEvent, { type: "subagent_event" }>["phase"],
      message: string,
    ): void => {
      host.emit({
        type: "subagent_event",
        toolCallId,
        subagentType: parsed.type,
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

    const finish = async (envelope: SubagentTaskResult) => {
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
        content: JSON.stringify(envelope),
        ...(envelope.status === "completed" ? {} : { isError: true }),
      };
    };

    const executeDelegation = async () => {
      emitProgress("started", parsed.prompt);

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
        const system = await buildSubagentPrompt(parsed.type, {
          workspaceRoot: context.workspaceRoot,
          permissionMode: host.permissions.mode,
        });

        const runChild = (
          prompt: string,
          initialMessages?: Message[],
          maxSteps?: number,
        ) =>
          runAgent(prompt, {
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
              type: parsed.type,
              taskCallId: toolCallId,
            },
            permissions: host.permissions,
            workspaceRoot: context.workspaceRoot,
            sessionId,
            signal: controller.signal,
            ...(initialMessages !== undefined ? { initialMessages } : {}),
            ...(maxSteps !== undefined
              ? { maxSteps }
              : host.maxSteps !== undefined
                ? { maxSteps: host.maxSteps }
                : {}),
            ...(host.approvalRules
              ? { approvalRules: host.approvalRules }
              : {}),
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

        let result = await runChild(parsed.prompt);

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
  },
};

function firstLine(value: string): string {
  return value.split(/\r?\n/, 1)[0] ?? "";
}

function truncate(value: string): string {
  return value.length > MAX_PROGRESS_CHARS
    ? `${value.slice(0, MAX_PROGRESS_CHARS - 3)}...`
    : value;
}
