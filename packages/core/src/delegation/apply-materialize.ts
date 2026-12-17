import { mkdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { isInsideWorkspace } from "../workspace-path.js";
import { fixedExcludedReason, isSafeRepoPath } from "./baseline-policy.js";
import { runGit } from "./git.js";
import { errorMessage, lstatOrUndefined } from "./isolation-fs.js";
import { isGitObjectId } from "./isolation-paths.js";
import { readTreeDiffEntries } from "./patch.js";

export interface MaterializeTreeChangeOptions {
  readonly workspaceRoot: string;
  readonly fromTree: string;
  readonly toTree: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export interface MaterializeTreeChangeBehavior {
  /**
   * Restore mode tolerates directories at paths absent from the target tree so
   * a failed materialization can reconcile a pre-existing directory with its
   * retained children. Normal apply fails closed on that condition.
   */
  readonly tolerateDirectories?: boolean;
}

export interface MaterializeTreeChangeResult {
  readonly changedPaths: readonly string[];
}

/**
 * Restores only the paths differing between two trees into the working tree
 * without modifying the real index. Used for apply materialization and for
 * restoring the pre-image after a failed materialization.
 */
export async function materializeTreeChange(
  options: MaterializeTreeChangeOptions,
  behavior: MaterializeTreeChangeBehavior = {},
): Promise<MaterializeTreeChangeResult> {
  const platform = options.platform ?? process.platform;
  if (!isGitObjectId(options.fromTree) || !isGitObjectId(options.toTree)) {
    throw new Error("Materialization requires valid git tree object ids.");
  }
  const entries = await readTreeDiffEntries(
    options.workspaceRoot,
    options.fromTree,
    options.toTree,
    options.signal ? { signal: options.signal } : {},
  );
  if (entries.length === 0) {
    return { changedPaths: [] };
  }
  for (const entry of entries) {
    assertMaterializePath(entry.path, platform);
  }
  const root = path.resolve(options.workspaceRoot);
  const tolerateDirectories = behavior.tolerateDirectories === true;
  const deletions = entries
    .filter((entry) => entry.newMode === "000000")
    .sort((left, right) => compareDeletedPaths(left.path, right.path));
  for (const entry of deletions) {
    const target = path.join(root, ...entry.path.split("/"));
    assertInsideRoot(root, target);
    const info = await lstatOrUndefined(target);
    if (info === undefined) {
      await pruneEmptyParents(root, path.dirname(target));
      continue;
    }
    if (info.isDirectory()) {
      if (tolerateDirectories) {
        await pruneEmptyParents(root, path.dirname(target));
        continue;
      }
      throw new Error(`Cannot remove directory at patch path "${entry.path}".`);
    }
    await unlink(target);
    await pruneEmptyParents(root, path.dirname(target));
  }
  const writes = entries
    .filter((entry) => entry.newMode !== "000000")
    .sort((left, right) => compareWrittenPaths(left.path, right.path));
  for (const entry of writes) {
    const target = path.join(root, ...entry.path.split("/"));
    assertInsideRoot(root, target);
    await mkdir(path.dirname(target), { recursive: true });
    const info = await lstatOrUndefined(target);
    if (info?.isDirectory()) {
      try {
        await rmdir(target);
      } catch (error) {
        throw new Error(
          `Cannot replace non-empty directory at patch path "${entry.path}": ${errorMessage(error)}`,
        );
      }
    }
  }
  const writePaths = writes.map((entry) => entry.path);
  for (let offset = 0; offset < writePaths.length; offset += 100) {
    const batch = writePaths.slice(offset, offset + 100);
    await runGit(
      ["restore", "--source", options.toTree, "--worktree", "--", ...batch],
      {
        cwd: root,
        env: { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
  }
  return { changedPaths: [...entries.map((entry) => entry.path)].sort() };
}

function assertMaterializePath(
  repoPath: string,
  platform: NodeJS.Platform,
): void {
  if (!isSafeRepoPath(repoPath, platform)) {
    throw new Error(`Unsafe materialization path: ${repoPath}`);
  }
  if (fixedExcludedReason(repoPath, platform) !== undefined) {
    throw new Error(`Refusing to materialize excluded path: ${repoPath}`);
  }
}

function assertInsideRoot(root: string, target: string): void {
  if (!isInsideWorkspace(root, target)) {
    throw new Error(`Materialization path escapes the workspace: ${target}`);
  }
}

function compareDeletedPaths(left: string, right: string): number {
  const depth = right.split("/").length - left.split("/").length;
  return depth !== 0 ? depth : left < right ? 1 : left > right ? -1 : 0;
}

function compareWrittenPaths(left: string, right: string): number {
  const depth = left.split("/").length - right.split("/").length;
  return depth !== 0 ? depth : left < right ? -1 : left > right ? 1 : 0;
}

async function pruneEmptyParents(root: string, start: string): Promise<void> {
  let current = start;
  while (current !== root && isInsideWorkspace(root, current)) {
    try {
      await rmdir(current);
    } catch {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}
