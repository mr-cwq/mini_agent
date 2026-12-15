import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  ApprovalRuleStore,
  CheckpointManager,
  createPermissionPolicy,
  type MiniAgentConfig,
  type ModelProfile,
  SessionStore,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Runtime, runWithRuntime } from "./runtime.js";

let workspace: string;

async function readRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-runtime-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("runWithRuntime", () => {
  it("runs the shared agent wiring against a runtime", async () => {
    const config: MiniAgentConfig = {
      models: {},
      roles: {},
      maxSteps: 5,
      permissions: "ask",
    };
    const profile: ModelProfile = {
      provider: "openai-compatible",
      baseURL: "https://example.com/v1",
      model: "test-model",
      apiKeyEnv: "TEST_KEY",
    };
    const events: AgentEvent[] = [];

    const runtime: Runtime = {
      cwd: workspace,
      config,
      profileName: "main",
      profile,
      provider: new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_1",
              name: "write_file",
              arguments: { path: "wired.txt", content: "ok" },
            },
          ],
        },
        { text: "done" },
      ]),
      permissions: createPermissionPolicy("ask"),
      system: "test",
      approvalRules: await ApprovalRuleStore.load(
        path.join(workspace, ".mini-agent", "permissions.json"),
      ),
      checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
      warnings: [],
    };

    const result = await runWithRuntime(runtime, "write", {
      signal: new AbortController().signal,
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "wired.txt"), "utf8"),
    ).resolves.toBe("ok");
    expect(
      events.some(
        (event) => event.type === "text_delta" && event.text === "done",
      ),
    ).toBe(true);
  });

  it("continues a session and records one run pair per run", async () => {
    const config: MiniAgentConfig = {
      models: {},
      roles: {},
      maxSteps: 5,
      permissions: "ask",
    };
    const profile: ModelProfile = {
      provider: "openai-compatible",
      baseURL: "https://example.com/v1",
      model: "test-model",
      apiKeyEnv: "TEST_KEY",
    };
    const store = await SessionStore.create(
      path.join(workspace, ".mini-agent", "sessions"),
      {
        model: profile.model,
        profile: "main",
        permissionMode: config.permissions,
        workspaceRoot: workspace,
        cwd: workspace,
      },
    );
    const provider = new FakeProvider([
      { text: "first answer" },
      { text: "second answer" },
    ]);

    const runtime: Runtime = {
      cwd: workspace,
      config,
      profileName: "main",
      profile,
      provider,
      permissions: createPermissionPolicy("ask"),
      system: "test",
      approvalRules: await ApprovalRuleStore.load(
        path.join(workspace, ".mini-agent", "permissions.json"),
      ),
      checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
      recorder: store,
      warnings: [],
    };

    const writes: Promise<void>[] = [];
    const onMessage = (message: Parameters<typeof store.recordMessage>[0]) => {
      writes.push(store.recordMessage(message));
    };

    const first = await runWithRuntime(runtime, "first prompt", {
      signal: new AbortController().signal,
      onMessage,
    });
    await Promise.all(writes);

    await runWithRuntime(runtime, "second prompt", {
      signal: new AbortController().signal,
      initialMessages: first.messages,
      onMessage,
    });
    await Promise.all(writes);

    expect(provider.requests[1]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "first prompt" }] },
      { role: "assistant", parts: [{ type: "text", text: "first answer" }] },
      { role: "user", parts: [{ type: "text", text: "second prompt" }] },
    ]);

    const records = await readRecords(store.path);

    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "message",
      "run_end",
      "run_start",
      "message",
      "message",
      "run_end",
    ]);
    expect(
      records.filter((record) => record.type === "run_start"),
    ).toHaveLength(2);
    expect(records.filter((record) => record.type === "run_end")).toHaveLength(
      2,
    );
    expect(records[1]).toMatchObject({
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
    });
    expect(records[4]).toMatchObject({ reason: "completed" });
    expect(records.some((record) => record.type === "session_end")).toBe(false);
  });

  it("records an error run end when a run fails", async () => {
    const config: MiniAgentConfig = {
      models: {},
      roles: {},
      maxSteps: 5,
      permissions: "ask",
    };
    const profile: ModelProfile = {
      provider: "openai-compatible",
      baseURL: "https://example.com/v1",
      model: "test-model",
      apiKeyEnv: "TEST_KEY",
    };
    const store = await SessionStore.create(
      path.join(workspace, ".mini-agent", "sessions"),
      {
        model: profile.model,
        profile: "main",
        permissionMode: config.permissions,
        workspaceRoot: workspace,
        cwd: workspace,
      },
    );
    const runtime: Runtime = {
      cwd: workspace,
      config,
      profileName: "main",
      profile,
      provider: new FakeProvider([
        { error: { message: "boom", retryable: false } },
      ]),
      permissions: createPermissionPolicy("ask"),
      system: "test",
      approvalRules: await ApprovalRuleStore.load(
        path.join(workspace, ".mini-agent", "permissions.json"),
      ),
      checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
      recorder: store,
      warnings: [],
    };

    await expect(
      runWithRuntime(runtime, "fail", {
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("boom");

    const records = await readRecords(store.path);
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "error",
    });
    expect(String(records.at(-1)?.error)).toContain("boom");
  });
});
