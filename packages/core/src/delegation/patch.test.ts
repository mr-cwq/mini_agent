import { lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureBaseline } from "./baseline.js";
import {
  addTrackedSymlink,
  buildGitTree,
  createGitRepo,
  git,
  gitAvailable,
  writeFiles,
} from "./git-test-support.js";
import {
  generateRollbackPatches,
  generateTreePatch,
  generateWorktreeChangePatch,
  PATCH_HASH_PATTERN,
  PatchError,
} from "./patch.js";
import { createWorktree } from "./worktree.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
let root = "";

afterEach(async () => {
  if (root !== "") {
    await rm(root, { recursive: true, force: true });
    root = "";
  }
});

function headTree(repo: string): string {
  return git(repo, ["rev-parse", "HEAD^{tree}"]);
}

async function expectPatchError(
  promise: Promise<unknown>,
  expected: {
    reason: string;
    cause?: string;
  },
): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PatchError);
  expect(error).toMatchObject({ reason: expected.reason });
  if (expected.cause !== undefined) {
    expect((error as PatchError).details.cause).toBe(expected.cause);
  }
}

describe.skipIf(!gitAvailable)("generateTreePatch", () => {
  it("generates a deterministic patch for text, binary, and rename changes without touching HEAD or the real index", async () => {
    root = await createGitRepo("mini-agent-patch-", [
      { path: "a.txt", content: "a\n" },
      { path: "b.txt", content: "b\n" },
      { path: "old.txt", content: "rename me\n" },
    ]);
    const base = headTree(root);
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const headBefore = git(root, ["rev-parse", "HEAD"]);
    const result = await buildGitTree(root, base, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
      { type: "remove", path: "b.txt" },
      { type: "set", path: "new.txt", mode: "100644", content: "new\n" },
      { type: "remove", path: "old.txt" },
      {
        type: "set",
        path: "renamed.txt",
        mode: "100644",
        content: "rename me\n",
      },
      {
        type: "set",
        path: "assets/logo.bin",
        mode: "100644",
        content: "\u0000\u0001\u0002binary\u0000",
      },
    ]);

    const first = await generateTreePatch({
      workspaceRoot: root,
      fromTree: base,
      toTree: result,
    });
    const second = await generateTreePatch({
      workspaceRoot: root,
      fromTree: base,
      toTree: result,
    });

    expect(first.empty).toBe(false);
    expect(first.patchHash).toMatch(PATCH_HASH_PATTERN);
    expect(second.patchHash).toBe(first.patchHash);
    expect(second.patch).toBe(first.patch);
    expect(first.patch).toContain("GIT binary patch");
    expect(first.patch).not.toContain("rename from old.txt");
    expect(first.summary.filesChanged).toBe(6);
    expect(first.summary.binaryFiles).toEqual(["assets/logo.bin"]);
    expect(
      first.summary.files.find((file) => file.path === "assets/logo.bin")
        ?.binary,
    ).toBe(true);
    expect(
      first.summary.files.find((file) => file.path === "old.txt")?.change,
    ).toBe("delete");
    expect(
      first.summary.files.find((file) => file.path === "renamed.txt")?.change,
    ).toBe("add");
    expect(
      first.summary.files.find((file) => file.path === "a.txt")?.change,
    ).toBe("modify");
    expect(first.patchBytes).toBeGreaterThan(0);
    expect(first.compressedBytes).toBeGreaterThan(0);

    expect(git(root, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    expect(git(root, ["status", "--porcelain"])).toBe("");
  });

  it("returns an empty patch when the result tree matches the node baseline", async () => {
    root = await createGitRepo();
    const base = headTree(root);

    const patch = await generateTreePatch({
      workspaceRoot: root,
      fromTree: base,
      toTree: base,
    });

    expect(patch).toMatchObject({
      empty: true,
      fromTree: base,
      toTree: base,
      patch: "",
      patchBytes: 0,
    });
    expect(patch.patchHash).toMatch(PATCH_HASH_PATTERN);
    expect(patch.summary).toMatchObject({
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      binaryFiles: [],
      modeChanges: [],
      symlinks: [],
      warnings: [],
    });
  });

  it("rejects excluded paths, gitlinks, case collisions, and unsafe Windows paths", async () => {
    root = await createGitRepo("mini-agent-patch-invalid-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const base = headTree(root);
    const commit = git(root, ["rev-parse", "HEAD"]);

    const secretTree = await buildGitTree(root, base, [
      { type: "set", path: ".env", mode: "100644", content: "SECRET=1\n" },
    ]);
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: secretTree,
      }),
      { reason: "unsupported_excluded_path" },
    );

    const stateTree = await buildGitTree(root, base, [
      {
        type: "set",
        path: ".mini-agent/state.txt",
        mode: "100644",
        content: "state\n",
      },
    ]);
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: stateTree,
      }),
      { reason: "unsupported_excluded_path" },
    );

    const gitlinkTree = await buildGitTree(root, base, [
      { type: "set", path: "sub", mode: "160000", oid: commit },
    ]);
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: gitlinkTree,
      }),
      { reason: "unsupported_file_type", cause: "gitlink_unsupported" },
    );

    const caseTree = await buildGitTree(root, base, [
      { type: "set", path: "Readme.md", mode: "100644", content: "a\n" },
      { type: "set", path: "readme.md", mode: "100644", content: "b\n" },
    ]);
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: caseTree,
      }),
      { reason: "unsupported_path", cause: "path_case_collision" },
    );

    const reservedBlob = git(root, ["hash-object", "-w", "--stdin"], {
      input: "x\n",
    });
    const reservedTree = git(root, ["mktree"], {
      input: `100644 blob ${reservedBlob}\tcon.txt\n`,
    });
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: reservedTree,
        platform: "win32",
      }),
      { reason: "unsupported_path", cause: "unsafe_path" },
    );
    await expect(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: reservedTree,
        platform: "linux",
      }),
    ).resolves.toMatchObject({ empty: false });

    const trailingTree = git(root, ["mktree"], {
      input: `100644 blob ${reservedBlob}\ttrailing.\n`,
    });
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: trailingTree,
      }),
      { reason: "unsupported_path", cause: "unsafe_path" },
    );
  });

  it("applies Linux mode and symlink rules explicitly and rejects Windows symlinks and mode changes", async () => {
    root = await createGitRepo("mini-agent-patch-linux-", [
      { path: "script.sh", content: "#!/bin/sh\necho hi\n" },
      { path: "target.txt", content: "target\n" },
      { path: "other.txt", content: "other\n" },
    ]);
    await addTrackedSymlink(root, "link", "target.txt", {
      commitMessage: "tracked symlink",
    });
    const base = headTree(root);
    const scriptOid = git(root, ["rev-parse", `HEAD:script.sh`]);
    const linkOid = git(root, ["hash-object", "-w", "--stdin"], {
      input: "other.txt",
    });
    const linuxTree = await buildGitTree(root, base, [
      { type: "set", path: "script.sh", mode: "100755", oid: scriptOid },
      { type: "set", path: "link", mode: "120000", oid: linkOid },
    ]);

    const linuxPatch = await generateTreePatch({
      workspaceRoot: root,
      fromTree: base,
      toTree: linuxTree,
      platform: "linux",
    });
    expect(linuxPatch.summary.modeChanges).toEqual([
      { path: "script.sh", from: "100644", to: "100755" },
    ]);
    expect(linuxPatch.summary.symlinks).toEqual([
      { path: "link", change: "modify", target: "other.txt" },
    ]);
    expect(linuxPatch.patch).toContain("old mode 100644");
    expect(linuxPatch.patch).toContain("new mode 100755");

    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: linuxTree,
        platform: "win32",
      }),
      { reason: "unsupported_symlink", cause: "symlink_unsupported" },
    );

    const modeTree = await buildGitTree(root, base, [
      { type: "set", path: "script.sh", mode: "100755", oid: scriptOid },
    ]);
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: modeTree,
        platform: "win32",
      }),
      { reason: "unsupported_file_mode", cause: "file_mode_unobservable" },
    );

    for (const target of ["../outside", "/etc/passwd"]) {
      const oid = git(root, ["hash-object", "-w", "--stdin"], {
        input: target,
      });
      const escapeTree = await buildGitTree(root, base, [
        { type: "set", path: "link", mode: "120000", oid },
      ]);
      await expectPatchError(
        generateTreePatch({
          workspaceRoot: root,
          fromTree: base,
          toTree: escapeTree,
          platform: "linux",
        }),
        { reason: "unsupported_symlink" },
      );
    }

    const newLinkOid = git(root, ["hash-object", "-w", "--stdin"], {
      input: "target.txt",
    });
    const untrackedLinkTree = await buildGitTree(root, base, [
      { type: "set", path: "new-link", mode: "120000", oid: newLinkOid },
    ]);
    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: untrackedLinkTree,
        platform: "linux",
      }),
      { reason: "unsupported_symlink", cause: "untracked_symlink_unsupported" },
    );
  });

  it.skipIf(process.platform === "win32")(
    "rejects a patch path whose nearest existing ancestor escapes through a symlink",
    async () => {
      root = await createGitRepo("mini-agent-patch-escape-", [
        { path: "a.txt", content: "a\n" },
      ]);
      const base = headTree(root);
      const outside = await mkdtemp(
        path.join(tmpdir(), "mini-agent-patch-outside-"),
      );
      const result = await buildGitTree(root, base, [
        {
          type: "set",
          path: "escape/file.txt",
          mode: "100644",
          content: "x\n",
        },
      ]);
      await symlink(outside, path.join(root, "escape"));
      try {
        await expectPatchError(
          generateTreePatch({
            workspaceRoot: root,
            fromTree: base,
            toTree: result,
          }),
          { reason: "unsupported_path", cause: "path_escape" },
        );
      } finally {
        await rm(path.join(root, "escape"), { force: true });
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("enforces file-count and gzip-compressed patch byte caps", async () => {
    root = await createGitRepo("mini-agent-patch-caps-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const base = headTree(root);
    const result = await buildGitTree(root, base, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
      { type: "set", path: "b.txt", mode: "100644", content: "b\n" },
    ]);

    await expectPatchError(
      generateTreePatch({
        workspaceRoot: root,
        fromTree: base,
        toTree: result,
        maxFiles: 1,
      }),
      { reason: "patch_too_large" },
    );

    const largeContent = Array.from(
      { length: 80 },
      (_, index) => `line-${index}-${(index * 7919) % 1000}`,
    ).join("\n");
    const largeTree = await buildGitTree(root, base, [
      { type: "set", path: "a.txt", mode: "100644", content: largeContent },
    ]);
    const error = await generateTreePatch({
      workspaceRoot: root,
      fromTree: base,
      toTree: largeTree,
      maxBytes: 40,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PatchError);
    expect(error).toMatchObject({ reason: "patch_too_large" });
    const details = (error as PatchError).details;
    expect(details.limit).toBe(40);
    expect(Number(details.observed)).toBeGreaterThan(40);
    expect(details.filesChanged).toBe(1);
  });
});

describe.skipIf(!gitAvailable)("worktree and rollback patches", () => {
  it("computes a validated worktree change patch without touching the parent workspace", async () => {
    root = await createGitRepo("mini-agent-patch-worktree-", [
      { path: "src/app.ts", content: "export const app = 1;\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });
    const indexBefore = await readFile(path.join(root, ".git", "index"));
    const worktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    await writeFiles(worktree.path, [
      {
        path: "src/app.ts",
        content: "export const app = 2;\n",
      },
      { path: "src/new.ts", content: "export const added = true;\n" },
    ]);

    const change = await generateWorktreeChangePatch({ worktree });

    expect(change.empty).toBe(false);
    expect(change.fromTree).toBe(worktree.baselineTree);
    expect(change.resultTree).not.toBe(worktree.baselineTree);
    expect(change.resultFingerprint).toMatch(/^bl1-[0-9a-f]{64}$/);
    expect(change.summary.files.map((file) => file.path)).toEqual([
      "src/app.ts",
      "src/new.ts",
    ]);
    expect(
      git(root, ["status", "--porcelain"])
        .split("\n")
        .filter((line) => line !== "" && !line.endsWith(".mini-agent/"))
        .join("\n"),
    ).toBe("");
    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      indexBefore,
    );
    await expect(
      readFile(path.join(root, "src", "new.ts"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const cleanWorktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "clean",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    const unchanged = await generateWorktreeChangePatch({
      worktree: cleanWorktree,
    });
    expect(unchanged).toMatchObject({
      empty: true,
      resultTree: baseline.tree,
    });
  });

  it("rejects worktree excluded paths and oversized tracked changes instead of omitting them", async () => {
    root = await createGitRepo("mini-agent-patch-worktree-excluded-", [
      { path: "src/app.ts", content: "export const app = 1;\n" },
    ]);
    const baseline = await captureBaseline({ workspaceRoot: root });

    const secretWorktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "secret",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    await writeFiles(secretWorktree.path, [
      { path: ".env", content: "SECRET=fixture\n" },
    ]);
    const secretError = await generateWorktreeChangePatch({
      worktree: secretWorktree,
    }).catch((caught: unknown) => caught);
    expect(secretError).toBeInstanceOf(PatchError);
    expect(secretError).toMatchObject({
      reason: "unsupported_excluded_path",
      details: {
        paths: [".env"],
        excludedReasons: [{ path: ".env", reason: "secret-like" }],
      },
    });
    expect((secretError as Error).message).not.toContain("SECRET=fixture");

    if (process.platform !== "win32") {
      const linkWorktree = await createWorktree({
        workspaceRoot: root,
        planId: PLAN_ID,
        nodeId: "link",
        attempt: 1,
        baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
      });
      await symlink("src/app.ts", path.join(linkWorktree.path, "link.ts"));
      await expectPatchError(
        generateWorktreeChangePatch({ worktree: linkWorktree }),
        { reason: "unsupported_excluded_path" },
      );
    }

    const oversizedWorktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "oversized",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    await writeFiles(oversizedWorktree.path, [
      { path: "src/app.ts", content: "export const app = 2;\n" },
    ]);
    await expectPatchError(
      generateWorktreeChangePatch({
        worktree: oversizedWorktree,
        maxFileBytes: 4,
      }),
      { reason: "patch_too_large", cause: "oversized_tracked_change" },
    );
  });

  it("generates validated forward and reverse rollback patches", async () => {
    root = await createGitRepo("mini-agent-patch-rollback-", [
      { path: "a.txt", content: "a\n" },
      { path: "b.txt", content: "b\n" },
    ]);
    const preTree = headTree(root);
    const postTree = await buildGitTree(root, preTree, [
      { type: "set", path: "a.txt", mode: "100644", content: "a2\n" },
      { type: "set", path: "new.txt", mode: "100644", content: "new\n" },
    ]);

    const patches = await generateRollbackPatches({
      workspaceRoot: root,
      preTree,
      postTree,
    });

    expect(patches.forward.fromTree).toBe(preTree);
    expect(patches.forward.toTree).toBe(postTree);
    expect(patches.reverse.fromTree).toBe(postTree);
    expect(patches.reverse.toTree).toBe(preTree);
    expect(patches.forward.patchHash).not.toBe(patches.reverse.patchHash);
    expect(
      patches.reverse.summary.files.map((file) => [file.path, file.change]),
    ).toEqual([
      ["a.txt", "modify"],
      ["new.txt", "delete"],
    ]);
    expect(patches.forward.patch).toContain("+a2");
    expect(patches.reverse.patch).toContain("-a2");

    const linkOid = git(root, ["hash-object", "-w", "--stdin"], {
      input: "a.txt",
    });
    const linkedPost = await buildGitTree(root, preTree, [
      { type: "set", path: "link", mode: "120000", oid: linkOid },
    ]);
    await expectPatchError(
      generateRollbackPatches({
        workspaceRoot: root,
        preTree,
        postTree: linkedPost,
        platform: "win32",
      }),
      { reason: "unsupported_symlink", cause: "symlink_unsupported" },
    );

    const trackedBlob = git(root, ["rev-parse", "HEAD:a.txt"]);
    const modePost = await buildGitTree(root, preTree, [
      { type: "set", path: "a.txt", mode: "100755", oid: trackedBlob },
    ]);
    await expectPatchError(
      generateRollbackPatches({
        workspaceRoot: root,
        preTree,
        postTree: modePost,
        platform: "win32",
      }),
      { reason: "unsupported_file_mode", cause: "file_mode_unobservable" },
    );
  });

  it.skipIf(process.platform === "win32")(
    "generates Linux rollback patches with mode and symlink changes",
    async () => {
      root = await createGitRepo("mini-agent-patch-rollback-linux-", [
        { path: "script.sh", content: "#!/bin/sh\necho hi\n" },
        { path: "target.txt", content: "target\n" },
        { path: "other.txt", content: "other\n" },
      ]);
      await addTrackedSymlink(root, "link", "target.txt", {
        commitMessage: "tracked symlink",
      });
      const preTree = headTree(root);
      const scriptOid = git(root, ["rev-parse", "HEAD:script.sh"]);
      const linkOid = git(root, ["hash-object", "-w", "--stdin"], {
        input: "other.txt",
      });
      const postTree = await buildGitTree(root, preTree, [
        { type: "set", path: "script.sh", mode: "100755", oid: scriptOid },
        { type: "set", path: "link", mode: "120000", oid: linkOid },
      ]);

      const patches = await generateRollbackPatches({
        workspaceRoot: root,
        preTree,
        postTree,
        platform: "linux",
      });

      expect(patches.forward.summary.modeChanges).toEqual([
        { path: "script.sh", from: "100644", to: "100755" },
      ]);
      expect(patches.forward.summary.symlinks).toEqual([
        { path: "link", change: "modify", target: "other.txt" },
      ]);
      expect(patches.reverse.summary.modeChanges).toEqual([
        { path: "script.sh", from: "100755", to: "100644" },
      ]);
      expect(patches.reverse.summary.symlinks).toEqual([
        { path: "link", change: "modify", target: "target.txt" },
      ]);
    },
  );

  it("does not create or modify repository files while generating a patch", async () => {
    root = await createGitRepo("mini-agent-patch-readonly-", [
      { path: "a.txt", content: "a\n" },
    ]);
    const base = headTree(root);
    const result = await buildGitTree(root, base, [
      { type: "set", path: "a.txt", mode: "100644", content: "changed\n" },
    ]);
    const before = await lstat(path.join(root, "a.txt"));
    await generateTreePatch({
      workspaceRoot: root,
      fromTree: base,
      toTree: result,
    });
    const after = await lstat(path.join(root, "a.txt"));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toMatch(
      /^a\r?\n$/,
    );
    expect(await lstat(path.join(root, ".git", "index"))).toBeDefined();
  });
});
