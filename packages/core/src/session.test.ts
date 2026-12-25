import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeProviderAttemptTrace } from "./attempt-trace.js";
import type { GraphRecord } from "./delegation/records.js";
import {
  MAX_CITATIONS_PER_MESSAGE,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  MAX_REASONING_MESSAGE_BYTES,
} from "./limits.js";
import {
  createEmptyCapabilityDescriptor,
  createProviderIdentity,
} from "./provider.js";
import type { ProviderIdentity } from "./provider-schemas.js";
import {
  listRecentSessions,
  SessionError,
  SessionMismatchError,
  SessionStore,
} from "./session.js";
import { readSessionFile, SESSION_FORMAT_VERSION } from "./session-reader.js";
import type { Citation, Message, Usage } from "./types.js";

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

async function createStore(meta?: {
  model?: string;
  profile?: string;
  provider?: ProviderIdentity;
}): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model: meta?.model ?? "test-model",
    profile: meta?.profile ?? "main",
    permissionMode: "ask",
    workspaceRoot: workspace,
    cwd: workspace,
    ...(meta?.provider === undefined ? {} : { provider: meta.provider }),
  });
}

function providerIdentity(
  overrides: {
    connection?: string;
    adapter?: string;
    model?: string;
    streaming?: boolean;
  } = {},
): ProviderIdentity {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = overrides.streaming ?? false;
  return createProviderIdentity({
    connection: overrides.connection ?? "main",
    adapter: overrides.adapter ?? "openai-compatible",
    model: overrides.model ?? "test-model",
    capabilities,
  });
}

function sessionStart(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "session_start",
    id,
    createdAt: "2026-12-14T00:00:00.000Z",
    model: "test-model",
    profile: "main",
    permissionMode: "ask",
    workspaceRoot: workspace,
    cwd: workspace,
    ...overrides,
  };
}

function textMessage(role: "user" | "assistant", text: string): Message {
  return { role, parts: [{ type: "text", text }] };
}

function summary(goal: string): {
  goal: string;
  decisions: string[];
  files: string[];
  pending: string[];
  errors: string[];
} {
  return {
    goal,
    decisions: [`decision:${goal}`],
    files: [`file:${goal}`],
    pending: [`pending:${goal}`],
    errors: [],
  };
}

function compactionRecord(
  goal: string,
  coveredCount: number,
  keptMessages: Message[],
): Record<string, unknown> {
  return {
    type: "compaction",
    summary: summary(goal),
    coveredCount,
    keptMessages,
  };
}

