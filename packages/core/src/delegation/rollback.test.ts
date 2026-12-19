import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePrivateArtifactFile } from "./apply-artifacts.js";
import { materializeTreeChange } from "./apply-materialize.js";
import { applyArtifactPaths, applyTreeRefName } from "./apply-paths.js";
import { captureBaseline, computeBaselineTreeFingerprint } from "./baseline.js";
import {
  addTrackedSymlink,
  buildGitTree,
  createGitRepo,
  git,
  gitAvailable,
  initGitRepoAt,
  pathExists,
  writeFiles,
} from "./git-test-support.js";
import { worktreeRelativePath } from "./isolation-paths.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord, PlanStartedNode } from "./records.js";
import {
  type RollbackGraphOptions,
  rollbackArtifactPaths,
  rollbackGraph,
} from "./rollback.js";
import { TEST_PLAN_ID } from "./test-support.js";

const PLAN_ID = TEST_PLAN_ID;
const USAGE = { inputTokens: 2, outputTokens: 1, totalTokens: 3 };
const APPLY_ID_A = "apply_0123456789ABCDEFGHJKMNPQRS";
const APPLY_ID_B = "apply_0123456789ABCDEFGHJKMNPQRT";
const PATCH_HASH = `sha256-${"a".repeat(64)}`;
const ROLLBACK_ID = "rollback_00000000000000000000000000";
const PRIOR_ROLLBACK_ID = "rollback_11111111111111111111111111";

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

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 17, 0, 0, seconds)).toISOString();
}

class Records {
  readonly records: GraphRecord[] = [];
  private seq = 0;
  private graphAttempt = 1;

  private envelope() {
    this.seq += 1;
    return {
      recordVersion: 1 as const,
      planId: PLAN_ID,
      graphAttempt: this.graphAttempt,
      graphSeq: this.seq,
      at: at(this.seq),
    };
  }

  planStarted(
    nodes: PlanStartedNode[],
    baseline: { tree: string; fingerprint: string },
  ) {
    this.records.push({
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
    return this;
  }

  nodeStarted(nodeId: string, baseline: { tree: string; fingerprint: string }) {
    this.records.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt: 1,
      subagentType: "implementer",
      kind: "implementer",
      resumed: false,
      startedAt: at(this.seq),
      worktree: {
        path: worktreeRelativePath(PLAN_ID, nodeId, 1),
        nodeBaselineTree: baseline.tree,
        baselineFingerprint: baseline.fingerprint,
      },
    });
    return this;
  }

  nodeFinished(nodeId: string) {
    this.records.push({
      ...this.envelope(),
      type: "node_finished",
      nodeId,
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(this.seq - 1),
      finishedAt: at(this.seq),
      durationMs: 1_000,
      envelope: { status: "completed", summary: `${nodeId} done` },
      applyStatus: "pending",
      worktreePreserved: true,
    });
    return this;
  }

