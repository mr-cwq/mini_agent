import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { editFileTool } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalRequest, Approver } from "./approval.js";
import { ApprovalRuleStore } from "./approval-rules.js";
import type { RunExecutionContext } from "./execution-context.js";
import { type AgentOptions, runAgent as runAgentCore } from "./loop.js";
import { createPermissionPolicy } from "./permissions.js";
import type { RunCheckpoint } from "./tool.js";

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
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-edit-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

interface EditInput {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

async function runEdits(
  edits: EditInput[],
  options: {
    approver?: Approver;
    rules?: ApprovalRuleStore;
    mode?: "ask" | "auto";
    checkpoint?: RunCheckpoint;
  } = {},
): Promise<{
  content: string;
  isError: boolean;
}> {
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "call_1",
          name: "edit_file",
          arguments: { path: "file.txt", edits },
        },
      ],
    },
    { text: "done" },
  ]);

  const result = await runAgent("edit", {
    provider,
    model: "test-model",
    tools: [editFileTool],
    permissions: createPermissionPolicy(options.mode ?? "ask"),
    workspaceRoot: workspace,
    ...(options.approver ? { approver: options.approver } : {}),
    ...(options.rules ? { approvalRules: options.rules } : {}),
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
  });

  const part = result.messages.find((message) => message.role === "tool")
    ?.parts[0] as { content: string; isError: boolean } | undefined;

  return { content: part?.content ?? "", isError: part?.isError ?? false };
}

describe("edit_file", () => {
  it("applies multiple exact edits and shows a diff", async () => {
    await writeFile(path.join(workspace, "file.txt"), "alpha\nbeta\n", "utf8");
    const requests: ApprovalRequest[] = [];
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        return { scope: "once" };
      },
    };

    const result = await runEdits(
      [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "beta", newText: "BETA" },
      ],
      { approver },
    );

    expect(result.isError).toBe(false);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("ALPHA\nBETA\n");
    expect(result.content).toContain("-alpha");
    expect(result.content).toContain("+ALPHA");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.preview).toMatchObject({ kind: "file" });
    const preview = requests[0]?.preview as { diff?: string } | undefined;
    expect(preview?.diff ?? "").toContain("-alpha");
  });

  it("rejects an ambiguous edit without prompting or writing", async () => {
    await writeFile(path.join(workspace, "file.txt"), "x x", "utf8");
    let requests = 0;
    const approver: Approver = {
      async request() {
        requests += 1;
        return { scope: "once" };
      },
    };

    const result = await runEdits([{ oldText: "x", newText: "y" }], {
      approver,
    });

    expect(requests).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/ambiguous/i);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("x x");
  });

  it("replaces every occurrence when replaceAll is set", async () => {
    await writeFile(path.join(workspace, "file.txt"), "x x", "utf8");

    const result = await runEdits(
      [{ oldText: "x", newText: "y", replaceAll: true }],
      {
        approver: {
          async request() {
            return { scope: "once" };
          },
        },
      },
    );

    expect(result.isError).toBe(false);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("y y");
  });

  it("leaves the file untouched when any edit fails", async () => {
    await writeFile(path.join(workspace, "file.txt"), "a b", "utf8");
    let requests = 0;

    const result = await runEdits(
      [
        { oldText: "a", newText: "A" },
        { oldText: "missing", newText: "M" },
      ],
      {
        approver: {
          async request() {
            requests += 1;
            return { scope: "once" };
          },
        },
      },
    );

    expect(requests).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/not found/i);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("a b");
  });

  it("preserves CRLF line endings", async () => {
    await writeFile(path.join(workspace, "file.txt"), "one\r\ntwo\r\n", "utf8");

    await runEdits([{ oldText: "one\n", newText: "ONE\n" }], {
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
    });

    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("ONE\r\ntwo\r\n");
  });

  it("treats replacement text literally", async () => {
    await writeFile(path.join(workspace, "file.txt"), "foo", "utf8");

    const result = await runEdits([{ oldText: "foo", newText: "$&$&" }], {
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
    });

    expect(result.isError).toBe(false);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("$&$&");
  });

  it("detects overlapping matches as ambiguous", async () => {
    await writeFile(path.join(workspace, "file.txt"), "aaa", "utf8");
    let requests = 0;

    const result = await runEdits([{ oldText: "aa", newText: "X" }], {
      approver: {
        async request() {
          requests += 1;
          return { scope: "once" };
        },
      },
    });

    expect(requests).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/ambiguous/i);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("aaa");
  });

  it("uses a shared path rule for write and edit", async () => {
    await writeFile(path.join(workspace, "file.txt"), "old", "utf8");
    const rules = await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    );
    await rules.addWorkspaceRule({ match: "path", value: "file.txt" });

    let requests = 0;
    const result = await runEdits([{ oldText: "old", newText: "new" }], {
      rules,
      approver: {
        async request() {
          requests += 1;
          return { scope: "deny" };
        },
      },
    });

    expect(requests).toBe(0);
    expect(result.isError).toBe(false);
    await expect(
      readFile(path.join(workspace, "file.txt"), "utf8"),
    ).resolves.toBe("new");
  });

  it("refuses to overwrite a file that changed during approval", async () => {
    const target = path.join(workspace, "file.txt");
    await writeFile(target, "alpha\n", "utf8");

    const result = await runEdits([{ oldText: "alpha", newText: "beta" }], {
      approver: {
        async request(request) {
          const preview = request.preview as { diff?: string };
          expect(preview.diff ?? "").toContain("+beta");
          await writeFile(target, "newer\n", "utf8");
          return { scope: "once" };
        },
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/changed/i);
    await expect(readFile(target, "utf8")).resolves.toBe("newer\n");
  });

  it("applies the prepared edit exactly in auto mode after a checkpoint", async () => {
    const target = path.join(workspace, "file.txt");
    await writeFile(target, "alpha\nbeta\n", "utf8");
    let checkpoints = 0;

    const result = await runEdits(
      [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "beta", newText: "BETA" },
      ],
      {
        mode: "auto",
        checkpoint: {
          async createCheckpoint() {
            checkpoints += 1;
            return {
              checkpointId: "cp_test",
              complete: true,
              fileCount: 1,
              bytes: 1,
            };
          },
        },
      },
    );

    expect(result.isError).toBe(false);
    expect(checkpoints).toBe(1);
    await expect(readFile(target, "utf8")).resolves.toBe("ALPHA\nBETA\n");
  });
});
