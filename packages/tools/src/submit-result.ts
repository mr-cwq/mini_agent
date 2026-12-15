import {
  type ReadOnlyTool,
  type SubagentResult,
  subagentResultSchema,
} from "@mini-agent/core";

/**
 * Create the result tool for one delegation. The callback captures the
 * validated result; `terminal` ends the subagent run after the tool batch.
 */
export function createSubmitResultTool(
  onSubmit: (result: SubagentResult) => void,
): ReadOnlyTool {
  return {
    name: "submit_result",
    description:
      "Submit the final structured result for this delegation and end the run. Call this exactly once when the investigation is complete.",
    schema: subagentResultSchema,
    readOnly: true,
    async execute(args) {
      const parsed = subagentResultSchema.parse(args);
      onSubmit(parsed);
      return { content: "Result submitted.", terminal: true };
    },
  };
}