  apply(input: {
    nodeId: string;
    applyId: string;
    applySequence: number;
    pre: { tree: string; fingerprint: string };
    post: { tree: string; fingerprint: string };
  }) {
    const patchRef = applyArtifactPaths({
      planId: PLAN_ID,
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: 1,
    }).patch;
    this.records.push({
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
    this.records.push({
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
    this.records.push({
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
    return this;
  }

  graphFinished(nodes: Array<{ id: string; applyStatus: string }>) {
    const completed = nodes.filter((node) => node.id !== "").length;
    const counts = {
      total: nodes.length,
      nodes: {
        pending: 0,
        ready: 0,
        running: 0,
        completed,
        failed: 0,
        blocked: 0,
        cancelled: 0,
        budget_exceeded: 0,
        interrupted: 0,
      },
      apply: {
        not_applicable: nodes.filter(
          (node) => node.applyStatus === "not_applicable",
        ).length,
        pending: 0,
        running: 0,
        applied: nodes.filter((node) => node.applyStatus === "applied").length,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    };
    this.records.push({
      ...this.envelope(),
      type: "graph_finished",
      status: "completed",
      counts,
      usage: {
        inputTokens: USAGE.inputTokens * nodes.length,
        outputTokens: USAGE.outputTokens * nodes.length,
        totalTokens: USAGE.totalTokens * nodes.length,
      },
      startedAt: at(1),
      finishedAt: at(this.seq),
      durationMs: 1_000,
      summary: `Plan ${PLAN_ID}: completed`,
    });
    return this;
  }

  jsonl(): string {
    return `${this.records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  }
}

interface AppliedFixture {
  readonly workspace: string;
  readonly records: Records;
  readonly reconstructed: ReturnType<typeof reconstructGraph>;
  readonly trees: {
    base: { tree: string; fingerprint: string };
    one: { tree: string; fingerprint: string };
    two: { tree: string; fingerprint: string };
  };
}

async function createAppliedFixture(
  options: {
    includeFinish?: boolean;
    alphaPostFingerprint?: string;
    workspaceRoot?: string;
  } = {},
): Promise<AppliedFixture> {
  const workspace =
    options.workspaceRoot ??
    (await createGitRepo("mini-agent-rollback-", [
      { path: "a.txt", content: "base a\n" },
      { path: "b.txt", content: "base b\n" },
    ]));
  if (options.workspaceRoot === undefined) {
    root = workspace;
  }
  const baseline = await captureBaseline({ workspaceRoot: workspace });
  const base = { tree: baseline.tree, fingerprint: baseline.fingerprint };
  const oneTree = await buildGitTree(workspace, base.tree, [
    { type: "set", path: "a.txt", mode: "100644", content: "alpha\n" },
    { type: "set", path: "alpha.txt", mode: "100644", content: "alpha only\n" },
  ]);
  const one = {
    tree: oneTree,
    fingerprint: computeBaselineTreeFingerprint(baseline, oneTree),
  };
  const twoTree = await buildGitTree(workspace, oneTree, [
    { type: "set", path: "b.txt", mode: "100644", content: "beta\n" },
    { type: "set", path: "beta.txt", mode: "100644", content: "beta only\n" },
  ]);
  const two = {
    tree: twoTree,
    fingerprint: computeBaselineTreeFingerprint(baseline, twoTree),
  };
  await materializeTreeChange({
    workspaceRoot: workspace,
    fromTree: base.tree,
    toTree: two.tree,
  });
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
  const alphaPost =
    options.alphaPostFingerprint === undefined
      ? one
      : { tree: one.tree, fingerprint: options.alphaPostFingerprint };
  git(workspace, [
    "update-ref",
    applyTreeRefName(PLAN_ID, 1, "pre"),
    base.tree,
  ]);
  git(workspace, [
    "update-ref",
    applyTreeRefName(PLAN_ID, 1, "post"),
    alphaPost.tree,
  ]);
  git(workspace, ["update-ref", applyTreeRefName(PLAN_ID, 2, "pre"), one.tree]);
  git(workspace, [
    "update-ref",
    applyTreeRefName(PLAN_ID, 2, "post"),
    two.tree,
  ]);
  const records = new Records()
    .planStarted([alpha, beta], base)
    .nodeStarted("alpha", base)
    .nodeFinished("alpha")
    .apply({
      nodeId: "alpha",
      applyId: APPLY_ID_A,
      applySequence: 1,
      pre: base,
      post: alphaPost,
    })
    .nodeStarted("beta", one)
    .nodeFinished("beta")
    .apply({
      nodeId: "beta",
      applyId: APPLY_ID_B,
      applySequence: 2,
      pre: one,
      post: two,
    });
  if (options.includeFinish !== false) {
    records.graphFinished([
      { id: "alpha", applyStatus: "applied" },
      { id: "beta", applyStatus: "applied" },
    ]);
  }
  const scan = scanDelegationRecords(records.jsonl());
  if (scan.warnings.length > 0) {
    throw new Error(`Unexpected scan warnings: ${scan.warnings.join("; ")}`);
  }
  const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
    warnings: scan.warnings,
  });
  return { workspace, records, reconstructed, trees: { base, one, two } };
}

function appendedNodes(records: readonly GraphRecord[]): string[] {
  return records.map((record) =>
    record.type === "apply_rollback_finished" ? record.nodeId : record.type,
  );
}

function fixedClock(): { nowIso(): string } {
  let tick = 0;
  return {
    nowIso() {
      tick += 1;
      return at(100 + tick);
    },
  };
}

function rollbackOptions(
  fixture: AppliedFixture,
  overrides: Partial<RollbackGraphOptions> = {},
): RollbackGraphOptions {
  return {
    reconstruction: fixture.reconstructed,
    workspaceRoot: fixture.workspace,
    clock: fixedClock(),
    createRollbackId: () => ROLLBACK_ID,
    ...overrides,
  };
}

describe.skipIf(!gitAvailable)("graph rollback execution", () => {
  it("rolls back all applied nodes in reverse apply order and audits after graph_finished", async () => {
    const fixture = await createAppliedFixture();
    const appended: GraphRecord[] = [];
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );

    expect(result).toMatchObject({
      planId: PLAN_ID,
      rollbackId: ROLLBACK_ID,
      status: "rolled_back",
      applySequenceRange: [1, 2],
    });
    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta", "alpha"]);
    expect(result.steps.map((step) => step.status)).toEqual([
      "rolled_back",
      "rolled_back",
    ]);
    expect(
      appended.map((record) =>
        record.type === "apply_rollback_finished"
          ? {
              graphSeq: record.graphSeq,
              graphAttempt: record.graphAttempt,
              nodeId: record.nodeId,
              status: record.status,
              rollbackId: record.rollbackId,
              range: record.applySequenceRange,
            }
          : record.type,
      ),
    ).toEqual([
      {
        graphSeq: 13,
        graphAttempt: 1,
        nodeId: "beta",
        status: "rolled_back",
        rollbackId: ROLLBACK_ID,
        range: [1, 2],
      },
      {
        graphSeq: 14,
        graphAttempt: 1,
        nodeId: "alpha",
        status: "rolled_back",
        rollbackId: ROLLBACK_ID,
        range: [1, 2],
      },
    ]);

    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^base a\r?\n$/);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^base b\r?\n$/);
    expect(await pathExists(path.join(fixture.workspace, "alpha.txt"))).toBe(
      false,
    );
    expect(await pathExists(path.join(fixture.workspace, "beta.txt"))).toBe(
      false,
    );

    const rollbackDir = path.join(
      fixture.workspace,
      ...result.manifestRef.split("/").slice(0, -1),
    );
    for (const relative of [
      "rollback-manifest.json",
      "rollback.log",
      "reverse.patch",
      "apply-1/reverse.patch",
    ]) {
      const target = path.join(rollbackDir, ...relative.split("/"));
      expect(await pathExists(target)).toBe(true);
      if (process.platform !== "win32") {
        expect((await stat(target)).mode & 0o777).toBe(0o600);
      }
    }
    expect(
      await readdir(path.join(fixture.workspace, ".mini-agent", "tmp")).catch(
        () => [],
      ),
    ).toEqual([]);
  });

  it("rolls back applied changes when the workspace path contains spaces", async () => {
    const base = await mkdtemp(
      path.join(tmpdir(), "mini-agent-rollback-spaces-"),
    );
    root = base;
    const workspace = path.join(base, "repo with spaces");
    await initGitRepoAt(workspace, [
      { path: "a.txt", content: "base a\n" },
      { path: "b.txt", content: "base b\n" },
    ]);
    const fixture = await createAppliedFixture({ workspaceRoot: workspace });

    const result = await rollbackGraph(rollbackOptions(fixture));

    expect(result.status).toBe("rolled_back");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta", "alpha"]);
    expect(
      (await readFile(path.join(workspace, "a.txt"), "utf8")).replaceAll(
        "\r\n",
        "\n",
      ),
    ).toBe("base a\n");
    expect(
      (await readFile(path.join(workspace, "b.txt"), "utf8")).replaceAll(
        "\r\n",
        "\n",
      ),
    ).toBe("base b\n");
    expect(await pathExists(path.join(workspace, "alpha.txt"))).toBe(false);
    expect(await pathExists(path.join(workspace, "beta.txt"))).toBe(false);
    expect(
      await pathExists(path.join(workspace, ...result.manifestRef.split("/"))),
    ).toBe(true);
  });

  // POSIX boundary: Windows lacks Unix file modes and unrestricted symlink creation.
  it.skipIf(process.platform === "win32")(
    "rolls back applied Linux executable mode and relative symlink changes",
    async () => {
      const workspace = await createGitRepo("mini-agent-rollback-linux-", [
        { path: "script.sh", content: "#!/bin/sh\necho hi\n" },
        { path: "target.txt", content: "target\n" },
        { path: "other.txt", content: "other\n" },
      ]);
      root = workspace;
      await addTrackedSymlink(workspace, "link", "target.txt", {
        commitMessage: "tracked symlink",
      });
      git(workspace, ["checkout", "HEAD", "--", "link"]);
      const baseline = await captureBaseline({
        workspaceRoot: workspace,
        platform: "linux",
      });
      const base = { tree: baseline.tree, fingerprint: baseline.fingerprint };
      const scriptOid = git(workspace, ["rev-parse", "HEAD:script.sh"]);
      const linkOid = git(workspace, ["hash-object", "-w", "--stdin"], {
        input: "other.txt",
      });
      const postTree = await buildGitTree(workspace, base.tree, [
        { type: "set", path: "script.sh", mode: "100755", oid: scriptOid },
        { type: "set", path: "link", mode: "120000", oid: linkOid },
      ]);
      const post = {
        tree: postTree,
        fingerprint: computeBaselineTreeFingerprint(baseline, postTree),
      };
      await materializeTreeChange({
        workspaceRoot: workspace,
        fromTree: base.tree,
        toTree: post.tree,
        platform: "linux",
      });
      git(workspace, [
        "update-ref",
        applyTreeRefName(PLAN_ID, 1, "pre"),
        base.tree,
      ]);
      git(workspace, [
        "update-ref",
        applyTreeRefName(PLAN_ID, 1, "post"),
        post.tree,
      ]);
      const alpha: PlanStartedNode = {
        id: "alpha",
        type: "implementer",
        dependsOn: [],
        prompt: "Change mode and link.",
      };
      const records = new Records()
        .planStarted([alpha], base)
        .nodeStarted("alpha", base)
        .nodeFinished("alpha")
        .apply({
          nodeId: "alpha",
          applyId: APPLY_ID_A,
          applySequence: 1,
          pre: base,
          post,
        })
        .graphFinished([{ id: "alpha", applyStatus: "applied" }]);
      const scan = scanDelegationRecords(records.jsonl());
      expect(scan.warnings).toEqual([]);
      const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
        warnings: scan.warnings,
      });

      const result = await rollbackGraph(
        rollbackOptions(
          {
            workspace,
            records,
            reconstructed,
            trees: { base, one: post, two: post },
          },
          { platform: "linux" },
        ),
      );

      expect(result.status).toBe("rolled_back");
      expect(result.steps.map((step) => step.nodeId)).toEqual(["alpha"]);
      expect(
        (await lstat(path.join(workspace, "script.sh"))).mode & 0o111,
      ).toBe(0);
      expect((await lstat(path.join(workspace, "link"))).isSymbolicLink()).toBe(
        true,
      );
      expect(await readlink(path.join(workspace, "link"))).toBe("target.txt");
      expect(
        (await captureBaseline({ workspaceRoot: workspace, platform: "linux" }))
          .tree,
      ).toBe(base.tree);
    },
  );

  it("rolls back only the selected suffix with --from", async () => {
    const fixture = await createAppliedFixture();
    const result = await rollbackGraph(
      rollbackOptions(fixture, { fromNodeId: "beta" }),
    );

    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta"]);
    expect(result.applySequenceRange).toEqual([2, 2]);
    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^alpha\r?\n$/);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^base b\r?\n$/);
    expect(await pathExists(path.join(fixture.workspace, "alpha.txt"))).toBe(
      true,
    );
    expect(await pathExists(path.join(fixture.workspace, "beta.txt"))).toBe(
      false,
    );
  });

  it("refuses interrupted graphs and terminal graphs without applied nodes", async () => {
    const interrupted = await createAppliedFixture({ includeFinish: false });
    await expect(
      rollbackGraph(rollbackOptions(interrupted)),
    ).rejects.toMatchObject({ code: "graph_not_rollbackable" });

    const readOnly = new Records().records;
    readOnly.push({
      recordVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 1,
      at: at(1),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "auto",
      isolationMode: "none",
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes: [{ id: "scan", type: "explore", dependsOn: [], prompt: "Scan." }],
    });
    readOnly.push({
      recordVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 2,
      at: at(2),
      type: "node_started",
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
      kind: "read-only",
      resumed: false,
      startedAt: at(2),
    });
    readOnly.push({
      recordVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 3,
      at: at(3),
      type: "node_finished",
      nodeId: "scan",
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(2),
      finishedAt: at(3),
      durationMs: 1_000,
    });
    readOnly.push({
      recordVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 4,
      at: at(4),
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
      finishedAt: at(4),
      durationMs: 3_000,
      summary: `Plan ${PLAN_ID}: completed`,
    });
    const readOnlyRecords = readOnly;
    const scan = scanDelegationRecords(
      `${readOnlyRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
    );
    const reconstructed = reconstructGraph(scan.records, PLAN_ID);
    const workspace = await createGitRepo("mini-agent-rollback-none-");
    root = workspace;
    await expect(
      rollbackGraph({
        reconstruction: reconstructed,
        workspaceRoot: workspace,
      }),
    ).rejects.toMatchObject({ code: "nothing_to_rollback" });
  });

  it("records a conflict when the parent drifted and preserves the workspace", async () => {
    const fixture = await createAppliedFixture();
    await writeFiles(fixture.workspace, [
      { path: "b.txt", content: "external edit\n" },
    ]);
    const appended: GraphRecord[] = [];
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );

    expect(result.status).toBe("conflict");
    expect(result.steps).toEqual([
      expect.objectContaining({
        nodeId: "beta",
        status: "conflict",
        reason: "rollback_conflict",
        cause: "baseline_drift",
        conflictRef: expect.stringContaining("conflict.json"),
      }),
    ]);
    expect(result.restoration).toEqual({
      status: "restored",
      restoredNodeIds: [],
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      type: "apply_rollback_finished",
      nodeId: "beta",
      status: "conflict",
      reason: "rollback_conflict",
      conflictRef: expect.stringContaining("conflict.json"),
      applySequenceRange: [1, 2],
    });
    expect(await readFile(path.join(fixture.workspace, "b.txt"), "utf8")).toBe(
      "external edit\n",
    );
    const conflictRef = result.conflictRef;
    expect(conflictRef).not.toBeNull();
    const conflictPath = path.join(
      fixture.workspace,
      ...(conflictRef ?? "").split("/"),
    );
    expect(await pathExists(conflictPath)).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(conflictPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("restores the source tree when a reverse post-check mismatches", async () => {
    const fixture = await createAppliedFixture();
    let captures = 0;
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        captureBaseline: async (options) => {
          const baseline = await captureBaseline(options);
          captures += 1;
          return captures === 3
            ? { ...baseline, fingerprint: `bl1-${"9".repeat(64)}` }
            : baseline;
        },
      }),
    );

    expect(result.status).toBe("conflict");
    expect(result.steps).toEqual([
      expect.objectContaining({
        nodeId: "beta",
        status: "conflict",
        cause: "apply_race",
      }),
    ]);
    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^alpha\r?\n$/);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^beta\r?\n$/);
    expect(await pathExists(path.join(fixture.workspace, "beta.txt"))).toBe(
      true,
    );
  });

  it("restores already-reversed steps forward after a reverse conflict", async () => {
    const fixture = await createAppliedFixture({
      alphaPostFingerprint: `bl1-${"0".repeat(64)}`,
    });
    const appended: GraphRecord[] = [];
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );

    expect(result.status).toBe("conflict");
    expect(result.restoration).toEqual({
      status: "restored",
      restoredNodeIds: ["beta"],
    });
    expect(result.steps.map((step) => step.nodeId)).toEqual(["alpha"]);
    expect(appendedNodes(appended)).toEqual(["alpha"]);
    expect(
      appended.every(
        (record) =>
          record.type === "apply_rollback_finished" &&
          record.status === "conflict",
      ),
    ).toBe(true);
    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^alpha\r?\n$/);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^beta\r?\n$/);
    expect(await pathExists(path.join(fixture.workspace, "beta.txt"))).toBe(
      true,
    );
  });

