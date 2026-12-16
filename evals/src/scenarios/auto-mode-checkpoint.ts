import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  CheckpointManager,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  expectFile,
  expectFileMissing,
  expectNoErrors,
  expectToolSequence,
} from "../assertions.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Auto mode takes one run-level checkpoint before the first state change even
 * though the run writes twice. Restoring that checkpoint returns the workspace
 * to its starting content.
 */
export const autoModeCheckpointScenario: EvalScenario = {
  name: "auto-mode-checkpoint",
  fixture: "basic-project",
  async run({ workspace }) {
    const fixtureFile = path.join(workspace, "src", "greeting.ts");
    const startingContent = await readFile(fixtureFile, "utf8");
    const checkpoint = new CheckpointManager({ workspaceRoot: workspace });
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

    const result = await runAgent("Update the greeting and add notes.", {
      execution: {
        provider,
        model: "fake",
        permissions: createPermissionPolicy("auto"),
        workspaceRoot: workspace,
        checkpoint,
      },
      tools: createBuiltinTools(),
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

    const restored = await checkpoint.restore(checkpointId);
    assert.ok(restored.restored >= 1, "Expected at least one restored file.");
    assert.ok(
      restored.deleted >= 1,
      "Expected the generated file to be deleted.",
    );

    await expectFile(workspace, "src/greeting.ts", startingContent);
    await expectFileMissing(workspace, "generated/notes.txt");
  },
};
