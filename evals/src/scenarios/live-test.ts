import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "@mini-agent/core";
import { expectFile, expectNoErrors } from "../assertions.ts";
import { requireLiveEnvironment } from "../live.ts";
import type { EvalScenario } from "../scenario.ts";
import {
  allowOnceApprover,
  expectCompleted,
  expectSuccessfulToolResult,
  runLiveAgent,
} from "./live-support.ts";

/**
 * Fixes a real bug, runs the repository test command, and reports the result.
 * The shell result must show the test's success line and the test file must be
 * unchanged, so a passing result cannot come from editing the test.
 */
export const liveTestScenario: EvalScenario = {
  name: "live-test",
  fixture: "live-repo",
  live: true,
  async run(context) {
    const environment = requireLiveEnvironment();
    const testBefore = await readFile(
      path.join(context.fixturePath, "test.mjs"),
      "utf8",
    );
    const events: AgentEvent[] = [];

    const result = await runLiveAgent(
      "Fix the bug in src/calculator.mjs so add(a, b) returns the sum a + b. Then run the test command `node test.mjs` with the shell tool and report whether it passed. Do not modify test.mjs.",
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
      "src/calculator.mjs",
      /return\s+a\s*\+\s*b/,
    );
    await expectFile(context.workspace, "test.mjs", testBefore);
    expectSuccessfulToolResult(events, "shell", /calculator tests passed/);
  },
};