  it("keeps reverse conflict state and audits still-reversed steps when forward restoration fails", async () => {
    const fixture = await createAppliedFixture({
      alphaPostFingerprint: `bl1-${"0".repeat(64)}`,
    });
    const appended: GraphRecord[] = [];
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
        materialize: async (options) => {
          if (
            options.fromTree === fixture.trees.one.tree &&
            options.toTree === fixture.trees.two.tree
          ) {
            throw new Error("injected forward restoration failure");
          }
          return materializeTreeChange(options);
        },
      }),
    );

    expect(result.status).toBe("conflict");
    expect(result.restoration).toMatchObject({
      status: "failed",
      restoredNodeIds: [],
      failedNodeId: "beta",
    });
    expect(result.steps.map((step) => [step.nodeId, step.status])).toEqual([
      ["beta", "rolled_back"],
      ["alpha", "conflict"],
    ]);
    expect(appendedNodes(appended)).toEqual(["beta", "alpha"]);
    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^alpha\r?\n$/);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^base b\r?\n$/);
    expect(await pathExists(path.join(fixture.workspace, "beta.txt"))).toBe(
      false,
    );
  });

  it("refuses with rollback_evidence_missing when private tree refs were purged", async () => {
    const fixture = await createAppliedFixture();
    git(fixture.workspace, [
      "update-ref",
      "-d",
      applyTreeRefName(PLAN_ID, 2, "post"),
    ]);
    const appended: GraphRecord[] = [];
    let caught: unknown;
    try {
      await rollbackGraph(
        rollbackOptions(fixture, {
          recordSink: async (record) => {
            appended.push(record);
          },
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({
      code: "graph_not_rollbackable",
      reason: "rollback_evidence_missing",
      details: {
        nodeId: "beta",
        applySequence: 2,
        kind: "post",
        ref: applyTreeRefName(PLAN_ID, 2, "post"),
      },
    });
    expect(appended).toEqual([]);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^beta\r?\n$/);
    expect(
      await pathExists(
        path.join(
          fixture.workspace,
          ".mini-agent",
          "delegation",
          PLAN_ID,
          "rollback",
        ),
      ),
    ).toBe(false);
  });

  it("refuses with rollback_evidence_mismatch when a private tree ref is altered", async () => {
    const fixture = await createAppliedFixture();
    git(fixture.workspace, [
      "update-ref",
      applyTreeRefName(PLAN_ID, 1, "pre"),
      fixture.trees.two.tree,
    ]);

    await expect(rollbackGraph(rollbackOptions(fixture))).rejects.toMatchObject(
      {
        code: "graph_not_rollbackable",
        reason: "rollback_evidence_mismatch",
        details: {
          nodeId: "alpha",
          applySequence: 1,
          kind: "pre",
          expectedTree: fixture.trees.base.tree,
          actualTree: fixture.trees.two.tree,
        },
      },
    );
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^beta\r?\n$/);
  });

  it("stops with run_lock_lost before touching the workspace or manifest", async () => {
    const fixture = await createAppliedFixture();
    let checks = 0;
    await expect(
      rollbackGraph(
        rollbackOptions(fixture, {
          lock: {
            async verify() {
              checks += 1;
              return checks <= 2;
            },
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "run_lock_lost" });
    expect(checks).toBeGreaterThan(2);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^beta\r?\n$/);
    expect(await pathExists(path.join(fixture.workspace, "beta.txt"))).toBe(
      true,
    );
  });

  it("exposes post-terminal rollback audit facts without changing apply status", async () => {
    const fixture = await createAppliedFixture();
    const appended: GraphRecord[] = [];
    await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );
    const combined = `${fixture.records.jsonl()}${appended.map((record) => JSON.stringify(record)).join("\n")}\n`;
    const scan = scanDelegationRecords(combined);
    expect(scan.warnings).toEqual([]);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });
    expect(reconstructed.status).toBe("completed");
    expect(reconstructed.rollbacks?.map((rollback) => rollback.nodeId)).toEqual(
      ["beta", "alpha"],
    );
    for (const node of reconstructed.nodes ?? []) {
      expect(node.apply?.status).toBe("applied");
    }
    expect(reconstructed.rollbacks?.[0]).toMatchObject({
      rollbackId: ROLLBACK_ID,
      status: "rolled_back",
      applySequenceRange: [1, 2],
    });
  });

  it("allows no second rollback once every applied node is already rolled back", async () => {
    const fixture = await createAppliedFixture();
    const appended: GraphRecord[] = [];
    await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );
    // Reconstruct from the audited records so rolled-back applies are not targets.
    const scan = scanDelegationRecords(
      `${fixture.records.jsonl()}${appended.map((record) => JSON.stringify(record)).join("\n")}\n`,
    );
    const reconstructed = reconstructGraph(scan.records, PLAN_ID);
    await expect(
      rollbackGraph({
        reconstruction: reconstructed,
        workspaceRoot: fixture.workspace,
      }),
    ).rejects.toMatchObject({ code: "nothing_to_rollback" });
    await expect(
      rollbackGraph(rollbackOptions(fixture, { fromNodeId: "unknown-node" })),
    ).rejects.toMatchObject({ code: "nothing_to_rollback" });
  });

  it("rolls back seeded suffix choices in a real git workspace and preserves drift conflicts", async () => {
    const fixture = await createAppliedFixture();
    const cases: Array<{
      readonly fromNodeId?: "alpha" | "beta";
      readonly drift: boolean;
    }> = [
      { drift: false },
      { fromNodeId: "beta", drift: false },
      { fromNodeId: "alpha", drift: true },
      { drift: true },
    ];
    for (const [index, entry] of cases.entries()) {
      const rollbackId = `rollback_${String(index + 1).padStart(26, "0")}`;
      const appended: GraphRecord[] = [];
      if (entry.drift) {
        await writeFiles(fixture.workspace, [
          { path: "b.txt", content: "external edit\n" },
        ]);
      }
      const result = await rollbackGraph(
        rollbackOptions(fixture, {
          createRollbackId: () => rollbackId,
          ...(entry.fromNodeId !== undefined
            ? { fromNodeId: entry.fromNodeId }
            : {}),
          recordSink: async (record) => {
            appended.push(record);
          },
        }),
      );

      let currentTree: string;
      if (entry.drift) {
        expect(result.status).toBe("conflict");
        expect(result.steps.map((step) => [step.nodeId, step.status])).toEqual([
          ["beta", "conflict"],
        ]);
        expect(appendedNodes(appended)).toEqual(["beta"]);
        expect(
          await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
        ).toBe("external edit\n");
        await writeFiles(fixture.workspace, [
          { path: "b.txt", content: "beta\n" },
        ]);
        currentTree = (
          await captureBaseline({ workspaceRoot: fixture.workspace })
        ).tree;
      } else {
        const expectedSteps =
          entry.fromNodeId === "beta" ? ["beta"] : ["beta", "alpha"];
        expect(result.status).toBe("rolled_back");
        expect(result.steps.map((step) => step.nodeId)).toEqual(expectedSteps);
        expect(
          result.steps.every((step) => step.status === "rolled_back"),
        ).toBe(true);
        expect(appendedNodes(appended)).toEqual(expectedSteps);
        const current = await captureBaseline({
          workspaceRoot: fixture.workspace,
        });
        expect(current.tree).toBe(
          entry.fromNodeId === "beta"
            ? fixture.trees.one.tree
            : fixture.trees.base.tree,
        );
        currentTree = current.tree;
      }

      await materializeTreeChange({
        workspaceRoot: fixture.workspace,
        fromTree: currentTree,
        toTree: fixture.trees.two.tree,
      });
      const reset = await captureBaseline({
        workspaceRoot: fixture.workspace,
      });
      expect(reset.tree).toBe(fixture.trees.two.tree);
      expect(reset.fingerprint).toBe(fixture.trees.two.fingerprint);
    }
  });
});

