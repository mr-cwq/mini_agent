import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { readFileTool, writeFileTool } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CheckpointOutcome } from "./checkpoint.js";
import { CheckpointError } from "./checkpoint.js";
import type { AgentEvent } from "./events.js";
import type { RunExecutionContext } from "./execution-context.js";
import { type AgentOptions, runAgent as runAgentCore } from "./loop.js";
import { createPermissionPolicy } from "./permissions.js";
import { SessionStore } from "./session.js";

type FlatAgentOptions = RunExecutionContext & Omit<AgentOptions, "execution">;

/** Lets each case keep one flat options literal. */
function runAgent(
  prompt: string,
  options: FlatAgentOptions,
): ReturnType<typeof runAgentCore> {
  const {
    tools,
    sessionId,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
    ...execution
  } = options;
  return runAgentCore(prompt, {
    execution,
    tools,
    sessionId,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
  });
}

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-checkpoint-run-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const completeOutcome: CheckpointOutcome = {
  checkpointId: "cp_test",
  complete: true,
  fileCount: 1,
  bytes: 3,
};

describe("runAgent checkpoints", () => {
  it("creates one checkpoint before the first state-changing call", async () => {
    let ensures = 0;
    const events: AgentEvent[] = [];
    const recorded: CheckpointOutcome[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "one.txt", content: "one" },
          },
          {
            id: "call_2",
            name: "write_file",
            arguments: { path: "two.txt", content: "two" },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("auto"),
      workspaceRoot: workspace,
      checkpoint: {
        async createCheckpoint() {
          ensures += 1;
          return completeOutcome;
        },
      },
      onEvent: (event) => events.push(event),
      onCheckpointCreated: (outcome) => recorded.push(outcome),
    });

    expect(result.reason).toBe("completed");
    expect(ensures).toBe(1);
    expect(recorded).toEqual([completeOutcome]);
    expect(
      events.filter((event) => event.type === "checkpoint_created"),
    ).toHaveLength(1);
    await expect(
      readFile(path.join(workspace, "one.txt"), "utf8"),
    ).resolves.toBe("one");
    await expect(
      readFile(path.join(workspace, "two.txt"), "utf8"),
    ).resolves.toBe("two");
  });

  it("does not checkpoint before a read-only tool", async () => {
    await writeFile(path.join(workspace, "seed.txt"), "seed");
    let ensures = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "read_file",
            arguments: { path: "seed.txt" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_2",
            name: "write_file",
            arguments: { path: "after-read.txt", content: "ok" },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("read then write", {
      provider,
      model: "test-model",
      tools: [readFileTool, writeFileTool],
      permissions: createPermissionPolicy("auto"),
      workspaceRoot: workspace,
      checkpoint: {
        async createCheckpoint() {
          ensures += 1;
          return completeOutcome;
        },
      },
    });

    expect(result.reason).toBe("completed");
    expect(ensures).toBe(1);
    await expect(
      readFile(path.join(workspace, "after-read.txt"), "utf8"),
    ).resolves.toBe("ok");
  });

  it("fails closed in auto mode when the checkpoint is incomplete", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "blocked.txt", content: "no" },
          },
        ],
      },
      { text: "done" },
    ]);

    await expect(
      runAgent("write", {
        provider,
        model: "test-model",
        tools: [writeFileTool],
        permissions: createPermissionPolicy("auto"),
        workspaceRoot: workspace,
        checkpoint: {
          async createCheckpoint() {
            return {
              complete: false,
              reason: "Checkpoint exceeded 1 files.",
              fileCount: 1,
              bytes: 1,
            };
          },
        },
      }),
    ).rejects.toThrow(CheckpointError);

    await expect(
      stat(path.join(workspace, "blocked.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("continues in ask mode with an incomplete checkpoint", async () => {
    const events: AgentEvent[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "allowed.txt", content: "ok" },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
      checkpoint: {
        async createCheckpoint() {
          return {
            complete: false,
            reason: "Checkpoint exceeded 1 files.",
            fileCount: 1,
            bytes: 1,
          };
        },
      },
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "allowed.txt"), "utf8"),
    ).resolves.toBe("ok");
    expect(
      events.find((event) => event.type === "checkpoint_created"),
    ).toMatchObject({ outcome: { complete: false } });
  });

  it("records the checkpoint in the session", async () => {
    const recorder = await SessionStore.create(
      path.join(workspace, ".mini-agent", "sessions"),
      {
        model: "test-model",
        profile: "main",
        permissionMode: "auto",
        workspaceRoot: workspace,
        cwd: workspace,
      },
    );
    const writes: Promise<void>[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "recorded.txt", content: "ok" },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("auto"),
      workspaceRoot: workspace,
      checkpoint: {
        async createCheckpoint() {
          return completeOutcome;
        },
      },
      onCheckpointCreated: (outcome) => {
        writes.push(recorder.recordCheckpoint(outcome));
      },
    });

    await Promise.all(writes);

    const records = (await readFile(recorder.path, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(
        (line) => JSON.parse(line) as { type: string; checkpointId?: string },
      );

    expect(
      records.find((record) => record.type === "checkpoint"),
    ).toMatchObject({
      checkpointId: "cp_test",
      fileCount: 1,
      bytes: 3,
    });
  });
});
