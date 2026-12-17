import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { readFileTool, todoWriteTool, writeFileTool } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ApprovalRequest,
  type Approver,
  describeApprovalAttribution,
  describeApprovalPreview,
} from "./approval.js";
import { ApprovalRuleStore } from "./approval-rules.js";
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
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-approval-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function writeOnce(
  filePath: string,
  content: string,
): Promise<{ content: string; isError: boolean } | undefined> {
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "call_1",
          name: "write_file",
          arguments: { path: filePath, content },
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
  });

  return result.messages.find((message) => message.role === "tool")?.parts[0] as
    | { content: string; isError: boolean }
    | undefined;
}

describe("describeApprovalAttribution", () => {
  it("names the graph call and node when the approval came from a plan", () => {
    const request: ApprovalRequest = {
      toolName: "write_file",
      callId: "call_1",
      preview: { kind: "tool", summary: "write_file" },
      subagent: {
        type: "implementer",
        taskCallId: "call_plan",
        nodeId: "change",
      },
    };

    expect(describeApprovalAttribution(request)).toBe(
      "subagent implementer · call_plan · node change",
    );
    expect(
      describeApprovalAttribution({
        ...request,
        subagent: {
          type: "implementer",
          taskCallId: "call_plan",
          nodeId: "change",
          planId: "plan_abc",
        },
      }),
    ).toBe("subagent implementer · call_plan · node change · plan plan_abc");
    expect(
      describeApprovalAttribution({
        ...request,
        subagent: { type: "implementer", taskCallId: "call_task" },
      }),
    ).toBe("subagent implementer · call_task");
    expect(
      describeApprovalAttribution({ ...request, subagent: undefined }),
    ).toBeUndefined();
    expect(
      describeApprovalAttribution({
        ...request,
        subagent: {
          type: "implementer",
          taskCallId: "call_plan",
          nodeId: "change",
          planId: "plan_abc",
          applyId: "apply_xyz",
          applySequence: 2,
        },
      }),
    ).toBe(
      "subagent implementer · call_plan · node change · plan plan_abc · apply apply_xyz #2",
    );
  });

  it("renders the dedicated apply preview with counts, warnings, and baseline", () => {
    const request: ApprovalRequest = {
      toolName: "apply",
      callId: "apply_xyz",
      preview: {
        kind: "apply",
        planId: "plan_abc",
        nodeId: "change",
        applyId: "apply_xyz",
        applySequence: 1,
        patchRef:
          ".mini-agent/delegation/plan_abc/node-change/attempt-1/apply-1/change.patch",
        filesChanged: 2,
        insertions: 5,
        deletions: 1,
        warnings: [
          "binary file: logo.png",
          "mode change: script.sh (100644 -> 100755)",
        ],
        baselineFingerprint: `bl1-${"a".repeat(64)}`,
      },
      subagent: {
        type: "implementer",
        taskCallId: "call_plan",
        nodeId: "change",
        planId: "plan_abc",
        applyId: "apply_xyz",
        applySequence: 1,
      },
    };

    expect(describeApprovalPreview(request)).toBe(
      [
        "apply: plan plan_abc · node change · apply_xyz #1",
        "patch: .mini-agent/delegation/plan_abc/node-change/attempt-1/apply-1/change.patch",
        "files: 2 (+5 -1)",
        `baseline: bl1-${"a".repeat(64)}`,
        "warnings:",
        "- binary file: logo.png",
        "- mode change: script.sh (100644 -> 100755)",
      ].join("\n"),
    );
  });
});

