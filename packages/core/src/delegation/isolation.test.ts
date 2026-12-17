import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SubagentTranscript } from "../subagent.js";
import {
  createGitRepo,
  git,
  gitAvailable,
  writeFiles,
} from "./git-test-support.js";
import { runGraph } from "./graph-engine.js";
import { createAcceptedPlan } from "./graph-state.js";
import {
  graphBaselineManifestPath,
  IsolationProvisioningError,
  prepareGraphBaseline,
  WorktreeIsolation,
} from "./isolation.js";
import {
  graphBaselineRefName,
  nodeBaselineRefName,
  worktreeRelativePath,
} from "./isolation-paths.js";
import type { NodeExecutionInput } from "./node-executor.js";
import type { GraphRecord } from "./records.js";
import { openGate, TEST_PLAN_ID } from "./test-support.js";

let root: string | undefined;

beforeEach(() => {
  root = undefined;
});

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function hasRef(repo: string, refName: string): boolean {
  try {
    execFileSync(
      "git",
      ["-C", repo, "show-ref", "--verify", "--quiet", refName],
      { windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

function implementerInput(
  nodeId: string,
  overrides: Partial<NodeExecutionInput> = {},
): NodeExecutionInput {
  return {
    planId: TEST_PLAN_ID,
    nodeId,
    type: "implementer",
    prompt: "Do it.",
    attempt: 1,
    sessionId: "session_1",
    signal: new AbortController().signal,
    ...overrides,
  };
}

function completedFacts(transcriptPath?: string) {
  return {
    envelope: {
      status: "completed" as const,
      summary: "done",
      findings: [],
    },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  };
}

async function createLiveTranscript(
  worktreeRoot: string,
  nodeId: string,
  attempt = 1,
): Promise<string> {
  const transcript = await SubagentTranscript.createForGraphNode({
    workspaceRoot: worktreeRoot,
    sessionId: "session_1",
    planId: TEST_PLAN_ID,
    nodeId,
    attempt,
    subagentType: "implementer",
    prompt: "Do it.",
  });
  await transcript.recordResult({
    status: "completed",
    summary: "done",
    findings: [],
  });
  await transcript.flush();
  return transcript.relativePath;
}

describe.skipIf(!gitAvailable)("prepareGraphBaseline", () => {
  it("captures a dirty graph baseline and retains its manifest and ref", async () => {
    root = await createGitRepo();
    await writeFiles(root, [
      { path: "src/app.ts", content: "export const app = 2;\n" },
      { path: "src/new.ts", content: "export const added = true;\n" },
    ]);

    const outcome = await prepareGraphBaseline({
      workspaceRoot: root,
      planId: TEST_PLAN_ID,
      implementerNodeIds: ["change"],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.baseline.tree).toMatch(/^[0-9a-f]{40,64}$/);
    expect(outcome.baseline.fingerprint).toMatch(/^bl1-[0-9a-f]{64}$/);
    const manifestPath = path.join(
      root,
      ...graphBaselineManifestPath(TEST_PLAN_ID).split("/"),
    );
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      tree: string;
      fingerprint: string;
      included: Array<{ path: string; source: string }>;
      counts: { changedTrackedFiles: number; untrackedFiles: number };
    };
    expect(manifest.tree).toBe(outcome.baseline.tree);
    expect(manifest.fingerprint).toBe(outcome.baseline.fingerprint);
    expect(manifest.counts).toMatchObject({
      changedTrackedFiles: 1,
      untrackedFiles: 1,
    });
    expect(
      manifest.included.find((entry) => entry.path === "src/new.ts"),
    ).toMatchObject({ source: "untracked" });
    expect(hasRef(root, graphBaselineRefName(TEST_PLAN_ID))).toBe(true);
    expect(git(root, ["cat-file", "-t", outcome.baseline.tree])).toBe("tree");
  });

  it("rejects an unborn repository before creating artifacts", async () => {
    root = await mkdtemp(path.join(tmpdir(), "mini-agent-unborn-"));
    git(root, ["init", "-q"]);

    const outcome = await prepareGraphBaseline({
      workspaceRoot: root,
      planId: TEST_PLAN_ID,
      implementerNodeIds: ["change"],
    });

    expect(outcome).toMatchObject({
      ok: false,
      reason: "baseline_unborn",
    });
    expect(hasRef(root, graphBaselineRefName(TEST_PLAN_ID))).toBe(false);
    expect(
      await exists(
        path.join(root, ...graphBaselineManifestPath(TEST_PLAN_ID).split("/")),
      ),
    ).toBe(false);
  });

  it("rejects a modified tracked secret-like path as incomplete", async () => {
    root = await createGitRepo("mini-agent-secret-", [
      { path: "README.md", content: "root\n" },
      { path: ".env", content: "TOKEN=old\n" },
    ]);
    await writeFile(path.join(root, ".env"), "TOKEN=new\n", "utf8");

    const outcome = await prepareGraphBaseline({
      workspaceRoot: root,
      planId: TEST_PLAN_ID,
      implementerNodeIds: ["change"],
    });

    expect(outcome).toMatchObject({
      ok: false,
      reason: "baseline_incomplete",
      details: {
        cause: "excluded_path_changed",
        paths: [".env"],
      },
    });
    expect(hasRef(root, graphBaselineRefName(TEST_PLAN_ID))).toBe(false);
  });

  it("rejects a workspace whose worktree path exceeds the Windows budget", async () => {
    root = await mkdtemp(path.join(tmpdir(), "mini-agent-long-"));
    let repo = root;
    while (repo.length < 180) {
      repo = path.join(repo, "segment-0123456789");
    }
    await mkdir(repo, { recursive: true });
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    await writeFile(path.join(repo, "README.md"), "root\n", "utf8");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "initial"]);

    const outcome = await prepareGraphBaseline({
      workspaceRoot: repo,
      planId: TEST_PLAN_ID,
      implementerNodeIds: ["change"],
      platform: "win32",
    });

    expect(outcome).toMatchObject({
      ok: false,
      reason: "worktree_path_too_long",
      details: { nodeId: "change" },
    });
  });

  it("rejects submodule metadata as unsupported", async () => {
    root = await createGitRepo("mini-agent-submodule-", [
      { path: "README.md", content: "root\n" },
      { path: ".gitmodules", content: '[submodule "x"]\n' },
    ]);

    const outcome = await prepareGraphBaseline({
      workspaceRoot: root,
      planId: TEST_PLAN_ID,
      implementerNodeIds: ["change"],
    });

    expect(outcome).toMatchObject({
      ok: false,
      reason: "baseline_unsupported",
      details: { cause: "submodule_unsupported" },
    });
  });
});

describe.skipIf(!gitAvailable)("WorktreeIsolation", () => {
  async function prepareIsolation(
    options: ConstructorParameters<typeof WorktreeIsolation>[0] = {
      workspaceRoot: "",
    },
  ) {
    root = await createGitRepo();
    const isolation = new WorktreeIsolation({
      ...options,
      workspaceRoot: root,
    });
    return { root, isolation };
  }

  it("preserves a completed worktree until cleanupApplied removes it after archiving", async () => {
    const { root: repo, isolation } = await prepareIsolation();
    const input = implementerInput("change");
    const prepared = await isolation.prepare(input);
    if (!prepared) {
      throw new Error("expected worktree preparation");
    }
    expect(prepared.worktree.path).toBe(
      worktreeRelativePath(TEST_PLAN_ID, "change", 1),
    );
    const rootPath = prepared.executionRoot;
    if (!rootPath) {
      throw new Error("expected execution root");
    }
    expect(await exists(path.join(rootPath, "src", "app.ts"))).toBe(true);
    expect(hasRef(repo, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      true,
    );

    const liveRelative = await createLiveTranscript(rootPath, "change");
    const finish = await isolation.finalize({
      input,
      facts: completedFacts(liveRelative),
      worktree: prepared.worktree,
    });

    expect(finish).toMatchObject({
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${TEST_PLAN_ID}/node-change/attempt-1/transcript.jsonl`,
      liveTranscriptPath: `${prepared.worktree.path}/${liveRelative}`,
    });
    expect(await exists(rootPath)).toBe(true);
    expect(hasRef(repo, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      true,
    );
    const archive = path.join(
      repo,
      ".mini-agent",
      "delegation",
      TEST_PLAN_ID,
      "node-change",
      "attempt-1",
      "transcript.jsonl",
    );
    await expect(readFile(archive, "utf8")).resolves.toContain(
      '"type":"subagent_start"',
    );

    const cleanup = await isolation.cleanupApplied({
      input,
      worktree: prepared.worktree,
    });
    expect(cleanup).toEqual({ worktreePreserved: false });
    expect(await exists(rootPath)).toBe(false);
    expect(hasRef(repo, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      false,
    );
  });

  it("preserves a clean unchanged worktree when no transcript exists to archive", async () => {
    const { isolation } = await prepareIsolation();
    const input = implementerInput("change");
    const prepared = await isolation.prepare(input);
    const rootPath = prepared?.executionRoot;
    if (!prepared || !rootPath) {
      throw new Error("expected worktree preparation");
    }

    const finish = await isolation.finalize({
      input,
      facts: completedFacts(),
      worktree: prepared.worktree,
    });

    expect(finish.worktreePreserved).toBe(true);
    expect(finish).not.toHaveProperty("transcriptPath");
    expect(finish).not.toHaveProperty("liveTranscriptPath");
    expect(await exists(rootPath)).toBe(true);
  });

  it("preserves a dirty completed worktree with archived and live transcript pointers", async () => {
    const { root: repo, isolation } = await prepareIsolation();
    const input = implementerInput("change");
    const prepared = await isolation.prepare(input);
    const rootPath = prepared?.executionRoot;
    if (!prepared || !rootPath) {
      throw new Error("expected worktree preparation");
    }
    await writeFiles(rootPath, [
      { path: "src/app.ts", content: "export const app = 9;\n" },
    ]);
    const liveRelative = await createLiveTranscript(rootPath, "change");

    const finish = await isolation.finalize({
      input,
      facts: completedFacts(liveRelative),
      worktree: prepared.worktree,
    });

    const expectedLive = `${prepared.worktree.path}/${liveRelative}`;
    expect(finish).toMatchObject({
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${TEST_PLAN_ID}/node-change/attempt-1/transcript.jsonl`,
      liveTranscriptPath: expectedLive,
    });
    expect(await exists(rootPath)).toBe(true);
    expect(hasRef(repo, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      true,
    );
  });

  it.each([
    [
      "budget-exceeded",
      { status: "budget_exceeded" as const, summary: "partial", findings: [] },
    ],
    ["failed", { status: "error" as const, error: "boom" }],
    ["cancelled", { status: "cancelled" as const, error: "stopped" }],
  ])("preserves an unchanged %s worktree", async (label, envelope) => {
    const { isolation } = await prepareIsolation();
    const nodeId = `node-${label}`;
    const input = implementerInput(nodeId);
    const prepared = await isolation.prepare(input);
    const rootPath = prepared?.executionRoot;
    if (!prepared || !rootPath) {
      throw new Error("expected worktree preparation");
    }
    const liveRelative = await createLiveTranscript(rootPath, nodeId);
    const finish = await isolation.finalize({
      input,
      facts: {
        envelope,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        transcriptPath: liveRelative,
      },
      worktree: prepared.worktree,
    });

    expect(finish.worktreePreserved).toBe(true);
    expect(await exists(rootPath)).toBe(true);
  });

  it("preserves the worktree and falls back to the live transcript when archiving fails", async () => {
    const { root: repo, isolation } = await prepareIsolation();
    const input = implementerInput("change");
    const prepared = await isolation.prepare(input);
    const rootPath = prepared?.executionRoot;
    if (!prepared || !rootPath) {
      throw new Error("expected worktree preparation");
    }
    const liveRelative = await createLiveTranscript(rootPath, "change");
    const blocker = path.join(
      repo,
      ".mini-agent",
      "delegation",
      TEST_PLAN_ID,
      "node-change",
      "attempt-1",
    );
    await mkdir(path.dirname(blocker), { recursive: true });
    await writeFile(blocker, "blocked", "utf8");

    const finish = await isolation.finalize({
      input,
      facts: completedFacts(liveRelative),
      worktree: prepared.worktree,
    });

    const expectedLive = `${prepared.worktree.path}/${liveRelative}`;
    expect(finish).toMatchObject({
      worktreePreserved: true,
      transcriptPath: expectedLive,
      liveTranscriptPath: expectedLive,
    });
    expect(finish.warnings?.join(" ")).toMatch(/archive/i);
    expect(await exists(rootPath)).toBe(true);
    const cleanup = await isolation.cleanupApplied({
      input,
      worktree: prepared.worktree,
    });
    expect(cleanup.worktreePreserved).toBe(true);
    expect(await exists(rootPath)).toBe(true);
  });

  it("reports the worktree as removed when cleanup fails after deleting the directory", async () => {
    root = await createGitRepo();
    const isolation = new WorktreeIsolation({
      workspaceRoot: root,
      removeWorktree: async (worktree) => {
        await rm(worktree.path, { recursive: true, force: true });
        throw new Error("could not remove node baseline ref");
      },
    });
    const input = implementerInput("change");
    const prepared = await isolation.prepare(input);
    const rootPath = prepared?.executionRoot;
    if (!prepared || !rootPath) {
      throw new Error("expected worktree preparation");
    }
    const liveRelative = await createLiveTranscript(rootPath, "change");
    await isolation.finalize({
      input,
      facts: completedFacts(liveRelative),
      worktree: prepared.worktree,
    });

    const cleanup = await isolation.cleanupApplied({
      input,
      worktree: prepared.worktree,
    });

    expect(cleanup.worktreePreserved).toBe(false);
    expect(cleanup.warnings?.join(" ")).toMatch(/cleanup reported/i);
    expect(await exists(rootPath)).toBe(false);
  });

  it("preserves with a warning when cleanup fails and never deletes unknown directories", async () => {
    root = await createGitRepo();
    const unknownDirectory = path.join(
      root,
      ".mini-agent",
      "worktrees",
      "user-owned",
    );
    await mkdir(unknownDirectory, { recursive: true });
    await writeFile(path.join(unknownDirectory, "keep.txt"), "keep", "utf8");
    const cleanupOptions: unknown[] = [];
    const isolation = new WorktreeIsolation({
      workspaceRoot: root,
      cleanupRetries: 2,
      cleanupRetryDelayMs: 5,
      removeWorktree: async (_worktree, options) => {
        cleanupOptions.push(options);
        throw new Error("busy handle");
      },
    });
    const input = implementerInput("change");
    const prepared = await isolation.prepare(input);
    const rootPath = prepared?.executionRoot;
    if (!prepared || !rootPath) {
      throw new Error("expected worktree preparation");
    }
    const liveRelative = await createLiveTranscript(rootPath, "change");

    const finish = await isolation.finalize({
      input,
      facts: completedFacts(liveRelative),
      worktree: prepared.worktree,
    });
    expect(finish.worktreePreserved).toBe(true);

    const cleanup = await isolation.cleanupApplied({
      input,
      worktree: prepared.worktree,
    });
    expect(cleanup.worktreePreserved).toBe(true);
    expect(cleanup.warnings?.join(" ")).toMatch(/remove|clean/i);
    expect(cleanupOptions).toEqual([{ retries: 2, retryDelayMs: 5 }]);
    expect(await exists(rootPath)).toBe(true);
    await expect(
      readFile(path.join(unknownDirectory, "keep.txt"), "utf8"),
    ).resolves.toBe("keep");
  });

  it("reports worktree_creation_failed and removes its node ref when the managed path exists", async () => {
    root = await createGitRepo();
    const existing = path.join(
      root,
      ...worktreeRelativePath(TEST_PLAN_ID, "change", 1).split("/"),
    );
    await mkdir(existing, { recursive: true });
    await writeFile(path.join(existing, "keep.txt"), "keep", "utf8");
    const isolation = new WorktreeIsolation({ workspaceRoot: root });

    await expect(
      isolation.prepare(implementerInput("change")),
    ).rejects.toMatchObject({
      name: "IsolationProvisioningError",
      code: "worktree_creation_failed",
    });
    expect(hasRef(root, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      false,
    );
    await expect(
      readFile(path.join(existing, "keep.txt"), "utf8"),
    ).resolves.toBe("keep");
  });

  it("reports execution_root_failed and cleans its worktree and node ref", async () => {
    root = await createGitRepo();
    const isolation = new WorktreeIsolation({
      workspaceRoot: root,
      prepareExecutionRoot: async () => {
        throw new Error("root preparation failed");
      },
    });

    const error = await isolation
      .prepare(implementerInput("change"))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IsolationProvisioningError);
    expect(error).toMatchObject({
      code: "execution_root_failed",
      reason: "execution_root_unavailable",
      details: { stage: "execution_root" },
    });
    expect(
      await exists(
        path.join(
          root,
          ...worktreeRelativePath(TEST_PLAN_ID, "change", 1).split("/"),
        ),
      ),
    ).toBe(false);
    expect(hasRef(root, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      false,
    );
  });

  it("does not create a worktree for read-only nodes", async () => {
    const { isolation } = await prepareIsolation();
    const prepared = await isolation.prepare(
      implementerInput("review", { type: "reviewer" }),
    );
    expect(prepared).toBeUndefined();
  });

  it("fails a node before start when execution-root preparation fails", async () => {
    root = await createGitRepo();
    const isolation = new WorktreeIsolation({
      workspaceRoot: root,
      prepareExecutionRoot: async () => {
        throw new Error("root preparation failed");
      },
    });
    const records: GraphRecord[] = [];
    let executed = false;

    const result = await runGraph({
      plan: createAcceptedPlan({
        planId: TEST_PLAN_ID,
        nodes: [
          {
            id: "change",
            type: "implementer",
            prompt: "Do it.",
            dependsOn: [],
          },
        ],
      }),
      executor: {
        execute: async () => {
          executed = true;
          throw new Error("the child must not run");
        },
      },
      signal: new AbortController().signal,
      permissionMode: "auto",
      isolationMode: "worktree",
      baseline: {
        tree: "b".repeat(40),
        fingerprint: `bl1-${"c".repeat(64)}`,
      },
      isolation,
      gate: openGate(),
      recordSink: async (record) => {
        records.push(record);
      },
    });

    expect(executed).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.nodes[0]).toMatchObject({
      status: "failed",
      error: {
        code: "execution_root_failed",
        details: { reason: "execution_root_unavailable" },
      },
    });
    expect(result.nodes[0]).not.toHaveProperty("worktree");
    expect(records.some((record) => record.type === "node_started")).toBe(
      false,
    );
    expect(
      await exists(
        path.join(
          root,
          ...worktreeRelativePath(TEST_PLAN_ID, "change", 1).split("/"),
        ),
      ),
    ).toBe(false);
    expect(hasRef(root, nodeBaselineRefName(TEST_PLAN_ID, "change", 1))).toBe(
      false,
    );
  });
});
