import type { AgentEvent } from "@mini-agent/core";
import { delegationEnvelopes, expectNoErrors } from "../assertions.ts";
import { requireLiveEnvironment } from "../live.ts";
import type { EvalScenario } from "../scenario.ts";
import {
  expectCompleted,
  expectNoStateChangesSucceeded,
  runLiveAgent,
  toolCallArguments,
} from "./live-support.ts";

/**
 * Delegates to the reviewer subagent through the `task` tool. The hard
 * outcome is the delegation envelope's status: the reviewer must have called
 * `submit_result`, which is what produces a "completed" envelope.
 */
export const liveReviewScenario: EvalScenario = {
  name: "live-review",
  fixture: "live-repo",
  live: true,
  async run(context) {
    const environment = requireLiveEnvironment();
    const events: AgentEvent[] = [];

    const result = await runLiveAgent(
      'Use the task tool with type "reviewer" to review src/calculator.mjs for defects. The reviewer must submit its result. Then summarize its findings in one sentence.',
      {
        workspace: context.workspace,
        mode: "plan",
        environment,
        onEvent: (event) => events.push(event),
      },
    );
    context.reportUsage(result.usage);

    expectCompleted(result);
    expectNoErrors(events);
    expectNoStateChangesSucceeded(events);

    const reviewerCalls = toolCallArguments(events, "task").filter(
      (args) =>
        typeof args === "object" &&
        args !== null &&
        (args as { type?: unknown }).type === "reviewer",
    );
    if (reviewerCalls.length === 0) {
      throw new Error(
        'Expected the parent run to call task with type "reviewer".',
      );
    }

    const envelopes = delegationEnvelopes(events);
    if (envelopes.length === 0) {
      throw new Error("Expected at least one delegation envelope.");
    }
    for (const envelope of envelopes) {
      if (envelope.status !== "completed") {
        throw new Error(
          `Expected every reviewer delegation to complete, got "${envelope.status}"${
            envelope.error ? `: ${envelope.error}` : ""
          }.`,
        );
      }
    }
  },
};