function manifestFor(input: {
  rollbackId: string;
  initialFingerprint: string;
  finalFingerprint: string;
  steps: Array<{
    nodeId: string;
    applyId: string;
    applySequence: number;
    status: "pending" | "in_progress" | "rolled_back";
    tree: { pre: string; post: string };
    fingerprint: { pre: string; post: string };
  }>;
}) {
  return {
    version: 1,
    policy: "delegation-rollback-v1",
    rollbackId: input.rollbackId,
    planId: PLAN_ID,
    status: "in_progress",
    startedAt: at(10),
    applySequenceRange: [1, 2],
    initialFingerprint: input.initialFingerprint,
    finalFingerprint: input.finalFingerprint,
    steps: input.steps.map((step) => ({
      nodeId: step.nodeId,
      applyId: step.applyId,
      applySequence: step.applySequence,
      attempt: 1,
      status: step.status,
      preTree: step.tree.pre,
      postTree: step.tree.post,
      preFingerprint: step.fingerprint.pre,
      postFingerprint: step.fingerprint.post,
      ...(step.status === "rolled_back"
        ? {
            startedAt: at(11),
            finishedAt: at(12),
            reason: "rolled_back",
            reversePatchRef: `.mini-agent/delegation/${PLAN_ID}/rollback/${input.rollbackId}/apply-${step.applySequence}/reverse.patch`,
          }
        : {}),
    })),
  };
}

