import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "@mini-agent/core";
import {
  expectFile,
  expectFileMissing,
  expectNoErrors,
  expectToolSequence,
} from "../assertions.ts";
import { createEvalRuntime } from "../cli-runtime.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Auto mode takes one run-level checkpoint before the first state change even
 * though the run writes twice. Restoring that checkpoint returns the workspace
 * to its starting content. The run goes through the CLI Run interface.
 */
export const autoModeCheckpointScenario: EvalScenario = {
  name: "auto-mode-checkpoint",
  fixture: "basic-project",
  async run({ workspace }) {
    const fixtureFile = path.join(workspace, "src", "greeting.ts");
    const startingContent = await readFile(fixtureFile, "utf8");
    const events: AgentEvent[] = [];
    const provider = scriptedProvider(
      toolTurn(
        "write_file",
        {
          path: "src/greeting.ts",
          content: "export const greeting = () => 'changed';\n",
        },
        "write-greeting",
      ),
      toolTurn(
        "write_file",
        { path: "generated/notes.txt", content: "created by auto mode\n" },
        "write-notes",
      ),
      textTurn("Wrote both files in auto mode."),
    );
    const { runtime, runSession } = await createEvalRuntime({
      workspace,
      provider,
      mode: "auto",
    });

    const result = await runSession.run("Update the greeting and add notes.", {
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    });

    assert.equal(result.reason, "completed");
    expectNoErrors(events);
    expectToolSequence(events, ["write_file", "write_file"]);
    await expectFile(
      workspace,
      "src/greeting.ts",
      "export const greeting = () => 'changed';\n",
    );
    await expectFile(
      workspace,
      "generated/notes.txt",
      "created by auto mode\n",
    );

    const checkpointEvent = events.find(
      (event): event is Extract<AgentEvent, { type: "checkpoint_created" }> =>
        event.type === "checkpoint_created",
    );
    if (!checkpointEvent) {
      throw new Error("Expected the run to create a checkpoint.");
    }
    assert.equal(
      events.filter((event) => event.type === "checkpoint_created").length,
      1,
      "Auto mode must create exactly one run-level checkpoint.",
    );
    assert.equal(checkpointEvent.outcome.complete, true);
    const checkpointId = checkpointEvent.outcome.checkpointId;
    if (!checkpointId) {
      throw new Error("Expected the checkpoint outcome to carry an id.");
    }

    const restored = await runtime.checkpoints.restore(checkpointId);
    assert.ok(restored.restored >= 1, "Expected at least one restored file.");
    assert.ok(
      restored.deleted >= 1,
      "Expected the generated file to be deleted.",
    );

    await expectFile(workspace, "src/greeting.ts", startingContent);
    await expectFileMissing(workspace, "generated/notes.txt");
  },
};
