import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  type ApplyRetrySource,
  checkApplyDrift,
  loadStoredApplyPatch,
  stageThenLandApply,
} from "./apply.js";
import {
  type ApplyConflictReason,
  type ApplyErrorCode,
  type ApplyFailureReason,
  type ApplyIdentity,
  type ApplyManifestError,
  applyErrorCodeFor,
  assertApplyIdentity,
  recordApplyConflict,
  recordApplyFailure,
  recordApplySkipped,
  writeApplyChangePatch,
} from "./apply-artifacts.js";
import { applyArtifactPaths } from "./apply-paths.js";
import { BaselineError } from "./baseline.js";
import { GitCommandError } from "./git.js";
import { errorMessage, isAbortError } from "./isolation-fs.js";
import {
  type ChangePatch,
  generateWorktreeChangePatch,
  PatchError,
} from "./patch.js";
import type { ApplyApprovalFacts, NodeWorktreeFacts } from "./records.js";
import { type ManagedWorktree, WorktreeError } from "./worktree.js";

/** Tree/fingerprint evidence carried by pre-start outcomes. */
export interface ApplyServiceTreeFacts {
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
}

/** Preview and record facts shared by every apply preparation outcome. */
export interface ApplyPreparedInfo {
  readonly patchRef: string;
  readonly patchHash: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly warnings: readonly string[];
  readonly baselineFingerprint: string;
}

export interface ApplyPrepareInput {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly worktree: NodeWorktreeFacts;
  readonly platform?: NodeJS.Platform;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
  readonly signal?: AbortSignal;
}

export interface ApplyRetryPrepareInput extends ApplyPrepareInput {
  /** The interrupted apply attempt' recorded evidence and patch source. */
  readonly source: ApplyRetrySource;
}

export type ApplyPreparation =
  | { readonly kind: "empty"; readonly info: ApplyPreparedInfo }
  | { readonly kind: "ready"; readonly info: ApplyPreparedInfo }
  | {
      readonly kind: "conflict";
      readonly reason: ApplyConflictReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly conflictRef: string | null;
      readonly patchRef?: string;
      readonly warnings: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    }
  | {
      readonly kind: "failed";
      readonly reason: ApplyFailureReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly patchRef?: string;
      readonly warnings: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    };

export interface ApplyExecuteInput {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity & { readonly applySequence: number };
  readonly baseline: { readonly tree: string; readonly fingerprint: string };
  readonly onPrepared: (prepared: {
    readonly preTree: string;
    readonly preFingerprint: string;
    readonly postTree: string;
    readonly postFingerprint: string;
    readonly patchHash: string;
    readonly filesChanged: number;
    readonly patchRef: string;
    readonly manifestRef: string;
    readonly logRef: string;
  }) => Promise<void>;
}

export type ApplyExecutionResult =
  | {
      readonly status: "applied";
      readonly preTree: string;
      readonly preFingerprint: string;
      readonly postTree: string;
      readonly postFingerprint: string;
      readonly filesChanged: number;
      readonly patchRef: string;
      readonly manifestRef: string;
      readonly logRef: string;
      readonly warnings: readonly string[];
    }
  | {
      readonly status: "conflict";
      readonly reason: ApplyConflictReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly conflictRef: string | null;
      readonly patchRef?: string;
      readonly warnings: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    }
  | {
      readonly status: "failed";
      readonly reason: ApplyFailureReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly patchRef?: string;
      readonly warnings: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    };

export interface ApplyPreStartRecordInput {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly worktree: NodeWorktreeFacts;
  readonly status: "skipped" | "conflict" | "failed";
  readonly reason: string;
  readonly errorCode?: ApplyErrorCode;
  readonly error?: ApplyManifestError | null;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly approval: ApplyApprovalFacts;
  readonly checkpointId?: string;
  readonly warnings?: readonly string[];
  readonly trees?: ApplyServiceTreeFacts;
}

export interface ApplyPreStartRecorded {
  readonly patchRef?: string;
  readonly conflictRef: string | null;
  readonly warnings?: readonly string[];
}

/**
 * Engine-facing apply side-effect seam. The graph engine owns ordering, gates,
 * records, and cleanup; the service owns patch/apply/git evidence operations.
 */
