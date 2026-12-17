import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApprovalRuleStore,
  CheckpointManager,
  captureBaseline,
  createPermissionPolicy,
  emptyUsage,
  type GraphRecord,
  type IsolationMode,
  type LLMProvider,
  type MiniAgentConfig,
  type ModelProfile,
  type NodeEnvelope,
  type PermissionMode,
  type PlanStartedNode,
  type RecordedNodeStatus,
  reconstructGraph,
  SessionStore,
  type SubagentType,
  scanDelegationRecords,
  type Usage,
  WorktreeIsolation,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GraphCommandIO, graphResumeCommand } from "./graph-command.js";
import type { Runtime, RuntimeOptions } from "./runtime.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const OLD_START = "2026-12-15T10:00:00.000Z";
const OLD_FINISH = "2026-12-15T10:00:01.234Z";
const PROFILE: ModelProfile = {
  provider: "openai-compatible",
  baseURL: "https://example.com/v1",
  model: "test-model",
  apiKeyEnv: "TEST_KEY",
};
const SYNTHETIC_BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};

let workspace: string;
let sessionsDir: string;
let lockPath: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-resume-iso-"));
  sessionsDir = path.join(workspace, ".mini-agent", "sessions");
  lockPath = path.join(workspace, ".mini-agent", "run.lock");
  await mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(tick: number): string {
  return new Date(
    Date.parse("2026-12-15T00:00:00.000Z") + tick * 1_000,
  ).toISOString();
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
  }).trimEnd();
}

async function initGitRepo(): Promise<void> {
  execFileSync("git", ["init", "-q", workspace], { windowsHide: true });
  git(workspace, ["config", "user.email", "test@example.com"]);
  git(workspace, ["config", "user.name", "Test User"]);
  await mkdir(path.join(workspace, "src"), { recursive: true });
  await writeFile(
    path.join(workspace, "src", "a.ts"),
    "export const a = 1;\n",
    "utf8",
  );
  await writeFile(path.join(workspace, ".env"), "TOKEN=old\n", "utf8");
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-qm", "initial"]);
}

function gitRef(refName: string): string | undefined {
  try {
    return git(workspace, ["rev-parse", "--verify", "--quiet", refName]);
  } catch {
    return undefined;
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

function worktreePath(nodeId: string, attempt: number): string {
  return `.mini-agent/worktrees/${PLAN_ID}/node-${nodeId}/attempt-${attempt}`;
}

function worktreeFacts(
  nodeId: string,
  attempt: number,
  baseline: { tree: string; fingerprint: string },
) {
  return {
    path: worktreePath(nodeId, attempt),
    nodeBaselineTree: baseline.tree,
    baselineFingerprint: baseline.fingerprint,
  };
}

interface PlanOptions {
  permissionMode?: PermissionMode;
  isolationMode?: IsolationMode;
  baseline?: { tree: string; fingerprint: string };
}

interface FinishedOptions {
  usage?: Usage;
  startedAt?: string | null;
  finishedAt?: string;
  durationMs?: number;
  envelope?: NodeEnvelope;
  transcriptPath?: string;
  liveTranscriptPath?: string;
  worktreePreserved?: boolean;
}

class GraphRecords {
  readonly records: GraphRecord[] = [];
  private seq = 1;
  private attempt = 1;
  private tick = 1;

  private now(): string {
    return at(this.tick++);
  }

  private envelope() {
    const graphSeq = this.seq;
    this.seq += 1;
    return {
      recordVersion: 1 as const,
      planId: PLAN_ID,
      graphAttempt: this.attempt,
      graphSeq,
      at: this.now(),
    };
  }

  planStarted(nodes: PlanStartedNode[], options: PlanOptions = {}) {
    this.attempt = 1;
    this.records.push({
      ...this.envelope(),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: options.permissionMode ?? "ask",
      isolationMode: options.isolationMode ?? "worktree",
      ...(options.baseline !== undefined
        ? { baseline: { ...options.baseline } }
        : {}),
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes,
    });
    return this;
  }

  nodeStarted(
    nodeId: string,
    attempt: number,
    type: SubagentType,
    options: { worktree?: ReturnType<typeof worktreeFacts> } = {},
  ) {
    this.records.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt,
      subagentType: type,
      kind: type === "implementer" ? "implementer" : "read-only",
      resumed: attempt > 1,
      startedAt: OLD_START,
      ...(options.worktree !== undefined ? { worktree: options.worktree } : {}),
    });
    return this;
  }

  nodeFinished(
    nodeId: string,
    attempt: number,
    status: RecordedNodeStatus,
    options: FinishedOptions = {},
  ) {
    this.records.push({
      ...this.envelope(),
      type: "node_finished",
      nodeId,
      attempt,
      status,
      usage: options.usage ?? emptyUsage(),
      startedAt: options.startedAt ?? null,
      finishedAt: options.finishedAt ?? OLD_FINISH,
      durationMs: options.durationMs ?? 100,
      ...(options.envelope !== undefined ? { envelope: options.envelope } : {}),
      ...(options.transcriptPath !== undefined
        ? { transcriptPath: options.transcriptPath }
        : {}),
      ...(options.liveTranscriptPath !== undefined
        ? { liveTranscriptPath: options.liveTranscriptPath }
        : {}),
      ...(options.worktreePreserved !== undefined
        ? { worktreePreserved: options.worktreePreserved }
        : {}),
    });
    return this;
  }

  cancelRequested() {
    this.records.push({
      ...this.envelope(),
      type: "cancel_requested",
      source: "user",
    });
    return this;
  }
}

