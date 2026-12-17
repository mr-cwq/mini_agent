import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

export interface TestGitFile {
  path: string;
  content: string;
  mode?: number;
}

export function git(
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

const DEFAULT_FILES: readonly TestGitFile[] = [
  { path: "README.md", content: "root\n" },
  { path: "src/app.ts", content: "export const app = 1;\n" },
];

export async function initGitRepoAt(
  root: string,
  files: readonly TestGitFile[] = DEFAULT_FILES,
): Promise<void> {
  await mkdir(root, { recursive: true });
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test User"]);
  await writeFiles(root, files);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "initial"]);
}

export async function createGitRepo(
  prefix = "mini-agent-git-",
  files: readonly TestGitFile[] = DEFAULT_FILES,
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  await initGitRepoAt(root, files);
  return root;
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function hasGitRef(repo: string, refName: string): boolean {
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

export type TreeOp =
  | {
      readonly type: "set";
      readonly path: string;
      readonly mode: "100644" | "100755" | "120000" | "160000";
      readonly oid?: string;
      readonly content?: string;
    }
  | { readonly type: "remove"; readonly path: string };

/** Builds a git tree object in a private temp index without touching HEAD or the working tree. */
export async function buildGitTree(
  root: string,
  baseTree: string | undefined,
  ops: readonly TreeOp[],
): Promise<string> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "mini-agent-tree-index-"));
  const indexPath = path.join(tempDir, "index");
  try {
    const env = { GIT_INDEX_FILE: indexPath };
    if (baseTree !== undefined) {
      git(root, ["read-tree", baseTree], { env });
    }
    for (const op of ops) {
      if (op.type === "remove") {
        git(root, ["update-index", "--force-remove", op.path], { env });
        continue;
      }
      const oid =
        op.oid ??
        git(root, ["hash-object", "-w", "--stdin"], {
          input: op.content ?? "",
        });
      git(
        root,
        [
          "update-index",
          "--add",
          "--cacheinfo",
          `${op.mode},${oid},${op.path}`,
        ],
        { env },
      );
    }
    return git(root, ["write-tree"], { env });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Adds a tracked symlink at repoPath and commits it without touching the working tree. */
export async function addTrackedSymlink(
  root: string,
  repoPath: string,
  target: string,
  options: { commitMessage?: string } = {},
): Promise<string> {
  const oid = git(root, ["hash-object", "-w", "--stdin"], { input: target });
  git(root, [
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${oid},${repoPath}`,
  ]);
  git(root, ["commit", "-qm", options.commitMessage ?? "track symlink"]);
  return oid;
}

export async function writeFiles(
  root: string,
  files: readonly TestGitFile[],
): Promise<void> {
  for (const file of files) {
    const target = path.join(root, ...file.path.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content, { encoding: "utf8" });
    if (file.mode !== undefined) {
      await chmod(target, file.mode);
    }
  }
}
