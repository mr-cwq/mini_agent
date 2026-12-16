import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "@mini-agent/core";
import { expectFile, expectNoErrors } from "../assertions.ts";
import { requireLiveEnvironment } from "../live.ts";
import type { EvalScenario } from "../scenario.ts";
import {
  allowOnceApprover,
  expectCompleted,
  runLiveAgent,
} from "./live-support.ts";

/**
 * Changes exactly one requested file. The unrelated file is compared with the
 * pinned fixture, so any incidental edit fails the scenario.
 */
export const liveEditScenario: EvalScenario = {
  name: "live-edit",
  fixture: "live-repo",
  live: true,
  async run(context) {
    const environment = requireLiveEnvironment();
    const unrelatedBefore = await readFile(
      path.join(context.fixturePath, "src", "constants.mjs"),
      "utf8",
    );
    const events: AgentEvent[] = [];

    const result = await runLiveAgent(
      'Edit src/greeting.mjs so that greeting() returns exactly "Hello, live eval!". Do not modify any other file.',
      {
        workspace: context.workspace,
        mode: "ask",
        approver: allowOnceApprover,
        environment,
        onEvent: (event) => events.push(event),
      },
    );
    context.reportUsage(result.usage);

    expectCompleted(result);
    expectNoErrors(events);
    await expectFile(
      context.workspace,
      "src/greeting.mjs",
      /Hello,\s*live eval!/,
    );
    await expectFile(context.workspace, "src/constants.mjs", unrelatedBefore);
  },
};