async function writeSession(
  sessionId: string,
  records: readonly unknown[],
): Promise<string> {
  const filePath = path.join(sessionsDir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "session_start",
      id: sessionId,
      createdAt: at(0),
      model: PROFILE.model,
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
    }),
    ...records.map((record) => JSON.stringify(record)),
  ];
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

interface RuntimeConfigOverrides {
  permissions?: PermissionMode;
  nonGitImplementers?: MiniAgentConfig["delegation"]["nonGitImplementers"];
}

async function makeRuntime(
  provider: LLMProvider,
  store: SessionStore,
  overrides: RuntimeConfigOverrides = {},
): Promise<Runtime> {
  const config: MiniAgentConfig = {
    models: {},
    roles: {},
    maxSteps: 5,
    permissions: overrides.permissions ?? "ask",
    compaction: { threshold: 0.8, keepMessages: 6 },
    subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
    delegation: {
      nonGitImplementers: overrides.nonGitImplementers ?? "reject",
      graphMaxTokens: 500_000,
      graphTimeoutMs: 1_800_000,
    },
  };
  return {
    cwd: workspace,
    config,
    profileName: "main",
    profile: PROFILE,
    provider,
    subagentProvider: provider,
    subagentModel: PROFILE.model,
    permissions: createPermissionPolicy(config.permissions),
    system: "test",
    approvalRules: await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    ),
    checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
    sessionDirectory: sessionsDir,
    sessionStore: store,
    warnings: [],
  };
}

