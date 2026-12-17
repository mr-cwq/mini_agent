import { realpath, rm } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDirectory } from "../private-dir.js";
import {
  type ArchiveGraphNodeTranscriptOptions,
  archiveGraphNodeTranscript,
  graphNodeTranscriptArchivePath,
} from "../subagent.js";
import { sameFilesystemPath } from "../workspace-path.js";
import {
  BaselineError,
  captureBaseline,
  removeBaselineRef,
  retainBaselineRef,
  type WorkspaceBaseline,
  writeBaselineManifest,
} from "./baseline.js";
import {
  errorMessage,
  isAbortError,
  lstatOrUndefined,
} from "./isolation-fs.js";
import {
  assertSafePlanId,
  graphBaselineRefName,
  isSafeRelativePosixPath,
  MAX_TRANSCRIPT_PATH_LENGTH,
  nodeBaselineRefName,
  WorktreeError,
  worktreeAbsolutePath,
} from "./isolation-paths.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeIsolation,
  NodeIsolationCleanup,
  NodeIsolationFinish,
  NodeIsolationStart,
} from "./node-executor.js";
import { ISOLATION_REASONS } from "./preflight.js";
import type { GraphBaselineFacts, NodeWorktreeFacts } from "./records.js";
import {
  createWorktree,
  type ManagedWorktree,
  preserveWorktree,
  removeWorktree,
} from "./worktree.js";

/** Provisioning failure codes recorded on a node that never started. */
export type ProvisioningFailureCode =
  "worktree_creation_failed" | "execution_root_failed";

/** A node-level provisioning failure with its specific cause for records. */
export class IsolationProvisioningError extends Error {
  readonly code: ProvisioningFailureCode;
  readonly reason: string;
  readonly details: Record<string, unknown>;

  constructor(
    code: ProvisioningFailureCode,
    reason: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "IsolationProvisioningError";
    this.code = code;
    this.reason = reason;
    this.details = { reason, ...details };
  }
}