describe.skipIf(!gitAvailable)("graph rollback manifest alignment", () => {
  it("aligns a completed interrupted rollback by auditing its steps", async () => {
    const fixture = await createAppliedFixture();
    await materializeTreeChange({
      workspaceRoot: fixture.workspace,
      fromTree: fixture.trees.two.tree,
      toTree: fixture.trees.base.tree,
    });
    const paths = rollbackArtifactPaths(PLAN_ID, PRIOR_ROLLBACK_ID);
    await writePrivateArtifactFile(
      fixture.workspace,
      paths.manifest,
      `${JSON.stringify(
        manifestFor({
          rollbackId: PRIOR_ROLLBACK_ID,
          initialFingerprint: fixture.trees.two.fingerprint,
          finalFingerprint: fixture.trees.base.fingerprint,
          steps: [
            {
              nodeId: "beta",
              applyId: APPLY_ID_B,
              applySequence: 2,
              status: "rolled_back",
              tree: {
                pre: fixture.trees.one.tree,
                post: fixture.trees.two.tree,
              },
              fingerprint: {
                pre: fixture.trees.one.fingerprint,
                post: fixture.trees.two.fingerprint,
              },
            },
            {
              nodeId: "alpha",
              applyId: APPLY_ID_A,
              applySequence: 1,
              status: "in_progress",
              tree: {
                pre: fixture.trees.base.tree,
                post: fixture.trees.one.tree,
              },
              fingerprint: {
                pre: fixture.trees.base.fingerprint,
                post: fixture.trees.one.fingerprint,
              },
            },
          ],
        }),
        null,
        2,
      )}\n`,
    );
    const appended: GraphRecord[] = [];
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        fromNodeId: "alpha",
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );

    expect(result).toMatchObject({
      rollbackId: PRIOR_ROLLBACK_ID,
      status: "rolled_back",
      aligned: true,
    });
    expect(result.steps.map((step) => step.nodeId)).toEqual(["beta", "alpha"]);
    expect(appendedNodes(appended)).toEqual(["beta", "alpha"]);
    const manifest = JSON.parse(
      await readFile(
        path.join(fixture.workspace, ...paths.manifest.split("/")),
        "utf8",
      ),
    ) as { status: string };
    expect(manifest.status).toBe("rolled_back");
    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^base a\r?\n$/);
  });

  it("discards an interrupted manifest at the initial fingerprint and rolls back fresh", async () => {
    const fixture = await createAppliedFixture();
    const paths = rollbackArtifactPaths(PLAN_ID, PRIOR_ROLLBACK_ID);
    await writePrivateArtifactFile(
      fixture.workspace,
      paths.manifest,
      `${JSON.stringify(
        manifestFor({
          rollbackId: PRIOR_ROLLBACK_ID,
          initialFingerprint: fixture.trees.two.fingerprint,
          finalFingerprint: fixture.trees.base.fingerprint,
          steps: [
            {
              nodeId: "beta",
              applyId: APPLY_ID_B,
              applySequence: 2,
              status: "pending",
              tree: {
                pre: fixture.trees.one.tree,
                post: fixture.trees.two.tree,
              },
              fingerprint: {
                pre: fixture.trees.one.fingerprint,
                post: fixture.trees.two.fingerprint,
              },
            },
            {
              nodeId: "alpha",
              applyId: APPLY_ID_A,
              applySequence: 1,
              status: "pending",
              tree: {
                pre: fixture.trees.base.tree,
                post: fixture.trees.one.tree,
              },
              fingerprint: {
                pre: fixture.trees.base.fingerprint,
                post: fixture.trees.one.fingerprint,
              },
            },
          ],
        }),
        null,
        2,
      )}\n`,
    );
    const appended: GraphRecord[] = [];
    const result = await rollbackGraph(
      rollbackOptions(fixture, {
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    );
    expect(result.rollbackId).toBe(ROLLBACK_ID);
    expect(result.status).toBe("rolled_back");
    expect(result.aligned).toBeUndefined();
    expect(appended).toHaveLength(2);
    const prior = JSON.parse(
      await readFile(
        path.join(fixture.workspace, ...paths.manifest.split("/")),
        "utf8",
      ),
    ) as { status: string };
    expect(prior.status).toBe("discarded");
    expect(
      await readFile(path.join(fixture.workspace, "a.txt"), "utf8"),
    ).toMatch(/^base a\r?\n$/);
  });

  it("refuses an ambiguous interrupted manifest without touching the workspace", async () => {
    const fixture = await createAppliedFixture();
    await materializeTreeChange({
      workspaceRoot: fixture.workspace,
      fromTree: fixture.trees.two.tree,
      toTree: fixture.trees.one.tree,
    });
    const paths = rollbackArtifactPaths(PLAN_ID, PRIOR_ROLLBACK_ID);
    await writePrivateArtifactFile(
      fixture.workspace,
      paths.manifest,
      `${JSON.stringify(
        manifestFor({
          rollbackId: PRIOR_ROLLBACK_ID,
          initialFingerprint: fixture.trees.two.fingerprint,
          finalFingerprint: fixture.trees.base.fingerprint,
          steps: [
            {
              nodeId: "beta",
              applyId: APPLY_ID_B,
              applySequence: 2,
              status: "rolled_back",
              tree: {
                pre: fixture.trees.one.tree,
                post: fixture.trees.two.tree,
              },
              fingerprint: {
                pre: fixture.trees.one.fingerprint,
                post: fixture.trees.two.fingerprint,
              },
            },
            {
              nodeId: "alpha",
              applyId: APPLY_ID_A,
              applySequence: 1,
              status: "pending",
              tree: {
                pre: fixture.trees.base.tree,
                post: fixture.trees.one.tree,
              },
              fingerprint: {
                pre: fixture.trees.base.fingerprint,
                post: fixture.trees.one.fingerprint,
              },
            },
          ],
        }),
        null,
        2,
      )}\n`,
    );
    const appended: GraphRecord[] = [];
    await expect(
      rollbackGraph(
        rollbackOptions(fixture, {
          recordSink: async (record) => {
            appended.push(record);
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "rollback_conflict",
      reason: "rollback_manifest_ambiguous",
    });
    expect(appended).toEqual([]);
    expect(
      await readFile(path.join(fixture.workspace, "b.txt"), "utf8"),
    ).toMatch(/^base b\r?\n$/);
    const manifest = JSON.parse(
      await readFile(
        path.join(fixture.workspace, ...paths.manifest.split("/")),
        "utf8",
      ),
    ) as { status: string };
    expect(manifest.status).toBe("in_progress");
  });
});