async function writeSession(
  name: string,
  records: Array<Record<string, unknown> | string>,
): Promise<string> {
  await mkdir(sessions, { recursive: true });
  const filePath = path.join(sessions, name);
  const lines = records.map((record) =>
    typeof record === "string" ? record : JSON.stringify(record),
  );
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

async function loadFailure(
  reference: string,
  options?: Parameters<typeof SessionStore.load>[2],
): Promise<Error> {
  try {
    await SessionStore.load(sessions, reference, options);
  } catch (error) {
    return error as Error;
  }
  throw new Error(`Expected loading "${reference}" to fail.`);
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

  it("appends a delegation record through the existing write queue", async () => {
    const store = await createStore();
    const record: GraphRecord = {
      type: "node_finished",
      recordVersion: 1,
      planId: "plan_0123456789ABCDEFGHJKMNPQRS",
      graphAttempt: 1,
      graphSeq: 3,
      at: "2026-12-16T00:00:00.000Z",
      nodeId: "scan",
      attempt: 1,
      status: "completed",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      startedAt: "2026-12-16T00:00:00.000Z",
      finishedAt: "2026-12-16T00:00:01.000Z",
      durationMs: 1_000,
    };

    // Neither write is awaited before the other is queued: the shared queue
    // alone must preserve call order.
    const writes = [
      store.recordDelegation(record),
      store.recordMessage(textMessage("user", "after the node")),
    ];
    await Promise.all(writes);

    const records = await readRecords(store.path);
    expect(records.map((entry) => entry.type)).toEqual([
      "session_start",
      "node_finished",
      "message",
    ]);
    expect(records[1]).toEqual(record);
  });

  it("records provider attempt traces as additive silently ignored audit records", async () => {
    const store = await createStore();
    const rawTrace = {
      callId: "call_trace_1",
      role: "orchestrator",
      operation: "stream",
      outcome: "error",
      durationMs: 55,
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      costs: [
        {
          currency: "USD",
          inputMicros: 3,
          outputMicros: 2,
          cacheReadMicros: 0,
          cacheWriteMicros: 0,
          totalMicros: 5,
        },
      ],
      attempts: [
        {
          profile: "main",
          connection: "openai",
          adapter: "openai-compatible",
          model: "gpt-test",
          attempt: 1,
          outcome: "error",
          category: "rate_limit",
          status: 429,
          retryable: true,
          decision: "retry",
          waitMs: 100,
          requestId: "req_trace_1",
          latencyMs: 55,
          usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          cost: {
            currency: "USD",
            inputMicros: 3,
            outputMicros: 2,
            cacheReadMicros: 0,
            cacheWriteMicros: 0,
            totalMicros: 5,
          },
        },
      ],
      filtered: [{ profile: "backup", reason: "health" }],
      prompt: "PROMPT_MUST_NOT_PERSIST",
      responseBody: "BODY_MUST_NOT_PERSIST",
      headers: { authorization: "HEADER_MUST_NOT_PERSIST" },
    };

    const writes = [
      store.recordProviderAttemptTrace(rawTrace as never),
      store.recordMessage(textMessage("user", "after trace")),
    ];
    await Promise.all(writes);

    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "provider_attempt_trace",
      "message",
    ]);
    expect(records[0]?.formatVersion).toBe(SESSION_FORMAT_VERSION);
    expect(records[1]).toEqual({
      type: "provider_attempt_trace",
      trace: normalizeProviderAttemptTrace(rawTrace),
    });
    const serializedTrace = JSON.stringify(records[1]);
    expect(serializedTrace).not.toContain("PROMPT_MUST_NOT_PERSIST");
    expect(serializedTrace).not.toContain("BODY_MUST_NOT_PERSIST");
    expect(serializedTrace).not.toContain("HEADER_MUST_NOT_PERSIST");

    const loaded = await SessionStore.load(sessions, store.id);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.messages).toEqual([textMessage("user", "after trace")]);
    expect(loaded.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed?.warnings).toBeUndefined();
    expect(listed?.formatVersion).toBe(SESSION_FORMAT_VERSION);
  });

  it("ignores provider attempt traces in legacy format-1 sessions without warnings", async () => {
    await mkdir(sessions, { recursive: true });
    const filePath = path.join(sessions, "legacy-trace.jsonl");
    const lines = [
      {
        type: "session_start",
        id: "legacy-trace",
        createdAt: "2026-12-10T00:00:00.000Z",
        model: "legacy-model",
        profile: "main",
        workspaceRoot: workspace,
      },
      { type: "message", message: textMessage("user", "old prompt") },
      {
        type: "provider_attempt_trace",
        trace: {
          callId: "call_legacy",
          operation: "stream",
          outcome: "success",
          durationMs: 10,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          costs: [],
          attempts: [],
          filtered: [],
        },
      },
      {
        type: "provider_attempt_trace",
        trace: { malformed: true, prompt: "IGNORED_PROMPT" },
      },
      {
        type: "usage",
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      },
      { type: "message", message: textMessage("assistant", "old answer") },
    ];
    await writeFile(
      filePath,
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
      "utf8",
    );

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
    });

    expect(loaded.warnings).toEqual([]);
    expect(loaded.messages).toEqual([
      textMessage("user", "old prompt"),
      textMessage("assistant", "old answer"),
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
    });
    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({
      id: "legacy-trace",
      formatVersion: 1,
      messageCount: 2,
      runCount: 0,
    });
    expect(listed?.warnings).toBeUndefined();
  });

  it("rejects invalid provider attempt traces before writing", async () => {
    const store = await createStore();

    await expect(
      store.recordProviderAttemptTrace({ callId: "bad" } as never),
    ).rejects.toThrow(/Invalid provider attempt trace/);
    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual(["session_start"]);
  });

  it("records a compaction event for later reconstruction", async () => {
    const store = await createStore();
    const keptMessages = [
      {
        role: "user" as const,
        parts: [{ type: "text" as const, text: "kept" }],
      },
    ];

    await store.recordCompaction({
      summary: {
        goal: "finish",
        decisions: ["stay additive"],
        files: ["loop.ts"],
        pending: ["tests"],
        errors: [],
      },
      coveredCount: 12,
      keptMessages,
    });

    const records = await readRecords(store.path);
    expect(records.at(-1)).toMatchObject({
      type: "compaction",
      coveredCount: 12,
      keptMessages,
      summary: {
        goal: "finish",
        decisions: ["stay additive"],
        files: ["loop.ts"],
        pending: ["tests"],
        errors: [],
      },
    });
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

describe("SessionStore.load", () => {
  it("resolves a session by path, full id, and unique id prefix", async () => {
    const store = await createStore();
    await store.recordMessage(textMessage("user", "hello"));

    const byPath = await SessionStore.load(sessions, store.path);
    expect(byPath.id).toBe(store.id);
    expect(byPath.path).toBe(store.path);
    expect(byPath.store.path).toBe(store.path);
    expect(byPath.messages).toEqual([textMessage("user", "hello")]);

    const byId = await SessionStore.load(sessions, store.id);
    expect(byId.id).toBe(store.id);

    const byPrefix = await SessionStore.load(sessions, store.id.slice(0, 8));
    expect(byPrefix.id).toBe(store.id);

    const relativePath = path.relative(workspace, store.path);
    const byRelativePath = await SessionStore.load(sessions, relativePath, {
      cwd: workspace,
    });
    expect(byRelativePath.id).toBe(store.id);
  });

  it("reports an ambiguous id prefix with the matches", async () => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "11111111-2222-4222-8222-222222222222";
    const firstPath = await writeSession("first.jsonl", [
      sessionStart(first),
      { type: "message", message: textMessage("user", "first") },
    ]);
    const secondPath = await writeSession("second.jsonl", [
      sessionStart(second),
      { type: "message", message: textMessage("user", "second") },
    ]);

    const error = await loadFailure("11111111");
    expect(error.message).toMatch(/ambiguous/i);
    expect(error.message).toContain(first);
    expect(error.message).toContain(second);
    expect(error.message).toContain(firstPath);
    expect(error.message).toContain(secondPath);
  });

  it("reports an unknown session reference", async () => {
    await createStore();

    const error = await loadFailure("does-not-exist");
    expect(error.message).toMatch(/not found/i);
  });

  it("parses current and legacy records and warns once for unknown record types", async () => {
    const filePath = await writeSession("legacy.jsonl", [
      sessionStart("legacy-id"),
      { type: "message", message: textMessage("user", "old prompt") },
      {
        type: "usage",
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      },
      { type: "message", message: textMessage("assistant", "old answer") },
      { type: "future_record", payload: { anything: true } },
      "not json at all",
      { type: "session_end", endedAt: "2026-12-14T00:00:01.000Z" },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.id).toBe("legacy-id");
    expect(loaded.messages).toEqual([
      textMessage("user", "old prompt"),
      textMessage("assistant", "old answer"),
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
    });
    expect(loaded.warnings).toEqual([
      'Skipped unknown session record type "future_record" at line 5.',
      "Skipped malformed session record at line 6.",
    ]);
  });

  it("round-trips extended usage details and source through session records", async () => {
    const store = await createStore();
    const providerUsage: Usage = {
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 140,
      cacheReadInputTokens: 60,
      cacheWriteInputTokens: 10,
      reasoningTokens: 15,
      source: "provider",
    };
    const partialUsage: Usage = {
      inputTokens: 5,
      outputTokens: 2,
      totalTokens: 7,
      cacheReadInputTokens: 3,
    };

    await store.recordUsage(providerUsage);
    await store.recordUsage(partialUsage);

    const records = await readRecords(store.path);
    expect(records.filter((record) => record.type === "usage")).toEqual([
      { type: "usage", usage: providerUsage },
      { type: "usage", usage: partialUsage },
    ]);

    const loaded = await SessionStore.load(sessions, store.id);

    expect(loaded.usage).toEqual({
      inputTokens: 105,
      outputTokens: 42,
      totalTokens: 147,
      cacheReadInputTokens: 63,
      cacheWriteInputTokens: 10,
      reasoningTokens: 15,
      source: "provider",
    });
    expect(loaded.warnings).toEqual([]);
  });

  it("propagates estimated source when summing session usage records", async () => {
    const store = await createStore();

    await store.recordUsage({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      source: "estimated",
    });
    await store.recordUsage({
      inputTokens: 1,
      outputTokens: 3,
      totalTokens: 4,
    });

    const loaded = await SessionStore.load(sessions, store.id);

    expect(loaded.usage).toEqual({
      inputTokens: 5,
      outputTokens: 5,
      totalTokens: 10,
      source: "estimated",
    });
    expect(loaded.warnings).toEqual([]);
  });

  it("loads base-only legacy usage without inventing detail fields or warning on unknown fields", async () => {
    const filePath = await writeSession("legacy-usage.jsonl", [
      sessionStart("legacy-usage-id"),
      {
        type: "usage",
        usage: {
          inputTokens: 4,
          outputTokens: 2,
          totalTokens: 6,
          futureDetail: { cached: 99 },
        },
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.usage).toEqual({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
    });
    expect("source" in loaded.usage).toBe(false);
    expect("cacheReadInputTokens" in loaded.usage).toBe(false);
    expect("cacheWriteInputTokens" in loaded.usage).toBe(false);
    expect("reasoningTokens" in loaded.usage).toBe(false);
    expect(loaded.warnings).toEqual([]);
  });

  it.each<{ label: string; usage: unknown }>([
    {
      label: "negative cache read tokens",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        cacheReadInputTokens: -1,
      },
    },
    {
      label: "fractional cache write tokens",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        cacheWriteInputTokens: 1.5,
      },
    },
    {
      label: "string cache read tokens",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        cacheReadInputTokens: "5",
      },
    },
    {
      label: "null reasoning tokens",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        reasoningTokens: null,
      },
    },
    {
      label: "unsafe reasoning tokens",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        reasoningTokens: 9_007_199_254_740_992,
      },
    },
    {
      label: "invalid usage source",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        source: "provider-ish",
      },
    },
    {
      label: "fractional base tokens",
      usage: { inputTokens: 4.5, outputTokens: 2, totalTokens: 6.5 },
    },
    {
      label: "negative base tokens",
      usage: { inputTokens: 4, outputTokens: -2, totalTokens: 2 },
    },
    {
      label: "unsafe base tokens",
      usage: {
        inputTokens: 9_007_199_254_740_992,
        outputTokens: 2,
        totalTokens: 9_007_199_254_740_994,
      },
    },
  ])("fails closed on usage records with $label", async ({ usage }) => {
    const filePath = await writeSession("malformed-usage.jsonl", [
      sessionStart("malformed-usage-id"),
      { type: "usage", usage },
      {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      },
      { type: "message", message: textMessage("user", "still readable") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.usage).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
    });
    expect(loaded.messages).toEqual([textMessage("user", "still readable")]);
    expect(loaded.warnings).toEqual([
      "Skipped malformed usage record at line 2.",
    ]);
  });

  it("loads an old session without delegation records and without warnings", async () => {
    const filePath = await writeSession("old-session.jsonl", [
      sessionStart("old-id"),
      { type: "message", message: textMessage("user", "old prompt") },
      { type: "session_end", endedAt: "2026-12-14T00:00:01.000Z" },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.warnings).toEqual([]);
    expect(loaded.messages).toEqual([textMessage("user", "old prompt")]);
  });

  it("refuses a workspace mismatch and allows force to override it", async () => {
    const store = await createStore();
    await store.recordMessage(textMessage("user", "hello"));
    const otherWorkspace = path.join(workspace, "other");

    const error = await loadFailure(store.id, {
      workspaceRoot: otherWorkspace,
    });
    expect(error.message).toMatch(/mismatch/i);
    expect(error.message).toContain(otherWorkspace);

    const forced = await SessionStore.load(sessions, store.id, {
      workspaceRoot: otherWorkspace,
      force: true,
    });
    expect(forced.messages).toHaveLength(1);
    expect(forced.warnings.join("\n")).toMatch(/mismatch/i);
  });

  it("resolves a case-different workspace path on Windows and rejects it elsewhere", async () => {
    const store = await createStore();
    await store.recordMessage(textMessage("user", "hello"));
    const caseVariant = workspace.toUpperCase();

    if (process.platform === "win32") {
      const loaded = await SessionStore.load(sessions, store.id, {
        workspaceRoot: caseVariant,
      });
      expect(loaded.messages).toHaveLength(1);
      return;
    }

    const error = await loadFailure(store.id, {
      workspaceRoot: caseVariant,
    });
    expect(error.message).toMatch(/mismatch/i);
  });

  it("loads a CRLF session file and warns about a malformed line", async () => {
    await mkdir(sessions, { recursive: true });
    const filePath = path.join(sessions, "crlf.jsonl");
    const lines = [
      JSON.stringify(sessionStart("crlf-id")),
      JSON.stringify({
        type: "message",
        message: textMessage("user", "hello"),
      }),
      "{not json",
    ];
    await writeFile(filePath, `${lines.join("\r\n")}\r\n`, "utf8");

    const loaded = await SessionStore.load(sessions, "crlf-id");

    expect(loaded.messages).toHaveLength(1);
    expect(loaded.messages[0]).toMatchObject({ role: "user" });
    expect(loaded.warnings.join("\n")).toMatch(/malformed/i);
  });

  it("refuses a model profile mismatch using the latest run", async () => {
    const store = await createStore({ model: "start-model", profile: "main" });
    await store.recordRunStart({
      runId: "run_1",
      startedAt: "2026-12-15T00:00:00.000Z",
      model: "run-model",
      profile: "cheap",
      permissionMode: "ask",
    });
    await store.recordMessage(textMessage("user", "hello"));

    const error = await loadFailure(store.id, {
      model: "run-model",
      profile: "main",
    });
    expect(error.message).toMatch(/mismatch/i);
    expect(error.message).toContain("cheap");

    const forced = await SessionStore.load(sessions, store.id, {
      model: "run-model",
      profile: "main",
      force: true,
    });
    expect(forced.warnings.join("\n")).toMatch(/mismatch/i);
  });

  it("drops an incomplete trailing assistant tool call", async () => {
    const filePath = await writeSession("trailing.jsonl", [
      sessionStart("trailing-id"),
      { type: "message", message: textMessage("user", "read it") },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            { type: "text", text: "reading" },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: "{}",
            },
          ],
        },
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      textMessage("user", "read it"),
      {
        role: "assistant",
        parts: [{ type: "text", text: "reading" }],
      },
    ]);
    expect(loaded.warnings.join("\n")).toMatch(/tool call/i);
  });

  it("drops an empty trailing assistant message after trimming", async () => {
    const filePath = await writeSession("trailing-only-call.jsonl", [
      sessionStart("trailing-only-id"),
      { type: "message", message: textMessage("user", "read it") },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: "{}",
            },
          ],
        },
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([textMessage("user", "read it")]);
    expect(loaded.warnings.join("\n")).toMatch(/tool call/i);
  });

  it("keeps paired tool call history", async () => {
    const filePath = await writeSession("paired.jsonl", [
      sessionStart("paired-id"),
      { type: "message", message: textMessage("user", "read it") },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: "{}",
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "contents",
              isError: false,
            },
          ],
        },
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toHaveLength(3);
    expect(loaded.warnings).toEqual([]);
  });

  it("appends to the same file without duplicating session_start", async () => {
    const store = await createStore();
    await store.recordMessage(textMessage("user", "first"));

    const loaded = await SessionStore.load(sessions, store.id);
    await loaded.store.recordRunStart({
      runId: "run_2",
      startedAt: "2026-12-15T00:00:00.000Z",
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
    });
    await loaded.store.recordMessage(textMessage("user", "second"));
    await loaded.store.recordRunEnd({
      runId: "run_2",
      endedAt: "2026-12-15T00:00:01.000Z",
      reason: "completed",
    });

    const records = await readRecords(store.path);
    expect(
      records.filter((record) => record.type === "session_start"),
    ).toHaveLength(1);
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "message",
      "run_start",
      "message",
      "run_end",
    ]);
  });

  it("reconstructs messages from a compaction event and later records", async () => {
    const kept = [
      textMessage("user", "kept prompt"),
      textMessage("assistant", "kept answer"),
    ];
    const after = [
      textMessage("user", "after prompt"),
      textMessage("assistant", "after answer"),
    ];
    const filePath = await writeSession("compacted.jsonl", [
      sessionStart("compacted-id"),
      { type: "message", message: textMessage("user", "old prompt") },
      { type: "message", message: textMessage("assistant", "old answer") },
      { type: "message", message: kept[0] },
      { type: "message", message: kept[1] },
      compactionRecord("first compaction", 4, kept),
      { type: "message", message: after[0] },
      { type: "message", message: after[1] },
    ]);
    const before = await readFile(filePath, "utf8");

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([...kept, ...after]);
    expect(loaded.compactionSummary).toEqual(summary("first compaction"));
    expect(loaded.warnings).toEqual([]);

    // Listing, id resolution, and resume agree on the same compacted file.
    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({ id: "compacted-id", messageCount: 6 });
    const byId = await SessionStore.load(sessions, "compacted-id");
    expect(byId.id).toBe(listed?.id);
    expect(byId.messages).toEqual([...kept, ...after]);
    expect(byId.compactionSummary).toEqual(summary("first compaction"));

    // Reconstruction never rewrites the raw records.
    expect(await readFile(filePath, "utf8")).toBe(before);
    const records = await readRecords(filePath);
    expect(records.filter((record) => record.type === "message")).toHaveLength(
      6,
    );
    expect(records.some((record) => record.type === "compaction")).toBe(true);
  });

  it("lets the latest compaction event supersede earlier ones", async () => {
    const firstKept = [textMessage("user", "first kept")];
    const secondKept = [
      textMessage("user", "second kept prompt"),
      textMessage("assistant", "second kept answer"),
    ];
    const filePath = await writeSession("twice-compacted.jsonl", [
      sessionStart("twice-compacted-id"),
      { type: "message", message: textMessage("user", "old prompt") },
      { type: "message", message: textMessage("assistant", "old answer") },
      { type: "message", message: firstKept[0] },
      compactionRecord("first compaction", 3, firstKept),
      { type: "message", message: textMessage("user", "between") },
      { type: "message", message: secondKept[0] },
      { type: "message", message: secondKept[1] },
      compactionRecord("second compaction", 5, secondKept),
      { type: "message", message: textMessage("user", "after") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      ...secondKept,
      textMessage("user", "after"),
    ]);
    expect(loaded.compactionSummary).toEqual(summary("second compaction"));
  });

  it("trims an incomplete trailing tool call from the reconstructed tail", async () => {
    const kept = [textMessage("user", "kept")];
    const filePath = await writeSession("compacted-trailing.jsonl", [
      sessionStart("compacted-trailing-id"),
      { type: "message", message: textMessage("user", "old") },
      compactionRecord("compacted", 1, kept),
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            { type: "text", text: "reading" },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: "{}",
            },
          ],
        },
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      textMessage("user", "kept"),
      { role: "assistant", parts: [{ type: "text", text: "reading" }] },
    ]);
    expect(loaded.warnings.join("\n")).toMatch(/tool call/i);
  });

  it("treats an empty keptMessages compaction as malformed", async () => {
    const filePath = await writeSession("empty-kept.jsonl", [
      sessionStart("empty-kept-id"),
      { type: "message", message: textMessage("user", "raw one") },
      compactionRecord("empty kept", 1, []),
      { type: "message", message: textMessage("user", "after") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      textMessage("user", "raw one"),
      textMessage("user", "after"),
    ]);
    expect(loaded.compactionSummary).toBeUndefined();
    expect(loaded.warnings.join("\n")).toMatch(/compaction/i);
  });

  it("ignores every known delegation record type without warnings or reconstruction", async () => {
    const planId = "plan_0123456789ABCDEFGHJKMNPQRS";
    const envelope = (graphSeq: number) => ({
      recordVersion: 1,
      planId,
      graphAttempt: 1,
      graphSeq,
      at: "2026-12-16T00:00:00.000Z",
    });
    const delegationRecords = [
      {
        type: "plan_started",
        ...envelope(1),
        protocolVersion: 1,
        permissionMode: "ask",
        nodes: [
          { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
        ],
      },
      {
        type: "plan_rejected",
        ...envelope(1),
        stage: "validation",
        errors: [
          { code: "plan_empty", message: "A plan must contain a node." },
        ],
      },
      {
        type: "node_started",
        ...envelope(2),
        nodeId: "scan",
        attempt: 1,
        subagentType: "explore",
        kind: "read-only",
        startedAt: "2026-12-16T00:00:01.000Z",
      },
      {
        type: "node_finished",
        ...envelope(3),
        nodeId: "scan",
        attempt: 1,
        status: "completed",
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        startedAt: "2026-12-16T00:00:01.000Z",
        finishedAt: "2026-12-16T00:00:02.000Z",
        durationMs: 1_000,
      },
      {
        type: "apply_started",
        ...envelope(4),
        nodeId: "scan",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_1",
        applySequence: 1,
        patchRef: "patch_1",
        preFingerprint: "tree_a",
      },
      {
        type: "apply_prepared",
        ...envelope(5),
        nodeId: "scan",
        attempt: 1,
        applyAttempt: 1,
        preTree: "tree_a",
        preFingerprint: "tree_a",
        mergedTree: "tree_b",
        postFingerprint: "tree_b",
        patchHash: "hash_1",
        filesChanged: 1,
      },
      {
        type: "apply_finished",
        ...envelope(6),
        nodeId: "scan",
        attempt: 1,
        applyAttempt: 1,
        status: "applied",
        preTree: "tree_a",
        postTree: "tree_b",
        preFingerprint: "tree_a",
        postFingerprint: "tree_b",
        filesChanged: 1,
        patchRef: "patch_1",
        startedAt: "2026-12-16T00:00:02.000Z",
        finishedAt: "2026-12-16T00:00:03.000Z",
        durationMs: 1_000,
      },
      {
        type: "graph_finished",
        ...envelope(7),
        status: "completed",
        counts: { total: 1 },
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        startedAt: "2026-12-16T00:00:00.000Z",
        finishedAt: "2026-12-16T00:00:03.000Z",
        durationMs: 3_000,
        summary: `Plan ${planId}: completed.`,
      },
      {
        type: "graph_resumed",
        ...envelope(8),
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      {
        type: "cancel_requested",
        ...envelope(9),
        source: "user",
      },
      {
        type: "apply_recovered",
        ...envelope(10),
        nodeId: "scan",
        attempt: 1,
        applyAttempt: 1,
        status: "applied",
        reason: "already_applied",
      },
      {
        type: "apply_rollback_finished",
        ...envelope(11),
        nodeId: "scan",
        applyId: "apply_1",
        rollbackId: "rollback_1",
        status: "rolled_back",
        applySequenceRange: [1, 1],
        startedAt: "2026-12-16T00:00:04.000Z",
        finishedAt: "2026-12-16T00:00:05.000Z",
        reason: "user requested",
      },
      {
        type: "graph_interrupted",
        ...envelope(12),
        reason: "process_exit",
        detectedAt: "2026-12-16T00:00:06.000Z",
        counts: { total: 1 },
        resumable: true,
        resumeAction: "continue",
      },
      {
        type: "node_ready",
        ...envelope(13),
        nodeId: "scan",
        attempt: 1,
        dependencyIds: [],
      },
      {
        type: "graph_started",
        ...envelope(14),
      },
      {
        type: "graph_rejected",
        ...envelope(15),
      },
      {
        type: "graph_cancel_requested",
        ...envelope(16),
      },
      {
        type: "graph_result",
        ...envelope(17),
      },
    ];

    const filePath = await writeSession("delegation.jsonl", [
      sessionStart("delegation-id"),
      { type: "message", message: textMessage("user", "before") },
      ...delegationRecords,
      { type: "todo", todos: [] },
      { type: "checkpoint", complete: false },
      {
        type: "approval",
        toolName: "write_file",
        callId: "call_1",
        outcome: "denied",
        preview: "missing",
      },
      {
        type: "run_end",
        runId: "run_1",
        endedAt: "2026-12-16T00:00:07.000Z",
        reason: "completed",
      },
      { type: "session_end", endedAt: "2026-12-16T00:00:08.000Z" },
      {
        type: "usage",
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      },
      { type: "message", message: textMessage("assistant", "after") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      textMessage("user", "before"),
      textMessage("assistant", "after"),
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
    });
    expect(loaded.compactionSummary).toBeUndefined();
    expect(loaded.warnings).toEqual([]);

    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({
      id: "delegation-id",
      messageCount: 2,
      runCount: 0,
    });
  });

  it("loads a session without compaction events unchanged", async () => {
    const filePath = await writeSession("plain.jsonl", [
      sessionStart("plain-id"),
      { type: "message", message: textMessage("user", "hello") },
      { type: "message", message: textMessage("assistant", "hi") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      textMessage("user", "hello"),
      textMessage("assistant", "hi"),
    ]);
    expect(loaded.compactionSummary).toBeUndefined();
  });

  it("agrees across listing, id resolution, and resume on malformed records", async () => {
    const filePath = await writeSession("mixed.jsonl", [
      sessionStart("mixed-id", { createdAt: "2026-12-15T00:00:00.000Z" }),
      { type: "message", message: textMessage("user", "hello") },
      "not json at all",
      {
        type: "usage",
        usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
      },
      {
        type: "message",
        message: { role: "assistant", parts: "not-an-array" },
      },
      {
        type: "compaction",
        summary: summary("ignored"),
        coveredCount: 2,
        keptMessages: [],
      },
      { type: "session_end", endedAt: "2026-12-15T00:00:01.000Z" },
      { type: "message", message: textMessage("assistant", "hi") },
      { type: "future_record", payload: { anything: true } },
    ]);

    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({
      id: "mixed-id",
      path: filePath,
      model: "test-model",
      profile: "main",
      messageCount: 3,
      runCount: 0,
    });

    const loaded = await SessionStore.load(sessions, "mixed-id");
    expect(loaded.id).toBe(listed?.id);
    expect(loaded.path).toBe(listed?.path);
    expect(loaded.messages).toEqual([
      textMessage("user", "hello"),
      textMessage("assistant", "hi"),
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 3,
      outputTokens: 1,
      totalTokens: 4,
    });
    expect(loaded.compactionSummary).toBeUndefined();
    expect(loaded.warnings).toEqual([
      "Skipped malformed session record at line 3.",
      "Skipped malformed message at line 5.",
      "Skipped malformed compaction record at line 6.",
      'Skipped unknown session record type "future_record" at line 9.',
    ]);
    const warningText = loaded.warnings.join("\n");
    expect(warningText).toMatch(/malformed session record/);
    expect(warningText).toMatch(/malformed message/);
    expect(warningText).toMatch(/malformed compaction/);
    // Legacy terminal records stay tolerated without warnings.
    expect(warningText).not.toMatch(/session_end/);

    const byPrefix = await SessionStore.load(sessions, "mixed");
    expect(byPrefix.id).toBe("mixed-id");
    expect(byPrefix.messages).toEqual(loaded.messages);
    expect(byPrefix.warnings).toEqual(loaded.warnings);
  });

  it("keeps the latest valid compaction when a later one is malformed", async () => {
    const kept = [textMessage("user", "kept")];
    const filePath = await writeSession("bad-second-compaction.jsonl", [
      sessionStart("bad-second-id"),
      { type: "message", message: textMessage("user", "old") },
      compactionRecord("valid", 1, kept),
      { type: "message", message: textMessage("user", "after") },
      {
        type: "compaction",
        summary: summary("ignored"),
        coveredCount: 2,
        keptMessages: [],
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([...kept, textMessage("user", "after")]);
    expect(loaded.compactionSummary).toEqual(summary("valid"));
    expect(loaded.warnings.join("\n")).toMatch(/malformed compaction/i);
  });

  it("skips a file whose first session_start is invalid in every path", async () => {
    const filePath = await writeSession("invalid-first.jsonl", [
      { type: "session_start", id: 42 },
      { type: "session_start", id: "late-id" },
      { type: "message", message: textMessage("user", "hello") },
    ]);

    expect(await listRecentSessions(sessions, 10)).toEqual([]);

    const notFound = await loadFailure("late-id");
    expect(notFound.message).toMatch(/not found/i);

    const byPath = await loadFailure(filePath);
    expect(byPath.message).toMatch(/invalid session_start/i);
  });

  it("reports a path session with no session_start", async () => {
    const filePath = await writeSession("missing-start.jsonl", [
      { type: "message", message: textMessage("user", "orphan") },
    ]);

    expect(await listRecentSessions(sessions, 10)).toEqual([]);

    const error = await loadFailure(filePath);
    expect(error.message).toMatch(/missing a session_start/i);
  });
});

describe("listRecentSessions", () => {
  it("lists sessions newest first with counts and the latest run profile", async () => {
    await writeSession("older.jsonl", [
      sessionStart("older-id", {
        createdAt: "2026-12-14T00:00:00.000Z",
        model: "old-model",
        profile: "main",
      }),
      { type: "message", message: textMessage("user", "old") },
      { type: "run_end", runId: "old-run", reason: "completed" },
    ]);
    await writeSession("newer.jsonl", [
      sessionStart("newer-id", {
        createdAt: "2026-12-15T00:00:00.000Z",
        model: "start-model",
        profile: "main",
      }),
      { type: "message", message: textMessage("user", "one") },
      {
        type: "run_start",
        runId: "run-1",
        model: "run-model",
        profile: "cheap",
      },
      { type: "message", message: textMessage("assistant", "two") },
      { type: "run_end", runId: "run-1", reason: "completed" },
    ]);

    const summaries = await listRecentSessions(sessions, 10);

    expect(summaries.map((summary) => summary.id)).toEqual([
      "newer-id",
      "older-id",
    ]);
    expect(summaries[0]).toMatchObject({
      createdAt: "2026-12-15T00:00:00.000Z",
      model: "run-model",
      profile: "cheap",
      messageCount: 2,
      runCount: 1,
    });
    expect(summaries[0]?.path).toContain("newer.jsonl");
    expect(summaries[1]).toMatchObject({
      model: "old-model",
      profile: "main",
      messageCount: 1,
      runCount: 0,
    });

    const limited = await listRecentSessions(sessions, 1);
    expect(limited.map((summary) => summary.id)).toEqual(["newer-id"]);
    expect(await listRecentSessions(sessions, 0)).toEqual([]);
  });

  it("skips malformed files instead of failing the listing", async () => {
    await writeSession("broken.jsonl", ["not json at all", "{also not json"]);
    await writeSession("no-start.jsonl", [
      { type: "message", message: textMessage("user", "orphan") },
    ]);
    await writeSession("invalid-start.jsonl", [
      { type: "session_start", id: 42 },
      { type: "message", message: textMessage("user", "invalid") },
    ]);
    await writeSession("valid.jsonl", [
      sessionStart("valid-id"),
      "malformed line",
      { type: "message", message: textMessage("user", "still counted") },
    ]);

    const summaries = await listRecentSessions(sessions, 10);

    expect(summaries.map((summary) => summary.id)).toEqual(["valid-id"]);
    expect(summaries[0]?.messageCount).toBe(1);
  });

  it("returns an empty list when the directory does not exist", async () => {
    const missing = path.join(workspace, "missing-sessions");
    expect(await listRecentSessions(missing, 10)).toEqual([]);
  });

  it("falls back to the file mtime when a session has no timestamp", async () => {
    await writeSession("no-timestamp.jsonl", [
      { type: "session_start", id: "no-timestamp-id" },
      { type: "message", message: textMessage("user", "hello") },
    ]);

    const [summary] = await listRecentSessions(sessions, 10);

    expect(summary?.id).toBe("no-timestamp-id");
    expect(summary?.createdAt).toBeDefined();
    expect(Number.isNaN(Date.parse(summary?.createdAt ?? ""))).toBe(false);
    expect(summary?.messageCount).toBe(1);
  });

  it("round-trips reasoning parts and provider metadata through session records", async () => {
    const store = await createStore();
    const message: Message = {
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "plan",
          summary: "brief",
          providerMetadata: [
            { adapter: "a", model: "m", data: { signature: "sig_1" } },
          ],
        },
        {
          type: "text",
          text: "answer",
          providerMetadata: [
            { adapter: "a", model: "m", data: { kind: "text" } },
          ],
        },
        {
          type: "tool_call",
          id: "call_1",
          name: "read_file",
          arguments: "{}",
          providerMetadata: [{ adapter: "a", model: "m", data: { item: 1 } }],
        },
      ],
      providerMetadata: [{ adapter: "a", model: "m", data: { turn: 1 } }],
    };

    await store.recordMessage(message);
    const toolMessage: Message = {
      role: "tool",
      parts: [
        {
          type: "tool_result",
          toolCallId: "call_1",
          content: "contents",
          isError: false,
        },
      ],
    };
    await store.recordMessage(toolMessage);

    const records = await readRecords(store.path);
    expect(records.at(-2)).toEqual({ type: "message", message });

    const loaded = await SessionStore.load(sessions, store.id, {
      workspaceRoot: workspace,
    });
    expect(loaded.messages).toEqual([message, toolMessage]);
    expect(loaded.warnings).toEqual([]);
  });

  it("refuses oversize reasoning and metadata when writing session messages", async () => {
    const store = await createStore();
    const oversizedMetadata: Message = {
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "thinking",
          providerMetadata: [
            {
              adapter: "a",
              model: "m",
              data: "x".repeat(MAX_PROVIDER_METADATA_ENTRY_BYTES),
            },
          ],
        },
      ],
    };
    const oversizedReasoning: Message = {
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "a".repeat(MAX_REASONING_MESSAGE_BYTES + 1),
        },
      ],
    };

    await expect(store.recordMessage(oversizedMetadata)).rejects.toMatchObject({
      code: "invalid_message",
    });
    await expect(store.recordMessage(oversizedReasoning)).rejects.toMatchObject(
      { code: "invalid_message" },
    );

    const records = await readRecords(store.path);
    expect(records.some((record) => record.type === "message")).toBe(false);
  });

  it("skips messages with corrupt or oversize reasoning and metadata", async () => {
    const valid: Message = {
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "plan",
          providerMetadata: [{ adapter: "a", model: "m", data: { sig: 1 } }],
        },
        { type: "text", text: "answer" },
      ],
      providerMetadata: [{ adapter: "a", model: "m", data: { turn: 1 } }],
    };
    const filePath = await writeSession("corrupt-metadata.jsonl", [
      sessionStart("corrupt-metadata-id"),
      { type: "message", message: textMessage("user", "legacy") },
      { type: "message", message: valid },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [{ type: "text", text: "bad metadata" }],
          providerMetadata: [{ adapter: 1, model: "m", data: {} }],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "thinking",
              providerMetadata: [
                {
                  adapter: "a",
                  model: "m",
                  data: "x".repeat(MAX_PROVIDER_METADATA_ENTRY_BYTES),
                },
              ],
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "a".repeat(MAX_REASONING_MESSAGE_BYTES + 1),
            },
          ],
        },
      },
      { type: "message", message: textMessage("assistant", "after") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
    });

    expect(loaded.messages).toEqual([
      textMessage("user", "legacy"),
      valid,
      textMessage("assistant", "after"),
    ]);
    const malformed = loaded.warnings.filter((warning) =>
      /malformed message/i.test(warning),
    );
    expect(malformed).toHaveLength(3);
  });
});

