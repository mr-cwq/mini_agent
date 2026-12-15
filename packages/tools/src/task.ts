import {
  type AgentEvent,
  buildSubagentPrompt,
  runAgent,
  type SubagentResult,
  type SubagentTaskResult,
  SubagentTranscript,
  type Tool,
} from "@mini-agent/core";
import { z } from "zod";
import { createReadOnlyTools } from "./read-only.js";
import { createSubmitResultTool } from "./submit-result.js";

const schema = z.object({
  type: z
    .enum(["explore"])
    .describe("The subagent type. Only read-only exploration is available."),
  prompt: z
    .string()
    .min(1)
    .describe(
      "The bounded investigation, including relevant workspace paths and context",
    ),
});

const MAX_PROGRESS_CHARS = 160;

export const taskTool: Tool = {
  name: "task",
  description:
    "Delegate a bounded read-only investigation to a subagent with a fresh context. Use it when searching would flood your context. The subagent must call submit_result; the tool returns its structured result and transcript path.",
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

    emitProgress("started", parsed.prompt);

    try {
      const system = await buildSubagentPrompt(parsed.type, {
        workspaceRoot: context.workspaceRoot,
        permissionMode: host.permissions.mode,
      });

      await runAgent(parsed.prompt, {
        provider: host.subagentProvider ?? host.provider,
        model: host.subagentModel ?? host.model,
        system,
        tools: [
          ...createReadOnlyTools(),
          createSubmitResultTool((result) => {
            submission.result = result;
          }),
        ],
        permissions: host.permissions,
        workspaceRoot: context.workspaceRoot,
        sessionId,
        signal: host.signal,
        ...(host.approvalRules ? { approvalRules: host.approvalRules } : {}),
        ...(host.approver ? { approver: host.approver } : {}),
        ...(host.checkpoint ? { checkpoint: host.checkpoint } : {}),
        ...(host.compaction ? { compaction: host.compaction } : {}),
        ...(host.maxSteps !== undefined ? { maxSteps: host.maxSteps } : {}),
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
          if (transcript) {
            void transcript.recordMessage(message);
          }
        },
        onUsage: (usage) => {
          if (transcript) {
            void transcript.recordUsage(usage);
          }
        },
      });

      const envelope: SubagentTaskResult = submission.result
        ? {
            status: "completed",
            ...submission.result,
            transcriptPath: transcript?.relativePath,
          }
        : {
            status: "error",
            error: "Subagent finished without calling submit_result.",
            transcriptPath: transcript?.relativePath,
          };

      if (transcript) {
        await transcript.recordResult(envelope);
        await transcript.flush();
      }
      emitProgress(
        envelope.status === "completed" ? "completed" : "error",
        envelope.status === "completed" ? envelope.summary : envelope.error,
      );

      return {
        content: JSON.stringify(envelope),
        ...(envelope.status === "error" ? { isError: true } : {}),
      };
    } catch (error) {
      await transcript?.flush();
      if (host.signal.aborted) {
        throw error;
      }

      const envelope: SubagentTaskResult = {
        status: "error",
        error: `Subagent failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        transcriptPath: transcript?.relativePath,
      };
      if (transcript) {
        await transcript.recordResult(envelope);
        await transcript.flush();
      }
      emitProgress("error", envelope.error);
      return { content: JSON.stringify(envelope), isError: true };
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