export interface ApplyService {
  prepare(input: ApplyPrepareInput): Promise<ApplyPreparation>;
  /** Validates a stored patch and prepares a retry attempt without regenerating. */
  prepareRetry?(input: ApplyRetryPrepareInput): Promise<ApplyPreparation>;
  execute(input: ApplyExecuteInput): Promise<ApplyExecutionResult>;
  /** Persists engine-decided pre-start evidence when the service supports it. */
  recordPreStart?(
    input: ApplyPreStartRecordInput,
  ): Promise<ApplyPreStartRecorded>;
}

export interface WorktreeApplyServiceOptions {
  readonly platform?: NodeJS.Platform;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
}

interface PreparedState {
  readonly workspaceRoot: string;
  readonly platform: NodeJS.Platform;
  readonly patch: ChangePatch;
}

/** Real service backed by the worktree patch and stage-then-land primitives. */
export class WorktreeApplyService implements ApplyService {
  private readonly platform: NodeJS.Platform | undefined;
  private readonly maxPatchBytes: number | undefined;
  private readonly maxPatchFiles: number | undefined;
  private readonly prepared = new Map<string, PreparedState>();

  constructor(options: WorktreeApplyServiceOptions = {}) {
    this.platform = options.platform;
    this.maxPatchBytes = options.maxPatchBytes;
    this.maxPatchFiles = options.maxPatchFiles;
  }

  async prepare(input: ApplyPrepareInput): Promise<ApplyPreparation> {
    assertApplyIdentity(input.identity);
    const platform = input.platform ?? this.platform ?? process.platform;
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(input.workspaceRoot);
    } catch (error) {
      return this.failedPreparation(input, {
        reason: "io_error",
        errorCode: "apply_failed",
        message: `Workspace cannot be resolved for apply: ${errorMessage(error)}`,
        details: { cause: "workspace_missing" },
        warnings: [],
      });
    }
    const managed: ManagedWorktree = {
      workspaceRoot,
      planId: input.identity.planId,
      nodeId: input.identity.nodeId,
      attempt: input.identity.attempt,
      path: path.join(workspaceRoot, ...input.worktree.path.split("/")),
      relativePath: input.worktree.path,
      baselineTree: input.worktree.nodeBaselineTree,
      baselineFingerprint: input.worktree.baselineFingerprint,
    };

