import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ApplyExecutionOutcome,
  type ApplyIdentity,
  checkApplyDrift,
  recordApplyConflict,
  stageThenLandApply,
} from "./apply.js";
import {
  applyArtifactPaths,
  applyTreeRefName,
  createApplyId,
} from "./apply-paths.js";
import { captureBaseline, type WorkspaceBaseline } from "./baseline.js";
import {
  addTrackedSymlink,
  buildGitTree,
  createGitRepo,
  git,
  gitAvailable,
  hasGitRef,
  initGitRepoAt,
  pathExists,
  writeFiles,
} from "./git-test-support.js";
import {
  type ChangePatch,
  generateRollbackPatches,
  generateTreePatch,
} from "./patch.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
let root = "";

function normalize(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

afterEach(async () => {
  if (root !== "") {
    await rm(root, { recursive: true, force: true });
    root = "";
  }
});

function identity(
  seq: number,
  overrides: Partial<ApplyIdentity> = {},
): ApplyIdentity {
  return {
    planId: PLAN_ID,
    nodeId: "impl",
    attempt: 1,
    applyAttempt: 1,
    applyId: createApplyId(),
    applySequence: seq,
    ...overrides,
  };
}

function baselineFacts(baseline: WorkspaceBaseline) {
  return { tree: baseline.tree, fingerprint: baseline.fingerprint };
}

async function preparePatch(
  repo: string,
  baseline: WorkspaceBaseline,
  ops: Parameters<typeof buildGitTree>[2],
): Promise<ChangePatch> {
  const resultTree = await buildGitTree(repo, baseline.tree, ops);
  return generateTreePatch({
    workspaceRoot: repo,
    fromTree: baseline.tree,
    toTree: resultTree,
  });
}

async function expectConflict(
  outcome: ApplyExecutionOutcome,
  reason: string,
  errorCode: string,
): Promise<Extract<ApplyExecutionOutcome, { status: "conflict" }>> {
  expect(outcome.status, JSON.stringify(outcome)).toBe("conflict");
  if (outcome.status !== "conflict") {
    throw new Error(`Expected conflict, got ${outcome.status}`);
  }
  expect(outcome).toMatchObject({
    reason,
    errorCode,
  });
  return outcome;
}

describe.skipIf(!gitAvailable)("stageThenLandApply", () => {
  it("lands a clean patch, writes immutable evidence and private refs, and leaves the real index untouched", async () => {
    root = await createGitRepo("mini-agent-apply-clean-", [
      { path: "README.md", content: "root\n" },
      { path: "src/app.ts", content: "export const app = 1;\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      {
        type: "set",
        path: "README.md",
        mode: "100644",
        content: "root changed\n",
      },
      {
        type: "set",
        path: "src/app.ts",
        mode: "100644",
        content: "export const app = 2;\n",
      },
      { type: "set", path: "added.txt", mode: "100644", content: "added\n" },
    ]);
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const headBefore = git(root, ["rev-parse", "HEAD"]);
    const id = identity(1);
    let preparedSeen = false;

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
      async onPrepared(prepared) {
        preparedSeen = true;
        expect(
          await readFile(path.join(root, "src", "app.ts"), "utf8"),
        ).toMatch(/app = 1/);
        expect(await readFile(path.join(root, ".git", "index"))).toEqual(
          indexBefore,
        );
        expect(hasGitRef(root, applyTreeRefName(PLAN_ID, 1, "pre"))).toBe(true);
        expect(hasGitRef(root, applyTreeRefName(PLAN_ID, 1, "post"))).toBe(
          true,
        );
        const manifest = JSON.parse(
          await readFile(
            path.join(root, ...prepared.manifestRef.split("/")),
            "utf8",
          ),
        ) as Record<string, unknown>;
        expect(manifest).toMatchObject({
          status: "prepared",
          preTree: baseline.tree,
          postTree: prepared.postTree,
        });
      },
    });

    expect(preparedSeen).toBe(true);
    expect(outcome.status).toBe("applied");
    if (outcome.status !== "applied") {
      return;
    }
    expect(outcome).toMatchObject({
      preTree: baseline.tree,
      preFingerprint: baseline.fingerprint,
      postTree: patch.toTree,
      filesChanged: 3,
      patchRef: applyArtifactPaths(id).patch,
      manifestRef: applyArtifactPaths(id).manifest,
      logRef: applyArtifactPaths(id).log,
    });
    expect(outcome.postFingerprint).toMatch(/^bl1-[0-9a-f]{64}$/);
    expect(outcome.postFingerprint).not.toBe(baseline.fingerprint);
    expect(outcome.warnings).toEqual([]);

    expect(
      normalize(await readFile(path.join(root, "src", "app.ts"), "utf8")),
    ).toBe("export const app = 2;\n");
    expect(
      normalize(await readFile(path.join(root, "added.txt"), "utf8")),
    ).toBe("added\n");
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(git(root, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(root, ["rev-parse", applyTreeRefName(PLAN_ID, 1, "pre")])).toBe(
      baseline.tree,
    );
    expect(git(root, ["rev-parse", applyTreeRefName(PLAN_ID, 1, "post")])).toBe(
      patch.toTree,
    );

    const paths = applyArtifactPaths(id);
    const manifest = JSON.parse(
      await readFile(path.join(root, ...paths.manifest.split("/")), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      version: 1,
      policy: "delegation-apply-v1",
      applyId: id.applyId,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      applyAttempt: 1,
      applySequence: 1,
      status: "applied",
      preTree: baseline.tree,
      preFingerprint: baseline.fingerprint,
      postTree: patch.toTree,
      postFingerprint: outcome.postFingerprint,
      patchRef: paths.patch,
      patchHash: patch.patchHash,
      filesChanged: 3,
      conflictRef: null,
    });
    expect(
      await readFile(path.join(root, ...paths.patch.split("/")), "utf8"),
    ).toBe(patch.patch);
    const log = await readFile(
      path.join(root, ...paths.log.split("/")),
      "utf8",
    );
    expect(log).toContain("git apply --cached --3way: ok");
    expect(log).toContain("applied");
    expect(
      await pathExists(path.join(root, ...paths.conflict.split("/"))),
    ).toBe(false);
    if (process.platform !== "win32") {
      for (const file of [paths.patch, paths.manifest, paths.log]) {
        expect(
          (await stat(path.join(root, ...file.split("/")))).mode & 0o777,
        ).toBe(0o600);
      }
    }
  });

  it("applies a clean patch when the workspace path contains spaces", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "mini-agent-apply-spaces-"));
    root = base;
    const repo = path.join(base, "repo with spaces");
    await initGitRepoAt(repo, [
      { path: "a.txt", content: "a\n" },
      { path: "nested/file.txt", content: "nested\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: repo });
    const patch = await preparePatch(repo, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
      {
        type: "set",
        path: "dir with spaces/new file.txt",
        mode: "100644",
        content: "new\n",
      },
    ]);
    const indexBefore = await readFile(path.join(repo, ".git", "index"));
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: repo,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
    });

    expect(outcome.status).toBe("applied");
    if (outcome.status !== "applied") {
      return;
    }
    expect(outcome).toMatchObject({
      status: "applied",
      preTree: baseline.tree,
      postTree: patch.toTree,
      filesChanged: 2,
    });
    expect(normalize(await readFile(path.join(repo, "a.txt"), "utf8"))).toBe(
      "a2\n",
    );
    expect(
      normalize(
        await readFile(
          path.join(repo, "dir with spaces", "new file.txt"),
          "utf8",
        ),
      ),
    ).toBe("new\n");
    expect(await readFile(path.join(repo, ".git", "index"))).toEqual(
      indexBefore,
    );
    const paths = applyArtifactPaths(id);
    expect(
      await pathExists(path.join(repo, ...paths.manifest.split("/"))),
    ).toBe(true);
    expect(await pathExists(path.join(repo, ...paths.patch.split("/")))).toBe(
      true,
    );
  });

  it("does not materialize when the prepared durability hook rejects", async () => {
    root = await createGitRepo("mini-agent-apply-hook-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
    ]);
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    let hookCalls = 0;

    await expect(
      stageThenLandApply({
        workspaceRoot: root,
        identity: { ...identity(1), applySequence: 1 },
        baseline: baselineFacts(baseline),
        patch,
        async onPrepared() {
          hookCalls += 1;
          throw new Error("session lost");
        },
      }),
    ).rejects.toThrow("session lost");

    expect(hookCalls).toBe(1);
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(hasGitRef(root, applyTreeRefName(PLAN_ID, 1, "pre"))).toBe(true);
    expect(hasGitRef(root, applyTreeRefName(PLAN_ID, 1, "post"))).toBe(true);
  });

  it("reports baseline drift before materialization and preserves the external change", async () => {
    root = await createGitRepo("mini-agent-apply-drift-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
    ]);
    await writeFile(path.join(root, "a.txt"), "external\n", "utf8");
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
    });

    const conflict = await expectConflict(
      outcome,
      "baseline_drift",
      "baseline_drift",
    );
    expect(conflict.errorCode).toBe("baseline_drift");
    expect(conflict.details).toMatchObject({
      expectedTree: baseline.tree,
      expectedFingerprint: baseline.fingerprint,
    });
    expect(conflict.details?.changedPaths).toContain("a.txt");
    expect(conflict.conflictRef).toBe(applyArtifactPaths(id).conflict);
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("external\n");
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(hasGitRef(root, applyTreeRefName(PLAN_ID, 1, "pre"))).toBe(false);
    const conflictArtifact = JSON.parse(
      await readFile(
        path.join(root, ...conflict.conflictRef.split("/")),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(conflictArtifact).toMatchObject({
      reason: "baseline_drift",
      errorCode: "baseline_drift",
    });
    const paths = applyArtifactPaths(id);
    const manifest = JSON.parse(
      await readFile(path.join(root, ...paths.manifest.split("/")), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      status: "conflict",
      conflictRef: paths.conflict,
    });
  });

  it("reports merge conflict without touching the working tree or real index", async () => {
    root = await createGitRepo("mini-agent-apply-conflict-", [
      { path: "conflict.txt", content: "ours\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const baseTree = await buildGitTree(root, undefined, [
      { type: "set", path: "conflict.txt", mode: "100644", content: "base\n" },
    ]);
    const resultTree = await buildGitTree(root, baseTree, [
      {
        type: "set",
        path: "conflict.txt",
        mode: "100644",
        content: "theirs\n",
      },
    ]);
    const patch = await generateTreePatch({
      workspaceRoot: root,
      fromTree: baseTree,
      toTree: resultTree,
    });
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
    });

    const conflict = await expectConflict(
      outcome,
      "merge_conflict",
      "apply_conflict",
    );
    expect(conflict.errorCode).toBe("apply_conflict");
    expect(conflict.conflictRef).toBe(applyArtifactPaths(id).conflict);
    expect(await readFile(path.join(root, "conflict.txt"), "utf8")).toBe(
      "ours\n",
    );
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(git(root, ["status", "--porcelain"])).not.toContain("conflict.txt");
    const artifact = JSON.parse(
      await readFile(
        path.join(root, ...conflict.conflictRef.split("/")),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(artifact).toMatchObject({
      reason: "merge_conflict",
      errorCode: "apply_conflict",
    });
    expect(Array.isArray(artifact.conflictPaths)).toBe(true);
  });

  it("reports a rejected patch distinctly and preserves evidence", async () => {
    root = await createGitRepo("mini-agent-apply-reject-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const generated = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
    ]);
    const corrupt: ChangePatch = {
      ...generated,
      patch: "this is not a valid patch\n",
      patchHash: `sha256-${"0".repeat(64)}`,
    };
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch: corrupt,
    });

    const conflict = await expectConflict(
      outcome,
      "patch_rejected",
      "apply_conflict",
    );
    expect(conflict.errorCode).toBe("apply_conflict");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(
      await pathExists(
        path.join(root, ...applyArtifactPaths(id).conflict.split("/")),
      ),
    ).toBe(true);
  });

  it("restores the pre-image after materialization failure", async () => {
    root = await createGitRepo("mini-agent-apply-materialize-", [
      { path: "a.txt", content: "a\n" },
      { path: "dir/keep.txt", content: "keep\n" },
      { path: ".gitignore", content: "dir/ignored.txt\n" },
    ]);
    await mkdir(path.join(root, "dir"), { recursive: true });
    await writeFile(path.join(root, "dir", "ignored.txt"), "ignored\n", "utf8");
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
      { type: "remove", path: "dir/keep.txt" },
      {
        type: "set",
        path: "dir",
        mode: "100644",
        content: "file-replaces-dir\n",
      },
    ]);
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
    });

    const conflict = await expectConflict(
      outcome,
      "materialize_failed",
      "apply_conflict",
    );
    expect(conflict.errorCode).toBe("apply_conflict");
    expect(conflict.details?.cause).toBe("materialize_failed");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
    expect(
      normalize(await readFile(path.join(root, "dir", "keep.txt"), "utf8")),
    ).toBe("keep\n");
    expect(
      normalize(await readFile(path.join(root, "dir", "ignored.txt"), "utf8")),
    ).toBe("ignored\n");
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(
      await pathExists(
        path.join(root, ...applyArtifactPaths(id).conflict.split("/")),
      ),
    ).toBe(true);
  });

  it("reports apply race when the parent changes during materialization without auto-restoring", async () => {
    root = await createGitRepo("mini-agent-apply-race-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
    ]);
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    let captureCalls = 0;
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
      async captureBaseline(options) {
        captureCalls += 1;
        if (captureCalls === 2) {
          await writeFile(
            path.join(options.workspaceRoot, "external.txt"),
            "race\n",
            "utf8",
          );
        }
        return captureBaseline(options);
      },
    });

    const conflict = await expectConflict(
      outcome,
      "apply_race",
      "apply_conflict",
    );
    expect(conflict.details?.cause).toBe("post_fingerprint_mismatch");
    expect(normalize(await readFile(path.join(root, "a.txt"), "utf8"))).toBe(
      "a2\n",
    );
    expect(
      normalize(await readFile(path.join(root, "external.txt"), "utf8")),
    ).toBe("race\n");
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(
      await pathExists(
        path.join(root, ...applyArtifactPaths(id).conflict.split("/")),
      ),
    ).toBe(true);
  });

  it("reports I/O failure distinctly without a conflict artifact", async () => {
    root = await createGitRepo("mini-agent-apply-io-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
    ]);
    await rm(path.join(root, ".mini-agent", "tmp"), {
      recursive: true,
      force: true,
    });
    await writeFile(path.join(root, ".mini-agent", "tmp"), "blocked\n", "utf8");
    const id = identity(1);

    const outcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...id, applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch,
    });

    expect(outcome.status).toBe("failed");
    if (outcome.status !== "failed") {
      return;
    }
    expect(outcome.reason).toBe("io_error");
    expect(outcome.errorCode).toBe("apply_failed");
    expect(outcome.details?.cause).toBe("agent_state_unsafe");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
    const paths = applyArtifactPaths(id);
    expect(
      await pathExists(path.join(root, ...paths.manifest.split("/"))),
    ).toBe(true);
    expect(
      await pathExists(path.join(root, ...paths.conflict.split("/"))),
    ).toBe(false);
  });

  it("checks drift through the shared helper", async () => {
    root = await createGitRepo("mini-agent-apply-drift-check-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    await expect(
      checkApplyDrift({
        workspaceRoot: root,
        baseline: baselineFacts(baseline),
      }),
    ).resolves.toMatchObject({ ok: true });

    await writeFiles(root, [{ path: "new.txt", content: "new\n" }]);
    const drift = await checkApplyDrift({
      workspaceRoot: root,
      baseline: baselineFacts(baseline),
    });
    expect(drift).toMatchObject({
      ok: false,
      reason: "baseline_drift",
      details: { changedPaths: ["new.txt"] },
    });
  });

  it("applies a reverse rollback patch cleanly and restores the pre-image", async () => {
    root = await createGitRepo("mini-agent-apply-rollback-", [
      { path: "a.txt", content: "a\n" },
      { path: "b.txt", content: "b\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const postTree = await buildGitTree(root, baseline.tree, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
      { type: "set", path: "new.txt", mode: "100644", content: "new\n" },
    ]);
    const patches = await generateRollbackPatches({
      workspaceRoot: root,
      preTree: baseline.tree,
      postTree,
    });
    const forward = await stageThenLandApply({
      workspaceRoot: root,
      identity: { ...identity(1), applySequence: 1 },
      baseline: baselineFacts(baseline),
      patch: patches.forward,
    });
    expect(forward.status).toBe("applied");
    if (forward.status !== "applied") {
      return;
    }
    const indexBefore = await readFile(path.join(root, ".git", "index"));

    const reverse = await stageThenLandApply({
      workspaceRoot: root,
      identity: {
        ...identity(2, { nodeId: "rollback" }),
        applySequence: 2,
      },
      baseline: {
        tree: forward.postTree,
        fingerprint: forward.postFingerprint,
      },
      patch: patches.reverse,
    });

    expect(reverse.status).toBe("applied");
    if (reverse.status !== "applied") {
      return;
    }
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
    expect(await readFile(path.join(root, "b.txt"), "utf8")).toMatch(
      /^b\r?\n$/,
    );
    expect(await pathExists(path.join(root, "new.txt"))).toBe(false);
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );

    const restored = await stageThenLandApply({
      workspaceRoot: root,
      identity: {
        ...identity(3, { nodeId: "restore" }),
        applySequence: 3,
      },
      baseline: {
        tree: reverse.postTree,
        fingerprint: reverse.postFingerprint,
      },
      patch: patches.forward,
    });
    expect(restored.status).toBe("applied");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a2\r?\n$/,
    );
    expect(await readFile(path.join(root, "new.txt"), "utf8")).toMatch(
      /^new\r?\n$/,
    );
  });

  it("reports reverse-direction merge conflict and apply race through the same primitive", async () => {
    root = await createGitRepo("mini-agent-apply-reverse-conflict-", [
      { path: "conflict.txt", content: "ours\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const baseTree = await buildGitTree(root, undefined, [
      { type: "set", path: "conflict.txt", mode: "100644", content: "base\n" },
    ]);
    const otherTree = await buildGitTree(root, baseTree, [
      {
        type: "set",
        path: "conflict.txt",
        mode: "100644",
        content: "theirs\n",
      },
    ]);
    const patches = await generateRollbackPatches({
      workspaceRoot: root,
      preTree: baseTree,
      postTree: otherTree,
    });
    const conflictOutcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: {
        ...identity(1, { nodeId: "rollback" }),
        applySequence: 1,
      },
      baseline: baselineFacts(baseline),
      patch: patches.reverse,
    });
    await expectConflict(conflictOutcome, "merge_conflict", "apply_conflict");

    root = await createGitRepo("mini-agent-apply-reverse-race-", [
      { path: "a.txt", content: "post\n" },
    ]);
    const postBaseline = await captureBaseline({ workspaceRoot: root });
    const preTree = await buildGitTree(root, postBaseline.tree, [
      { type: "set", path: "a.txt", mode: "100644", content: "pre\n" },
    ]);
    const reversePatches = await generateRollbackPatches({
      workspaceRoot: root,
      preTree,
      postTree: postBaseline.tree,
    });
    let captureCalls = 0;
    const raceOutcome = await stageThenLandApply({
      workspaceRoot: root,
      identity: {
        ...identity(2, { nodeId: "rollback" }),
        applySequence: 2,
      },
      baseline: baselineFacts(postBaseline),
      patch: reversePatches.reverse,
      async captureBaseline(options) {
        captureCalls += 1;
        if (captureCalls === 2) {
          await writeFile(
            path.join(options.workspaceRoot, "external.txt"),
            "race\n",
            "utf8",
          );
        }
        return captureBaseline(options);
      },
    });
    await expectConflict(raceOutcome, "apply_race", "apply_conflict");
  });

  it.skipIf(process.platform === "win32")(
    "materializes Linux executable mode and relative symlink changes",
    async () => {
      root = await createGitRepo("mini-agent-apply-linux-", [
        { path: "script.sh", content: "#!/bin/sh\necho hi\n" },
        { path: "target.txt", content: "target\n" },
        { path: "other.txt", content: "other\n" },
      ]);
      await addTrackedSymlink(root, "link", "target.txt", {
        commitMessage: "tracked symlink",
      });
      git(root, ["checkout", "HEAD", "--", "link"]);
      const baseline = await captureBaseline({
        workspaceRoot: root,
        platform: "linux",
      });
      const scriptOid = git(root, ["rev-parse", "HEAD:script.sh"]);
      const linkOid = git(root, ["hash-object", "-w", "--stdin"], {
        input: "other.txt",
      });
      const resultTree = await buildGitTree(root, baseline.tree, [
        { type: "set", path: "script.sh", mode: "100755", oid: scriptOid },
        { type: "set", path: "link", mode: "120000", oid: linkOid },
      ]);
      const patch = await generateTreePatch({
        workspaceRoot: root,
        fromTree: baseline.tree,
        toTree: resultTree,
        platform: "linux",
      });
      const indexBefore = await readFile(path.join(root, ".git", "index"));

      const outcome = await stageThenLandApply({
        workspaceRoot: root,
        identity: { ...identity(1), applySequence: 1 },
        baseline: baselineFacts(baseline),
        patch,
        platform: "linux",
      });

      expect(outcome.status).toBe("applied");
      expect((await lstat(path.join(root, "script.sh"))).mode & 0o111).not.toBe(
        0,
      );
      expect((await lstat(path.join(root, "link"))).isSymbolicLink()).toBe(
        true,
      );
      expect(await readlink(path.join(root, "link"))).toBe("other.txt");
      expect(await readFile(path.join(root, ".git", "index"))).toEqual(
        indexBefore,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "applies and reverses Linux rollback patches with mode and symlink changes",
    async () => {
      root = await createGitRepo("mini-agent-apply-rollback-linux-", [
        { path: "script.sh", content: "#!/bin/sh\necho hi\n" },
        { path: "target.txt", content: "target\n" },
        { path: "other.txt", content: "other\n" },
      ]);
      await addTrackedSymlink(root, "link", "target.txt", {
        commitMessage: "tracked symlink",
      });
      git(root, ["checkout", "HEAD", "--", "link"]);
      const baseline = await captureBaseline({
        workspaceRoot: root,
        platform: "linux",
      });
      const scriptOid = git(root, ["rev-parse", "HEAD:script.sh"]);
      const linkOid = git(root, ["hash-object", "-w", "--stdin"], {
        input: "other.txt",
      });
      const postTree = await buildGitTree(root, baseline.tree, [
        { type: "set", path: "script.sh", mode: "100755", oid: scriptOid },
        { type: "set", path: "link", mode: "120000", oid: linkOid },
      ]);
      const patches = await generateRollbackPatches({
        workspaceRoot: root,
        preTree: baseline.tree,
        postTree,
        platform: "linux",
      });

      const forward = await stageThenLandApply({
        workspaceRoot: root,
        identity: { ...identity(1), applySequence: 1 },
        baseline: baselineFacts(baseline),
        patch: patches.forward,
        platform: "linux",
      });
      expect(forward.status).toBe("applied");
      if (forward.status !== "applied") {
        return;
      }
      expect((await lstat(path.join(root, "script.sh"))).mode & 0o111).not.toBe(
        0,
      );
      expect(await readlink(path.join(root, "link"))).toBe("other.txt");

      const reverse = await stageThenLandApply({
        workspaceRoot: root,
        identity: {
          ...identity(2, { nodeId: "rollback" }),
          applySequence: 2,
        },
        baseline: {
          tree: forward.postTree,
          fingerprint: forward.postFingerprint,
        },
        patch: patches.reverse,
        platform: "linux",
      });
      expect(reverse.status).toBe("applied");
      expect((await lstat(path.join(root, "script.sh"))).mode & 0o111).toBe(0);
      expect(await readlink(path.join(root, "link"))).toBe("target.txt");
    },
  );

  it("records a standalone conflict evidence bundle for pre-start conflicts", async () => {
    root = await createGitRepo("mini-agent-apply-record-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const patch = await preparePatch(root, baseline, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
    ]);
    const id = identity(1);

    const recorded = await recordApplyConflict({
      workspaceRoot: root,
      identity: id,
      patch,
      reason: "unsupported_excluded_path",
      message: "Tracked excluded path changed.",
      details: { cause: "excluded_path_changed", paths: [".env"] },
      log: "pre-start conflict\n",
    });

    expect(recorded.conflictRef).toBe(applyArtifactPaths(id).conflict);
    expect(recorded.manifest).toMatchObject({
      status: "conflict",
      conflictRef: applyArtifactPaths(id).conflict,
      reason: "unsupported_excluded_path",
    });
    expect(recorded.conflict).toMatchObject({
      reason: "unsupported_excluded_path",
      errorCode: "apply_conflict",
      patchRef: applyArtifactPaths(id).patch,
    });
    const conflict = JSON.parse(
      await readFile(
        path.join(root, ...recorded.conflictRef.split("/")),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(conflict).toMatchObject({
      reason: "unsupported_excluded_path",
      details: { cause: "excluded_path_changed" },
    });
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
  });
});
