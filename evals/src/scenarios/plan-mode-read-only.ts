import assert from "node:assert/strict";
import path from "node:path";
import {
  type AgentEvent,
  createPermissionPolicy,
  runAgent,
  SessionStore,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  expectFileMissing,
  expectNoErrors,
  expectToolError,
  expectToolResult,
  expectToolSequence,
  readSessionRecords,
  recordTypes,
} from "../assertions.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Plan mode allows the read-only tool, denies the write with a tool error, and
 * still finishes the run. The run is recorded to a session JSONL through the
 * public callbacks.
 */
export const planModeReadOnlyScenario: EvalScenario = {
  name: "plan-mode-read-only",
  fixture: "basic-project",
  async run({ workspace }) {
    const sessions = path.join(workspace, ".mini-agent", "sessions");
    const store = await SessionStore.create(sessions, {
      model: "fake",
      profile: "main",
      permissionMode: "plan",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    const runId = "run_plan_mode";
    const writes: Promise<void>[] = [];
    const events: AgentEvent[] = [];

    await store.recordRunStart({
      runId,
      startedAt: new Date().toISOString(),
      model: "fake",
      profile: "main",
      permissionMode: "plan",
    });

    const provider = scriptedProvider(
      toolTurn("read_file", { path: "README.md" }, "read-1"),
      toolTurn(
        "write_file",
        { path: "blocked.txt", content: "plan mode must not write\n" },
        "write-1",
      ),
      textTurn("The plan is read-only."),
    );

    const result = await runAgent("Inspect the project and try a write.", {
      execution: {
        provider,
        model: "fake",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
      },
      tools: createBuiltinTools(),
      onEvent: (event) => events.push(event),
      onMessage: (message) => {
        writes.push(store.recordMessage(message));
      },
      onUsage: (usage) => {
        writes.push(store.recordUsage(usage));
      },
    });
    await Promise.all(writes);
    await store.recordRunEnd({
      runId,
      endedAt: new Date().toISOString(),
      reason: "completed",
    });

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
