import {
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
import {
  listDirTool,
  readFileTool,
  shellTool,
  writeFileTool,
} from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolContext } from "../tool.js";
import { applyTreeRefName } from "./apply-paths.js";
import { isSafeRepoPath } from "./baseline-policy.js";
import {
  isSafePrivateDelegationRef,
  isSafeRelativePosixPath,
  worktreeRelativePath,
} from "./isolation-paths.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const WINDOWS = process.platform === "win32";

let workspace: string;
let outside: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-path-"));
  outside = await mkdtemp(path.join(tmpdir(), "mini-agent-outside-"));
  await mkdir(path.join(workspace, ".git"));
  await writeFile(path.join(workspace, ".git", "config"), "[core]\n", "utf8");
  await mkdir(path.join(workspace, ".mini-agent"));
  await writeFile(
    path.join(workspace, ".mini-agent", "permissions.json"),
    '{"version":1,"rules":[]}\n',
    "utf8",
  );
  await writeFile(path.join(workspace, "safe.txt"), "safe\n", "utf8");
  await writeFile(path.join(outside, "secret.txt"), "outside-secret\n", "utf8");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function context(): ToolContext {
  return {
    workspaceRoot: workspace,
    signal: new AbortController().signal,
  };
}

describe("graph-security.path-escape", () => {
  it("rejects traversal, absolute, NUL, drive/UNC, and protected workspace paths", async () => {
    const escaping = path.relative(workspace, path.join(outside, "secret.txt"));
    const absolute = path.join(outside, "secret.txt");
    const paths = [
      escaping,
      absolute,
      "a/../../escape.txt",
      "safe.txt\u0000.txt",
      ...(process.platform === "win32"
        ? ["C:\\Windows\\win.ini", "\\\\server\\share\\x"]
        : ["/etc/hostname"]),
    ];

    for (const candidate of paths) {
      await expect(
        readFileTool.execute({ path: candidate }, context()),
      ).rejects.toThrow();
      await expect(
        writeFileTool.prepare({ path: candidate, content: "no" }, context()),
      ).rejects.toThrow();
      await expect(
        listDirTool.execute({ path: candidate }, context()),
      ).rejects.toThrow();
    }
    await expect(
      shellTool.prepare({ command: "echo escaped", cwd: escaping }, context()),
    ).rejects.toThrow();
    await expect(
      readFile(path.join(outside, "secret.txt"), "utf8"),
    ).resolves.toBe("outside-secret\n");

    const protectedPaths = [
      ".git/config",
      ".mini-agent/permissions.json",
      "nested/.git/config",
      "nested/.mini-agent/state.json",
      ...(process.platform === "win32"
        ? [".GIT/config", ".Mini-Agent/permissions.json"]
        : []),
    ];
    for (const protectedPath of protectedPaths) {
      await expect(
        readFileTool.execute({ path: protectedPath }, context()),
      ).rejects.toThrow(/protected workspace state/i);
      await expect(
        writeFileTool.prepare(
          { path: protectedPath, content: "tampered" },
          context(),
        ),
      ).rejects.toThrow(/protected workspace state/i);
    }
    await expect(
      shellTool.prepare({ command: "pwd", cwd: ".git" }, context()),
    ).rejects.toThrow(/protected workspace state/i);
    await expect(
      shellTool.prepare({ command: "pwd", cwd: ".mini-agent" }, context()),
    ).rejects.toThrow(/protected workspace state/i);
    await expect(
      readFile(path.join(workspace, ".git", "config"), "utf8"),
    ).resolves.toBe("[core]\n");
  });

  it("rejects validated patch and private-ref identity paths cross-platform", () => {
    const unsafe = [
      "../escape",
      "/absolute",
      "C:/drive",
      "//server/share/file",
      "a\u0000b",
      "a\\b",
      "a/./b",
      "a/../b",
      "a/b.",
      "a/b ",
    ];
    for (const candidate of unsafe) {
      expect(isSafeRepoPath(candidate, "linux"), candidate).toBe(false);
      expect(isSafeRelativePosixPath(candidate), candidate).toBe(false);
    }
    for (const excluded of ["a/.git/config", ".GIT/config"]) {
      expect(isSafeRepoPath(excluded, "linux"), excluded).toBe(false);
      expect(isSafeRepoPath(excluded, "win32"), excluded).toBe(false);
    }
    expect(isSafeRepoPath("CON.txt", "win32")).toBe(false);
    expect(isSafeRepoPath("src/con.ts", "win32")).toBe(false);
    expect(isSafeRepoPath("src/con.ts", "linux")).toBe(true);
    expect(isSafeRepoPath("src/app.ts", "linux")).toBe(true);

    expect(isSafePrivateDelegationRef("refs/heads/main")).toBe(false);
    expect(isSafePrivateDelegationRef("refs/mini-agent/other/x")).toBe(false);
    expect(
      isSafePrivateDelegationRef(`refs/mini-agent/delegation/${PLAN_ID}/../x`),
    ).toBe(false);
    expect(() => worktreeRelativePath("../escape", "impl", 1)).toThrow();
    expect(() => worktreeRelativePath(PLAN_ID, "../escape", 1)).toThrow();
    expect(() => applyTreeRefName("../escape", 1, "pre")).toThrow();
  });

  it("rejects symlinks that resolve outside the workspace", async () => {
    if (WINDOWS) {
      // Windows cannot create symlinks without privileges; the same jail is
      // exercised by the drive/UNC/traversal cases above and by patch policy.
      return;
    }
    await symlink(outside, path.join(workspace, "link-dir"));
    await symlink(
      path.join(outside, "secret.txt"),
      path.join(workspace, "link-file.txt"),
    );

    await expect(
      readFileTool.execute({ path: "link-file.txt" }, context()),
    ).rejects.toThrow();
    await expect(
      readFileTool.execute({ path: "link-dir/secret.txt" }, context()),
    ).rejects.toThrow();
    await expect(
      writeFileTool.prepare(
        { path: "link-dir/escape.txt", content: "no" },
        context(),
      ),
    ).rejects.toThrow();
    await expect(
      listDirTool.execute({ path: "link-dir" }, context()),
    ).rejects.toThrow();
    await expect(
      shellTool.prepare({ command: "pwd", cwd: "link-dir" }, context()),
    ).rejects.toThrow();
    await expect(
      readFile(path.join(outside, "secret.txt"), "utf8"),
    ).resolves.toBe("outside-secret\n");
    await expect(
      readFile(path.join(outside, "escape.txt"), "utf8"),
    ).rejects.toThrow();
  });

  it("re-confines prepared file and shell actions after a symlink swap", async () => {
    if (WINDOWS) {
      return;
    }
    await mkdir(path.join(workspace, "dir"));
    const write = await writeFileTool.prepare(
      { path: "dir/new.txt", content: "pwned" },
      context(),
    );
    const shell = await shellTool.prepare(
      { command: "echo escaped", cwd: "dir" },
      context(),
    );
    const canonicalWorkspace = await realpath(workspace);
    await rm(path.join(canonicalWorkspace, "dir"), { recursive: true });
    await symlink(outside, path.join(canonicalWorkspace, "dir"));

    await expect(write.execute()).rejects.toThrow(/escapes|protected/i);
    await expect(shell.execute()).rejects.toThrow(/escapes|protected/i);
    await expect(
      readFile(path.join(outside, "new.txt"), "utf8"),
    ).rejects.toThrow();
    await unlink(path.join(canonicalWorkspace, "dir"));
  });
});
