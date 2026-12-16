import type { AgentEvent } from "@mini-agent/core";
import { allowOnceApprover } from "../approvers.ts";
import {
  expectFile,
  expectNoErrors,
  expectToolResult,
  expectToolSequence,
} from "../assertions.ts";
import { createEvalRuntime } from "../cli-runtime.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Proves an edit and the shell command that verifies it work as one loop: the
 * edit changes the file, Node checks the result, and the tool output reports
 * the command's stdout and exit code.
 */
export const editAndShellVerificationScenario: EvalScenario = {
  name: "edit-and-shell-verification",
  fixture: "typescript-project",
  async run({ workspace }) {
    const events: AgentEvent[] = [];
    const provider = scriptedProvider(
      toolTurn(
        "edit_file",
        {
          path: "src/greeting.ts",
          edits: [
            {
              oldText: 'export const greeting = "hello";',
              newText: 'export const greeting = "hello, eval";',
            },
          ],
        },
        "edit-greeting",
      ),
      toolTurn("shell", { command: "node check.mjs" }, "verify-greeting"),
      textTurn("Updated the greeting and verified it with Node."),
    );

    const { runSession } = await createEvalRuntime({
      workspace,
      provider,
      mode: "ask",
    });

    const result = await runSession.run(
      "Change the greeting and verify it with the Node check.",
      {
        signal: new AbortController().signal,
        approver: allowOnceApprover,
        onEvent: (event) => events.push(event),
      },
    );

    expectNoErrors(events);
    expectToolSequence(events, ["edit_file", "shell"]);
    await expectFile(
      workspace,
      "src/greeting.ts",
      'export const greeting = "hello, eval";\n',
    );

    const shellResult = expectToolResult(
      events,
      "shell",
      /greeting verified[\s\S]*exit code: 0/,
    );
    if (shellResult.isError) {
      throw new Error("Expected the verification command to succeed.");
    }

    if (result.reason !== "completed") {
      throw new Error(`Expected a completed run, got "${result.reason}".`);
    }
  },
};