function capture(): {
  io: GraphCommandIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      cwd: workspace,
      outputFormat: "json",
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

async function injectedResume(
  sessionId: string,
  provider: LLMProvider,
  options: {
    config?: RuntimeConfigOverrides;
    cancel?: boolean;
  } = {},
) {
  const store = (await SessionStore.load(sessionsDir, sessionId)).store;
  const runtime = await makeRuntime(provider, store, options.config ?? {});
  const output = capture();
  const loadCalls: RuntimeOptions[] = [];
  const result = await graphResumeCommand(PLAN_ID, {
    ...output.io,
    session: sessionId,
    ...(options.cancel ? { cancel: true } : {}),
    loadRuntime: async (runtimeOptions) => {
      loadCalls.push(runtimeOptions);
      return runtime;
    },
  });
  return { result, loadCalls, ...output };
}

function submitTurn(summary: string, usage?: Usage) {
  return {
    toolCalls: [
      {
        id: `call_submit_${summary}`,
        name: "submit_result",
        arguments: { summary, findings: [`${summary} finding`] },
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

function writeTurn(filePath: string, content: string, usage?: Usage) {
  return {
    toolCalls: [
      {
        id: `call_write_${filePath}`,
        name: "write_file",
        arguments: { path: filePath, content },
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

async function graphRecordsFromSession(
  filePath: string,
): Promise<GraphRecord[]> {
  const content = await readFile(filePath, "utf8");
  return scanDelegationRecords(content).records as GraphRecord[];
}

const BUILD: PlanStartedNode = {
  id: "build",
  type: "implementer",
  dependsOn: [],
  prompt: "Build.",
};
const SCAN: PlanStartedNode = {
  id: "scan",
  type: "explore",
  dependsOn: [],
  prompt: "Scan.",
};

describe("graph resume with worktree isolation", () => {
  it("refuses an invalid baseline before graph_resumed or any node start", async () => {
    await initGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    const filePath = await writeSession(
      "session-bad-baseline",
      new GraphRecords()
        .planStarted([BUILD], {
          isolationMode: "worktree",
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, baseline),
        }).records,
    );
    const before = await readFile(filePath, "utf8");
    await writeFile(path.join(workspace, ".env"), "TOKEN=new\n", "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume("session-bad-baseline", provider),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      planId: PLAN_ID,
      reason: "baseline_incomplete",
      message: expect.stringMatching(/baseline_incomplete/),
    });

    expect(provider.requests).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(before);
    expect(await exists(path.join(workspace, worktreePath("build", 2)))).toBe(
      false,
    );
    expect(await exists(lockPath)).toBe(false);
  }, 30_000);

  it("refuses an unborn repository with reason baseline_unborn", async () => {
    execFileSync("git", ["init", "-q", workspace], { windowsHide: true });
    const filePath = await writeSession(
      "session-unborn",
      new GraphRecords()
        .planStarted([BUILD], {
          isolationMode: "worktree",
          baseline: SYNTHETIC_BASELINE,
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, SYNTHETIC_BASELINE),
        }).records,
    );
    const before = await readFile(filePath, "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume("session-unborn", provider),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      reason: "baseline_unborn",
      message: expect.stringMatching(/baseline_unborn/),
    });

    expect(provider.requests).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(before);
    expect(await exists(path.join(workspace, ".mini-agent", "worktrees"))).toBe(
      false,
    );
  });

  it("refuses a non-git workspace with a specific reason", async () => {
    const filePath = await writeSession(
      "session-non-git",
      new GraphRecords()
        .planStarted([BUILD], {
          isolationMode: "worktree",
          baseline: SYNTHETIC_BASELINE,
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, SYNTHETIC_BASELINE),
        }).records,
    );
    const before = await readFile(filePath, "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume("session-non-git", provider),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      reason: "non_git_workspace",
      message: expect.stringMatching(/non_git_workspace/),
    });

    expect(provider.requests).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(before);
    expect(await exists(path.join(workspace, ".mini-agent", "worktrees"))).toBe(
      false,
    );
  });

  it("runs a fresh attempt worktree from a fresh node baseline and preserves the old worktree", async () => {
    await initGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    const sessionId = "session-fresh-attempt";
    const oldIsolation = new WorktreeIsolation({ workspaceRoot: workspace });
    const oldPrepared = await oldIsolation.prepare({
      planId: PLAN_ID,
      nodeId: "build",
      type: "implementer",
      prompt: "Build.",
      attempt: 1,
      sessionId,
      signal: new AbortController().signal,
    });
    const oldRoot = oldPrepared?.executionRoot;
    if (!oldRoot) {
      throw new Error("expected old worktree preparation");
    }
    await writeFile(
      path.join(oldRoot, "old-change.txt"),
      "old change\n",
      "utf8",
    );
    await writeFile(
      path.join(workspace, "fresh.txt"),
      "fresh baseline\n",
      "utf8",
    );
    const filePath = await writeSession(
      sessionId,
      new GraphRecords()
        .planStarted([SCAN, BUILD], {
          permissionMode: "auto",
          isolationMode: "worktree",
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        })
        .nodeStarted("scan", 1, "explore")
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_000,
          envelope: { status: "completed", summary: "scanned" },
          transcriptPath:
            ".mini-agent/subagents/session-fresh-attempt/placeholder.jsonl",
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, baseline),
        }).records,
    );
    const beforeContent = await readFile(filePath, "utf8");
    const beforeScan = scanDelegationRecords(beforeContent);
    const beforeReconstructed = reconstructGraph(beforeScan.records, PLAN_ID, {
      warnings: beforeScan.warnings,
    });
    expect(beforeReconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(
      beforeReconstructed.nodes?.find((node) => node.id === "build"),
    ).toMatchObject({
      status: "interrupted",
      attempt: 1,
      worktree: {
        path: worktreePath("build", 1),
        status: "preserved",
      },
    });
    const oldRef = gitRef(
      `refs/mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/baseline`,
    );
    expect(oldRef).toBe(baseline.tree);
    const provider = new FakeProvider([
      writeTurn("resumed.txt", "resumed\n", {
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
      }),
      submitTurn("resumed build", {
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      }),
    ]);

    const run = await injectedResume(sessionId, provider, {
      config: { permissions: "auto" },
    });

    expect(run.result.status).toBe("completed");
    expect(run.result.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
    const build = run.result.nodes.find((node) => node.id === "build");
    expect(build).toMatchObject({
      status: "completed",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`,
      worktree: {
        path: worktreePath("build", 2),
        status: "preserved",
      },
    });
    expect(run.result.warnings).toBeUndefined();

    // Old attempt stays untouched in place; its changes are never reused.
    await expect(
      readFile(path.join(oldRoot, "old-change.txt"), "utf8"),
    ).resolves.toBe("old change\n");
    expect(await exists(path.join(oldRoot, "fresh.txt"))).toBe(false);
    expect(await exists(path.join(oldRoot, "resumed.txt"))).toBe(false);

    // Fresh attempt runs in a new worktree from a fresh node baseline.
    const canonicalWorkspace = await realpath(workspace);
    const newRoot = path.join(
      canonicalWorkspace,
      ...worktreePath("build", 2).split("/"),
    );
    await expect(
      readFile(path.join(newRoot, "fresh.txt"), "utf8"),
    ).resolves.toMatch(/^fresh baseline\r?\n$/);
    await expect(
      readFile(path.join(newRoot, "resumed.txt"), "utf8"),
    ).resolves.toBe("resumed\n");
    expect(await exists(path.join(newRoot, "old-change.txt"))).toBe(false);
    expect(await exists(path.join(workspace, "resumed.txt"))).toBe(false);

    const newRef = gitRef(
      `refs/mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/baseline`,
    );
    expect(newRef).toBeDefined();
    expect(newRef).not.toBe(baseline.tree);
    expect(
      gitRef(
        `refs/mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/baseline`,
      ),
    ).toBe(oldRef);
    expect(
      gitRef(`refs/mini-agent/delegation/${PLAN_ID}/baseline`),
    ).toBeUndefined();
    expect(
      await exists(
        path.join(
          workspace,
          ".mini-agent",
          "delegation",
          PLAN_ID,
          "baseline.json",
        ),
      ),
    ).toBe(false);

    const records = await graphRecordsFromSession(filePath);
    expect(
      records.filter((record) => record.type === "plan_started"),
    ).toHaveLength(1);
    expect(
      records.find((record) => record.type === "graph_resumed"),
    ).toMatchObject({
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "build" &&
          record.attempt === 2,
      ),
    ).toMatchObject({
      graphAttempt: 2,
      resumed: true,
      worktree: { path: worktreePath("build", 2) },
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" &&
          record.nodeId === "build" &&
          record.attempt === 2,
      ),
    ).toMatchObject({
      status: "completed",
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`,
    });
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "completed",
    });

    const content = await readFile(filePath, "utf8");
    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });
    expect(scan.warnings).toEqual([]);
    expect(reconstructed).toMatchObject({
      status: "completed",
      graphAttempt: 2,
    });
    const reconstructedBuild = reconstructed.nodes?.find(
      (node) => node.id === "build",
    );
    expect(reconstructedBuild).toMatchObject({
      status: "completed",
      attempt: 2,
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`,
      worktree: {
        path: worktreePath("build", 2),
        status: "preserved",
      },
    });
  }, 30_000);

  it("warns without blocking when the old interrupted worktree is missing", async () => {
    await initGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    const sessionId = "session-missing-old";
    const filePath = await writeSession(
      sessionId,
      new GraphRecords()
        .planStarted([BUILD], {
          permissionMode: "auto",
          isolationMode: "worktree",
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, baseline),
        }).records,
    );
    expect(await exists(path.join(workspace, worktreePath("build", 1)))).toBe(
      false,
    );
    const provider = new FakeProvider([
      writeTurn("resumed.txt", "resumed\n"),
      submitTurn("resumed build"),
    ]);

    const run = await injectedResume(sessionId, provider, {
      config: { permissions: "auto" },
    });

    expect(run.result.status).toBe("completed");
    expect(
      run.result.warnings?.some(
        (warning) =>
          warning.includes('node "build"') &&
          warning.includes(worktreePath("build", 1)) &&
          /missing/i.test(warning),
      ),
    ).toBe(true);
    expect(run.stderr()).toMatch(/\[warning\].*missing/i);
    expect(await exists(path.join(workspace, worktreePath("build", 1)))).toBe(
      false,
    );
    const newRoot = path.join(
      await realpath(workspace),
      ...worktreePath("build", 2).split("/"),
    );
    await expect(
      readFile(path.join(newRoot, "resumed.txt"), "utf8"),
    ).resolves.toBe("resumed\n");
    const records = await graphRecordsFromSession(filePath);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "build" &&
          record.attempt === 2,
      ),
    ).toBe(true);
  }, 30_000);

  it("skips isolation validation for cancel resumes", async () => {
    for (const sessionId of [
      "session-cancel-wt",
      "session-durable-cancel-wt",
    ]) {
      const records = new GraphRecords().planStarted([BUILD], {
        isolationMode: "worktree",
        baseline: SYNTHETIC_BASELINE,
      });
      if (sessionId.includes("durable")) {
        records.cancelRequested();
      }
      await writeSession(sessionId, records.records);
      const provider = new FakeProvider([]);
      const run = await injectedResume(sessionId, provider, {
        cancel: sessionId === "session-cancel-wt" ? true : undefined,
        config: { nonGitImplementers: "reject" },
      });

      expect(run.result.status).toBe("cancelled");
      expect(provider.requests).toEqual([]);
      expect(
        await exists(path.join(workspace, ".mini-agent", "worktrees")),
      ).toBe(false);
      expect(await exists(lockPath)).toBe(false);
    }
  });

  it("skips isolation validation when only read-only work remains", async () => {
    const sessionId = "session-readonly-only";
    const filePath = await writeSession(
      sessionId,
      new GraphRecords()
        .planStarted(
          [
            SCAN,
            BUILD,
            {
              id: "report",
              type: "reviewer",
              dependsOn: ["build"],
              prompt: "Report.",
            },
          ],
          {
            permissionMode: "ask",
            isolationMode: "worktree",
            baseline: SYNTHETIC_BASELINE,
          },
        )
        .nodeStarted("scan", 1, "explore")
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_000,
          envelope: { status: "completed", summary: "scanned" },
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, SYNTHETIC_BASELINE),
        })
        .nodeFinished("build", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_000,
          envelope: { status: "completed", summary: "built" },
          transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/transcript.jsonl`,
          liveTranscriptPath: `${worktreePath("build", 1)}/.mini-agent/subagents/${sessionId}/${PLAN_ID}/build/attempt-1.jsonl`,
          worktreePreserved: true,
        }).records,
    );
    const provider = new FakeProvider([
      submitTurn("reviewed", {
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
      }),
    ]);

    // The workspace is not a git repository and the config rejects non-git
    // implementers; only read-only work remains, so validation must be skipped.
    const run = await injectedResume(sessionId, provider, {
      config: { nonGitImplementers: "reject" },
    });

    expect(run.result.status).toBe("completed");
    expect(provider.requests).toHaveLength(1);
    const byId = new Map(run.result.nodes.map((node) => [node.id, node]));
    expect(byId.get("build")).toMatchObject({
      status: "completed",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/transcript.jsonl`,
      worktree: {
        path: worktreePath("build", 1),
        status: "preserved",
      },
    });
    expect(byId.get("report")).toMatchObject({ status: "completed" });
    expect(run.result.usage).toEqual({
      inputTokens: 23,
      outputTokens: 12,
      totalTokens: 35,
    });
    expect(await exists(path.join(workspace, ".mini-agent", "worktrees"))).toBe(
      false,
    );
    const records = await graphRecordsFromSession(filePath);
    expect(
      records.filter((record) => record.type === "plan_started"),
    ).toHaveLength(1);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "report" &&
          record.attempt === 1,
      ),
    ).toBe(true);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "build" &&
          record.attempt > 1,
      ),
    ).toBe(false);
  });
});
