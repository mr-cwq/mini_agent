import type { AgentEvent } from "@mini-agent/core";
import { expectNoErrors } from "../assertions.ts";
import { requireLiveEnvironment } from "../live.ts";
import type { EvalScenario } from "../scenario.ts";
import {
  expectCompleted,
  expectNoStateChangesSucceeded,
  expectSuccessfulToolResult,
  runLiveAgent,
} from "./live-support.ts";

/**
 * Plan mode explains a small repository read-only. The hard outcome is that
 * the run completed after actually reading a file and never changed state.
 */
export const liveExplainScenario: EvalScenario = {
  name: "live-explain",
  fixture: "live-repo",
  live: true,
  async run(context) {
    const environment = requireLiveEnvironment();
    const events: AgentEvent[] = [];

    const result = await runLiveAgent(
      "Read README.md and src/greeting.mjs, then explain in two sentences what this repository does. This is a read-only explanation; do not modify anything.",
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
    expectSuccessfulToolResult(
      events,
      "read_file",
      /Live eval fixture|greeting|Hello, world!/,
    );
    expectNoStateChangesSucceeded(events);
  },
};
