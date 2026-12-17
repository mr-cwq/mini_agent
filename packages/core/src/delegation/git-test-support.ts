import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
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