    let patch: ChangePatch;
    try {
      patch = await generateWorktreeChangePatch({
        worktree: managed,
        platform,
        ...(this.maxPatchBytes !== undefined
          ? { maxPatchBytes: this.maxPatchBytes }
          : {}),
        ...(this.maxPatchFiles !== undefined
          ? { maxPatchFiles: this.maxPatchFiles }
          : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        throw error;
      }
      const classification = classifyError(error);
      if (classification.kind === "conflict") {
        return this.recordConflictPreparation(input, {
          workspaceRoot,
          platform,
          reason: classification.reason,
          errorCode: classification.errorCode,
          message: classification.message,
          ...(classification.details !== undefined
            ? { details: classification.details }
            : {}),
          warnings: [],
        });
      }
      return this.recordFailurePreparation(input, {
        workspaceRoot,
        platform,
        reason: classification.reason,
        errorCode: classification.errorCode,
        message: classification.message,
        ...(classification.details !== undefined
          ? { details: classification.details }
          : {}),
        warnings: [],
      });
    }

    const info = patchInfo(input, patch);
    if (patch.empty) {
      try {
        await recordApplySkipped({
          workspaceRoot,
          identity: input.identity,
          patch,
          reason: "empty_patch",
          message: "Result tree matches the node baseline; nothing to apply.",
          error: null,
          warnings: patch.summary.warnings,
        });
      } catch (error) {
        return this.failedPreparation(input, {
          reason: "io_error",
          errorCode: "apply_failed",
          message: `Could not write empty apply evidence: ${errorMessage(error)}`,
          details: { cause: "artifact_write_failed" },
          warnings: [],
        });
      }
      return { kind: "empty", info };
    }

    return this.writeDriftAndPrepare(input, {
      workspaceRoot,
      platform,
      patch,
      info,
      warnings: patch.summary.warnings,
    });
  }

  async prepareRetry(input: ApplyRetryPrepareInput): Promise<ApplyPreparation> {
    assertApplyIdentity(input.identity);
    const platform = input.platform ?? this.platform ?? process.platform;
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(input.workspaceRoot);
    } catch (error) {
      return this.failedPreparation(input, {
        reason: "io_error",
        errorCode: "apply_failed",
        message: `Workspace cannot be resolved for apply retry: ${errorMessage(error)}`,
        details: { cause: "workspace_missing" },
        warnings: [],
      });
    }
    const loaded = await loadStoredApplyPatch({
      workspaceRoot,
      identity: {
        planId: input.identity.planId,
        nodeId: input.identity.nodeId,
        attempt: input.identity.attempt,
        applyAttempt: input.source.applyAttempt,
      },
      expected: input.source,
      ...(this.maxPatchBytes !== undefined
        ? { maxPatchBytes: this.maxPatchBytes }
        : {}),
      ...(this.maxPatchFiles !== undefined
        ? { maxPatchFiles: this.maxPatchFiles }
        : {}),
    });
    if (!loaded.ok) {
      return this.recordConflictPreparation(input, {
        workspaceRoot,
        platform,
        reason:
          loaded.cause === "patch_too_large"
            ? "patch_too_large"
            : "apply_interrupted",
        errorCode: "apply_conflict",
        message: loaded.message,
        details: {
          cause: loaded.cause,
          ...(loaded.details ?? {}),
        },
        warnings: [],
      });
    }
    const stored = loaded.value;
    if (
      stored.preFingerprint !== undefined &&
      stored.preFingerprint !== input.worktree.baselineFingerprint
    ) {
      return this.recordConflictPreparation(input, {
        workspaceRoot,
        platform,
        reason: "baseline_drift",
        errorCode: "baseline_drift",
        message:
          "Stored patch baseline does not match the node baseline fingerprint.",
        details: {
          expectedFingerprint: input.worktree.baselineFingerprint,
          actualFingerprint: stored.preFingerprint,
        },
        patch: stored.patch,
        warnings: stored.warnings,
      });
    }
    return this.writeDriftAndPrepare(input, {
      workspaceRoot,
      platform,
      patch: stored.patch,
      info: {
        patchRef: applyArtifactPaths(input.identity).patch,
        patchHash: stored.patchHash,
        filesChanged: stored.patch.summary.filesChanged,
        insertions: stored.patch.summary.insertions,
        deletions: stored.patch.summary.deletions,
        warnings: stored.warnings,
        baselineFingerprint: input.worktree.baselineFingerprint,
      },
      warnings: stored.warnings,
    });
  }

  private async writeDriftAndPrepare(
    input: ApplyPrepareInput,
    context: {
      readonly workspaceRoot: string;
      readonly platform: NodeJS.Platform;
      readonly patch: ChangePatch;
      readonly info: ApplyPreparedInfo;
      readonly warnings: readonly string[];
    },
  ): Promise<ApplyPreparation> {
    const { workspaceRoot, platform, patch, warnings } = context;
    try {
      await writeApplyChangePatch({
        workspaceRoot,
        identity: input.identity,
        patch,
      });
    } catch (error) {
      return this.failedPreparation(input, {
        reason: "io_error",
        errorCode: "apply_failed",
        message: `Could not write change.patch: ${errorMessage(error)}`,
        details: { cause: "artifact_write_failed" },
        warnings: [],
      });
    }
    try {
      const drift = await checkApplyDrift({
        workspaceRoot,
        baseline: {
          tree: input.worktree.nodeBaselineTree,
          fingerprint: input.worktree.baselineFingerprint,
        },
        platform,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!drift.ok) {
        return await this.recordConflictPreparation(input, {
          workspaceRoot,
          platform,
          reason: "baseline_drift",
          errorCode: "baseline_drift",
          message: drift.message,
          details: { ...drift.details },
          patch,
          warnings,
          trees: {
            preTree: drift.details.actualTree,
            preFingerprint: drift.details.actualFingerprint,
            filesChanged: patch.summary.filesChanged,
          },
        });
      }
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        throw error;
      }
      if (
        error instanceof BaselineError &&
        error.details.cause === "excluded_path_changed"
      ) {
        return this.recordConflictPreparation(input, {
          workspaceRoot,
          platform,
          reason: "baseline_drift",
          errorCode: "baseline_drift",
          message: error.message,
          details: { ...error.details, cause: "excluded_path_changed" },
          patch,
          warnings,
        });
      }
      const classification = classifyError(error);
      if (classification.kind === "conflict") {
        return this.recordConflictPreparation(input, {
          workspaceRoot,
          platform,
          reason: classification.reason,
          errorCode: classification.errorCode,
          message: classification.message,
          ...(classification.details !== undefined
            ? { details: classification.details }
            : {}),
          patch,
          warnings,
        });
      }
      return this.recordFailurePreparation(input, {
        workspaceRoot,
        platform,
        reason: classification.reason,
        errorCode: classification.errorCode,
        message: classification.message,
        ...(classification.details !== undefined
          ? { details: classification.details }
          : {}),
        patch,
        warnings,
      });
    }
    this.prepared.set(input.identity.applyId, {
      workspaceRoot,
      platform,
      patch,
    });
    return { kind: "ready", info: context.info };
  }

