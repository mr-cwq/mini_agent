import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  type ApprovalRequest,
  type ApprovalResolution,
  ApprovalRuleStore,
  type Approver,
  createPermissionPolicy,
  type LLMProvider,
  type Message,
  type ProviderEvent,
  type ProviderRequest,
  type RunExecutionContext,
  reconstructGraph,
  runAgent,
  scanDelegationRecords,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskPlanTool } from "./task-plan.js";

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

let workspace: string;

async function initGitRepo(
  root: string,
  extraFiles: Array<{ path: string; content: string }> = [],
): Promise<void> {
  execFileSync("git", ["init", "-q", root], { windowsHide: true });
  execFileSync(
    "git",
    ["-C", root, "config", "user.email", "test@example.com"],
    {
      windowsHide: true,
    },
  );
  execFileSync("git", ["-C", root, "config", "user.name", "Test User"], {
    windowsHide: true,
  });
  const files = [
    { path: "src/a.ts", content: "export const a = 1;\n" },
    { path: ".gitignore", content: "ignored.txt\n" },
    ...extraFiles,
  ];
  for (const file of files) {
    const target = path.join(root, ...file.path.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content, "utf8");
  }
  execFileSync("git", ["-C", root, "add", "-A"], { windowsHide: true });
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"], {
    windowsHide: true,
  });
}

class RoutedProvider implements LLMProvider {
  readonly name = "routed";

  constructor(
    readonly parent: FakeProvider,
    readonly subagent: LLMProvider,
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const target = request.tools.some((tool) => tool.name === "task_plan")
      ? this.parent
      : this.subagent;
    return target.stream(request);
  }
}

/** Holds the first subagent turn until it is aborted or released. */
class GatedSubagent implements LLMProvider {
  readonly name = "gated-subagent";
  readonly started: Promise<void>;
  private resolveStarted!: () => void;

  constructor(private readonly inner: LLMProvider) {
    this.started = new Promise<void>((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.resolveStarted();
    await new Promise<void>((_resolve, reject) => {
      const signal = request.signal;
      const onAbort = (): void => {
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError"),
        );
      };
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    yield* this.inner.stream(request);
  }
}

function submitTurn(summary: string) {
  return {
    toolCalls: [
      {
        id: `call_submit_${summary}`,
        name: "submit_result",
        arguments: { summary, findings: [`${summary} finding`] },
      },
    ],
  };
}

const CHANGE = {
  id: "change",
  type: "implementer",
  prompt: "Change it.",
  dependsOn: [],
};

function planArguments(nodes: unknown[]) {
  return { protocolVersion: 1, nodes };
}

interface Harness {
  provider: RoutedProvider;
  records: unknown[];
}

function options(
  test: Harness,
  execution: Partial<RunExecutionContext> = {},
  extra: Partial<Parameters<typeof runAgent>[1]> = {},
): Parameters<typeof runAgent>[1] {
  return {
    execution: {
      provider: test.provider,
      model: "test-model",
      permissions: createPermissionPolicy("auto"),
      workspaceRoot: workspace,
      ...execution,
    },
    tools: [taskPlanTool],
    system: "parent system",
    sessionId: "session_1",
    onEvent: (_event: AgentEvent) => undefined,
    onMessage: (_message: Message) => undefined,
    onDelegationRecord: async (record) => {
      test.records.push(record);
    },
    ...extra,
  };
}

function toolResultFor(messages: Message[], toolCallId: string) {
  for (const message of messages) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "tool_result" && part.toolCallId === toolCallId) {
        return part;
      }
    }
  }
  return undefined;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-plan-iso-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe.skipIf(!gitAvailable)("task_plan isolated implementers", () => {
  it("runs an implementer in a worktree and preserves its dirty work", async () => {
    await initGitRepo(workspace);
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: {
              path: "src/b.ts",
              content: "export const b = 2;\n",
            },
          },
        ],
      },
      submitTurn("changed"),
    ]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const toolResult = toolResultFor(result.messages, "call_plan");
    expect(toolResult?.isError).toBe(false);
    const graph = JSON.parse(toolResult?.content ?? "{}") as {
      planId: string;
      status: string;
      nodes: Array<{
        id: string;
        status: string;
        transcriptPath: string | null;
        worktree?: {
          path: string;
          baselineFingerprint: string;
          status: string;
        };
      }>;
    };