describe("session citation persistence", () => {
  const citation: Citation = {
    url: "https://example.test/source",
    title: "Example source",
    quote: "héllo 😀",
    startIndex: 0,
    endIndex: 7,
  };

  function citedMessage(citations: Citation[]): Message {
    return {
      role: "assistant",
      parts: [{ type: "text", text: "answer", citations }],
    };
  }

  it("round-trips citations through session messages", async () => {
    const store = await createStore();
    const message = citedMessage([citation]);

    await store.recordMessage(message);

    const records = await readRecords(store.path);
    expect(records.at(-1)).toEqual({ type: "message", message });

    const loaded = await SessionStore.load(sessions, store.id, {
      cwd: workspace,
      workspaceRoot: workspace,
    });
    expect(loaded.messages).toEqual([message]);
    expect(loaded.warnings).toEqual([]);
  });

  it("keeps legacy text-only messages unchanged", async () => {
    const store = await createStore();
    const message: Message = {
      role: "assistant",
      parts: [{ type: "text", text: "legacy answer" }],
    };

    await store.recordMessage(message);

    const records = await readRecords(store.path);
    expect(records.at(-1)?.message).toEqual(message);
    expect(JSON.stringify(records.at(-1)?.message)).not.toContain("citations");
  });

  it("refuses malformed or oversize citations on write", async () => {
    const store = await createStore();
    const malformed = {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "bad",
          citations: [{ title: "\u001b[31mcontrol\u001b[0m" }],
        },
      ],
    } as unknown as Message;
    const inverted = {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "bad",
          citations: [{ startIndex: 4, endIndex: 2 }],
        },
      ],
    } as unknown as Message;
    const oversize = {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "bad",
          citations: Array.from(
            { length: MAX_CITATIONS_PER_MESSAGE + 1 },
            () => ({ title: "too many" }),
          ),
        },
      ],
    } as unknown as Message;

    for (const message of [malformed, inverted, oversize]) {
      await expect(store.recordMessage(message)).rejects.toThrow();
    }

    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual(["session_start"]);
  });

  it("skips malformed or oversize persisted messages with a warning", async () => {
    const valid = citedMessage([citation]);
    await writeSession("citations.jsonl", [
      sessionStart("citations-id"),
      { type: "message", message: textMessage("user", "hi") },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "malformed",
              citations: [
                { url: "https://example.test", startIndex: 3, endIndex: 1 },
              ],
            },
          ],
        },
      },
      {
        type: "message",
        message: citedMessage(
          Array.from({ length: MAX_CITATIONS_PER_MESSAGE + 1 }, () => ({
            title: "too many",
          })),
        ),
      },
      { type: "message", message: valid },
    ]);

    const loaded = await SessionStore.load(sessions, "citations-id", {
      cwd: workspace,
      workspaceRoot: workspace,
    });

    expect(loaded.messages).toEqual([textMessage("user", "hi"), valid]);
    expect(loaded.warnings).toEqual([
      "Skipped malformed message at line 3.",
      "Skipped malformed message at line 4.",
    ]);
  });
});