  async execute(input: ApplyExecuteInput): Promise<ApplyExecutionResult> {
    assertApplyIdentity(input.identity);
    const state = this.prepared.get(input.identity.applyId);
    if (state === undefined) {
      return {
        status: "failed",
        reason: "apply_exception",
        errorCode: "apply_failed",
        message: "No prepared patch is available for this apply.",
        details: { cause: "missing_prepared_patch" },
        warnings: [],
      };
    }
    try {
      const outcome = await stageThenLandApply({
        workspaceRoot: state.workspaceRoot,
        identity: input.identity,
        baseline: input.baseline,
        patch: state.patch,
        platform: state.platform,
        onPrepared: input.onPrepared,
      });
      return toExecutionResult(outcome);
    } finally {
      this.prepared.delete(input.identity.applyId);
    }
  }

  async recordPreStart(
    input: ApplyPreStartRecordInput,
  ): Promise<ApplyPreStartRecorded> {
    assertApplyIdentity(input.identity);
    const state = this.prepared.get(input.identity.applyId);
    const workspaceRoot =
      state?.workspaceRoot ??
      (await realpath(input.workspaceRoot).catch(() => input.workspaceRoot));
    const patch = state?.patch;
    const warnings = [...(input.warnings ?? [])];
    try {
      if (input.status === "conflict") {
        const recorded = await recordApplyConflict({
          workspaceRoot,
          identity: input.identity,
          ...(patch !== undefined ? { patch } : {}),
          reason: input.reason as ApplyConflictReason,
          errorCode:
            input.errorCode ??
            applyErrorCodeFor(input.reason as ApplyConflictReason),
          message: input.message,
          ...(input.details !== undefined ? { details: input.details } : {}),
          ...(input.trees ?? {}),
          warnings,
        });
        return {
          ...(recorded.patchRef !== undefined
            ? { patchRef: recorded.patchRef }
            : {}),
          conflictRef: recorded.conflictRef,
        };
      }
      if (input.status === "skipped") {
        const recorded = await recordApplySkipped({
          workspaceRoot,
          identity: input.identity,
          ...(patch !== undefined ? { patch } : {}),
          reason: input.reason,
          ...(input.errorCode !== undefined
            ? { errorCode: input.errorCode }
            : {}),
          message: input.message,
          error: input.error ?? null,
          ...(input.details !== undefined ? { details: input.details } : {}),
          ...(input.trees ?? {}),
          warnings,
        });
        return {
          ...(recorded.patchRef !== undefined
            ? { patchRef: recorded.patchRef }
            : {}),
          conflictRef: null,
        };
      }
      const recorded = await recordApplyFailure({
        workspaceRoot,
        identity: input.identity,
        ...(patch !== undefined ? { patch } : {}),
        reason: input.reason as ApplyFailureReason,
        errorCode:
          input.errorCode ??
          applyErrorCodeFor(input.reason as ApplyFailureReason),
        message: input.message,
        ...(input.details !== undefined ? { details: input.details } : {}),
        ...(input.trees ?? {}),
        warnings,
      });
      return {
        ...(recorded.patchRef !== undefined
          ? { patchRef: recorded.patchRef }
          : {}),
        conflictRef: null,
      };
    } catch (error) {
      return {
        conflictRef: null,
        warnings: [
          `Could not write terminal apply evidence: ${errorMessage(error)}`,
        ],
      };
    } finally {
      this.prepared.delete(input.identity.applyId);
    }
  }

