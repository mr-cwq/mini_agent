import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureBaseline,
  computeBaselineFingerprint,
  graphBaselineRefName,
  nodeBaselineRefName,
  removeBaselineRef,
  retainBaselineRef,
  writeBaselineManifest,
} from "./baseline.js";
import {
  addTrackedSymlink,
  createGitRepo,
  git,
  gitAvailable,
  writeFiles,
} from "./git-test-support.js";

let root: string;

beforeEach(async () => {
  root = "";
});

afterEach(async () => {
  if (root !== "") {
    await rm(root, { recursive: true, force: true });
  }
});

describe.skipIf(!gitAvailable)("captureBaseline", () => {
  it("captures a clean HEAD tree with a deterministic fingerprint and private ref", async () => {
    root = await createGitRepo();
    const first = await captureBaseline({ workspaceRoot: root });
    const second = await captureBaseline({ workspaceRoot: root });

    expect(first.head).toBe(git(root, ["rev-parse", "HEAD"]));
    expect(first.tree).toBe(git(root, ["rev-parse", "HEAD^{tree}"]));
    expect(first.fingerprint).toMatch(/^bl1-[0-9a-f]{64}$/);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(first.manifest.counts).toMatchObject({
      includedFiles: 2,
      trackedFiles: 2,
      changedTrackedFiles: 0,
      untrackedFiles: 0,
    });
    expect(first.manifest.included.map((file) => file.path)).toEqual([
      "README.md",
      "src/app.ts",
    ]);

    const ref = graphBaselineRefName("plan_0123456789ABCDEFGHJKMNPQRS");
    await retainBaselineRef(root, ref, first.tree);
    expect(git(root, ["rev-parse", ref])).toBe(first.tree);
    expect(git(root, ["branch", "--list"])).not.toContain("mini-agent");
    await removeBaselineRef(root, ref);
    expect(() => git(root, ["rev-parse", "--verify", ref])).toThrow();
  });

  it("captures dirty tracked changes, deletions, and allowed untracked files while excluding policy paths", async () => {
    root = await createGitRepo("mini-agent-baseline-", [
      { path: "keep.txt", content: "keep\n" },
      { path: "edit.txt", content: "before\n" },
      { path: "delete.txt", content: "gone\n" },
      { path: ".gitignore", content: "ignored.txt\n" },
    ]);
    await writeFiles(root, [
      { path: "edit.txt", content: "after\n" },
      { path: "new/untracked.txt", content: "new\n" },
      { path: "ignored.txt", content: "ignored\n" },
      { path: ".env", content: "SECRET=1\n" },
      { path: ".env.local", content: "SECRET=2\n" },
      { path: "private.pem", content: "pem\n" },
      { path: "key.key", content: "key\n" },
      { path: "id_rsa", content: "rsa\n" },
      { path: ".npmrc", content: "token\n" },
      { path: ".netrc", content: "netrc\n" },
      { path: ".mini-agent/state.txt", content: "state\n" },
      { path: "large.bin", content: "x".repeat(64) },
    ]);
    await unlink(path.join(root, "delete.txt"));
    const userIndexBefore = await readFile(path.join(root, ".git", "index"));
    const refsBefore = git(root, ["show-ref"]);

    const baseline = await captureBaseline({
      workspaceRoot: root,
      maxFileBytes: 32,
    });

    expect(baseline.manifest.included.map((file) => file.path)).toEqual([
      ".gitignore",
      "edit.txt",
      "keep.txt",
      "new/untracked.txt",
    ]);
    const excluded = new Map(
      baseline.manifest.excluded.map((entry) => [entry.path, entry.reason]),
    );
    expect(excluded.get(".env")).toBe("secret-like");
    expect(excluded.get(".env.local")).toBe("secret-like");
    expect(excluded.get("private.pem")).toBe("secret-like");
    expect(excluded.get("key.key")).toBe("secret-like");
    expect(excluded.get("id_rsa")).toBe("secret-like");
    expect(excluded.get(".npmrc")).toBe("secret-like");
    expect(excluded.get(".netrc")).toBe("secret-like");
    expect(excluded.get("large.bin")).toBe("oversized");
    expect(excluded.get(".mini-agent/")).toBe("agent-state");
    expect(excluded.has("ignored.txt")).toBe(false);
    expect(baseline.manifest.counts).toMatchObject({
      includedFiles: 4,
      trackedFiles: 3,
      changedTrackedFiles: 2,
      untrackedFiles: 1,
    });

    const tree = git(root, [
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      baseline.tree,
    ])
      .split("\0")
      .filter(Boolean);
    expect(tree.sort()).toEqual([
      ".gitignore",
      "edit.txt",
      "keep.txt",
      "new/untracked.txt",
    ]);
    expect(git(root, ["cat-file", "blob", `${baseline.tree}:edit.txt`])).toBe(
      "after",
    );
    expect(
      git(root, ["cat-file", "blob", `${baseline.tree}:new/untracked.txt`]),
    ).toBe("new");

    expect(await readFile(path.join(root, ".git", "index"))).toEqual(
      userIndexBefore,
    );
    expect(git(root, ["show-ref"])).toBe(refsBefore);
  });

  it("derives the fingerprint from documented repository and tree metadata", () => {
    const input = {
      head: "a".repeat(40),
      tree: "b".repeat(40),
      objectFormat: "sha1" as const,
      coreFileMode: true,
      coreSymlinks: true,
      coreAutocrlf: "unset",
      platform: "linux" as const,
    };
    const expected = `bl1-${createHash("sha256")
      .update(
        JSON.stringify({
          version: 1,
          head: input.head,
          tree: input.tree,
          policy: "delegation-baseline-v1",
          objectFormat: input.objectFormat,
          coreFileMode: input.coreFileMode,
          coreSymlinks: input.coreSymlinks,
          coreAutocrlf: input.coreAutocrlf,
          platform: input.platform,
        }),
      )
      .digest("hex")}`;

    expect(computeBaselineFingerprint(input)).toBe(expected);
    expect(
      computeBaselineFingerprint({ ...input, coreAutocrlf: "true" }),
    ).not.toBe(expected);
  });

  it("writes a private manifest artifact atomically", async () => {
    root = await createGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: root });
    const manifestPath = path.join(
      root,
      ".mini-agent",
      "delegation",
      "plan_0123456789ABCDEFGHJKMNPQRS",
      "baseline.json",
    );

    await writeBaselineManifest(manifestPath, baseline.manifest);

    const content = await readFile(manifestPath, "utf8");
    expect(JSON.parse(content)).toEqual(baseline.manifest);
    if (process.platform !== "win32") {
      // Windows does not enforce POSIX file modes; the profile ACL applies.
      expect((await stat(manifestPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("uses deterministic node baseline ref names", () => {
    expect(nodeBaselineRefName("plan_abc", "impl-one", 2)).toBe(
      "refs/mini-agent/delegation/plan_abc/node-impl-one/attempt-2/baseline",
    );
    expect(() => nodeBaselineRefName("plan_abc", "../x", 1)).toThrow();
  });
});

describe.skipIf(!gitAvailable)("captureBaseline fail-closed cases", () => {
  it("fails closed on an unborn repository and a non-repository directory", async () => {
    const unborn = await mkdtemp(path.join(tmpdir(), "mini-agent-unborn-"));
    try {
      git(unborn, ["init", "-q"]);
      await expect(
        captureBaseline({ workspaceRoot: unborn }),
      ).rejects.toMatchObject({
        name: "BaselineError",
        reason: "baseline_unborn",
      });
    } finally {
      await rm(unborn, { recursive: true, force: true });
    }

    const plain = await mkdtemp(path.join(tmpdir(), "mini-agent-plain-"));
    try {
      await expect(
        captureBaseline({ workspaceRoot: plain }),
      ).rejects.toMatchObject({
        name: "BaselineError",
        reason: "non_git_workspace",
      });
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("fails closed when the workspace is a repository subdirectory", async () => {
    root = await createGitRepo();
    const nested = path.join(root, "packages", "app");
    await mkdir(nested, { recursive: true });

    await expect(
      captureBaseline({ workspaceRoot: nested }),
    ).rejects.toMatchObject({
      name: "BaselineError",
      reason: "workspace_not_repo_root",
    });
  });

  it("fails closed on a tracked change to a policy-excluded path", async () => {
    root = await createGitRepo("mini-agent-secret-tracked-", [
      { path: ".env", content: "A=1\n" },
    ]);
    await writeFiles(root, [{ path: ".env", content: "A=2\n" }]);

    await expect(
      captureBaseline({ workspaceRoot: root }),
    ).rejects.toMatchObject({
      name: "BaselineError",
      reason: "baseline_incomplete",
      details: { paths: [".env"], cause: "excluded_path_changed" },
    });
  });

  it("fails closed on an oversized tracked change and capture caps", async () => {
    root = await createGitRepo();
    await writeFiles(root, [{ path: "src/app.ts", content: "x".repeat(64) }]);
    await expect(
      captureBaseline({ workspaceRoot: root, maxFileBytes: 16 }),
    ).rejects.toMatchObject({
      name: "BaselineError",
      reason: "baseline_incomplete",
      details: { cause: "oversized_tracked_change", paths: ["src/app.ts"] },
    });

    await writeFiles(root, [{ path: "extra.txt", content: "extra\n" }]);
    await expect(
      captureBaseline({ workspaceRoot: root, maxFiles: 2 }),
    ).rejects.toMatchObject({
      name: "BaselineError",
      reason: "baseline_incomplete",
      details: { cause: "file_cap_exceeded" },
    });
    await expect(
      captureBaseline({ workspaceRoot: root, maxBytes: 10 }),
    ).rejects.toMatchObject({
      name: "BaselineError",
      reason: "baseline_incomplete",
      details: { cause: "byte_cap_exceeded" },
    });
  });

  it("rejects tracked symlinks on Windows and escaping tracked symlinks on POSIX", async () => {
    root = await createGitRepo("mini-agent-symlink-", [
      { path: "README.md", content: "root\n" },
    ]);
    await addTrackedSymlink(root, "escape", "../outside", {
      commitMessage: "symlink",
    });

    await expect(
      captureBaseline({
        workspaceRoot: root,
        platform: process.platform === "win32" ? "win32" : "linux",
      }),
    ).rejects.toMatchObject({
      name: "BaselineError",
      reason: "baseline_unsupported",
    });
    await expect(
      captureBaseline({ workspaceRoot: root, platform: "win32" }),
    ).rejects.toMatchObject({
      reason: "baseline_unsupported",
      details: { cause: "tracked_symlink_unsupported", paths: ["escape"] },
    });
    await expect(
      captureBaseline({ workspaceRoot: root, platform: "linux" }),
    ).rejects.toMatchObject({
      reason: "baseline_unsupported",
      details: { cause: "symlink_unsupported", paths: ["escape"] },
    });

    // Absolute targets are rejected from the git tree on every platform
    // without requiring OS symlink privileges.
    root = await createGitRepo("mini-agent-symlink-abs-", [
      { path: "README.md", content: "root\n" },
    ]);
    await addTrackedSymlink(root, "abs", "/etc/passwd", {
      commitMessage: "absolute-symlink",
    });
    await expect(
      captureBaseline({ workspaceRoot: root, platform: "linux" }),
    ).rejects.toMatchObject({
      reason: "baseline_unsupported",
      details: { cause: "symlink_unsupported", paths: ["abs"] },
    });
  });

  it("captures Linux executable modes from the git tree", async () => {
    root = await createGitRepo();
    git(root, ["update-index", "--chmod=+x", "README.md"]);
    git(root, ["commit", "-qm", "executable"]);
    if (process.platform !== "win32") {
      await chmod(path.join(root, "README.md"), 0o755);
    }

    const baseline = await captureBaseline({
      workspaceRoot: root,
      platform: "linux",
    });
    expect(
      baseline.manifest.included.find((file) => file.path === "README.md")
        ?.mode,
    ).toBe("100755");
  });

  it("accepts a relative tracked symlink staying inside the worktree on POSIX", async () => {
    root = await createGitRepo("mini-agent-symlink-ok-", [
      { path: "target.txt", content: "target\n" },
    ]);
    await addTrackedSymlink(root, "link", "target.txt", {
      commitMessage: "symlink",
    });

    if (process.platform !== "win32") {
      await symlink("target.txt", path.join(root, "link"));
      const baseline = await captureBaseline({
        workspaceRoot: root,
        platform: "linux",
      });
      expect(baseline.manifest.included.some((f) => f.path === "link")).toBe(
        true,
      );
    } else {
      await expect(
        captureBaseline({ workspaceRoot: root, platform: "win32" }),
      ).rejects.toMatchObject({ reason: "baseline_unsupported" });
    }
  });

  it.skipIf(process.platform === "win32")(
    "captures a modified tracked symlink on POSIX and rejects it on Windows",
    async () => {
      root = await createGitRepo("mini-agent-symlink-modified-", [
        { path: "target.txt", content: "target\n" },
        { path: "other.txt", content: "other\n" },
      ]);
      await addTrackedSymlink(root, "link", "target.txt", {
        commitMessage: "symlink",
      });
      await symlink("other.txt", path.join(root, "link"));

      const baseline = await captureBaseline({
        workspaceRoot: root,
        platform: "linux",
      });
      expect(
        baseline.manifest.included.find((file) => file.path === "link"),
      ).toMatchObject({ mode: "120000" });
      expect(git(root, ["cat-file", "blob", `${baseline.tree}:link`])).toBe(
        "other.txt",
      );
      await expect(
        captureBaseline({ workspaceRoot: root, platform: "win32" }),
      ).rejects.toMatchObject({
        reason: "baseline_unsupported",
        details: { cause: "tracked_symlink_unsupported" },
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a tracked regular file replaced by a symlink on Windows",
    async () => {
      root = await createGitRepo("mini-agent-symlink-replaced-", [
        { path: "target.txt", content: "target\n" },
        { path: "other.txt", content: "other\n" },
      ]);
      await rm(path.join(root, "target.txt"));
      await symlink("other.txt", path.join(root, "target.txt"));

      await expect(
        captureBaseline({ workspaceRoot: root, platform: "win32" }),
      ).rejects.toMatchObject({
        reason: "baseline_unsupported",
        details: { cause: "tracked_path_is_symlink", paths: ["target.txt"] },
      });
    },
  );

  it("rejects gitlinks, submodules, and case-colliding tracked paths", async () => {
    root = await createGitRepo("mini-agent-gitlink-", [
      { path: "README.md", content: "root\n" },
    ]);
    const commit = git(root, ["rev-parse", "HEAD"]);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${commit},sub`]);
    git(root, ["commit", "-qm", "gitlink"]);
    await expect(
      captureBaseline({ workspaceRoot: root }),
    ).rejects.toMatchObject({
      reason: "baseline_unsupported",
    });

    const caseRepo = await createGitRepo("mini-agent-case-", [
      { path: "README.md", content: "root\n" },
    ]);
    try {
      const blobA = git(caseRepo, ["hash-object", "-w", "--stdin"], {
        input: "a\n",
      });
      const blobB = git(caseRepo, ["hash-object", "-w", "--stdin"], {
        input: "b\n",
      });
      const tree = git(caseRepo, ["mktree"], {
        input: `100644 blob ${blobA}\tReadme.md\n100644 blob ${blobB}\treadme.md\n`,
      });
      const commit = git(caseRepo, ["commit-tree", tree, "-m", "case"], {
        input: "",
      });
      git(caseRepo, ["update-ref", "HEAD", commit]);
      await expect(
        captureBaseline({ workspaceRoot: caseRepo }),
      ).rejects.toMatchObject({
        reason: "baseline_unsupported",
        details: { cause: "path_case_collision" },
      });
    } finally {
      await rm(caseRepo, { recursive: true, force: true });
    }
  });

  it("matches fixed secret excludes case-insensitively and rejects reserved names on Windows", async () => {
    root = await createGitRepo();
    await writeFiles(root, [
      { path: ".ENV", content: "SECRET=1\n" },
      { path: ".Env.LOCAL", content: "SECRET=2\n" },
      { path: "PRIVATE.KEY", content: "key\n" },
      { path: "ID_RSA.pub", content: "rsa\n" },
      { path: ".NPMRC", content: "token\n" },
    ]);
    const baseline = await captureBaseline({
      workspaceRoot: root,
      platform: "win32",
    });
    for (const name of [
      ".ENV",
      ".Env.LOCAL",
      "PRIVATE.KEY",
      "ID_RSA.pub",
      ".NPMRC",
    ]) {
      expect(
        baseline.manifest.excluded.find((entry) => entry.path === name),
      ).toMatchObject({ reason: "secret-like" });
    }

    const reservedRepo = await createGitRepo("mini-agent-reserved-", [
      { path: "README.md", content: "root\n" },
    ]);
    try {
      const blob = git(reservedRepo, ["hash-object", "-w", "--stdin"], {
        input: "x\n",
      });
      for (const unsafe of [
        "con.txt",
        "aux",
        "LPT1.txt",
        "nul.tar.gz",
        "trailing.",
        "trailing ",
      ]) {
        const tree = git(reservedRepo, ["mktree"], {
          input: `100644 blob ${blob}\t${unsafe}\n`,
        });
        const commit = git(
          reservedRepo,
          ["commit-tree", tree, "-m", "reserved"],
          {
            input: "",
          },
        );
        git(reservedRepo, ["update-ref", "HEAD", commit]);
        await expect(
          captureBaseline({ workspaceRoot: reservedRepo, platform: "win32" }),
        ).rejects.toMatchObject({
          reason: "baseline_unsupported",
          details: { cause: "unsafe_path", paths: [unsafe] },
        });
      }
    } finally {
      await rm(reservedRepo, { recursive: true, force: true });
    }
  });

  it("rejects tracked and untracked .gitmodules files", async () => {
    root = await createGitRepo("mini-agent-submodule-file-", [
      { path: ".gitmodules", content: '[submodule "x"]\n' },
    ]);
    await expect(
      captureBaseline({ workspaceRoot: root }),
    ).rejects.toMatchObject({
      reason: "baseline_unsupported",
    });

    const untracked = await createGitRepo();
    try {
      await writeFiles(untracked, [
        { path: ".gitmodules", content: '[submodule "y"]\n' },
      ]);
      await expect(
        captureBaseline({ workspaceRoot: untracked }),
      ).rejects.toMatchObject({ reason: "baseline_unsupported" });
    } finally {
      await rm(untracked, { recursive: true, force: true });
    }
  });

  it("excludes an untracked symlink instead of following it", async () => {
    if (process.platform === "win32") {
      // Creating symlinks needs privileges or Developer Mode; the policy is
      // covered on POSIX, and Windows rejects tracked symlinks above.
      return;
    }
    root = await createGitRepo();
    const outside = await mkdtemp(path.join(tmpdir(), "mini-agent-outside-"));
    try {
      await writeFile(path.join(outside, "secret.txt"), "outside\n");
      await symlink(
        path.join(outside, "secret.txt"),
        path.join(root, "link.txt"),
      );
      const baseline = await captureBaseline({ workspaceRoot: root });
      expect(
        baseline.manifest.excluded.find((entry) => entry.path === "link.txt"),
      ).toMatchObject({ path: "link.txt", reason: "untracked-symlink" });
      expect(baseline.manifest.included.map((file) => file.path)).not.toContain(
        "link.txt",
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
