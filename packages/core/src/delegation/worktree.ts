import { chmod, mkdir, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { sameFilesystemPath } from "../workspace-path.js";
import {
  captureBaseline,
  removeBaselineRef,
  type WorkspaceBaseline,
} from "./baseline.js";
import { GitCommandError, runGit } from "./git.js";
import { errorMessage, lstatOrUndefined } from "./isolation-fs.js";
import {
  isBaselineFingerprint,
  isGitObjectId,
  nodeBaselineRefName,
  WorktreeError,
  type WorktreeIdentity,
  worktreeAbsolutePath,
  worktreeRelativePath,
} from "./isolation-paths.js";
import type { GraphBaselineFacts } from "./records.js";

export { WorktreeError } from "./isolation-paths.js";

export type WorktreeBaselineFact = GraphBaselineFacts;

export interface CreateWorktreeOptions extends WorktreeIdentity {
  readonly workspaceRoot: string;
  readonly baseline: WorktreeBaselineFact;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly cleanupRetries?: number;
  readonly cleanupRetryDelayMs?: number;
}

export interface ManagedWorktreePath extends WorktreeIdentity {
  readonly workspaceRoot: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface ManagedWorktree extends ManagedWorktreePath {
  readonly baselineTree: string;
  readonly baselineFingerprint: string;
}

export interface WorktreePreservation {
  readonly path: string;
  readonly relativePath: string;
  readonly exists: boolean;
}

export interface CleanupRetryOptions {
  readonly retries?: number;
  readonly retryDelayMs?: number;
  readonly signal?: AbortSignal;
}

export type RemoveWorktreeOptions = CleanupRetryOptions;

export interface CaptureWorktreeResultOptions {
  readonly platform?: NodeJS.Platform;
  readonly maxFiles?: number;
  readonly maxBytes?: number;
  readonly maxFileBytes?: number;
  readonly signal?: AbortSignal;
}

export interface PruneWorktreesResult {
  readonly ok: boolean;
  readonly warning?: string;
}

const DEFAULT_CLEANUP_RETRIES = 3;
const DEFAULT_CLEANUP_RETRY_DELAY_MS = 50;

/**
 * Creates and materialises a linked worktree for one node attempt from an
 * immutable node baseline tree. On failure, only the worktree this call began
 * to create is cleaned; existing paths and user directories are untouched.
 */
export async function createWorktree(
  options: CreateWorktreeOptions,
): Promise<ManagedWorktree> {
  if (!isGitObjectId(options.baseline.tree)) {
    throw new WorktreeError(
      "worktree_unavailable",
      "Worktree baseline tree is not a valid git tree object id.",
      { stage: "validate", cause: "invalid_baseline_tree" },
    );
  }
  if (!isBaselineFingerprint(options.baseline.fingerprint)) {
    throw new WorktreeError(
      "worktree_unavailable",
      "Worktree baseline fingerprint is invalid.",
      { stage: "validate", cause: "invalid_baseline_fingerprint" },
    );
  }
  const platform = options.platform ?? process.platform;
  const relativePath = worktreeRelativePath(
    options.planId,
    options.nodeId,
    options.attempt,
  );
  const workspaceRoot = await resolveRoot(options.workspaceRoot);
  const absolutePath = worktreeAbsolutePath(
    workspaceRoot,
    options.planId,
    options.nodeId,
    options.attempt,
    platform,
  );
  const head = await readHead(workspaceRoot, options.signal);
  const parentParts = relativePath.split("/").slice(0, -1);
  try {
    await ensureManagedParents(workspaceRoot, parentParts);
  } catch (error) {
    await removeEmptyParents(workspaceRoot, absolutePath);
    throw error;
  }

  const existing = await lstatOrUndefined(absolutePath);
  if (existing !== undefined) {
    throw new WorktreeError(
      "worktree_exists",
      `Worktree path already exists: ${relativePath}.`,
      { stage: "validate", cause: "path_exists" },
    );
  }

  try {
    await runGit(["worktree", "add", "--detach", absolutePath, head], {
      cwd: workspaceRoot,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    await runGit(["read-tree", "--reset", "-u", options.baseline.tree], {
      cwd: absolutePath,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    const cleanup = await cleanupFailedCreation(
      {
        workspaceRoot,
        planId: options.planId,
        nodeId: options.nodeId,
        attempt: options.attempt,
        path: absolutePath,
        relativePath,
        baselineTree: options.baseline.tree,
        baselineFingerprint: options.baseline.fingerprint,
      },
      {
        ...(options.signal ? { signal: options.signal } : {}),
        retries: options.cleanupRetries ?? 1,
        retryDelayMs: options.cleanupRetryDelayMs ?? 10,
      },
    );
    throw new WorktreeError(
      "worktree_unavailable",
      `Could not create worktree ${relativePath}: ${errorMessage(error)}`,
      {
        stage: "materialize",
        cause:
          error instanceof GitCommandError ? "git_failed" : "create_failed",
        ...(cleanup.warning !== undefined
          ? { cleanupWarning: cleanup.warning }
          : {}),
      },
    );
  }

  const canonical = await realpath(absolutePath).catch(() => undefined);
  if (canonical === undefined || !sameFilesystemPath(canonical, absolutePath)) {
    await cleanupFailedCreation(
      {
        workspaceRoot,
        planId: options.planId,
        nodeId: options.nodeId,
        attempt: options.attempt,
        path: absolutePath,
        relativePath,
        baselineTree: options.baseline.tree,
        baselineFingerprint: options.baseline.fingerprint,
      },
      { retries: 0 },
    );
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree path did not canonicalise as expected: ${relativePath}.`,
      { stage: "canonicalize" },
    );
  }

  return {
    workspaceRoot,
    planId: options.planId,
    nodeId: options.nodeId,
    attempt: options.attempt,
    path: canonical,
    relativePath,
    baselineTree: options.baseline.tree,
    baselineFingerprint: options.baseline.fingerprint,
  };
}

/** Captures the worktree's current result tree using the shared baseline policy. */
export async function captureWorktreeResult(
  worktree: ManagedWorktree,
  options: CaptureWorktreeResultOptions = {},
): Promise<WorkspaceBaseline> {
  await assertManagedWorktreePath(worktree);
  const info = await lstatOrUndefined(worktree.path);
  if (info === undefined) {
    throw new WorktreeError(
      "worktree_missing",
      `Worktree is missing: ${worktree.relativePath}.`,
    );
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree path is not a managed directory: ${worktree.relativePath}.`,
    );
  }
  return captureBaseline({
    workspaceRoot: worktree.path,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.maxFileBytes !== undefined
      ? { maxFileBytes: options.maxFileBytes }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/** Verifies a preserved worktree remains at its managed path without touching it. */
export async function preserveWorktree(
  worktree: ManagedWorktree,
): Promise<WorktreePreservation> {
  await assertManagedWorktreePath(worktree);
  const info = await lstatOrUndefined(worktree.path);
  if (info === undefined) {
    return {
      path: worktree.path,
      relativePath: worktree.relativePath,
      exists: false,
    };
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree path is not a managed directory: ${worktree.relativePath}.`,
    );
  }
  return {
    path: worktree.path,
    relativePath: worktree.relativePath,
    exists: true,
  };
}

/**
 * Force-removes one managed worktree and its git admin entry. Only a path
 * recomputed from the worktree identity under the agent-state root can be
 * removed; symlinks, unknown paths, and user directories fail closed.
 */
export async function removeWorktree(
  worktree: ManagedWorktree,
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  await removeManagedWorktreePath(worktree, options);
}

/**
 * Identity-only variant of `removeWorktree` for callers that need safe
 * managed-path removal without baseline evidence (for example Graph GC of an
 * already-terminal graph).
 */
export async function removeManagedWorktreePath(
  worktree: ManagedWorktreePath,
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  const expected = await expectedManagedPath(worktree);
  const info = await lstatOrUndefined(expected);
  if (info === undefined) {
    await removeNodeBaselineRef(worktree);
    await pruneWorktrees(worktree.workspaceRoot, {
      ...(options.signal ? { signal: options.signal } : {}),
    });
    await removeEmptyParents(worktree.workspaceRoot, expected);
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Refusing to remove non-directory or symlinked worktree path: ${worktree.relativePath}.`,
    );
  }

  const retries = options.retries ?? DEFAULT_CLEANUP_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_CLEANUP_RETRY_DELAY_MS;
  try {
    await withCleanupRetries(
      async () => {
        await removeWorktreeAttempt(
          worktree.workspaceRoot,
          expected,
          worktree.relativePath,
          options.signal,
        );
      },
      {
        retries,
        retryDelayMs,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
  } catch (error) {
    if (error instanceof WorktreeError) {
      throw error;
    }
    throw new WorktreeError(
      "worktree_cleanup_failed",
      `Could not remove worktree ${worktree.relativePath}: ${errorMessage(error)}`,
      { attempts: retries + 1 },
    );
  }
  await pruneWorktrees(worktree.workspaceRoot, {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  await removeEmptyParents(worktree.workspaceRoot, expected);
  await removeNodeBaselineRef(worktree);
}

async function removeNodeBaselineRef(
  worktree: ManagedWorktreePath,
): Promise<void> {
  try {
    await removeBaselineRef(
      worktree.workspaceRoot,
      nodeBaselineRefName(worktree.planId, worktree.nodeId, worktree.attempt),
    );
  } catch (error) {
    throw new WorktreeError(
      "worktree_cleanup_failed",
      `Could not remove node baseline ref for ${worktree.relativePath}: ${errorMessage(error)}`,
    );
  }
}

/** Runs `git worktree prune --expire now` as best-effort admin cleanup. */
export async function pruneWorktrees(
  workspaceRoot: string,
  options: { signal?: AbortSignal } = {},
): Promise<PruneWorktreesResult> {
  try {
    const root = await realpath(workspaceRoot);
    await runGit(["worktree", "prune", "--expire", "now"], {
      cwd: root,
      env: { GIT_OPTIONAL_LOCKS: "0" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, warning: errorMessage(error) };
  }
}

/** Runs one operation with bounded linear-backoff retries. */
export async function withCleanupRetries<T>(
  operation: (attempt: number) => Promise<T>,
  options: CleanupRetryOptions = {},
): Promise<T> {
  const retries = Math.max(0, Math.floor(options.retries ?? 3));
  const delayMs = Math.max(0, options.retryDelayMs ?? 50);
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    throwIfAborted(options.signal);
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt > retries) {
        break;
      }
      if (delayMs > 0) {
        await sleep(delayMs * attempt, options.signal);
      }
    }
  }
  throw lastError;
}

async function removeWorktreeAttempt(
  workspaceRoot: string,
  expected: string,
  relativePath: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await runGit(["worktree", "remove", "--force", expected], {
      cwd: workspaceRoot,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    const info = await lstatOrUndefined(expected);
    if (info === undefined) {
      return;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorktreeError(
        "worktree_path_unsafe",
        `Refusing to remove non-directory or symlinked worktree path: ${relativePath}.`,
      );
    }
    await rm(expected, { recursive: true, force: true }).catch((rmError) => {
      throw new WorktreeError(
        "worktree_cleanup_failed",
        `Could not remove worktree ${relativePath}: ${errorMessage(rmError)}`,
        { cause: errorMessage(error) },
      );
    });
  }
  if ((await lstatOrUndefined(expected)) !== undefined) {
    throw new WorktreeError(
      "worktree_cleanup_failed",
      `Worktree still exists after removal: ${relativePath}.`,
    );
  }
}

async function cleanupFailedCreation(
  worktree: ManagedWorktree,
  options: RemoveWorktreeOptions,
): Promise<{ warning?: string }> {
  try {
    await removeWorktree(worktree, options);
    return {};
  } catch (error) {
    return { warning: errorMessage(error) };
  }
}

async function assertManagedWorktreePath(
  worktree: ManagedWorktree,
): Promise<void> {
  await expectedManagedPath(worktree);
}

async function expectedManagedPath(
  worktree: ManagedWorktreePath,
): Promise<string> {
  const expectedRelative = worktreeRelativePath(
    worktree.planId,
    worktree.nodeId,
    worktree.attempt,
  );
  if (worktree.relativePath !== expectedRelative) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree relative path does not match its identity: ${worktree.relativePath}.`,
    );
  }
  const expected = path.resolve(
    worktree.workspaceRoot,
    ...expectedRelative.split("/"),
  );
  if (!sameFilesystemPath(expected, worktree.path)) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree path is outside the managed layout: ${worktree.path}.`,
    );
  }
  return expected;
}

async function resolveRoot(workspaceRoot: string): Promise<string> {
  try {
    return await realpath(workspaceRoot);
  } catch (error) {
    throw new WorktreeError(
      "worktree_unavailable",
      `Workspace cannot be resolved for worktree provisioning: ${errorMessage(error)}`,
      { stage: "workspace" },
    );
  }
}

async function readHead(
  workspaceRoot: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  try {
    const head = (
      await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        cwd: workspaceRoot,
        ...(signal ? { signal } : {}),
      })
    ).trim();
    if (!isGitObjectId(head)) {
      throw new Error("HEAD is not a valid object id.");
    }
    return head;
  } catch (error) {
    throw new WorktreeError(
      "worktree_unavailable",
      `Cannot provision a worktree without a repository HEAD: ${errorMessage(error)}`,
      { stage: "head" },
    );
  }
}

async function ensureManagedParents(
  workspaceRoot: string,
  parts: readonly string[],
): Promise<void> {
  let current = workspaceRoot;
  for (const part of parts) {
    current = path.join(current, part);
    let info = await lstatOrUndefined(current);
    if (info === undefined) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new WorktreeError(
            "worktree_unavailable",
            `Could not create worktree directory: ${errorMessage(error)}`,
            { stage: "directories" },
          );
        }
      }
      info = await lstatOrUndefined(current);
    }
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorktreeError(
        "worktree_path_unsafe",
        `Worktree parent path is not a safe directory: ${part}.`,
        { stage: "directories" },
      );
    }
    await chmod(current, 0o700).catch(() => undefined);
  }
  const parentReal = await realpath(path.dirname(current));
  if (!sameFilesystemPath(parentReal, path.dirname(path.resolve(current)))) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      "Worktree parent path left the managed directory tree.",
      { stage: "directories" },
    );
  }
}

async function removeEmptyParents(
  workspaceRoot: string,
  removedPath: string,
): Promise<void> {
  const worktreesRoot = path.resolve(workspaceRoot, ".mini-agent", "worktrees");
  let current = path.dirname(removedPath);
  for (let depth = 0; depth < 2; depth += 1) {
    if (!isInside(worktreesRoot, current) || current === worktreesRoot) {
      break;
    }
    try {
      await rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  throw reason instanceof Error
    ? reason
    : new DOMException("The operation was aborted.", "AbortError");
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      cleanup();
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
