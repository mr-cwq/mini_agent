import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureBaseline,
  nodeBaselineRefName,
  retainBaselineRef,
} from "./baseline.js";
import {
  createGitRepo,
  git,
  gitAvailable,
  initGitRepoAt,
  writeFiles,
} from "./git-test-support.js";
import { worktreeRelativePath } from "./isolation-paths.js";
import {
  captureWorktreeResult,
  createWorktree,
  preserveWorktree,
  pruneWorktrees,
  removeWorktree,
  WorktreeError,
  withCleanupRetries,
} from "./worktree.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
let root = "";

afterEach(async () => {
  if (root !== "") {
    await rm(root, { recursive: true, force: true });
    root = "";
  }
});

function normalize(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

describe("worktree path helpers", () => {
  it("namespaces node directories and rejects unsafe segments", () => {
    expect(worktreeRelativePath(PLAN_ID, "impl-one", 2)).toBe(
      `.mini-agent/worktrees/${PLAN_ID}/node-impl-one/attempt-2`,
    );
    expect(worktreeRelativePath(PLAN_ID, "con", 1)).toBe(
      `.mini-agent/worktrees/${PLAN_ID}/node-con/attempt-1`,
    );
    expect(() => worktreeRelativePath("../escape", "impl", 1)).toThrow(
      WorktreeError,
    );
    expect(() => worktreeRelativePath(PLAN_ID, "../escape", 1)).toThrow(
      WorktreeError,
    );
    expect(() => worktreeRelativePath(PLAN_ID, "Impl", 1)).toThrow(
      WorktreeError,
    );
    expect(() => worktreeRelativePath(PLAN_ID, "impl", 0)).toThrow(
      WorktreeError,
    );
  });

  it("rejects worktree paths beyond the platform budget", async () => {
    const { worktreeAbsolutePath } = await import("./isolation-paths.js");
    const longRoot = path.join("C:\\", "a".repeat(260));
    expect(() =>
      worktreeAbsolutePath(longRoot, PLAN_ID, "impl", 1, "win32"),
    ).toThrowError(WorktreeError);
    try {
      worktreeAbsolutePath(longRoot, PLAN_ID, "impl", 1, "win32");
    } catch (error) {
      expect(error).toMatchObject({ reason: "worktree_path_too_long" });
    }

    const longPosixRoot = `/${"a".repeat(1020)}`;
    expect(() =>
      worktreeAbsolutePath(longPosixRoot, PLAN_ID, "impl", 1, "linux"),
    ).toThrowError(WorktreeError);
    try {
      worktreeAbsolutePath(longPosixRoot, PLAN_ID, "impl", 1, "linux");
    } catch (error) {
      expect(error).toMatchObject({ reason: "worktree_path_too_long" });
    }
  });
});

describe.skipIf(!gitAvailable)("worktree lifecycle", () => {
  it("creates a worktree from a dirty baseline without touching the parent workspace", async () => {
    root = await createGitRepo("mini-agent-wt-", [
      { path: "keep.txt", content: "keep\n" },
      { path: "edit.txt", content: "before\n" },
      { path: "delete.txt", content: "gone\n" },
    ]);
    await writeFiles(root, [
      { path: "edit.txt", content: "after\n" },
      { path: "new.txt", content: "new\n" },
      { path: ".env", content: "SECRET=1\n" },
      { path: "large.bin", content: "x".repeat(64) },
    ]);
    await unlink(path.join(root, "delete.txt"));
    const baseline = await captureBaseline({
      workspaceRoot: root,
      maxFileBytes: 32,
    });
    const parentIndexBefore = await readFile(path.join(root, ".git", "index"));
    const parentStatusBefore = git(root, ["status", "--porcelain"]);

    const worktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: {
        tree: baseline.tree,
        fingerprint: baseline.fingerprint,
      },
    });

    expect(worktree.relativePath).toBe(
      `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
    );
    expect(worktree.path).toBe(
      path.resolve(await realpath(root), ...worktree.relativePath.split("/")),
    );
    expect(
      normalize(await readFile(path.join(worktree.path, "edit.txt"), "utf8")),
    ).toBe("after\n");
    expect(
      normalize(await readFile(path.join(worktree.path, "new.txt"), "utf8")),
    ).toBe("new\n");
    expect(await exists(path.join(worktree.path, "delete.txt"))).toBe(false);
    expect(await exists(path.join(worktree.path, ".env"))).toBe(false);
    expect(await exists(path.join(worktree.path, "large.bin"))).toBe(false);
    expect(git(worktree.path, ["rev-parse", "HEAD"])).toBe(baseline.head);
    expect(git(root, ["worktree", "list", "--porcelain"])).toContain(
      worktree.path.replaceAll("\\", "/"),
    );

    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      parentIndexBefore,
    );
    expect(
      git(root, ["status", "--porcelain"])
        .split("\n")
        .filter((line) => !line.endsWith(".mini-agent/"))
        .join("\n"),
    ).toBe(parentStatusBefore);
    expect(normalize(await readFile(path.join(root, "edit.txt"), "utf8"))).toBe(
      "after\n",
    );
  });

  it("captures a result tree that ignores agent state and compares with the node baseline", async () => {
    root = await createGitRepo();
    const baseline = await captureBaseline({
      workspaceRoot: root,
      maxFileBytes: 1024,
    });
    const worktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });

    const untouched = await captureWorktreeResult(worktree);
    expect(untouched.tree).toBe(baseline.tree);

    await writeFiles(worktree.path, [
      { path: ".mini-agent/transcripts/attempt-1.jsonl", content: "{}\n" },
    ]);
    const withState = await captureWorktreeResult(worktree);
    expect(withState.tree).toBe(baseline.tree);

    await writeFiles(worktree.path, [
      { path: "src/app.ts", content: "export const app = 2;\n" },
      { path: "added.txt", content: "added\n" },
    ]);
    await unlink(path.join(worktree.path, "README.md"));
    const changed = await captureWorktreeResult(worktree);
    expect(changed.tree).not.toBe(baseline.tree);
    expect(
      git(worktree.path, ["cat-file", "blob", `${changed.tree}:src/app.ts`]),
    ).toBe("export const app = 2;");
    expect(
      git(worktree.path, ["cat-file", "blob", `${changed.tree}:added.txt`]),
    ).toBe("added");
  }, 30_000);

  it("preserves and force-removes managed worktrees with safe pruning", async () => {
    root = await createGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: root });
    const worktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    const nodeRef = nodeBaselineRefName(PLAN_ID, "impl", 1);
    await retainBaselineRef(root, nodeRef, baseline.tree);
    await writeFiles(worktree.path, [
      { path: "dirty.txt", content: "dirty\n" },
    ]);

    await expect(preserveWorktree(worktree)).resolves.toMatchObject({
      exists: true,
      path: worktree.path,
      relativePath: worktree.relativePath,
    });

    const unknownDir = path.join(root, ".mini-agent", "worktrees", "unknown");
    await mkdir(unknownDir, { recursive: true });
    await writeFile(path.join(unknownDir, "keep.txt"), "keep\n");
    await removeWorktree(worktree);

    expect(await exists(worktree.path)).toBe(false);
    expect(() => git(root, ["rev-parse", "--verify", nodeRef])).toThrow();
    expect(git(root, ["worktree", "list", "--porcelain"])).not.toContain(
      worktree.path.replaceAll("\\", "/"),
    );
    await expect(preserveWorktree(worktree)).resolves.toMatchObject({
      exists: false,
    });
    expect(await exists(path.join(unknownDir, "keep.txt"))).toBe(true);
  });

  it("prunes stale worktree admin entries for a missing directory", async () => {
    root = await createGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: root });
    const worktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    await rm(worktree.path, { recursive: true, force: true });
    expect(git(root, ["worktree", "list", "--porcelain"])).toContain(
      worktree.path.replaceAll("\\", "/"),
    );

    await expect(pruneWorktrees(root)).resolves.toMatchObject({ ok: true });
    expect(git(root, ["worktree", "list", "--porcelain"])).not.toContain(
      worktree.path.replaceAll("\\", "/"),
    );
  });

  it("rejects removing forged paths and removes empty parent directories", async () => {
    root = await createGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: root });
    const worktree = await createWorktree({
      workspaceRoot: root,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    const outside = path.join(root, "user-dir");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep.txt"), "keep\n");

    await expect(
      removeWorktree({ ...worktree, path: outside }),
    ).rejects.toMatchObject({ reason: "worktree_path_unsafe" });
    expect(await exists(path.join(outside, "keep.txt"))).toBe(true);

    await removeWorktree(worktree);
    expect(
      await exists(
        path.join(root, ".mini-agent", "worktrees", PLAN_ID, "node-impl"),
      ),
    ).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "rejects removing a symlinked worktree target",
    async () => {
      // Windows symlink creation needs privileges or Developer Mode; tracked
      // symlink policy is tested from git tree metadata in baseline.test.ts.
      root = await createGitRepo();
      const baseline = await captureBaseline({ workspaceRoot: root });
      const worktree = await createWorktree({
        workspaceRoot: root,
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
      });
      const outside = path.join(root, "user-dir");
      await mkdir(outside);
      await writeFile(path.join(outside, "keep.txt"), "keep\n");

      await removeWorktree(worktree);
      await mkdir(path.dirname(worktree.path), { recursive: true });
      await symlink(outside, worktree.path);
      await expect(removeWorktree(worktree)).rejects.toMatchObject({
        reason: "worktree_path_unsafe",
      });
      expect(await exists(path.join(outside, "keep.txt"))).toBe(true);
      await unlink(worktree.path);
    },
  );

  it("cleans up a partial worktree when materialization fails", async () => {
    root = await createGitRepo();
    const invalidTree = "0".repeat(40);
    await expect(
      createWorktree({
        workspaceRoot: root,
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        baseline: {
          tree: invalidTree,
          fingerprint: `bl1-${"0".repeat(64)}`,
        },
      }),
    ).rejects.toMatchObject({ reason: "worktree_unavailable" });

    const expected = path.resolve(
      root,
      ".mini-agent",
      "worktrees",
      PLAN_ID,
      "node-impl",
      "attempt-1",
    );
    expect(await exists(expected)).toBe(false);
    expect(git(root, ["worktree", "list", "--porcelain"])).not.toContain(
      expected.replaceAll("\\", "/"),
    );
  });

  it("creates and removes a worktree when the workspace path contains spaces", async () => {
    root = await mkdtemp(path.join(tmpdir(), "mini-agent-spaces-"));
    const repo = path.join(root, "repo with spaces");
    await initGitRepoAt(repo, [
      { path: "README.md", content: "root\n" },
      { path: "edit.txt", content: "clean\n" },
    ]);
    await writeFiles(repo, [{ path: "edit.txt", content: "dirty\n" }]);
    const baseline = await captureBaseline({ workspaceRoot: repo });
    const worktree = await createWorktree({
      workspaceRoot: repo,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });

    expect(worktree.path).toContain("repo with spaces");
    expect(
      normalize(await readFile(path.join(worktree.path, "edit.txt"), "utf8")),
    ).toBe("dirty\n");
    await writeFiles(worktree.path, [
      { path: "added.txt", content: "added\n" },
    ]);
    expect((await captureWorktreeResult(worktree)).tree).not.toBe(
      baseline.tree,
    );

    await removeWorktree(worktree);
    expect(await exists(worktree.path)).toBe(false);
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(
      worktree.path.replaceAll("\\", "/"),
    );
    expect(normalize(await readFile(path.join(repo, "edit.txt"), "utf8"))).toBe(
      "dirty\n",
    );
  }, 30_000);

  // Windows cannot create symlinks without privileges and has no Unix file-mode
  // semantics; git-tree symlink policy is tested cross-platform in baseline.test.ts.
  it.skipIf(process.platform === "win32")(
    "checks out Linux executable modes and relative symlinks into a worktree",
    async () => {
      root = await createGitRepo("mini-agent-linux-mode-", [
        { path: "target.txt", content: "target\n" },
      ]);
      await chmod(path.join(root, "target.txt"), 0o755);
      git(root, ["update-index", "--chmod=+x", "target.txt"]);
      const oid = git(root, ["hash-object", "-w", "--stdin"], {
        input: "target.txt",
      });
      git(root, ["update-index", "--add", "--cacheinfo", `120000,${oid},link`]);
      git(root, ["commit", "-qm", "modes"]);
      git(root, ["checkout", "HEAD", "--", "link"]);

      const baseline = await captureBaseline({ workspaceRoot: root });
      expect(
        baseline.manifest.included.find((file) => file.path === "target.txt")
          ?.mode,
      ).toBe("100755");
      expect(
        baseline.manifest.included.find((file) => file.path === "link")?.mode,
      ).toBe("120000");

      const worktree = await createWorktree({
        workspaceRoot: root,
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
      });
      expect(
        (await lstat(path.join(worktree.path, "target.txt"))).mode & 0o111,
      ).not.toBe(0);
      expect(
        (await lstat(path.join(worktree.path, "link"))).isSymbolicLink(),
      ).toBe(true);
      expect(await readFile(path.join(worktree.path, "link"), "utf8")).toBe(
        "target\n",
      );
      expect((await captureWorktreeResult(worktree)).tree).toBe(baseline.tree);
    },
    30_000,
  );

  it("refuses to create over an existing managed path", async () => {
    root = await createGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: root });
    const existing = path.resolve(
      root,
      ".mini-agent",
      "worktrees",
      PLAN_ID,
      "node-impl",
      "attempt-1",
    );
    await mkdir(existing, { recursive: true });
    await writeFile(path.join(existing, "keep.txt"), "keep\n");

    await expect(
      createWorktree({
        workspaceRoot: root,
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
      }),
    ).rejects.toMatchObject({ reason: "worktree_exists" });
    expect(await exists(path.join(existing, "keep.txt"))).toBe(true);
  });
});

describe("withCleanupRetries", () => {
  it("retries transient failures and reports the bounded attempt count", async () => {
    let calls = 0;
    const result = await withCleanupRetries(
      async (attempt) => {
        calls += 1;
        if (attempt < 3) {
          throw new Error("busy");
        }
        return "removed";
      },
      { retries: 3, retryDelayMs: 1 },
    );
    expect(result).toBe("removed");
    expect(calls).toBe(3);

    let exhausted = 0;
    await expect(
      withCleanupRetries(
        async () => {
          exhausted += 1;
          throw new Error("still busy");
        },
        { retries: 2, retryDelayMs: 1 },
      ),
    ).rejects.toThrow("still busy");
    expect(exhausted).toBe(3);
  });

  it("stops retrying when the signal aborts", async () => {
    const controller = new AbortController();
    let calls = 0;
    await expect(
      withCleanupRetries(
        async () => {
          calls += 1;
          controller.abort(new Error("stop"));
          throw new Error("busy");
        },
        { retries: 5, retryDelayMs: 1, signal: controller.signal },
      ),
    ).rejects.toThrow("stop");
    expect(calls).toBe(1);
  });
});
