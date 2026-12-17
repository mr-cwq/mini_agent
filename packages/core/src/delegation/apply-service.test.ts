import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApplyId } from "./apply-paths.js";
import { WorktreeApplyService } from "./apply-service.js";
import { captureBaseline } from "./baseline.js";
import {
  createGitRepo,
  gitAvailable,
  pathExists,
  writeFiles,
} from "./git-test-support.js";
import { createWorktree, type ManagedWorktree } from "./worktree.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
let root = "";

afterEach(async () => {
  if (root !== "") {
    await rm(root, { recursive: true, force: true });
    root = "";
  }
});

function identity() {
  return {
    planId: PLAN_ID,
    nodeId: "impl",
    attempt: 1,
    applyAttempt: 1,
    applyId: createApplyId(),
  };
}

async function worktreeFixture(): Promise<{
  root: string;
  worktree: ManagedWorktree;
  baseline: { tree: string; fingerprint: string };
}> {
  root = await createGitRepo("mini-agent-apply-service-", [
    { path: "a.txt", content: "a\n" },
    { path: "src/app.ts", content: "export const app = 1;\n" },
  ]);
  const baseline = await captureBaseline({ workspaceRoot: root });
  const worktree = await createWorktree({
    workspaceRoot: root,
    planId: PLAN_ID,
    nodeId: "impl",
    attempt: 1,
    baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
  });
  return {
    root,
    worktree,
    baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
  };
}

function factsFor(worktree: ManagedWorktree) {
  return {
    path: worktree.relativePath,
    nodeBaselineTree: worktree.baselineTree,
    baselineFingerprint: worktree.baselineFingerprint,
  };
}

describe.skipIf(!gitAvailable)("WorktreeApplyService", () => {
  it("returns empty for an unchanged worktree, writes skipped evidence, and executes a ready patch", async () => {
    const { root, worktree, baseline } = await worktreeFixture();
    const service = new WorktreeApplyService();

    const emptyIdentity = identity();
    const empty = await service.prepare({
      workspaceRoot: root,
      identity: emptyIdentity,
      worktree: factsFor(worktree),
    });
    expect(empty.kind).toBe("empty");
    if (empty.kind !== "empty") {
      return;
    }
    expect(empty.info.filesChanged).toBe(0);
    const emptyManifest = JSON.parse(
      await readFile(
        path.join(
          root,
          ...empty.info.patchRef
            .replace("/change.patch", "/apply-manifest.json")
            .split("/"),
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(emptyManifest).toMatchObject({
      status: "skipped",
      reason: "empty_patch",
    });

    await writeFiles(worktree.path, [{ path: "a.txt", content: "a2\n" }]);
    const readyIdentity = identity();
    const ready = await service.prepare({
      workspaceRoot: root,
      identity: readyIdentity,
      worktree: factsFor(worktree),
    });
    expect(ready.kind).toBe("ready");
    if (ready.kind !== "ready") {
      return;
    }
    expect(ready.info).toMatchObject({
      filesChanged: 1,
      insertions: 1,
      deletions: 1,
      baselineFingerprint: baseline.fingerprint,
    });
    expect(
      await pathExists(path.join(root, ...ready.info.patchRef.split("/"))),
    ).toBe(true);

    let preparedSeen = false;
    const result = await service.execute({
      workspaceRoot: root,
      identity: { ...readyIdentity, applySequence: 1 },
      baseline,
      onPrepared: async (prepared) => {
        preparedSeen = true;
        expect(prepared.preTree).toBe(baseline.tree);
        expect(prepared.filesChanged).toBe(1);
      },
    });
    expect(preparedSeen).toBe(true);
    expect(result.status).toBe("applied");
    if (result.status !== "applied") {
      return;
    }
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a2\r?\n$/,
    );
    expect(result.preTree).toBe(baseline.tree);
    expect(result.postFingerprint).not.toBe(baseline.fingerprint);
  });

  it("reports baseline drift and unsupported worktree changes as conflicts", async () => {
    const { root, worktree } = await worktreeFixture();
    const service = new WorktreeApplyService();
    await writeFiles(worktree.path, [{ path: "a.txt", content: "a2\n" }]);
    await writeFiles(root, [{ path: "a.txt", content: "external\n" }]);

    const driftIdentity = identity();
    const drift = await service.prepare({
      workspaceRoot: root,
      identity: driftIdentity,
      worktree: factsFor(worktree),
    });
    expect(drift).toMatchObject({
      kind: "conflict",
      reason: "baseline_drift",
      errorCode: "baseline_drift",
      conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/apply-1/conflict.json`,
    });
    if (drift.kind !== "conflict" || drift.conflictRef === null) {
      return;
    }
    const conflict = JSON.parse(
      await readFile(path.join(root, ...drift.conflictRef.split("/")), "utf8"),
    ) as Record<string, unknown>;
    expect(conflict).toMatchObject({
      reason: "baseline_drift",
      errorCode: "baseline_drift",
    });
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("external\n");

    await writeFiles(worktree.path, [
      { path: "a.txt", content: "a\n" },
      { path: ".env", content: "SECRET=1\n" },
    ]);
    const excludedIdentity = { ...identity(), applyAttempt: 2 };
    const excluded = await service.prepare({
      workspaceRoot: root,
      identity: excludedIdentity,
      worktree: factsFor(worktree),
    });
    expect(excluded).toMatchObject({
      kind: "conflict",
      reason: "unsupported_excluded_path",
      errorCode: "apply_conflict",
      conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/apply-2/conflict.json`,
    });
  });

  it("maps a missing worktree to failed/worktree_missing", async () => {
    const { root, worktree } = await worktreeFixture();
    const service = new WorktreeApplyService();
    await rm(worktree.path, { recursive: true, force: true });

    const result = await service.prepare({
      workspaceRoot: root,
      identity: identity(),
      worktree: factsFor(worktree),
    });
    expect(result).toMatchObject({
      kind: "failed",
      reason: "worktree_missing",
      errorCode: "worktree_missing",
    });
    if (result.kind !== "failed") {
      return;
    }
    expect(result.patchRef).toBeUndefined();
    expect(
      await pathExists(
        path.join(
          root,
          ".mini-agent",
          "delegation",
          PLAN_ID,
          "node-impl",
          "attempt-1",
          "apply-1",
          "apply-manifest.json",
        ),
      ),
    ).toBe(true);
  });
});