describe("session format versions and provider identity", () => {
  it("writes formatVersion 2 and provider identity and round-trips them", async () => {
    const startIdentity = providerIdentity({ model: "test-model" });
    const runIdentity = providerIdentity({
      model: "run-model",
      streaming: true,
    });
    const store = await createStore({ provider: startIdentity });
    await store.recordRunStart({
      runId: "run_1",
      startedAt: "2026-12-15T00:00:00.000Z",
      model: "run-model",
      profile: "cheap",
      permissionMode: "ask",
      provider: runIdentity,
    });
    await store.recordMessage(textMessage("user", "hello"));

    const records = await readRecords(store.path);
    expect(records[0]).toMatchObject({
      type: "session_start",
      formatVersion: SESSION_FORMAT_VERSION,
      provider: startIdentity,
    });
    expect(records[0]?.formatVersion).toBe(2);
    expect(records[1]).toMatchObject({
      type: "run_start",
      provider: runIdentity,
    });

    const scanned = await readSessionFile(store.path);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      throw new Error("expected readable session");
    }
    expect(scanned.session.formatVersion).toBe(2);
    expect(scanned.session.unsupportedFormatVersion).toBe(false);
    expect(scanned.session.header.formatVersion).toBe(2);
    expect(scanned.session.header.provider).toEqual(startIdentity);
    expect(scanned.session.provider).toEqual(runIdentity);
    expect(scanned.session.warnings).toEqual([]);

    const [summary] = await listRecentSessions(sessions, 10);
    expect(summary).toMatchObject({
      id: store.id,
      formatVersion: 2,
      model: "run-model",
      profile: "cheap",
      provider: runIdentity,
    });
    expect(summary?.warnings).toBeUndefined();

    const loaded = await SessionStore.load(sessions, store.id, {
      model: "run-model",
      profile: "cheap",
      workspaceRoot: workspace,
      provider: runIdentity,
    });
    expect(loaded.messages).toEqual([textMessage("user", "hello")]);
    expect(loaded.warnings).toEqual([]);
  });

  it("fails closed on invalid provider identities when creating sessions or recording runs", async () => {
    const invalid = {
      connection: "",
      adapter: "openai-compatible",
      model: "test-model",
      capabilityFingerprint: `cf1-${"a".repeat(64)}`,
    } as ProviderIdentity;

    await expect(
      SessionStore.create(sessions, {
        model: "test-model",
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: workspace,
        cwd: workspace,
        provider: invalid,
      }),
    ).rejects.toBeInstanceOf(SessionError);
    expect(await listRecentSessions(sessions, 10)).toEqual([]);

    const store = await createStore();
    const before = await readFile(store.path, "utf8");
    await expect(
      store.recordRunStart({
        runId: "run_1",
        startedAt: "2026-12-15T00:00:00.000Z",
        model: "test-model",
        profile: "main",
        permissionMode: "ask",
        provider: {
          ...invalid,
          connection: "main",
          capabilityFingerprint: "not-a-fingerprint",
        },
      }),
    ).rejects.toBeInstanceOf(SessionError);
    expect(await readFile(store.path, "utf8")).toBe(before);
  });

  it("reads a missing formatVersion as version 1 and validates legacy fields only", async () => {
    const legacyPath = await writeSession("legacy-v1.jsonl", [
      {
        type: "session_start",
        id: "legacy-v1-id",
        createdAt: "2026-12-14T00:00:00.000Z",
        model: "test-model",
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: workspace,
        cwd: workspace,
      },
      { type: "message", message: textMessage("user", "legacy prompt") },
      {
        type: "usage",
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      },
      { type: "session_end", endedAt: "2026-12-14T00:00:01.000Z" },
    ]);

    const scanned = await readSessionFile(legacyPath);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      throw new Error("expected legacy session to scan");
    }
    expect(scanned.session.formatVersion).toBe(1);
    expect(scanned.session.unsupportedFormatVersion).toBe(false);
    expect(scanned.session.header.formatVersion).toBe(1);
    expect(scanned.session.provider).toBeUndefined();
    expect(scanned.session.warnings).toEqual([]);

    const [summary] = await listRecentSessions(sessions, 10);
    expect(summary).toMatchObject({
      id: "legacy-v1-id",
      formatVersion: 1,
      model: "test-model",
      profile: "main",
    });
    expect(summary?.provider).toBeUndefined();
    expect(summary?.warnings).toBeUndefined();

    const loaded = await SessionStore.load(sessions, legacyPath, {
      model: "test-model",
      profile: "main",
      workspaceRoot: workspace,
      provider: providerIdentity({ connection: "other-connection" }),
    });
    expect(loaded.messages).toEqual([textMessage("user", "legacy prompt")]);
    expect(loaded.usage).toEqual({
      inputTokens: 2,
      outputTokens: 1,
      totalTokens: 3,
    });
    expect(loaded.warnings).toEqual([]);
  });

  it.each([
    { label: "a string", value: "2" },
    { label: "a fraction", value: 2.5 },
    { label: "zero", value: 0 },
    { label: "a negative number", value: -1 },
    { label: "null", value: null },
    { label: "a boolean", value: true },
  ])(
    "treats session_start with $label formatVersion as invalid_start",
    async ({ value }) => {
      const filePath = await writeSession("invalid-version.jsonl", [
        sessionStart("invalid-version-id", { formatVersion: value }),
        { type: "message", message: textMessage("user", "ignored") },
      ]);

      expect(await readSessionFile(filePath)).toEqual({
        ok: false,
        reason: "invalid_start",
      });
      expect(await listRecentSessions(sessions, 10)).toEqual([]);
      const error = await loadFailure(filePath);
      expect(error.message).toMatch(/invalid session_start/i);
    },
  );

  it("warns on future format versions in listing and rejects resume even with force", async () => {
    const provider = providerIdentity({ connection: "future-connection" });
    const filePath = await writeSession("future-v3.jsonl", [
      sessionStart("future-v3-id", {
        formatVersion: 3,
        createdAt: "2026-12-16T00:00:00.000Z",
        provider,
      }),
      { type: "message", message: textMessage("user", "must not be read") },
      { type: "future_record", payload: true },
      {
        type: "usage",
        usage: { inputTokens: 9, outputTokens: 9, totalTokens: 18 },
      },
    ]);

    const scanned = await readSessionFile(filePath);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      throw new Error("expected future header to scan");
    }
    expect(scanned.session.formatVersion).toBe(3);
    expect(scanned.session.unsupportedFormatVersion).toBe(true);
    expect(scanned.session.header.formatVersion).toBe(3);
    expect(scanned.session.provider).toEqual(provider);
    expect(scanned.session.messages).toEqual([]);
    expect(scanned.session.messageCount).toBe(0);
    expect(scanned.session.runCount).toBe(0);
    expect(scanned.session.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(scanned.session.warnings).toEqual([
      "Unsupported session format version 3 (maximum supported: 2); only the session header was read.",
    ]);

    const [summary] = await listRecentSessions(sessions, 10);
    expect(summary).toMatchObject({
      id: "future-v3-id",
      formatVersion: 3,
      model: "test-model",
      profile: "main",
      messageCount: 0,
      runCount: 0,
      provider,
    });
    expect(summary?.warnings).toEqual(scanned.session.warnings);

    for (const options of [undefined, { force: true }]) {
      const error = await loadFailure("future-v3-id", options);
      expect(error).toBeInstanceOf(SessionError);
      expect(error.message).toMatch(/unsupported session format version 3/i);
      expect(error.message).toContain("maximum supported: 2");
    }
    const pathError = await loadFailure(filePath, { force: true });
    expect(pathError).toBeInstanceOf(SessionError);
    expect(pathError.message).toMatch(/unsupported session format version 3/i);
  });

  it.each([
    {
      label: "missing fingerprint",
      provider: {
        connection: "main",
        adapter: "openai-compatible",
        model: "test-model",
      },
    },
    {
      label: "blank connection",
      provider: {
        ...providerIdentity(),
        connection: "   ",
      },
    },
    {
      label: "wrong fingerprint",
      provider: {
        ...providerIdentity(),
        capabilityFingerprint: "cf1-short",
      },
    },
    {
      label: "control characters",
      provider: {
        ...providerIdentity(),
        model: "bad\nmodel",
      },
    },
    {
      label: "non-object",
      provider: "not-an-object",
    },
  ])(
    "treats a session_start provider with $label as invalid_start",
    async ({ provider }) => {
      const filePath = await writeSession("bad-start-provider.jsonl", [
        sessionStart("bad-start-provider-id", {
          formatVersion: 2,
          provider,
        }),
        { type: "message", message: textMessage("user", "ignored") },
      ]);

      expect(await readSessionFile(filePath)).toEqual({
        ok: false,
        reason: "invalid_start",
      });
      expect(await listRecentSessions(sessions, 10)).toEqual([]);
      expect((await loadFailure(filePath)).message).toMatch(
        /invalid session_start/i,
      );
    },
  );

  it("warns and ignores a malformed run_start provider identity", async () => {
    const startProvider = providerIdentity({ connection: "main" });
    const filePath = await writeSession("bad-run-provider.jsonl", [
      sessionStart("bad-run-provider-id", {
        formatVersion: 2,
        provider: startProvider,
      }),
      {
        type: "run_start",
        runId: "run_1",
        startedAt: "2026-12-15T00:00:00.000Z",
        model: "test-model",
        profile: "main",
        provider: {
          connection: "main",
          adapter: "openai-compatible",
          model: "test-model",
          capabilityFingerprint: "cf1-invalid",
        },
      },
      { type: "message", message: textMessage("user", "hello") },
    ]);

    const scanned = await readSessionFile(filePath);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      throw new Error("expected session to scan");
    }
    expect(scanned.session.provider).toEqual(startProvider);
    expect(scanned.session.warnings).toEqual([
      "Skipped malformed provider identity in run_start record at line 2.",
    ]);

    const loaded = await SessionStore.load(sessions, filePath);
    expect(loaded.messages).toEqual([textMessage("user", "hello")]);
    expect(loaded.warnings).toEqual(scanned.session.warnings);
  });

  it("rejects provider identity mismatches unless forced", async () => {
    const stored = providerIdentity({
      connection: "old-connection",
      adapter: "old-adapter",
      model: "stored-model",
    });
    const expected = providerIdentity({
      connection: "new-connection",
      adapter: "new-adapter",
      model: "expected-model",
      streaming: true,
    });
    const store = await createStore({
      model: "stored-model",
      provider: stored,
    });

    const error = await loadFailure(store.id, {
      model: "expected-model",
      profile: "main",
      workspaceRoot: workspace,
      provider: expected,
    });
    expect(error).toBeInstanceOf(SessionMismatchError);
    expect(error.message).toContain(
      "provider connection old-connection does not match new-connection",
    );
    expect(error.message).toContain(
      "provider adapter old-adapter does not match new-adapter",
    );
    expect(error.message).toContain(
      "provider model stored-model does not match expected-model",
    );
    expect(error.message).toContain(
      `provider capability fingerprint ${stored.capabilityFingerprint} does not match ${expected.capabilityFingerprint}`,
    );
    // The legacy model check is suppressed when it would duplicate the
    // provider model mismatch.
    expect(error.message.match(/does not match/g)).toHaveLength(4);

    const forced = await SessionStore.load(sessions, store.id, {
      model: "expected-model",
      profile: "main",
      workspaceRoot: workspace,
      provider: expected,
      force: true,
    });
    expect(forced.warnings.join("\n")).toMatch(/despite mismatch/i);
    expect(forced.warnings.join("\n")).toMatch(
      /provider capability fingerprint/,
    );
  });

  it("warns once per distinct unknown record type", async () => {
    const filePath = await writeSession("unknown-records.jsonl", [
      sessionStart("unknown-records-id"),
      { type: "future_record", payload: 1 },
      { type: "message", message: textMessage("user", "hello") },
      { type: "future_record", payload: 2 },
      { type: "another_future", payload: 3 },
      { type: "another_future", payload: 4 },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([textMessage("user", "hello")]);
    expect(loaded.warnings).toEqual([
      'Skipped unknown session record type "future_record" at line 2.',
      'Skipped unknown session record type "another_future" at line 5.',
    ]);
  });

  it("skips unknown parts and skips whole messages with malformed known parts", async () => {
    const filePath = await writeSession("parts-policy.jsonl", [
      sessionStart("parts-policy-id"),
      {
        type: "message",
        message: {
          role: "user",
          parts: [
            { type: "text", text: "hello" },
            { type: "future_part", text: "skipped" },
            { type: "text", text: "world" },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [
            { type: "text", text: "kept?" },
            { type: "tool_call", id: 42, name: "read_file", arguments: "{}" },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          parts: [{ type: "text", text: "bad metadata" }],
          providerMetadata: [{ adapter: 1, model: "test-model", data: {} }],
        },
      },
      { type: "message", message: textMessage("assistant", "after") },
    ]);

    const loaded = await SessionStore.load(sessions, filePath);

    expect(loaded.messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: "hello" },
          { type: "text", text: "world" },
        ],
      },
      textMessage("assistant", "after"),
    ]);
    expect(loaded.warnings).toEqual([
      'Skipped unknown content part type "future_part" in message at line 2.',
      "Skipped malformed message at line 3.",
      "Skipped malformed message at line 4.",
    ]);
  });
});
