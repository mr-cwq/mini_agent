import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type CompactionSummary,
  listRecentSessions,
  type Message,
  SessionStore,
} from "@mini-agent/core";
import type { EvalScenario } from "../scenario.ts";

const summary: CompactionSummary = {
  goal: "tolerate a damaged session file",
  decisions: ["keep the valid records"],
  files: ["src/app.ts"],
  pending: [],
  errors: [],
};

const keptMessages: Message[] = [
  { role: "user", parts: [{ type: "text", text: "kept prompt" }] },
  { role: "assistant", parts: [{ type: "text", text: "kept answer" }] },
];

/**
 * Proves the session reader survives malformed lines: listing still finds the
 * session, loading reports each malformed line as a warning, and the messages
 * reconstructed from a valid compaction record are preserved.
 */
export const sessionToleranceScenario: EvalScenario = {
  name: "session-tolerance",
  fixture: "session-project",
  async run({ workspace }) {
    const sessions = path.join(workspace, ".mini-agent", "sessions");
    await mkdir(sessions, { recursive: true });

    const sessionId = "tolerant-session";
    const filePath = path.join(sessions, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({
        type: "session_start",
        id: sessionId,
        createdAt: "2026-12-15T00:00:00.000Z",
        model: "session-model",
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: workspace,
        cwd: workspace,
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          parts: [{ type: "text", text: "before compaction" }],
        },
      }),
      "this line is not json",
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          parts: [{ type: "text", text: "also before compaction" }],
        },
      }),
      JSON.stringify({
        type: "compaction",
        summary,
        coveredCount: 2,
        keptMessages,
      }),
      "{ still not json",
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          parts: [{ type: "text", text: "after compaction" }],
        },
      }),
    ];
    await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    const listed = await listRecentSessions(sessions, 10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, sessionId);
    assert.equal(listed[0]?.messageCount, 3);

    const loaded = await SessionStore.load(sessions, sessionId);
    assert.deepEqual(loaded.messages, [
      ...keptMessages,
      {
        role: "assistant",
        parts: [{ type: "text", text: "after compaction" }],
      },
    ]);
    assert.deepEqual(loaded.compactionSummary, summary);
    assert.equal(loaded.warnings.length, 2);
    assert.match(loaded.warnings.join("\n"), /malformed session record/i);
  },
};