  private async failedPreparation(
    input: ApplyPrepareInput,
    failure: Omit<Extract<ApplyPreparation, { kind: "failed" }>, "kind">,
  ): Promise<ApplyPreparation> {
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(input.workspaceRoot);
    } catch {
      return { kind: "failed", ...failure };
    }
    return this.recordFailurePreparation(input, {
      workspaceRoot,
      platform: input.platform ?? this.platform ?? process.platform,
      ...failure,
    });
  }

  private async recordConflictPreparation(
    input: ApplyPrepareInput,
    conflict: {
      readonly workspaceRoot: string;
      readonly platform: NodeJS.Platform;
      readonly reason: ApplyConflictReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly patch?: ChangePatch;
      readonly warnings: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    },
  ): Promise<ApplyPreparation> {
    try {
      const recorded = await recordApplyConflict({
        workspaceRoot: conflict.workspaceRoot,
        identity: input.identity,
        ...(conflict.patch !== undefined ? { patch: conflict.patch } : {}),
        reason: conflict.reason,
        errorCode: conflict.errorCode,
        message: conflict.message,
        ...(conflict.details !== undefined
          ? { details: conflict.details }
          : {}),
        ...(conflict.trees ?? {}),
        warnings: conflict.warnings,
      });
      return {
        kind: "conflict",
        reason: conflict.reason,
        errorCode: conflict.errorCode,
        message: conflict.message,
        ...(conflict.details !== undefined
          ? { details: conflict.details }
          : {}),
        conflictRef: recorded.conflictRef,
        ...(recorded.patchRef !== undefined
          ? { patchRef: recorded.patchRef }
          : {}),
        warnings: conflict.warnings,
        ...(conflict.trees !== undefined ? { trees: conflict.trees } : {}),
      };
    } catch (error) {
      return {
        kind: "failed",
        reason: "io_error",
        errorCode: "apply_failed",
        message: `Could not write conflict evidence: ${errorMessage(error)}`,
        details: { cause: "artifact_write_failed" },
        warnings: conflict.warnings,
      };
    }
  }

  private async recordFailurePreparation(
    input: ApplyPrepareInput,
    failure: {
      readonly workspaceRoot: string;
      readonly platform: NodeJS.Platform;
      readonly reason: ApplyFailureReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly patch?: ChangePatch;
      readonly warnings: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    },
  ): Promise<ApplyPreparation> {
    try {
      const recorded = await recordApplyFailure({
        workspaceRoot: failure.workspaceRoot,
        identity: input.identity,
        ...(failure.patch !== undefined ? { patch: failure.patch } : {}),
        reason: failure.reason,
        errorCode: failure.errorCode,
        message: failure.message,
        ...(failure.details !== undefined ? { details: failure.details } : {}),
        ...(failure.trees ?? {}),
        warnings: failure.warnings,
      });
      return {
        kind: "failed",
        reason: failure.reason,
        errorCode: failure.errorCode,
        message: failure.message,
        ...(failure.details !== undefined ? { details: failure.details } : {}),
        ...(recorded.patchRef !== undefined
          ? { patchRef: recorded.patchRef }
          : {}),
        warnings: failure.warnings,
        ...(failure.trees !== undefined ? { trees: failure.trees } : {}),
      };
    } catch (error) {
      return {
        kind: "failed",
        reason: failure.reason,
        errorCode: failure.errorCode,
        message: failure.message,
        ...(failure.details !== undefined ? { details: failure.details } : {}),
        warnings: [
          ...failure.warnings,
          `Could not write failure evidence: ${errorMessage(error)}`,
        ],
        ...(failure.trees !== undefined ? { trees: failure.trees } : {}),
      };
    }
  }
}

function patchInfo(
  input: ApplyPrepareInput,
  patch: ChangePatch,
): ApplyPreparedInfo {
  return {
    patchRef: applyArtifactPaths(input.identity).patch,
    patchHash: patch.patchHash,
    filesChanged: patch.summary.filesChanged,
    insertions: patch.summary.insertions,
    deletions: patch.summary.deletions,
    warnings: patch.summary.warnings,
    baselineFingerprint: input.worktree.baselineFingerprint,
  };
}