export interface PrepareGraphBaselineOptions {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly implementerNodeIds: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export type PrepareGraphBaselineOutcome =
  | {
      readonly ok: true;
      readonly baseline: GraphBaselineFacts;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
      readonly details: Record<string, unknown>;
    };

/** Workspace-relative POSIX manifest path for an accepted graph baseline. */
export function graphBaselineManifestPath(planId: string): string {
  assertSafePlanId(planId);
  return `.mini-agent/delegation/${planId}/baseline.json`;
}

/**
 * Validates worktree path budgets, captures the graph baseline, writes its
 * private manifest, and retains the graph baseline tree with a private ref.
 * Nothing here starts a node or creates a worktree; a failure rejects the plan.
 */
export async function prepareGraphBaseline(
  options: PrepareGraphBaselineOptions,
): Promise<PrepareGraphBaselineOutcome> {
  const platform = options.platform ?? process.platform;
  let normalizedPlanId: string;
  try {
    assertSafePlanId(options.planId);
    normalizedPlanId = options.planId;
  } catch (error) {
    return {
      ok: false,
      reason: ISOLATION_REASONS.worktreeUnavailable,
      message: errorMessage(error),
      details: { cause: "unsafe_plan_id" },
    };
  }

  let workspaceRoot: string;
  try {
    workspaceRoot = await realpath(options.workspaceRoot);
  } catch (error) {
    return {
      ok: false,
      reason: ISOLATION_REASONS.worktreeUnavailable,
      message: `Workspace cannot be resolved for worktree isolation: ${errorMessage(error)}`,
      details: { cause: "workspace_missing" },
    };
  }

  for (const nodeId of options.implementerNodeIds) {
    try {
      worktreeAbsolutePath(
        workspaceRoot,
        normalizedPlanId,
        nodeId,
        1,
        platform,
      );
    } catch (error) {
      if (error instanceof WorktreeError) {
        return {
          ok: false,
          reason:
            error.reason === ISOLATION_REASONS.worktreePathTooLong
              ? error.reason
              : ISOLATION_REASONS.worktreeUnavailable,
          message: error.message,
          details: { ...error.details, nodeId },
        };
      }
      return {
        ok: false,
        reason: ISOLATION_REASONS.worktreeUnavailable,
        message: errorMessage(error),
        details: { cause: "worktree_path_invalid", nodeId },
      };
    }
  }

  let baseline: WorkspaceBaseline;
  try {
    baseline = await captureBaseline({
      workspaceRoot,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    return { ok: false, ...describeBaselineCaptureFailure(error) };
  }

  const manifestPath = path.join(
    workspaceRoot,
    ...graphBaselineManifestPath(normalizedPlanId).split("/"),
  );
  try {
    await writeBaselineManifest(manifestPath, baseline.manifest);
  } catch (error) {
    return {
      ok: false,
      reason: ISOLATION_REASONS.baselineIncomplete,
      message: `Could not write the graph baseline manifest: ${errorMessage(error)}`,
      details: { cause: "manifest_write_failed" },
    };
  }

  try {
    await retainBaselineRef(
      workspaceRoot,
      graphBaselineRefName(normalizedPlanId),
      baseline.tree,
      options.signal ? { signal: options.signal } : {},
    );
  } catch (error) {
    await rm(manifestPath, { force: true }).catch(() => undefined);
    if (isAbortError(error)) {
      throw error;
    }
    return {
      ok: false,
      ...describeBaselineCaptureFailure(error, "ref_update_failed"),
    };
  }

  return {
    ok: true,
    baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
  };
}

interface ManagedAttempt {
  readonly managed: ManagedWorktree;
  cleanupAllowed: boolean;
}

export interface WorktreeIsolationOptions {
  readonly workspaceRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly cleanupRetries?: number;
  readonly cleanupRetryDelayMs?: number;
  /** Test seams default to the real baseline/worktree/transcript operations. */
  readonly captureBaseline?: typeof captureBaseline;
  readonly createWorktree?: typeof createWorktree;
  readonly removeWorktree?: typeof removeWorktree;
  readonly preserveWorktree?: typeof preserveWorktree;
  readonly archiveTranscript?: typeof archiveGraphNodeTranscript;
  readonly prepareExecutionRoot?: (root: string) => Promise<void>;
}

/**
 * Engine-facing isolation service for one graph run. It owns node baselines,
 * worktree provisioning, transcript archiving, result-tree comparison, and the
 * preserve/remove decision; executors only receive a resolved execution root.
 */
export class WorktreeIsolation implements NodeIsolation {
  private readonly workspaceRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly cleanupRetries?: number;
  private readonly cleanupRetryDelayMs?: number;
  private readonly captureBaselineFn: typeof captureBaseline;
  private readonly createWorktreeFn: typeof createWorktree;
  private readonly removeWorktreeFn: typeof removeWorktree;
  private readonly preserveWorktreeFn: typeof preserveWorktree;
  private readonly archiveTranscriptFn: typeof archiveGraphNodeTranscript;
  private readonly prepareExecutionRootFn: (root: string) => Promise<void>;
  private readonly worktrees = new Map<string, ManagedAttempt>();

  constructor(options: WorktreeIsolationOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.platform = options.platform ?? process.platform;
    if (options.cleanupRetries !== undefined) {
      this.cleanupRetries = options.cleanupRetries;
    }
    if (options.cleanupRetryDelayMs !== undefined) {
      this.cleanupRetryDelayMs = options.cleanupRetryDelayMs;
    }
    this.captureBaselineFn = options.captureBaseline ?? captureBaseline;
    this.createWorktreeFn = options.createWorktree ?? createWorktree;
    this.removeWorktreeFn = options.removeWorktree ?? removeWorktree;
    this.preserveWorktreeFn = options.preserveWorktree ?? preserveWorktree;
    this.archiveTranscriptFn =
      options.archiveTranscript ?? archiveGraphNodeTranscript;
    this.prepareExecutionRootFn =
      options.prepareExecutionRoot ?? prepareExecutionRoot;
  }

  async prepare(
    input: NodeExecutionInput,
  ): Promise<NodeIsolationStart | undefined> {
    if (input.type !== "implementer") {
      return undefined;
    }
    const abortSignal = input.signal;
    let baseline: WorkspaceBaseline;
    try {
      baseline = await this.captureBaselineFn({
        workspaceRoot: this.workspaceRoot,
        platform: this.platform,
        ...(abortSignal ? { signal: abortSignal } : {}),
      });
    } catch (error) {
      throw provisioningError("worktree_creation_failed", error, {
        stage: "baseline",
      });
    }

    let refName: string;
    try {
      refName = nodeBaselineRefName(input.planId, input.nodeId, input.attempt);
    } catch (error) {
      throw provisioningError("worktree_creation_failed", error, {
        stage: "baseline",
      });
    }
    try {
      await retainBaselineRef(
        this.workspaceRoot,
        refName,
        baseline.tree,
        abortSignal ? { signal: abortSignal } : {},
      );
    } catch (error) {
      await this.removeNodeRefBestEffort(
        input.planId,
        input.nodeId,
        input.attempt,
      );
      throw provisioningError("worktree_creation_failed", error, {
        stage: "baseline_ref",
      });
    }

    let managed: ManagedWorktree;
    try {
      managed = await this.createWorktreeFn({
        workspaceRoot: this.workspaceRoot,
        planId: input.planId,
        nodeId: input.nodeId,
        attempt: input.attempt,
        baseline: {
          tree: baseline.tree,
          fingerprint: baseline.fingerprint,
        },
        platform: this.platform,
        ...(abortSignal ? { signal: abortSignal } : {}),
        ...this.createCleanupOptions(),
      });
    } catch (error) {
      await this.removeNodeRefBestEffort(
        input.planId,
        input.nodeId,
        input.attempt,
      );
      throw provisioningError("worktree_creation_failed", error, {
        stage: "worktree",
      });
    }

    try {
      await this.prepareExecutionRootFn(managed.path);
    } catch (error) {
      let cleanupWarning: string | undefined;
      try {
        await this.removeWorktreeFn(managed, this.removeCleanupOptions());
      } catch (cleanupError) {
        cleanupWarning = errorMessage(cleanupError);
      }
      if (cleanupWarning === undefined) {
        await this.removeNodeRefBestEffort(
          input.planId,
          input.nodeId,
          input.attempt,
        );
      }
      throw provisioningError("execution_root_failed", error, {
        stage: "execution_root",
        ...(cleanupWarning !== undefined ? { cleanupWarning } : {}),
      });
    }

    const worktree: NodeWorktreeFacts = {
      path: managed.relativePath,
      nodeBaselineTree: managed.baselineTree,
      baselineFingerprint: managed.baselineFingerprint,
    };
    this.worktrees.set(attemptKey(input), {
      managed,
      cleanupAllowed: false,
    });
    return { worktree, executionRoot: managed.path };
  }

  async discard(
    input: NodeExecutionInput,
    _worktree: NodeWorktreeFacts,
  ): Promise<void> {
    const key = attemptKey(input);
    const attempt = this.worktrees.get(key);
    this.worktrees.delete(key);
    if (!attempt) {
      return;
    }
    await this.removeWorktreeFn(attempt.managed, this.removeCleanupOptions());
  }

  async finalize(input: {
    input: NodeExecutionInput;
    facts: DelegationExecutionFacts;
    worktree: NodeWorktreeFacts;
  }): Promise<NodeIsolationFinish> {
    const attempt = this.worktrees.get(attemptKey(input.input));
    if (!attempt) {
      return {
        worktreePreserved: true,
        warnings: [
          `Worktree ${input.worktree.path} was not in the prepared state; preserving it without cleanup.`,
        ],
      };
    }
    const warnings: string[] = [];
    const managed = attempt.managed;

    const transcriptPointer = input.facts.transcriptPath;
    const liveRelative =
      typeof transcriptPointer === "string" &&
      isSafeRelativePosixPath(transcriptPointer, {
        maxLength: MAX_TRANSCRIPT_PATH_LENGTH,
      })
        ? transcriptPointer
        : undefined;
    if (transcriptPointer !== undefined && liveRelative === undefined) {
      warnings.push(
        `Live transcript pointer for worktree ${managed.relativePath} was unsafe; the worktree was preserved.`,
      );
    }
    const livePath =
      liveRelative === undefined
        ? undefined
        : path.join(managed.path, ...liveRelative.split("/"));
    const liveWorkspacePath =
      liveRelative === undefined
        ? undefined
        : `${managed.relativePath}/${liveRelative}`;
    const safeLiveWorkspacePath =
      liveWorkspacePath !== undefined &&
      isSafeRelativePosixPath(liveWorkspacePath, {
        maxLength: MAX_TRANSCRIPT_PATH_LENGTH,
      })
        ? liveWorkspacePath
        : undefined;

    let liveExists = false;
    if (livePath !== undefined) {
      const info = await lstatOrUndefined(livePath);
      liveExists =
        info !== undefined && !info.isSymbolicLink() && info.isFile();
      if (!liveExists) {
        warnings.push(
          `Live transcript for worktree ${managed.relativePath} was missing or invalid; the worktree was preserved.`,
        );
      }
    }

    let archivedPath: string | undefined;
    if (livePath !== undefined && liveExists) {
      try {
        archivedPath = await this.archiveTranscriptFn({
          sourcePath: livePath,
          workspaceRoot: managed.workspaceRoot,
          planId: input.input.planId,
          nodeId: input.input.nodeId,
          attempt: input.input.attempt,
        } satisfies ArchiveGraphNodeTranscriptOptions);
      } catch (error) {
        warnings.push(
          `Could not archive the transcript for worktree ${managed.relativePath}: ${errorMessage(error)}. The worktree was preserved.`,
        );
      }
    }

    // Stage 5 moves cleanup to apply settlement: every completed worktree is
    // preserved here so the apply service can capture its result and archive
    // evidence before cleanupApplied removes it. Cleanup is only allowed once
    // the transcript was archived durably.
    attempt.cleanupAllowed = archivedPath !== undefined;
    try {
      const state = await this.preserveWorktreeFn(managed);
      if (!state.exists) {
        warnings.push(
          `Preserved worktree ${managed.relativePath} is missing at finalization.`,
        );
      }
    } catch (error) {
      warnings.push(
        `Could not verify preserved worktree ${managed.relativePath}: ${errorMessage(error)}.`,
      );
    }
    const transcriptPath = archivedPath ?? safeLiveWorkspacePath;
    return {
      worktreePreserved: true,
      ...(transcriptPath !== undefined ? { transcriptPath } : {}),
      ...(safeLiveWorkspacePath !== undefined
        ? { liveTranscriptPath: safeLiveWorkspacePath }
        : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async cleanupApplied(input: {
    input: NodeExecutionInput;
    worktree: NodeWorktreeFacts;
  }): Promise<NodeIsolationCleanup> {
    const key = attemptKey(input.input);
    const attempt = this.worktrees.get(key);
    if (!attempt) {
      return await this.cleanupResumedApply(input.input, input.worktree);
    }
    if (!attempt.cleanupAllowed) {
      if (!(await this.hasArchivedTranscript(input.input))) {
        return { worktreePreserved: true };
      }
    }
    return await this.removeManagedWorktree(key, attempt.managed);
  }

  private async hasArchivedTranscript(
    input: NodeExecutionInput,
  ): Promise<boolean> {
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(this.workspaceRoot);
    } catch {
      workspaceRoot = path.resolve(this.workspaceRoot);
    }
    try {
      const archiveRelative = graphNodeTranscriptArchivePath(
        input.planId,
        input.nodeId,
        input.attempt,
      );
      const info = await lstatOrUndefined(
        path.join(workspaceRoot, ...archiveRelative.split("/")),
      );
      return info !== undefined && !info.isSymbolicLink() && info.isFile();
    } catch {
      return false;
    }
  }

  /**
   * Cleanup for a preserved worktree from an earlier process. Cleanup is
   * allowed only when its durable transcript archive exists; a missing archive
   * or failed removal preserves the worktree with a bounded warning.
   */
  private async cleanupResumedApply(
    input: NodeExecutionInput,
    worktree: NodeWorktreeFacts,
  ): Promise<NodeIsolationCleanup> {
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(this.workspaceRoot);
    } catch {
      workspaceRoot = path.resolve(this.workspaceRoot);
    }
    const managed: ManagedWorktree = {
      workspaceRoot,
      planId: input.planId,
      nodeId: input.nodeId,
      attempt: input.attempt,
      path: path.join(workspaceRoot, ...worktree.path.split("/")),
      relativePath: worktree.path,
      baselineTree: worktree.nodeBaselineTree,
      baselineFingerprint: worktree.baselineFingerprint,
    };
    if (!(await this.hasArchivedTranscript(input))) {
      return {
        worktreePreserved: true,
        warnings: [
          `Preserved worktree ${worktree.path} has no durable transcript archive; preserving it without cleanup.`,
        ],
      };
    }
    return await this.removeManagedWorktree(
      attemptKey({
        planId: input.planId,
        nodeId: input.nodeId,
        attempt: input.attempt,
      }),
      managed,
    );
  }

  private async removeManagedWorktree(
    key: string,
    managed: ManagedWorktree,
  ): Promise<NodeIsolationCleanup> {
    try {
      await this.removeWorktreeFn(managed, this.removeCleanupOptions());
      this.worktrees.delete(key);
      return { worktreePreserved: false };
    } catch (error) {
      let exists = true;
      try {
        exists = (await lstatOrUndefined(managed.path)) !== undefined;
      } catch {
        exists = true;
      }
      if (!exists) {
        this.worktrees.delete(key);
      }
      return {
        worktreePreserved: exists,
        warnings: [
          exists
            ? `Could not remove worktree ${managed.relativePath}: ${errorMessage(error)}. It was preserved.`
            : `Worktree ${managed.relativePath} was removed, but cleanup reported: ${errorMessage(error)}.`,
        ],
      };
    }
  }

  private createCleanupOptions(): {
    cleanupRetries?: number;
    cleanupRetryDelayMs?: number;
  } {
    return {
      ...(this.cleanupRetries !== undefined
        ? { cleanupRetries: this.cleanupRetries }
        : {}),
      ...(this.cleanupRetryDelayMs !== undefined
        ? { cleanupRetryDelayMs: this.cleanupRetryDelayMs }
        : {}),
    };
  }

  private removeCleanupOptions(): {
    retries?: number;
    retryDelayMs?: number;
  } {
    return {
      ...(this.cleanupRetries !== undefined
        ? { retries: this.cleanupRetries }
        : {}),
      ...(this.cleanupRetryDelayMs !== undefined
        ? { retryDelayMs: this.cleanupRetryDelayMs }
        : {}),
    };
  }

  private async removeNodeRefBestEffort(
    planId: string,
    nodeId: string,
    attemptNumber: number,
  ): Promise<void> {
    try {
      await removeBaselineRef(
        this.workspaceRoot,
        nodeBaselineRefName(planId, nodeId, attemptNumber),
      );
    } catch {
      // Best-effort cleanup after a failed preparation; the node never started.
    }
  }
}

/** The default execution-root preparation verifies and prepares agent state. */
async function prepareExecutionRoot(root: string): Promise<void> {
  const info = await lstatOrUndefined(root);
  if (info === undefined) {
    throw new WorktreeError(
      "worktree_missing",
      `Worktree is missing before execution: ${root}`,
    );
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree execution root is not a managed directory: ${root}`,
    );
  }
  const canonical = await realpath(root);
  if (!sameFilesystemPath(canonical, root)) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree execution root did not canonicalise as expected: ${root}`,
    );
  }
  await ensurePrivateDirectory(path.join(root, ".mini-agent"));
}

function attemptKey(input: {
  planId: string;
  nodeId: string;
  attempt: number;
}): string {
  return `${input.planId}\0${input.nodeId}\0${input.attempt}`;
}

function provisioningError(
  code: ProvisioningFailureCode,
  error: unknown,
  extra: Record<string, unknown>,
): IsolationProvisioningError {
  const reason =
    error instanceof BaselineError ||
    error instanceof WorktreeError ||
    (isRecord(error) && typeof error.reason === "string")
      ? String((error as { reason: unknown }).reason)
      : code === "worktree_creation_failed"
        ? ISOLATION_REASONS.worktreeUnavailable
        : "execution_root_unavailable";
  const details =
    error instanceof Error && "details" in error && isRecord(error.details)
      ? { ...error.details }
      : {};
  return new IsolationProvisioningError(code, reason, errorMessage(error), {
    ...extra,
    ...details,
  });
}

/**
 * Maps a graph-baseline capture failure to the stable rejection reason and
 * safe details shared by plan preflight and resume validation.
 */
export function describeBaselineCaptureFailure(
  error: unknown,
  fallbackCause?: string,
): {
  reason: string;
  message: string;
  details: Record<string, unknown>;
} {
  if (error instanceof BaselineError) {
    const reason = mapBaselineReason(error.reason);
    return {
      reason,
      message:
        reason === ISOLATION_REASONS.gitSubdirectory
          ? "Implementer nodes require the workspace to be the root of its git repository."
          : error.message,
      details: { ...error.details },
    };
  }
  return {
    reason: ISOLATION_REASONS.baselineIncomplete,
    message: errorMessage(error),
    details: fallbackCause !== undefined ? { cause: fallbackCause } : {},
  };
}

function mapBaselineReason(reason: string): string {
  switch (reason) {
    case "workspace_not_repo_root":
      return ISOLATION_REASONS.gitSubdirectory;
    case "non_git_workspace":
      return ISOLATION_REASONS.nonGitWorkspace;
    case "repository_probe_failed":
      return ISOLATION_REASONS.probeFailed;
    case "baseline_unborn":
      return ISOLATION_REASONS.baselineUnborn;
    case "baseline_incomplete":
      return ISOLATION_REASONS.baselineIncomplete;
    case "baseline_unsupported":
      return ISOLATION_REASONS.baselineUnsupported;
    case "worktree_unavailable":
      return ISOLATION_REASONS.worktreeUnavailable;
    case "worktree_path_too_long":
      return ISOLATION_REASONS.worktreePathTooLong;
    default:
      return reason;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
