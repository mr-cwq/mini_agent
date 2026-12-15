import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "./session.js";

let workspace: string;
let sessions: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-session-"));
  sessions = path.join(workspace, ".mini-agent", "sessions");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function readRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(filePath, "utf8");
  return content
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function createStore(): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model: "test-model",
    profile: "main",
    permissionMode: "ask",
    workspaceRoot: workspace,
    cwd: workspace,
  });
}

describe("SessionStore", () => {
  it("writes one session start and a run start/end pair in order", async () => {
    const store = await createStore();

    await store.recordRunStart({
      runId: "run_1",
      startedAt: "2026-12-15T00:00:00.000Z",
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
    });
    await store.recordMessage({
      role: "user",
      parts: [{ type: "text", text: "hello" }],
    });
    await store.recordUsage({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
    await store.recordRunEnd({
      runId: "run_1",
      endedAt: "2026-12-15T00:00:01.000Z",
      reason: "completed",
    });

    const records = await readRecords(store.path);

    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "usage",
      "run_end",
    ]);
    expect(records[1]).toMatchObject({
      runId: "run_1",
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
    });
    expect(records.at(-1)).toMatchObject({
      runId: "run_1",
      reason: "completed",
    });
    expect(records.some((record) => record.type === "session_end")).toBe(false);
  });

  it("serializes writes even when callers do not await them", async () => {
    const store = await createStore();

    await Promise.all([
      store.recordMessage({
        role: "user",
        parts: [{ type: "text", text: "one" }],
      }),
      store.recordUsage({
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      }),
      store.recordRunEnd({
        runId: "run_1",
        endedAt: "2026-12-15T00:00:01.000Z",
        reason: "completed",
      }),
    ]);

    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "message",
      "usage",
      "run_end",
    ]);
  });

  it("records an error reason on the run end", async () => {
    const store = await createStore();

    await store.recordRunEnd({
      runId: "run_1",
      endedAt: "2026-12-15T00:00:01.000Z",
      reason: "error",
      error: "provider failed",
    });

    const records = await readRecords(store.path);
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "error",
      error: "provider failed",
    });
  });
});
