import { type ReadOnlyTool, SUBAGENT_TYPES } from "@mini-agent/core";
import { z } from "zod";
import { runDelegation } from "./delegation.js";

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

    const envelope = await runDelegation(
      {
        type: parsed.type,
        prompt: parsed.prompt,
        workspaceRoot: context.workspaceRoot,
        ...(context.sessionId !== undefined
          ? { sessionId: context.sessionId }
          : {}),
        toolCallId: context.toolCallId ?? "delegation",
      },
      { host },
    );

    return {
      content: JSON.stringify(envelope),
      ...(envelope.status === "completed" ? {} : { isError: true }),
    };
  },
};