describe("runAgent approval pipeline", () => {
  // Windows needs privileges to create symlinks; see the support matrix in
  // README.md.
  it.skipIf(process.platform === "win32")(
    "re-confines a prepared write after an approval-time path swap",
    async () => {
      const outside = await mkdtemp(
        path.join(tmpdir(), "mini-agent-approval-outside-"),
      );

      try {
        await mkdir(path.join(workspace, "sub"));
        const provider = new FakeProvider([
          {
            toolCalls: [
              {
                id: "call_1",
                name: "write_file",
                arguments: { path: "sub/escaped.txt", content: "escaped\n" },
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
              await rename(
                path.join(workspace, "sub"),
                path.join(workspace, "sub-old"),
              );
              await symlink(outside, path.join(workspace, "sub"), "dir");
              return { scope: "once" };
            },
          },
        });

        const toolPart = result.messages
          .find((message) => message.role === "tool")
          ?.parts.find((part) => part.type === "tool_result");
        expect(toolPart).toMatchObject({ isError: true });
        expect(
          toolPart?.type === "tool_result" ? toolPart.content : "",
        ).toContain("Path escapes the workspace");
        await expect(
          readFile(path.join(outside, "escaped.txt"), "utf8"),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("asks before writing and writes the file when allowed once", async () => {
    const requests: ApprovalRequest[] = [];
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        return { scope: "once" };
      },
    };
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "hello.txt", content: "hello\n" },
          },
        ],
      },
      { text: "done" },
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent("write hello", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "hello.txt"), "utf8"),
    ).resolves.toBe("hello\n");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolName).toBe("write_file");
    expect(requests[0]?.preview).toMatchObject({
      kind: "file",
      path: "hello.txt",
    });
    expect(events.some((event) => event.type === "approval_requested")).toBe(
      true,
    );
    expect(
      events.some(
        (event) =>
          event.type === "approval_resolved" &&
          event.resolution.outcome === "allowed" &&
          event.resolution.scope === "once",
      ),
    ).toBe(true);
  });

  it("denies the write without touching the workspace", async () => {
    const approver: Approver = {
      async request() {
        return { scope: "deny" };
      },
    };
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "blocked.txt", content: "nope" },
          },
        ],
      },
      { text: "understood" },
    ]);

    const result = await runAgent("write blocked", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver,
    });

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "blocked.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const toolMessage = result.messages.find(
      (message) => message.role === "tool",
    );
    expect(toolMessage?.parts[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect(
      (toolMessage?.parts[0] as { content: string } | undefined)?.content ?? "",
    ).toMatch(/denied/i);
  });

  it("blocks writes in plan mode without asking", async () => {
    let requests = 0;
    const approver: Approver = {
      async request() {
        requests += 1;
        return { scope: "once" };
      },
    };
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "plan.txt", content: "no" },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("plan"),
      workspaceRoot: workspace,
      approver,
    });

    expect(requests).toBe(0);
    const toolMessage = result.messages.find(
      (message) => message.role === "tool",
    );
    expect(
      (toolMessage?.parts[0] as { content: string } | undefined)?.content ?? "",
    ).toMatch(/plan mode/);
    await expect(
      readFile(path.join(workspace, "plan.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed in ask mode when no approver exists", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "headless.txt", content: "no" },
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
    });

    const toolMessage = result.messages.find(
      (message) => message.role === "tool",
    );
    expect(
      (toolMessage?.parts[0] as { content: string } | undefined)?.content ?? "",
    ).toMatch(/approval handler/i);
    await expect(
      readFile(path.join(workspace, "headless.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("remembers a session approval for the same path", async () => {
    let requests = 0;
    const approver: Approver = {
      async request() {
        requests += 1;
        return { scope: "session" };
      },
    };
    const rules = await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    );
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "same.txt", content: "one" },
          },
          {
            id: "call_2",
            name: "write_file",
            arguments: { path: "same.txt", content: "two" },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("write twice", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver,
      approvalRules: rules,
    });

    expect(result.reason).toBe("completed");
    expect(requests).toBe(1);
    await expect(
      readFile(path.join(workspace, "same.txt"), "utf8"),
    ).resolves.toBe("two");
    expect(
      rules.matches({
        toolName: "write_file",
        callId: "later",
        preview: { kind: "file", path: "same.txt" },
      }),
    ).toBe(true);
  });

  it("persists a workspace approval to disk", async () => {
    const rulesPath = path.join(workspace, ".mini-agent", "permissions.json");
    const rules = await ApprovalRuleStore.load(rulesPath);
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "persisted.txt", content: "ok" },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          return { scope: "workspace" };
        },
      },
      approvalRules: rules,
    });

    const saved = JSON.parse(await readFile(rulesPath, "utf8")) as {
      version: number;
      rules: Array<{ match: string; value: string }>;
    };
    expect(saved.version).toBe(1);
    expect(saved.rules).toEqual([{ match: "path", value: "persisted.txt" }]);

    const reloaded = await ApprovalRuleStore.load(rulesPath);
    expect(
      reloaded.matches({
        toolName: "write_file",
        callId: "later",
        preview: { kind: "file", path: "persisted.txt" },
      }),
    ).toBe(true);
  });

  it("ignores a corrupt rule file and asks again", async () => {
    const rulesPath = path.join(workspace, ".mini-agent", "permissions.json");
    await mkdir(path.dirname(rulesPath), { recursive: true });
    await writeFile(rulesPath, "{not json", "utf8");

    const rules = await ApprovalRuleStore.load(rulesPath);
    expect(rules.warnings).toHaveLength(1);

    let requests = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "after-corrupt.txt", content: "ok" },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          requests += 1;
          return { scope: "once" };
        },
      },
      approvalRules: rules,
    });

    expect(requests).toBe(1);
    await expect(
      readFile(path.join(workspace, "after-corrupt.txt"), "utf8"),
    ).resolves.toBe("ok");
  });

  it("refuses writes in auto mode when checkpoints are unavailable", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "auto.txt", content: "no" },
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
    });

    const toolMessage = result.messages.find(
      (message) => message.role === "tool",
    );
    expect(
      (toolMessage?.parts[0] as { content: string } | undefined)?.content ?? "",
    ).toMatch(/checkpoint/i);
    await expect(
      readFile(path.join(workspace, "auto.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not ask to approve read-only tools", async () => {
    await writeFile(path.join(workspace, "seed.txt"), "seed", "utf8");
    let requests = 0;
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
      { text: "done" },
    ]);

    const result = await runAgent("read", {
      provider,
      model: "test-model",
      tools: [readFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          requests += 1;
          return { scope: "once" };
        },
      },
    });

    expect(requests).toBe(0);
    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string } | undefined;
    expect(toolPart?.content).toContain("seed");
  });

  it("creates parent directories", async () => {
    const part = await writeOnce("src/nested/file.txt", "nested\n");
    expect(part?.isError).toBe(false);
    await expect(
      readFile(path.join(workspace, "src", "nested", "file.txt"), "utf8"),
    ).resolves.toBe("nested\n");
  });

  it("rejects binary content", async () => {
    const part = await writeOnce("binary.bin", "a\u0000b");
    expect(part?.isError).toBe(true);
    expect(part?.content).toMatch(/binary/i);
    await expect(
      readFile(path.join(workspace, "binary.bin")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects content above the size limit", async () => {
    const part = await writeOnce("huge.txt", "x".repeat(2 * 1024 * 1024 + 1));
    expect(part?.isError).toBe(true);
    expect(part?.content).toMatch(/limit/i);
  });

  it("rejects paths outside the workspace", async () => {
    const part = await writeOnce("../escape.txt", "no");
    expect(part?.isError).toBe(true);
    expect(part?.content).toMatch(/escapes the workspace/i);
  });

  it("reports approval resolutions for session recording", async () => {
    const scopes: string[] = [];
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
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
      onApprovalResolved: (resolution) => {
        scopes.push(
          resolution.outcome === "allowed"
            ? resolution.scope
            : resolution.outcome,
        );
      },
    });

    expect(scopes).toEqual(["once"]);
  });

  it("runs writes in auto mode when a checkpoint is available", async () => {
    let ensures = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "auto-ok.txt", content: "ok" },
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
          return {
            checkpointId: "cp_test",
            complete: true,
            fileCount: 0,
            bytes: 0,
          };
        },
      },
    });

    expect(result.reason).toBe("completed");
    expect(ensures).toBe(1);
    await expect(
      readFile(path.join(workspace, "auto-ok.txt"), "utf8"),
    ).resolves.toBe("ok");
  });

  it("does not prompt when the preview path escapes the workspace", async () => {
    let requests = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "../escape.txt", content: "no" },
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
          requests += 1;
          return { scope: "once" };
        },
      },
    });

    expect(requests).toBe(0);
    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string; isError: boolean } | undefined;
    expect(toolPart?.isError).toBe(true);
    expect(toolPart?.content).toMatch(/escapes the workspace/i);
  });

  it("ignores an unknown rule-file version and asks again", async () => {
    const rulesPath = path.join(workspace, ".mini-agent", "permissions.json");
    await mkdir(path.dirname(rulesPath), { recursive: true });
    await writeFile(
      rulesPath,
      JSON.stringify({ version: 2, rules: [] }),
      "utf8",
    );

    const rules = await ApprovalRuleStore.load(rulesPath);
    expect(rules.warnings).toHaveLength(1);

    let requests = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "v2.txt", content: "ok" },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          requests += 1;
          return { scope: "once" };
        },
      },
      approvalRules: rules,
    });

    expect(requests).toBe(1);
    await expect(
      readFile(path.join(workspace, "v2.txt"), "utf8"),
    ).resolves.toBe("ok");
  });

  it("deduplicates workspace rules", async () => {
    const rulesPath = path.join(workspace, ".mini-agent", "permissions.json");
    const rules = await ApprovalRuleStore.load(rulesPath);
    const rule = { match: "path" as const, value: "dup.txt" };

    await rules.addWorkspaceRule(rule);
    await rules.addWorkspaceRule(rule);

    const saved = JSON.parse(await readFile(rulesPath, "utf8")) as {
      rules: unknown[];
    };
    expect(saved.rules).toHaveLength(1);
  });

  it("degrades session scope to once when no rule store exists", async () => {
    let requests = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "no-store.txt", content: "one" },
          },
          {
            id: "call_2",
            name: "write_file",
            arguments: { path: "no-store.txt", content: "two" },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("write twice", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          requests += 1;
          return { scope: "session" };
        },
      },
    });

    expect(requests).toBe(2);
    await expect(
      readFile(path.join(workspace, "no-store.txt"), "utf8"),
    ).resolves.toBe("two");
  });

  it("records approvals and todos", async () => {
    const recorder = await SessionStore.create(
      path.join(workspace, ".mini-agent", "sessions"),
      {
        model: "test-model",
        profile: "main",
        permissionMode: "ask",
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
            arguments: { path: "record.txt", content: "ok" },
          },
          {
            id: "call_2",
            name: "todo_write",
            arguments: {
              todos: [{ content: "done", status: "completed" }],
            },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("record", {
      provider,
      model: "test-model",
      tools: [writeFileTool, todoWriteTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
      onMessage: (message) => {
        writes.push(recorder.recordMessage(message));
      },
      onUsage: (usage) => {
        writes.push(recorder.recordUsage(usage));
      },
      onApprovalResolved: (resolution) => {
        writes.push(recorder.recordApproval(resolution));
      },
      onTodoUpdated: (todos) => {
        writes.push(recorder.recordTodoUpdate(todos));
      },
    });

    await Promise.all(writes);

    const records = (await readFile(recorder.path, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(
        (line) =>
          JSON.parse(line) as {
            type: string;
            outcome?: string;
            scope?: string;
            todos?: unknown[];
          },
      );

    expect(records.find((record) => record.type === "approval")).toMatchObject({
      outcome: "allowed",
      scope: "once",
    });
    expect(records.find((record) => record.type === "todo")?.todos).toEqual([
      { content: "done", status: "completed" },
    ]);
  });

  it("writes exactly the prepared content when the preview is truncated", async () => {
    const content = `${"a".repeat(500)}\n`;
    const requests: ApprovalRequest[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "long.txt", content },
          },
        ],
      },
      { text: "done" },
    ]);

    await runAgent("write", {
      provider,
      model: "test-model",
      tools: [writeFileTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request(request) {
          requests.push(request);
          return { scope: "once" };
        },
      },
    });

    expect(requests).toHaveLength(1);
    const preview = requests[0]?.preview as { contentPreview?: string };
    expect(preview.contentPreview?.length).toBeLessThan(content.length);
    await expect(
      readFile(path.join(workspace, "long.txt"), "utf8"),
    ).resolves.toBe(content);
  });

  it("reports preparation failures before approval and checkpoint", async () => {
    let requests = 0;
    let checkpoints = 0;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "binary.bin", content: "a\u0000b" },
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
          requests += 1;
          return { scope: "once" };
        },
      },
      checkpoint: {
        async createCheckpoint() {
          checkpoints += 1;
          return {
            checkpointId: "cp_test",
            complete: true,
            fileCount: 0,
            bytes: 0,
          };
        },
      },
    });

    expect(requests).toBe(0);
    expect(checkpoints).toBe(0);
    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string; isError: boolean } | undefined;
    expect(toolPart?.isError).toBe(true);
    expect(toolPart?.content).toMatch(/binary/i);
    await expect(
      readFile(path.join(workspace, "binary.bin")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
