import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  applyTreeRefName,
  captureBaseline,
  computeBaselineTreeFingerprint,
  type GraphRecord,
  type PlanStartedNode,
  type RunLock,
  rollbackArtifactPaths,
  SessionStore,
  type Usage,
  writePrivateArtifactFile,
} from "@mini-agent/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type GraphCommandIO,
  GraphRollbackCommandError,
  graphRollbackCommand,
  graphShowCommand,
} from "./graph-command.js";
import { graphGcCommand } from "./graph-gc-command.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const APPLY_ID_A = "apply_0123456789ABCDEFGHJKMNPQRS";
const APPLY_ID_B = "apply_0123456789ABCDEFGHJKMNPQRT";
const PATCH_HASH = `sha256-${"b".repeat(64)}`;
const PRIOR_ROLLBACK_ID = "rollback_11111111111111111111111111";

let workspace: string;
let sessionsDir: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-rollback-cli-"));
  sessionsDir = path.join(workspace, ".mini-agent", "sessions");
  await mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 17, 1, 0, seconds)).toISOString();
}

function git(
  cwd: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; input?: string } = {},
): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    input: options.input,
    env: { ...process.env, ...options.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }).trimEnd();
}

async function initGitRepo(
  root: string,
  files: Array<{ path: string; content: string }>,
): Promise<void> {
  execFileSync("git", ["init", "-q", root], { windowsHide: true });
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test User"]);
  for (const file of files) {
    await writeRepoFile(root, file.path, file.content);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
}

async function writeRepoFile(
  root: string,
  relative: string,
  content: string,
): Promise<void> {
  const target = path.join(root, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function buildGitTree(
  root: string,
  baseTree: string,
  ops: Array<{ path: string; content: string }>,
): Promise<string> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "mini-agent-cli-index-"));
  const indexPath = path.join(tempDir, "index");
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    git(root, ["read-tree", baseTree], { env });
    for (const op of ops) {
      const oid = git(root, ["hash-object", "-w", "--stdin"], {
        input: op.content,
      });
      git(
        root,
        ["update-index", "--add", "--cacheinfo", `100644,${oid},${op.path}`],
        { env },
      );
    }
    return git(root, ["write-tree"], { env });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function worktreePath(nodeId: string): string {
  return `.mini-agent/worktrees/${PLAN_ID}/node-${nodeId}/attempt-1`;
}

interface FixtureTrees {
  base: { tree: string; fingerprint: string };
  one: { tree: string; fingerprint: string };
  two: { tree: string; fingerprint: string };
}

interface CliFixture {
  workspace: string;
  sessionId: string;
  sessionPath: string;
  store: SessionStore;
  trees: FixtureTrees;
  records: GraphRecord[];
}

async function createFixture(
  options: { includeFinish?: boolean } = {},
): Promise<CliFixture> {
  const repo = workspace;
  await initGitRepo(repo, [
    { path: "a.txt", content: "base a\n" },
    { path: "b.txt", content: "base b\n" },
  ]);
  const baseline = await captureBaseline({ workspaceRoot: repo });
  const base = { tree: baseline.tree, fingerprint: baseline.fingerprint };
  const oneTree = await buildGitTree(repo, base.tree, [
    { path: "a.txt", content: "alpha\n" },
    { path: "alpha.txt", content: "alpha only\n" },
  ]);
  const one = {
    tree: oneTree,
    fingerprint: computeBaselineTreeFingerprint(baseline, oneTree),
  };
  const twoTree = await buildGitTree(repo, oneTree, [
    { path: "b.txt", content: "beta\n" },
    { path: "beta.txt", content: "beta only\n" },
  ]);
  const two = {
    tree: twoTree,
    fingerprint: computeBaselineTreeFingerprint(baseline, twoTree),
  };
  git(repo, ["update-ref", applyTreeRefName(PLAN_ID, 1, "pre"), base.tree]);
  git(repo, ["update-ref", applyTreeRefName(PLAN_ID, 1, "post"), one.tree]);
  git(repo, ["update-ref", applyTreeRefName(PLAN_ID, 2, "pre"), one.tree]);
  git(repo, ["update-ref", applyTreeRefName(PLAN_ID, 2, "post"), two.tree]);
  execFileSync(
    "git",
    ["-C", repo, "restore", "--source", two.tree, "--worktree", "--", "."],
    { windowsHide: true },
  );
  // Materialize untracked beta/alpha files from the target tree explicitly.
  await writeRepoFile(repo, "a.txt", "alpha\n");
  await writeRepoFile(repo, "alpha.txt", "alpha only\n");
  await writeRepoFile(repo, "b.txt", "beta\n");
  await writeRepoFile(repo, "beta.txt", "beta only\n");

  const store = await SessionStore.create(sessionsDir, {
    model: "test-model",
    profile: "default",
    permissionMode: "auto",
    workspaceRoot: repo,
    cwd: repo,
  });
  const fixtures = new RecordWriter(store);
  const alpha: PlanStartedNode = {
    id: "alpha",
    type: "implementer",
    dependsOn: [],
    prompt: "Do alpha.",
  };
  const beta: PlanStartedNode = {
    id: "beta",
    type: "implementer",
    dependsOn: ["alpha"],
    prompt: "Do beta.",
  };
  await fixtures.planStarted([alpha, beta], base);
  await fixtures.nodeStarted("alpha", base);
  await fixtures.nodeFinished("alpha");
  await fixtures.apply({
    nodeId: "alpha",
    applyId: APPLY_ID_A,
    applySequence: 1,
    pre: base,
    post: one,
  });
  await fixtures.nodeStarted("beta", one);
  await fixtures.nodeFinished("beta");
  await fixtures.apply({
    nodeId: "beta",
    applyId: APPLY_ID_B,
    applySequence: 2,
    pre: one,
    post: two,
  });
  if (options.includeFinish !== false) {
    await fixtures.graphFinished(2);
  }
  return {
    workspace: repo,
    sessionId: store.id,
    sessionPath: store.path,
    store,
    trees: { base, one, two },
    records: fixtures.records,
  };
}

class RecordWriter {
  readonly records: GraphRecord[] = [];
  private seq = 0;
  private readonly store: SessionStore;

  constructor(store: SessionStore) {
    this.store = store;
  }

  private async push(record: GraphRecord): Promise<void> {
    this.records.push(record);
    await this.store.recordDelegation(record);
  }

  private envelope() {
    this.seq += 1;
    return {
      recordVersion: 1 as const,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: this.seq,
      at: at(this.seq),
    };
  }

  async planStarted(
    nodes: PlanStartedNode[],
    baseline: { tree: string; fingerprint: string },
  ) {
    await this.push({
      ...this.envelope(),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "auto",
      isolationMode: "worktree",
      applyMode: "pending",
      baseline: { ...baseline },
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes,
    });
  }

  async nodeStarted(
    nodeId: string,
    baseline: { tree: string; fingerprint: string },
  ) {
    await this.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt: 1,
      subagentType: "implementer",
      kind: "implementer",
      resumed: false,
      startedAt: at(this.seq),
      worktree: {
        path: worktreePath(nodeId),
        nodeBaselineTree: baseline.tree,
        baselineFingerprint: baseline.fingerprint,
      },
    });
  }

  async nodeFinished(nodeId: string) {
    await this.push({
      ...this.envelope(),
      type: "node_finished",
      nodeId,
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(this.seq - 1),
      finishedAt: at(this.seq),
      durationMs: 1_000,
      applyStatus: "pending",
      worktreePreserved: true,
    });
  }

  async apply(input: {
    nodeId: string;
    applyId: string;
    applySequence: number;
    pre: { tree: string; fingerprint: string };
    post: { tree: string; fingerprint: string };
  }) {
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-${input.nodeId}/attempt-1/apply-1/change.patch`;
    await this.push({
      ...this.envelope(),
      type: "apply_started",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: input.applyId,
      applySequence: input.applySequence,
      patchRef,
      preFingerprint: input.pre.fingerprint,
      approval: { required: false },
    });
    await this.push({
      ...this.envelope(),
      type: "apply_prepared",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: input.applyId,
      applySequence: input.applySequence,
      preTree: input.pre.tree,
      preFingerprint: input.pre.fingerprint,
      mergedTree: input.post.tree,
      postFingerprint: input.post.fingerprint,
      patchHash: PATCH_HASH,
      filesChanged: 1,
    });
    await this.push({
      ...this.envelope(),
      type: "apply_finished",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: input.applyId,
      status: "applied",
      applySequence: input.applySequence,
      preTree: input.pre.tree,
      postTree: input.post.tree,
      preFingerprint: input.pre.fingerprint,
      postFingerprint: input.post.fingerprint,
      filesChanged: 1,
      patchRef,
      startedAt: at(this.seq),
      finishedAt: at(this.seq),
      durationMs: 100,
      error: null,
      conflictRef: null,
      approval: { required: false },
      worktreePreserved: true,
    });
  }

  async graphFinished(nodeCount: number) {
    await this.push({
      ...this.envelope(),
      type: "graph_finished",
      status: "completed",
      counts: {
        total: nodeCount,
        nodes: {
          pending: 0,
          ready: 0,
          running: 0,
          completed: nodeCount,
          failed: 0,
          blocked: 0,
          cancelled: 0,
          budget_exceeded: 0,
          interrupted: 0,
        },
        apply: {
          not_applicable: 0,
          pending: 0,
          running: 0,
          applied: nodeCount,
          conflict: 0,
          failed: 0,
          skipped: 0,
        },
      },
      usage: {
        inputTokens: USAGE.inputTokens * nodeCount,
        outputTokens: USAGE.outputTokens * nodeCount,
        totalTokens: USAGE.totalTokens * nodeCount,
      },
      startedAt: at(1),
      finishedAt: at(this.seq),
      durationMs: 1_000,
      summary: `Plan ${PLAN_ID}: completed`,
    });
  }
}

function io(outputFormat: "text" | "json" = "json"): {
  options: GraphCommandIO;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    options: {
      cwd: workspace,
      sessionDir: sessionsDir,
      outputFormat,
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  };
}

describe.skipIf(!gitAvailable())("graph rollback CLI", () => {
  it("rolls back fully with JSON output, releases the lock, and graph show exposes the audit", async () => {
    const fixture = await createFixture();
    const output = io("json");
    const result = await graphRollbackCommand(PLAN_ID, {
      ...output.options,
      session: fixture.sessionId,
    });

    expect(result).toMatchObject({
      planId: PLAN_ID,
      status: "rolled_back",
      applySequenceRange: [1, 2],
    });
    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta", "alpha"]);
    expect(JSON.parse(output.stdout.join("")).steps).toHaveLength(2);
    expect(await readFile(path.join(workspace, "a.txt"), "utf8")).toMatch(
      /^base a\r?\n$/,
    );
    expect(await readFile(path.join(workspace, "b.txt"), "utf8")).toMatch(
      /^base b\r?\n$/,
    );
    await expect(
      readFile(path.join(workspace, ".mini-agent", "run.lock"), "utf8"),
    ).rejects.toThrow();

    const sessionContent = await readFile(fixture.sessionPath, "utf8");
    const records = sessionContent
      .trimEnd()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            graphSeq?: number;
            graphAttempt?: number;
          },
      );
    const rollbackRecords = records.filter(
      (record) => record.type === "apply_rollback_finished",
    );
    expect(rollbackRecords).toHaveLength(2);
    expect(rollbackRecords.map((record) => record.graphSeq)).toEqual([13, 14]);
    expect(rollbackRecords.every((record) => record.graphAttempt === 1)).toBe(
      true,
    );

    const showJson = io("json");
    await graphShowCommand(PLAN_ID, {
      ...showJson.options,
      session: fixture.sessionId,
    });
    const shown = JSON.parse(showJson.stdout.join("")) as {
      result: { status: string; nodes: Array<{ apply: { status: string } }> };
      rollbacks?: Array<{ status: string; nodeId: string }>;
    };
    expect(shown.result.status).toBe("completed");
    expect(
      shown.result.nodes.every((node) => node.apply.status === "applied"),
    ).toBe(true);
    expect(shown.rollbacks?.map((rollback) => rollback.nodeId)).toEqual([
      "beta",
      "alpha",
    ]);

    const showText = io("text");
    await graphShowCommand(PLAN_ID, {
      ...showText.options,
      session: fixture.sessionId,
    });
    expect(showText.stdout.join("")).toContain("Rollbacks:");
    expect(showText.stdout.join("")).toContain("status=rolled_back");

    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...io("json").options,
        session: fixture.sessionId,
      }),
    ).rejects.toMatchObject({ code: "nothing_to_rollback" });
  });

  it("refuses rollback with rollback_evidence_missing after private tree refs are removed", async () => {
    const fixture = await createFixture();
    git(workspace, ["update-ref", "-d", applyTreeRefName(PLAN_ID, 1, "pre")]);
    const output = io("json");
    let caught: unknown;
    try {
      await graphRollbackCommand(PLAN_ID, {
        ...output.options,
        session: fixture.sessionId,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GraphRollbackCommandError);
    expect(caught).toMatchObject({
      code: "graph_not_rollbackable",
      reason: "rollback_evidence_missing",
      details: { nodeId: "alpha", applySequence: 1, kind: "pre" },
    });
    expect(output.stdout).toEqual([]);
    expect(await readFile(path.join(workspace, "b.txt"), "utf8")).toMatch(
      /^beta\r?\n$/,
    );
    await expect(
      readFile(path.join(workspace, ".mini-agent", "run.lock"), "utf8"),
    ).rejects.toThrow();
  });

  it("refuses rollback with rollback_evidence_missing after graph gc purge", async () => {
    const fixture = await createFixture();
    await writeRepoFile(
      workspace,
      `.mini-agent/delegation/${PLAN_ID}/transcript-index.json`,
      "{}\n",
    );
    const gc = await graphGcCommand({
      cwd: workspace,
      sessionDir: sessionsDir,
      outputFormat: "json",
      stdout: () => undefined,
      stderr: () => undefined,
      planId: PLAN_ID,
      apply: true,
    });
    expect(gc).toMatchObject({
      applied: true,
      deleted: {
        plans: [PLAN_ID],
        archiveDirectories: [`.mini-agent/delegation/${PLAN_ID}`],
        privateRefs: [
          `refs/mini-agent/delegation/${PLAN_ID}/apply-1/post`,
          `refs/mini-agent/delegation/${PLAN_ID}/apply-1/pre`,
          `refs/mini-agent/delegation/${PLAN_ID}/apply-2/post`,
          `refs/mini-agent/delegation/${PLAN_ID}/apply-2/pre`,
        ],
      },
    });

    const output = io("json");
    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...output.options,
        session: fixture.sessionId,
      }),
    ).rejects.toMatchObject({
      code: "graph_not_rollbackable",
      reason: "rollback_evidence_missing",
    });
    expect(output.stdout).toEqual([]);
    expect(await readFile(path.join(workspace, "b.txt"), "utf8")).toMatch(
      /^beta\r?\n$/,
    );
    await expect(
      readFile(path.join(workspace, ".mini-agent", "run.lock"), "utf8"),
    ).rejects.toThrow();
  });

  it("supports --from suffix targeting with text output", async () => {
    const fixture = await createFixture();
    const output = io("text");
    const result = await graphRollbackCommand(PLAN_ID, {
      ...output.options,
      session: fixture.sessionId,
      from: "beta",
    });

    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta"]);
    expect(output.stdout.join("")).toContain("rolled_back");
    expect(output.stdout.join("")).toContain("Range: 2-2");
    expect(await readFile(path.join(workspace, "a.txt"), "utf8")).toMatch(
      /^alpha\r?\n$/,
    );
    expect(await readFile(path.join(workspace, "b.txt"), "utf8")).toMatch(
      /^base b\r?\n$/,
    );
  });

  it("emits conflict output and rejects with rollback_conflict when the parent drifted", async () => {
    const fixture = await createFixture();
    await writeRepoFile(workspace, "b.txt", "external edit\n");
    const output = io("json");
    let caught: unknown;
    try {
      await graphRollbackCommand(PLAN_ID, {
        ...output.options,
        session: fixture.sessionId,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GraphRollbackCommandError);
    const error = caught as GraphRollbackCommandError;
    expect(error.code).toBe("rollback_conflict");
    expect(error.reason).toBe("baseline_drift");
    expect(error.result?.status).toBe("conflict");
    const shown = JSON.parse(output.stdout.join("")) as {
      status: string;
      conflictRef: string;
      steps: Array<{ nodeId: string; status: string }>;
    };
    expect(shown.status).toBe("conflict");
    expect(shown.steps[0]).toMatchObject({
      nodeId: "beta",
      status: "conflict",
    });
    expect(shown.conflictRef).toContain("conflict.json");
    expect(await readFile(path.join(workspace, "b.txt"), "utf8")).toBe(
      "external edit\n",
    );
    expect(
      await readFile(
        path.join(workspace, ...shown.conflictRef.split("/")),
        "utf8",
      ),
    ).toContain("baseline_drift");
  });

  it("aligns a completed interrupted rollback manifest through the CLI", async () => {
    const fixture = await createFixture();
    const { materializeTreeChange } = await import("@mini-agent/core");
    await materializeTreeChange({
      workspaceRoot: workspace,
      fromTree: fixture.trees.two.tree,
      toTree: fixture.trees.base.tree,
    });
    const paths = rollbackArtifactPaths(PLAN_ID, PRIOR_ROLLBACK_ID);
    const manifest = {
      version: 1,
      policy: "delegation-rollback-v1",
      rollbackId: PRIOR_ROLLBACK_ID,
      planId: PLAN_ID,
      status: "in_progress",
      startedAt: at(20),
      applySequenceRange: [1, 2],
      initialFingerprint: fixture.trees.two.fingerprint,
      finalFingerprint: fixture.trees.base.fingerprint,
      steps: [
        {
          nodeId: "beta",
          applyId: APPLY_ID_B,
          applySequence: 2,
          attempt: 1,
          status: "rolled_back",
          preTree: fixture.trees.one.tree,
          postTree: fixture.trees.two.tree,
          preFingerprint: fixture.trees.one.fingerprint,
          postFingerprint: fixture.trees.two.fingerprint,
          startedAt: at(21),
          finishedAt: at(22),
          reason: "rolled_back",
        },
        {
          nodeId: "alpha",
          applyId: APPLY_ID_A,
          applySequence: 1,
          attempt: 1,
          status: "rolled_back",
          preTree: fixture.trees.base.tree,
          postTree: fixture.trees.one.tree,
          preFingerprint: fixture.trees.base.fingerprint,
          postFingerprint: fixture.trees.one.fingerprint,
          startedAt: at(23),
          finishedAt: at(24),
          reason: "rolled_back",
        },
      ],
    };
    await writePrivateArtifactFile(
      workspace,
      paths.manifest,
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    const output = io("json");
    const result = await graphRollbackCommand(PLAN_ID, {
      ...output.options,
      session: fixture.sessionId,
    });
    expect(result).toMatchObject({
      rollbackId: PRIOR_ROLLBACK_ID,
      status: "rolled_back",
      aligned: true,
    });
    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta", "alpha"]);
    const sessionContent = await readFile(fixture.sessionPath, "utf8");
    expect(sessionContent).toContain('"type":"apply_rollback_finished"');
    const stored = JSON.parse(
      await readFile(
        path.join(workspace, ...paths.manifest.split("/")),
        "utf8",
      ),
    ) as { status: string };
    expect(stored.status).toBe("rolled_back");
  });

  it("refuses non-rollbackable, empty, locked, miscoded, and lock-lost invocations with stable codes", async () => {
    const interrupted = new SyntheticSession(sessionsDir, {
      complete: false,
      applied: true,
    });
    await interrupted.write();
    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...io("json").options,
        session: interrupted.id,
      }),
    ).rejects.toMatchObject({ code: "graph_not_rollbackable" });

    const readOnly = new SyntheticSession(sessionsDir, {
      complete: true,
      applied: false,
    });
    await readOnly.write();
    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...io("json").options,
        session: readOnly.id,
      }),
    ).rejects.toMatchObject({ code: "nothing_to_rollback" });

    const lockPath = path.join(workspace, ".mini-agent", "run.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token: "held" })}\n`,
      "utf8",
    );
    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...io("json").options,
        session: readOnly.id,
      }),
    ).rejects.toMatchObject({ code: "graph_lock_held" });
    await rm(lockPath, { force: true });

    const mismatched = await SessionStore.create(sessionsDir, {
      model: "test-model",
      profile: "default",
      permissionMode: "auto",
      workspaceRoot: path.join(workspace, "elsewhere"),
      cwd: workspace,
    });
    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...io("json").options,
        session: mismatched.id,
      }),
    ).rejects.toMatchObject({ code: "session_mismatch" });

    const applied = new SyntheticSession(sessionsDir, {
      complete: true,
      applied: true,
    });
    await applied.write();
    const lostLock: RunLock = {
      async verify() {
        return false;
      },
      async release() {},
    };
    await expect(
      graphRollbackCommand(PLAN_ID, {
        ...io("json").options,
        session: applied.id,
        acquireLock: async () => lostLock,
      }),
    ).rejects.toMatchObject({ code: "run_lock_lost" });
  });
});

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

