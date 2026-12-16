import assert from "node:assert/strict";
import type { AgentEvent } from "@mini-agent/core";
import {
  expectFileMissing,
  expectNoErrors,
  expectToolError,
  expectToolResult,
  expectToolSequence,
  readSessionRecords,
  recordTypes,
} from "../assertions.ts";
import { createEvalRuntime } from "../cli-runtime.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Plan mode allows the read-only tool, denies the write with a tool error, and
 * still finishes the run. The scenario uses the CLI Run interface, so the
 * session recording path under test is the one the headless CLI uses.
 */
export const planModeReadOnlyScenario: EvalScenario = {
  name: "plan-mode-read-only",
  fixture: "basic-project",
  async run({ workspace }) {
    const provider = scriptedProvider(
      toolTurn("read_file", { path: "README.md" }, "read-1"),
      toolTurn(
        "write_file",
        { path: "blocked.txt", content: "plan mode must not write\n" },
        "write-1",
      ),
      textTurn("The plan is read-only."),
    );
    const { runtime, runSession } = await createEvalRuntime({
      workspace,
      provider,
      mode: "plan",
    });
    const events: AgentEvent[] = [];

    const result = await runSession.run(
      "Inspect the project and try a write.",
      {
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
    );

    assert.equal(result.reason, "completed");
    expectNoErrors(events);
    expectToolSequence(events, ["read_file", "write_file"]);
    expectToolResult(events, "read_file", /Basic project fixture/);
    expectToolError(events, "write_file", /plan mode/i);
    await expectFileMissing(workspace, "blocked.txt");

    const lastMessage = result.messages.at(-1);
    assert.equal(lastMessage?.role, "assistant");
    assert.deepEqual(lastMessage?.parts[0], {
      type: "text",
      text: "The plan is read-only.",
    });

    const store = runtime.sessionStore;
    if (!store) {
      throw new Error("Expected the CLI runtime to persist a session.");
    }
    const { records, malformedLines } = await readSessionRecords(store.path);
    assert.equal(malformedLines, 0);
    const types = recordTypes(records);
    for (const expected of [
      "session_start",
      "run_start",
      "message",
      "usage",
      "run_end",
    ]) {
      assert.ok(
        types.includes(expected),
        `Expected a "${expected}" session record. Found: ${types.join(", ")}`,
      );
    }
    assert.equal(
      records.find((record) => record.type === "run_end")?.reason,
      "completed",
    );
  },
};