    expect(graph.status).toBe("completed");
    expect(graph.nodes[0]?.status).toBe("completed");
    expect(graph.nodes[0]?.worktree).toMatchObject({
      path: `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`,
      status: "preserved",
    });
    expect(graph.nodes[0]?.transcriptPath).toBe(
      `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
    );

    // The parent workspace has the original file only; the worktree has the change.
    await expect(
      readFile(path.join(workspace, "src", "b.ts"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const canonicalWorkspace = await realpath(workspace);
    const worktreeRoot = path.join(
      canonicalWorkspace,
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    await expect(
      readFile(path.join(worktreeRoot, "src", "b.ts"), "utf8"),
    ).resolves.toBe("export const b = 2;\n");

    // The child system prompt resolves the worktree root, not the parent.
    expect(subagent.requests[0]?.system).toContain(worktreeRoot);

    // The node checkpoint is worktree-local; the parent checkpoint is untouched.
    expect(
      await exists(path.join(worktreeRoot, ".mini-agent", "checkpoints")),
    ).toBe(true);
    expect(
      await exists(path.join(workspace, ".mini-agent", "checkpoints")),
    ).toBe(false);

    // Evidence: archive, live pointer, records, refs, manifest.
    const archive = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      graph.planId,
      "node-change",
      "attempt-1",
      "transcript.jsonl",
    );
    await expect(readFile(archive, "utf8")).resolves.toContain(
      "subagent_start",
    );
    const records = test.records as Array<Record<string, unknown>>;
    expect(records[0]).toMatchObject({
      type: "plan_started",
      isolationMode: "worktree",
    });
    expect(records[0]?.baseline).toMatchObject({
      tree: expect.stringMatching(/^[0-9a-f]{40,64}$/),
      fingerprint: expect.stringMatching(/^bl1-[0-9a-f]{64}$/),
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_started" && record.nodeId === "change",
      ),
    ).toMatchObject({
      worktree: {
        path: `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`,
      },
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
      liveTranscriptPath: `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1/.mini-agent/subagents/session_1/${graph.planId}/change/attempt-1.jsonl`,
    });
    expect(
      await exists(
        path.join(
          workspace,
          ".mini-agent",
          "delegation",
          graph.planId,
          "baseline.json",
        ),
      ),
    ).toBe(true);
    expect(
      execFileSync(
        "git",
        [
          "-C",
          workspace,
          "show-ref",
          "--verify",
          "--quiet",
          `refs/mini-agent/delegation/${graph.planId}/baseline`,
        ],
        { windowsHide: true },
      ),
    ).toBeDefined();

    const content = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    const scan = scanDelegationRecords(content);
    expect(scan.warnings).toEqual([]);
    const reconstructed = reconstructGraph(scan.records, graph.planId, {
      warnings: scan.warnings,
    });
    expect(reconstructed).toMatchObject({ status: "completed" });
    const reconstructedResult = reconstructed.result;
    if (!("nodes" in reconstructedResult)) {
      throw new Error("expected a Graph result");
    }
    expect(reconstructedResult.nodes[0]).toMatchObject({
      id: "change",
      status: "completed",
      transcriptPath: `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
      worktree: {
        path: `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`,
        status: "preserved",
      },
    });

    const interruptedContent = `${records
      .slice(0, 2)
      .map((record) => JSON.stringify(record))
      .join("\n")}\n`;
    const interruptedScan = scanDelegationRecords(interruptedContent);
    const interrupted = reconstructGraph(
      interruptedScan.records,
      graph.planId,
      { warnings: interruptedScan.warnings },
    );
    expect(interrupted).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    const interruptedResult = interrupted.result;
    if (!("nodes" in interruptedResult)) {
      throw new Error("expected a Graph result");
    }
    expect(interruptedResult.nodes[0]).toMatchObject({
      id: "change",
      status: "interrupted",
      transcriptPath: null,
      worktree: {
        path: `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`,
        status: "preserved",
      },
    });
  }, 30_000);

  it("removes an unchanged completed implementer after archiving its transcript", async () => {
    await initGitRepo(workspace);
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([submitTurn("no changes")]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{
        status: string;
        transcriptPath: string | null;
        worktree?: { path: string; status: string };
      }>;
    };

    expect(graph.status).toBe("completed");
    expect(graph.nodes[0]?.worktree).toMatchObject({
      status: "removed",
      path: `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`,
    });
    const worktreeRoot = path.join(
      await realpath(workspace),
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    expect(await exists(worktreeRoot)).toBe(false);
    const archive = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      graph.planId,
      "node-change",
      "attempt-1",
      "transcript.jsonl",
    );
    await expect(readFile(archive, "utf8")).resolves.toContain(
      "subagent_start",
    );
    const records = test.records as Array<Record<string, unknown>>;
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      status: "completed",
      worktreePreserved: false,
      transcriptPath: `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
    });
    expect(
      await exists(
        path.join(
          workspace,
          ".mini-agent",
          "delegation",
          graph.planId,
          "baseline.json",
        ),
      ),
    ).toBe(true);
  }, 30_000);

  it("preserves a budget-exceeded implementer worktree with its transcript", async () => {
    await initGitRepo(workspace);
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([{ text: "partial work" }]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent(
      "delegate",
      options(test, {
        subagentBudget: { maxTokens: 1, timeoutMs: 600_000 },
      }),
    );
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{
        status: string;
        error: { code: string; details?: { dimension?: string } } | null;
        worktree?: { path: string; status: string };
      }>;
    };

    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      status: "budget_exceeded",
      error: {
        code: "node_budget_exceeded",
        details: { dimension: "tokens" },
      },
      worktree: { status: "preserved" },
    });
    const worktreeRoot = path.join(
      workspace,
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    expect(await exists(worktreeRoot)).toBe(true);
    const records = test.records as Array<Record<string, unknown>>;
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      status: "budget_exceeded",
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
    });
  }, 30_000);

  it("preserves a failed implementer worktree with its transcript", async () => {
    await initGitRepo(workspace);
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      { text: "no submission" },
      { text: "still no submission" },
    ]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{
        status: string;
        error: { code: string } | null;
        transcriptPath: string | null;
        worktree?: { path: string; status: string };
      }>;
    };

    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      status: "failed",
      error: { code: "missing_subagent_result" },
      worktree: { status: "preserved" },
    });
    expect(graph.nodes[0]?.transcriptPath).toBe(
      `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
    );
    const worktreeRoot = path.join(
      workspace,
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    expect(await exists(worktreeRoot)).toBe(true);
    const records = test.records as Array<Record<string, unknown>>;
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      status: "failed",
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`,
    });
  }, 30_000);

  it("records a provisioning failure before start and continues independent branches", async () => {
    await initGitRepo(workspace);
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "worktrees"),
      "blocked",
      "utf8",
    );
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([
              CHANGE,
              {
                id: "review",
                type: "reviewer",
                prompt: "Review it.",
                dependsOn: ["change"],
              },
              {
                id: "scan",
                type: "explore",
                prompt: "Scan it.",
                dependsOn: [],
              },
            ]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([submitTurn("scanned")]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{
        id: string;
        status: string;
        error: { code: string; details?: { reason?: string } } | null;
        worktree?: unknown;
      }>;
    };

    expect(graph.status).toBe("partial");
    expect(graph.nodes[0]).toMatchObject({
      id: "change",
      status: "failed",
      error: { code: "worktree_creation_failed" },
    });
    expect(graph.nodes[0]?.error?.details?.reason).toBeDefined();
    expect(graph.nodes[0]).not.toHaveProperty("worktree");
    expect(graph.nodes[1]).toMatchObject({
      id: "review",
      status: "blocked",
    });
    expect(graph.nodes[2]).toMatchObject({ id: "scan", status: "completed" });

    const records = test.records as Array<Record<string, unknown>>;
    expect(
      records.some(
        (record) =>
          record.type === "node_started" && record.nodeId === "change",
      ),
    ).toBe(false);
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      status: "failed",
      error: { code: "worktree_creation_failed" },
      startedAt: null,
    });
    await expect(
      readFile(path.join(workspace, ".mini-agent", "worktrees"), "utf8"),
    ).resolves.toBe("blocked");
  }, 30_000);

  it("rejects an unsupported baseline before any node or worktree exists", async () => {
    await initGitRepo(workspace, [
      { path: ".gitmodules", content: '[submodule "x"]\n' },
    ]);
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const toolResult = toolResultFor(result.messages, "call_plan");
    const envelope = JSON.parse(toolResult?.content ?? "{}") as {
      status: string;
      errors: Array<{
        code: string;
        details: { reason: string; nodeIds: string[] };
      }>;
    };

    expect(toolResult?.isError).toBe(true);
    expect(envelope.status).toBe("rejected");
    expect(envelope.errors[0]).toMatchObject({
      code: "isolation_unavailable",
      details: { reason: "baseline_unsupported", nodeIds: ["change"] },
    });
    expect(subagent.requests).toHaveLength(0);
    const records = test.records as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      type: "plan_rejected",
      stage: "preflight",
    });
    expect(await exists(path.join(workspace, ".mini-agent", "worktrees"))).toBe(
      false,
    );
  }, 30_000);

  it("rejects an incomplete baseline before any node or worktree exists", async () => {
    await initGitRepo(workspace, [{ path: ".env", content: "TOKEN=old\n" }]);
    await writeFile(path.join(workspace, ".env"), "TOKEN=new\n", "utf8");
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const envelope = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      status: string;
      errors: Array<{ code: string; details: { reason: string } }>;
    };

    expect(envelope.status).toBe("rejected");
    expect(envelope.errors[0]).toMatchObject({
      code: "isolation_unavailable",
      details: { reason: "baseline_incomplete" },
    });
    expect(subagent.requests).toHaveLength(0);
    expect(await exists(path.join(workspace, ".mini-agent", "worktrees"))).toBe(
      false,
    );
  }, 30_000);

  it("confines file tools, repo map, shell cwd, and path escapes to the worktree", async () => {
    await initGitRepo(workspace);
    await writeFile(
      path.join(workspace, "ignored.txt"),
      "parent-only\n",
      "utf8",
    );
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_shell",
            name: "shell",
            arguments: {
              command:
                "pwd; if [ -e ignored.txt ]; then echo LEAK; else echo NO_IGNORED; fi; test -f src/a.ts && echo HAS_A",
            },
          },
          {
            id: "call_escape_cwd",
            name: "shell",
            arguments: { command: "echo escaped", cwd: ".." },
          },
          {
            id: "call_map",
            name: "repo_map",
            arguments: {},
          },
          {
            id: "call_escape_write",
            name: "write_file",
            arguments: { path: "../escaped.txt", content: "no" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: {
              path: "src/written.ts",
              content: "export const written = true;\n",
            },
          },
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "confined", findings: [] },
          },
        ],
      },
    ]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent("delegate", options(test));
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{ status: string; worktree?: { status: string } }>;
    };

    expect(graph.status).toBe("completed");
    expect(graph.nodes[0]).toMatchObject({
      status: "completed",
      worktree: { status: "preserved" },
    });
    const archivePath = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      graph.planId,
      "node-change",
      "attempt-1",
      "transcript.jsonl",
    );
    const archive = await readFile(archivePath, "utf8");
    const toolResults = new Map<string, string>();
    for (const line of archive.trim().split(/\r?\n/)) {
      const record = JSON.parse(line) as {
        type?: string;
        message?: {
          role?: string;
          parts?: Array<{
            type?: string;
            toolCallId?: string;
            content?: string;
          }>;
        };
      };
      if (record.type !== "message" || record.message?.role !== "tool") {
        continue;
      }
      for (const part of record.message.parts ?? []) {
        if (part.type === "tool_result" && part.toolCallId) {
          toolResults.set(part.toolCallId, part.content ?? "");
        }
      }
    }
    const shellOutput = toolResults.get("call_shell") ?? "";
    expect(shellOutput).toContain("NO_IGNORED");
    expect(shellOutput).toContain("HAS_A");
    expect(shellOutput).not.toContain("LEAK");
    expect(shellOutput).not.toContain("parent-only");
    expect(shellOutput).toContain(
      `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`,
    );
    expect(toolResults.get("call_escape_cwd")).toContain(
      "Path escapes the workspace",
    );
    expect(toolResults.get("call_escape_write")).toContain(
      "Path escapes the workspace",
    );

    const worktreeRoot = path.join(
      await realpath(workspace),
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    await expect(
      readFile(path.join(worktreeRoot, "src", "written.ts"), "utf8"),
    ).resolves.toBe("export const written = true;\n");
    expect(await exists(path.join(workspace, "src", "written.ts"))).toBe(false);
    expect(await exists(path.join(workspace, "escaped.txt"))).toBe(false);
    expect(
      await exists(path.join(worktreeRoot, ".mini-agent", "repo-map.json")),
    ).toBe(true);
    expect(
      await exists(path.join(workspace, ".mini-agent", "repo-map.json")),
    ).toBe(false);
  }, 30_000);

  it("requires explicit approval for each worktree state change and never uses parent rules", async () => {
    await initGitRepo(workspace);
    const rulesPath = path.join(workspace, ".mini-agent", "permissions.json");
    const rules = await ApprovalRuleStore.load(rulesPath);
    rules.addSessionRule({ match: "path", value: "src/b.ts" });
    await rules.addWorkspaceRule({ match: "path", value: "src/b.ts" });
    const beforeRules = await readFile(rulesPath, "utf8");
    const requests: ApprovalRequest[] = [];
    const resolutions: ApprovalResolution[] = [];
    let parentCheckpointCalls = 0;
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        return {
          scope: requests.length === 1 ? "workspace" : "session",
        };
      },
    };
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write_1",
            name: "write_file",
            arguments: { path: "src/b.ts", content: "export const b = 1;\n" },
          },
          {
            id: "call_write_2",
            name: "write_file",
            arguments: { path: "src/b.ts", content: "export const b = 2;\n" },
          },
        ],
      },
      submitTurn("approved"),
    ]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent(
      "delegate",
      options(
        test,
        {
          permissions: createPermissionPolicy("ask"),
          approvalRules: rules,
          approver,
          checkpoint: {
            async createCheckpoint() {
              parentCheckpointCalls += 1;
              return {
                checkpointId: "parent_cp",
                complete: true,
                fileCount: 0,
                bytes: 0,
              };
            },
          },
        },
        {
          onApprovalResolved: (resolution) => resolutions.push(resolution),
        },
      ),
    );
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{ status: string; worktree?: { status: string } }>;
    };

    expect(graph.status).toBe("completed");
    expect(graph.nodes[0]).toMatchObject({
      status: "completed",
      worktree: { status: "preserved" },
    });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toMatchObject({
        toolName: "write_file",
        preview: { kind: "file", path: "src/b.ts" },
        subagent: {
          type: "implementer",
          taskCallId: "call_plan",
          nodeId: "change",
          planId: graph.planId,
        },
      });
    }
    expect(resolutions).toHaveLength(2);
    for (const resolution of resolutions) {
      expect(resolution).toMatchObject({ outcome: "allowed", scope: "once" });
    }
    expect(parentCheckpointCalls).toBe(0);
    await expect(readFile(rulesPath, "utf8")).resolves.toBe(beforeRules);
    expect(
      await exists(path.join(workspace, ".mini-agent", "checkpoints")),
    ).toBe(false);

    const worktreeRoot = path.join(
      await realpath(workspace),
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    await expect(
      readFile(path.join(worktreeRoot, "src", "b.ts"), "utf8"),
    ).resolves.toBe("export const b = 2;\n");
    await expect(
      readFile(path.join(workspace, "src", "b.ts"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await exists(path.join(worktreeRoot, ".mini-agent", "permissions.json")),
    ).toBe(false);
  }, 30_000);

  it("memoizes one worktree-local node checkpoint across a reminder child Run", async () => {
    await initGitRepo(workspace);
    let parentCheckpointCalls = 0;
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_one",
            name: "write_file",
            arguments: { path: "one.txt", content: "one\n" },
          },
        ],
      },
      { text: "paused" },
      {
        toolCalls: [
          {
            id: "call_two",
            name: "write_file",
            arguments: { path: "two.txt", content: "two\n" },
          },
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "wrote two files", findings: [] },
          },
        ],
      },
    ]);
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const result = await runAgent(
      "delegate",
      options(test, {
        checkpoint: {
          async createCheckpoint() {
            parentCheckpointCalls += 1;
            return {
              checkpointId: "parent_cp",
              complete: true,
              fileCount: 0,
              bytes: 0,
            };
          },
        },
      }),
    );
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{ status: string; worktree?: { status: string } }>;
    };

    expect(graph.status).toBe("completed");
    expect(graph.nodes[0]).toMatchObject({
      status: "completed",
      worktree: { status: "preserved" },
    });
    expect(parentCheckpointCalls).toBe(0);
    expect(
      await exists(path.join(workspace, ".mini-agent", "checkpoints")),
    ).toBe(false);
    const worktreeRoot = path.join(
      await realpath(workspace),
      ".mini-agent",
      "worktrees",
      graph.planId,
      "node-change",
      "attempt-1",
    );
    const checkpoints = (
      await readdir(path.join(worktreeRoot, ".mini-agent", "checkpoints"))
    ).filter((entry) => entry.startsWith("cp_"));
    expect(checkpoints).toHaveLength(1);
    await expect(
      readFile(path.join(worktreeRoot, "one.txt"), "utf8"),
    ).resolves.toBe("one\n");
    await expect(
      readFile(path.join(worktreeRoot, "two.txt"), "utf8"),
    ).resolves.toBe("two\n");
    expect(await exists(path.join(workspace, "one.txt"))).toBe(false);
  }, 30_000);

  it("preserves a cancelled implementer worktree with its transcript", async () => {
    await initGitRepo(workspace);
    const controller = new AbortController();
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new GatedSubagent(new FakeProvider([submitTurn("late")]));
    const test: Harness = {
      provider: new RoutedProvider(parent, subagent),
      records: [],
    };

    const runPromise = runAgent(
      "delegate",
      options(test, {}, { signal: controller.signal }),
    );
    await subagent.started;
    controller.abort();
    const result = await runPromise;
    expect(result.reason).toBe("cancelled");

    const records = test.records as Array<Record<string, unknown>>;
    const planStarted = records.find(
      (record) => record.type === "plan_started",
    );
    const planId = planStarted?.planId as string;
    expect(planId).toMatch(/^plan_/);
    const finish = records.find(
      (record) => record.type === "node_finished" && record.nodeId === "change",
    );
    expect(finish).toMatchObject({
      status: "cancelled",
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${planId}/node-change/attempt-1/transcript.jsonl`,
    });
    expect(finish?.liveTranscriptPath).toMatch(
      new RegExp(
        `^\\.mini-agent/worktrees/${planId}/node-change/attempt-1/\\.mini-agent/subagents/session_1/${planId}/change/attempt-1\\.jsonl$`,
      ),
    );
    expect(records.some((record) => record.type === "cancel_requested")).toBe(
      true,
    );
    expect(
      records.find((record) => record.type === "graph_finished"),
    ).toMatchObject({
      status: "cancelled",
    });
    const worktreeRoot = path.join(
      workspace,
      ".mini-agent",
      "worktrees",
      planId,
      "node-change",
      "attempt-1",
    );
    expect(await exists(worktreeRoot)).toBe(true);
    const archivePath = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      planId,
      "node-change",
      "attempt-1",
      "transcript.jsonl",
    );
    await expect(readFile(archivePath, "utf8")).resolves.toContain(
      "subagent_start",
    );
  }, 30_000);
});