class SyntheticSession {
  id = "";
  path = "";
  private readonly dir: string;
  private readonly options: { complete: boolean; applied: boolean };

  constructor(dir: string, options: { complete: boolean; applied: boolean }) {
    this.dir = dir;
    this.options = options;
  }

  async write(): Promise<void> {
    const store = await SessionStore.create(this.dir, {
      model: "test-model",
      profile: "default",
      permissionMode: "auto",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    this.id = store.id;
    this.path = store.path;
    const tree = "a".repeat(40);
    const tree2 = "b".repeat(40);
    const fp = `bl1-${"c".repeat(64)}`;
    const fp2 = `bl1-${"d".repeat(64)}`;
    let seq = 0;
    const base = () => {
      seq += 1;
      return {
        recordVersion: 1 as const,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: seq,
        at: at(seq),
      };
    };
    if (this.options.applied) {
      await store.recordDelegation({
        ...base(),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "auto",
        isolationMode: "worktree",
        applyMode: "pending",
        baseline: { tree, fingerprint: fp },
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          { id: "build", type: "implementer", dependsOn: [], prompt: "Build." },
        ],
      });
      await store.recordDelegation({
        ...base(),
        type: "node_started",
        nodeId: "build",
        attempt: 1,
        subagentType: "implementer",
        kind: "implementer",
        resumed: false,
        startedAt: at(seq),
        worktree: {
          path: worktreePath("build"),
          nodeBaselineTree: tree,
          baselineFingerprint: fp,
        },
      });
      await store.recordDelegation({
        ...base(),
        type: "node_finished",
        nodeId: "build",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        startedAt: at(seq - 1),
        finishedAt: at(seq),
        durationMs: 1_000,
        applyStatus: "pending",
        worktreePreserved: true,
      });
      await store.recordDelegation({
        ...base(),
        type: "apply_started",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/apply-1/change.patch`,
        preFingerprint: fp,
        approval: { required: false },
      });
      await store.recordDelegation({
        ...base(),
        type: "apply_prepared",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID_A,
        applySequence: 1,
        preTree: tree,
        preFingerprint: fp,
        mergedTree: tree2,
        postFingerprint: fp2,
        patchHash: PATCH_HASH,
        filesChanged: 1,
      });
      await store.recordDelegation({
        ...base(),
        type: "apply_finished",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID_A,
        status: "applied",
        applySequence: 1,
        preTree: tree,
        postTree: tree2,
        preFingerprint: fp,
        postFingerprint: fp2,
        filesChanged: 1,
        patchRef: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/apply-1/change.patch`,
        startedAt: at(seq),
        finishedAt: at(seq),
        durationMs: 100,
        error: null,
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: true,
      });
      if (this.options.complete) {
        await store.recordDelegation({
          ...base(),
          type: "graph_finished",
          status: "completed",
          counts: {
            total: 1,
            nodes: {
              pending: 0,
              ready: 0,
              running: 0,
              completed: 1,
              failed: 0,
              blocked: 0,
              cancelled: 0,
              budget_exceeded: 0,
              interrupted: 0,
            },
            apply: {
              not_applicable: 0,
              pending: 0,
              running: 0,
              applied: 1,
              conflict: 0,
              failed: 0,
              skipped: 0,
            },
          },
          usage: USAGE,
          startedAt: at(1),
          finishedAt: at(seq),
          durationMs: 1_000,
          summary: `Plan ${PLAN_ID}: completed`,
        });
      }
      return;
    }
    await store.recordDelegation({
      ...base(),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "auto",
      isolationMode: "none",
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes: [{ id: "scan", type: "explore", dependsOn: [], prompt: "Scan." }],
    });
    await store.recordDelegation({
      ...base(),
      type: "node_started",
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
      kind: "read-only",
      resumed: false,
      startedAt: at(seq),
    });
    await store.recordDelegation({
      ...base(),
      type: "node_finished",
      nodeId: "scan",
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(seq - 1),
      finishedAt: at(seq),
      durationMs: 1_000,
    });
    await store.recordDelegation({
      ...base(),
      type: "graph_finished",
      status: "completed",
      counts: {
        total: 1,
        nodes: {
          pending: 0,
          ready: 0,
          running: 0,
          completed: 1,
          failed: 0,
          blocked: 0,
          cancelled: 0,
          budget_exceeded: 0,
          interrupted: 0,
        },
        apply: {
          not_applicable: 1,
          pending: 0,
          running: 0,
          applied: 0,
          conflict: 0,
          failed: 0,
          skipped: 0,
        },
      },
      usage: USAGE,
      startedAt: at(1),
      finishedAt: at(seq),
      durationMs: 1_000,
      summary: `Plan ${PLAN_ID}: completed`,
    });
  }
}