type ErrorClassification =
  | {
      readonly kind: "conflict";
      readonly reason: ApplyConflictReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    }
  | {
      readonly kind: "failed";
      readonly reason: ApplyFailureReason;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

function classifyError(error: unknown): ErrorClassification {
  if (error instanceof PatchError) {
    if (error.reason === "io_error") {
      if (error.details.cause === "worktree_missing") {
        return {
          kind: "failed",
          reason: "worktree_missing",
          errorCode: "worktree_missing",
          message: error.message,
          details: { ...error.details },
        };
      }
      return {
        kind: "failed",
        reason: "io_error",
        errorCode: "apply_failed",
        message: error.message,
        details: { ...error.details },
      };
    }
    return {
      kind: "conflict",
      reason: error.reason,
      errorCode: "apply_conflict",
      message: error.message,
      details: { ...error.details },
    };
  }
  if (error instanceof WorktreeError) {
    if (error.reason === "worktree_missing") {
      return {
        kind: "failed",
        reason: "worktree_missing",
        errorCode: "worktree_missing",
        message: error.message,
        details: { ...error.details, cause: error.reason },
      };
    }
    return {
      kind: "failed",
      reason: "io_error",
      errorCode: "apply_failed",
      message: error.message,
      details: { ...error.details, cause: error.reason },
    };
  }
  if (error instanceof BaselineError) {
    if (error.details.cause === "git_unavailable") {
      return {
        kind: "failed",
        reason: "git_unavailable",
        errorCode: "apply_failed",
        message: error.message,
        details: { ...error.details },
      };
    }
    return {
      kind: "failed",
      reason: "io_error",
      errorCode: "apply_failed",
      message: error.message,
      details: { ...error.details },
    };
  }
  if (error instanceof GitCommandError && error.spawnCode === "ENOENT") {
    return {
      kind: "failed",
      reason: "git_unavailable",
      errorCode: "apply_failed",
      message: "Git is not available to execute apply.",
      details: { cause: "git_unavailable" },
    };
  }
  return {
    kind: "failed",
    reason: "apply_exception",
    errorCode: "apply_failed",
    message: errorMessage(error),
    details: { cause: "apply_exception" },
  };
}

function toExecutionResult(
  outcome: Awaited<ReturnType<typeof stageThenLandApply>>,
): ApplyExecutionResult {
  const trees: ApplyServiceTreeFacts = {
    ...(outcome.preTree !== undefined ? { preTree: outcome.preTree } : {}),
    ...(outcome.preFingerprint !== undefined
      ? { preFingerprint: outcome.preFingerprint }
      : {}),
    ...(outcome.postTree !== undefined ? { postTree: outcome.postTree } : {}),
    ...(outcome.postFingerprint !== undefined
      ? { postFingerprint: outcome.postFingerprint }
      : {}),
    ...(outcome.filesChanged !== undefined
      ? { filesChanged: outcome.filesChanged }
      : {}),
  };
  if (outcome.status === "applied") {
    return {
      status: "applied",
      preTree: outcome.preTree,
      preFingerprint: outcome.preFingerprint,
      postTree: outcome.postTree,
      postFingerprint: outcome.postFingerprint,
      filesChanged: outcome.filesChanged,
      patchRef: outcome.patchRef,
      manifestRef: outcome.manifestRef,
      logRef: outcome.logRef,
      warnings: outcome.warnings,
    };
  }
  if (outcome.status === "conflict") {
    return {
      status: "conflict",
      reason: outcome.reason,
      errorCode: outcome.errorCode,
      message: outcome.message,
      ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      conflictRef: outcome.conflictRef,
      patchRef: outcome.patchRef,
      warnings: outcome.warnings,
      trees,
    };
  }
  return {
    status: "failed",
    reason: outcome.reason,
    errorCode: outcome.errorCode,
    message: outcome.message,
    ...(outcome.details !== undefined ? { details: outcome.details } : {}),
    ...(outcome.patchRef !== undefined ? { patchRef: outcome.patchRef } : {}),
    warnings: outcome.warnings,
    trees,
  };
}
