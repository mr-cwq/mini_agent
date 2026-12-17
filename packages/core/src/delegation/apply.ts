import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDirectory } from "../private-dir.js";
import { isInsideWorkspace } from "../workspace-path.js";
import {
  APPLY_ID_PATTERN,
  type ApplyArtifactPaths,
  type ApplyAttemptIdentity,
  applyArtifactPaths,
  applyTreeRefName,
  assertPositiveApplyInteger,
} from "./apply-paths.js";
import {
  BaselineError,
  captureBaseline,
  computeBaselineFingerprint,
  retainBaselineRef,
  type WorkspaceBaseline,
} from "./baseline.js";
import { fixedExcludedReason, isSafeRepoPath } from "./baseline-policy.js";
import { GitCommandError, runGit } from "./git.js";
import {
  errorMessage,
  isAbortError,
  lstatOrUndefined,
} from "./isolation-fs.js";
import {
  isBaselineFingerprint,
  isGitObjectId,
  isSafeRelativePosixPath,
} from "./isolation-paths.js";
import {
  type ChangePatch,
  type PatchFileSummary,
  type PatchModeChange,
  type PatchSymlinkChange,
  readTreeDiffEntries,
} from "./patch.js";

export const APPLY_POLICY = "delegation-apply-v1";
export const APPLY_MANIFEST_VERSION = 1;
export const APPLY_CONFLICT_VERSION = 1;
const MAX_CONFLICT_PATHS = 100;
const MAX_LOG_LINE_LENGTH = 2_000;

export type ApplyConflictReason =
  | "baseline_drift"
  | "merge_conflict"
  | "patch_rejected"
  | "patch_too_large"
  | "unsupported_path"
  | "unsupported_file_type"
  | "unsupported_file_mode"
  | "unsupported_symlink"
  | "unsupported_excluded_path"
  | "unsupported_change"
  | "safety_checkpoint_incomplete"
  | "apply_race"
  | "apply_interrupted"
  | "materialize_failed";

export type ApplyFailureReason =
  "io_error" | "git_unavailable" | "apply_exception" | "worktree_missing";

export type ApplyErrorCode =
  | "apply_conflict"
  | "baseline_drift"
  | "apply_failed"
  | "worktree_missing"
  | "apply_approval_denied";

export interface ApplyIdentity extends ApplyAttemptIdentity {
  readonly applyId: string;
  readonly applySequence?: number;
}

export interface ApplyManifestError {
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface ApplyManifest {
  readonly version: typeof APPLY_MANIFEST_VERSION;
  readonly policy: typeof APPLY_POLICY;
  readonly applyId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly applyAttempt: number;
  readonly applySequence?: number;
  readonly status: "prepared" | "applied" | "conflict" | "failed";
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly patchRef?: string;
  readonly patchHash?: string;
  readonly filesChanged?: number;
  readonly files?: readonly PatchFileSummary[];
  readonly binaryFiles?: readonly string[];
  readonly modeChanges?: readonly PatchModeChange[];
  readonly symlinks?: readonly PatchSymlinkChange[];
  readonly warnings?: readonly string[];
  readonly reason?: string;
  readonly error?: ApplyManifestError;
  readonly conflictRef?: string | null;
}

export interface ApplyConflictArtifact {
  readonly version: typeof APPLY_CONFLICT_VERSION;
  readonly policy: typeof APPLY_POLICY;
  readonly applyId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly applyAttempt: number;
  readonly applySequence?: number;
  readonly reason: ApplyConflictReason;
  readonly errorCode: ApplyErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly patchRef?: string;
  readonly patchHash?: string;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
  readonly warnings?: readonly string[];
  readonly conflictPaths?: readonly string[];
}

export interface ApplyPreparedEvidence {
  readonly preTree: string;
  readonly preFingerprint: string;
  readonly postTree: string;
  readonly postFingerprint: string;
  readonly patchHash: string;
  readonly filesChanged: number;
  readonly patchRef: string;
  readonly manifestRef: string;
  readonly logRef: string;
}

export interface ApplyDriftDetails {
  readonly expectedTree: string;
  readonly expectedFingerprint: string;
  readonly actualTree: string;
  readonly actualFingerprint: string;
  readonly changedPaths: readonly string[];
}

export type ApplyDriftCheck =
  | { readonly ok: true; readonly baseline: WorkspaceBaseline }
  | {
      readonly ok: false;
      readonly reason: "baseline_drift";
      readonly message: string;
      readonly details: ApplyDriftDetails;
    };

export interface CheckApplyDriftOptions {
  readonly workspaceRoot: string;
  readonly baseline: { readonly tree: string; readonly fingerprint: string };
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly captureBaseline?: typeof captureBaseline;
}

export interface StageThenLandApplyOptions {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity & { readonly applySequence: number };
  readonly baseline: { readonly tree: string; readonly fingerprint: string };
  readonly patch: ChangePatch;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly onPrepared?: (prepared: ApplyPreparedEvidence) => Promise<void>;
  readonly captureBaseline?: typeof captureBaseline;
  readonly materialize?: (
    options: MaterializeTreeChangeOptions,
  ) => Promise<MaterializeTreeChangeResult>;
}

export interface ApplyExecutionBase {
  readonly applyId: string;
  readonly applySequence: number;
  readonly patchRef: string;
  readonly manifestRef: string;
  readonly logRef: string;
  readonly patchHash: string;
  readonly warnings: readonly string[];
}

export interface ApplyAppliedOutcome extends ApplyExecutionBase {
  readonly status: "applied";
  readonly preTree: string;
  readonly preFingerprint: string;
  readonly postTree: string;
  readonly postFingerprint: string;
  readonly filesChanged: number;
}

export interface ApplyConflictOutcome extends ApplyExecutionBase {
  readonly status: "conflict";
  readonly reason: ApplyConflictReason;
  readonly errorCode: ApplyErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly conflictRef: string;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
}

export interface ApplyFailedOutcome extends ApplyExecutionBase {
  readonly status: "failed";
  readonly reason: ApplyFailureReason;
  readonly errorCode: ApplyErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
}

export type ApplyExecutionOutcome =
  ApplyAppliedOutcome | ApplyConflictOutcome | ApplyFailedOutcome;

export interface MaterializeTreeChangeOptions {
  readonly workspaceRoot: string;
  readonly fromTree: string;
  readonly toTree: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export interface MaterializeTreeChangeResult {
  readonly changedPaths: readonly string[];
}

export interface WriteApplyChangePatchOptions {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly patch: ChangePatch;
}

export interface RecordApplyConflictOptions {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly patch?: ChangePatch;
  readonly patchRef?: string;
  readonly reason: ApplyConflictReason;
  readonly errorCode?: ApplyErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
  readonly warnings?: readonly string[];
  readonly conflictPaths?: readonly string[];
  readonly log?: string;
}

export interface RecordedApplyConflict {
  readonly paths: ApplyArtifactPaths;
  readonly patchRef?: string;
  readonly manifestRef: string;
  readonly logRef: string;
  readonly conflictRef: string;
  readonly manifest: ApplyManifest;
  readonly conflict: ApplyConflictArtifact;
}

export interface RecordApplyFailureOptions {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly patch?: ChangePatch;
  readonly patchRef?: string;
  readonly reason: ApplyFailureReason;
  readonly errorCode?: ApplyErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
  readonly warnings?: readonly string[];
  readonly log?: string;
}

export interface RecordedApplyFailure {
  readonly paths: ApplyArtifactPaths;
  readonly patchRef?: string;
  readonly manifestRef: string;
  readonly logRef: string;
  readonly manifest: ApplyManifest;
}

export function applyErrorCodeFor(
  reason: ApplyConflictReason | ApplyFailureReason,
): ApplyErrorCode {
  switch (reason) {
    case "baseline_drift":
      return "baseline_drift";
    case "io_error":
    case "git_unavailable":
    case "apply_exception":
      return "apply_failed";
    case "worktree_missing":
      return "worktree_missing";
    default:
      return "apply_conflict";
  }
}

export async function writeApplyChangePatch(
  options: WriteApplyChangePatchOptions,
): Promise<{ paths: ApplyArtifactPaths; patchRef: string }> {
  const paths = applyArtifactPaths(options.identity);
  await writePrivateFile(
    options.workspaceRoot,
    paths.patch,
    options.patch.patch,
  );
  return { paths, patchRef: paths.patch };
}

export async function writeApplyManifest(options: {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly manifest: ApplyManifest;
}): Promise<string> {
  const paths = applyArtifactPaths(options.identity);
  await writePrivateFile(
    options.workspaceRoot,
    paths.manifest,
    `${JSON.stringify(options.manifest, null, 2)}\n`,
  );
  return paths.manifest;
}

export async function writeApplyLog(options: {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly log: string;
}): Promise<string> {
  const paths = applyArtifactPaths(options.identity);
  await writePrivateFile(options.workspaceRoot, paths.log, options.log);
  return paths.log;
}

export async function writeApplyConflictJson(options: {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly conflict: ApplyConflictArtifact;
}): Promise<string> {
  const paths = applyArtifactPaths(options.identity);
  await writePrivateFile(
    options.workspaceRoot,
    paths.conflict,
    `${JSON.stringify(options.conflict, null, 2)}\n`,
  );
  return paths.conflict;
}

/**
 * Persists terminal conflict evidence (patch when known, manifest, log, and
 * conflict.json) and returns the conflict pointer plus its artifact refs.
 */
export async function recordApplyConflict(
  options: RecordApplyConflictOptions,
): Promise<RecordedApplyConflict> {
  assertApplyIdentity(options.identity);
  const paths = applyArtifactPaths(options.identity);
  let patchRef = options.patchRef;
  if (options.patch !== undefined) {
    await writeApplyChangePatch({
      workspaceRoot: options.workspaceRoot,
      identity: options.identity,
      patch: options.patch,
    });
    patchRef = paths.patch;
  }
  const errorCode = options.errorCode ?? applyErrorCodeFor(options.reason);
  const warnings = [
    ...(options.warnings ?? options.patch?.summary.warnings ?? []),
  ];
  const filesChanged =
    options.filesChanged ?? options.patch?.summary.filesChanged;
  const error: ApplyManifestError = {
    code: errorCode,
    message: options.message,
    ...(options.details !== undefined ? { details: options.details } : {}),
  };
  const conflict: ApplyConflictArtifact = {
    version: APPLY_CONFLICT_VERSION,
    policy: APPLY_POLICY,
    applyId: options.identity.applyId,
    planId: options.identity.planId,
    nodeId: options.identity.nodeId,
    attempt: options.identity.attempt,
    applyAttempt: options.identity.applyAttempt,
    ...(options.identity.applySequence !== undefined
      ? { applySequence: options.identity.applySequence }
      : {}),
    reason: options.reason,
    errorCode,
    message: options.message,
    ...(options.details !== undefined ? { details: options.details } : {}),
    ...(patchRef !== undefined ? { patchRef } : {}),
    ...(options.patch !== undefined
      ? { patchHash: options.patch.patchHash }
      : {}),
    ...(options.preTree !== undefined ? { preTree: options.preTree } : {}),
    ...(options.preFingerprint !== undefined
      ? { preFingerprint: options.preFingerprint }
      : {}),
    ...(options.postTree !== undefined ? { postTree: options.postTree } : {}),
    ...(options.postFingerprint !== undefined
      ? { postFingerprint: options.postFingerprint }
      : {}),
    ...(filesChanged !== undefined ? { filesChanged } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(options.conflictPaths !== undefined && options.conflictPaths.length > 0
      ? {
          conflictPaths: options.conflictPaths.slice(0, MAX_CONFLICT_PATHS),
        }
      : {}),
  };
  const manifest = buildManifest({
    identity: options.identity,
    status: "conflict",
    patch: options.patch,
    patchRef,
    warnings,
    filesChanged,
    preTree: options.preTree,
    preFingerprint: options.preFingerprint,
    postTree: options.postTree,
    postFingerprint: options.postFingerprint,
    reason: options.reason,
    error,
    conflictRef: paths.conflict,
  });
  const log =
    options.log ??
    `apply ${options.identity.applyId} conflict ${options.reason}: ${options.message}\n`;
  await writeApplyLog({
    workspaceRoot: options.workspaceRoot,
    identity: options.identity,
    log,
  });
  await writeApplyConflictJson({
    workspaceRoot: options.workspaceRoot,
    identity: options.identity,
    conflict,
  });
  await writeApplyManifest({
    workspaceRoot: options.workspaceRoot,
    identity: options.identity,
    manifest,
  });
  return {
    paths,
    ...(patchRef !== undefined ? { patchRef } : {}),
    manifestRef: paths.manifest,
    logRef: paths.log,
    conflictRef: paths.conflict,
    manifest,
    conflict,
  };
}

export async function recordApplyFailure(
  options: RecordApplyFailureOptions,
): Promise<RecordedApplyFailure> {
  assertApplyIdentity(options.identity);
  const paths = applyArtifactPaths(options.identity);
  let patchRef = options.patchRef;
  if (options.patch !== undefined) {
    await writeApplyChangePatch({
      workspaceRoot: options.workspaceRoot,
      identity: options.identity,
      patch: options.patch,
    });
    patchRef = paths.patch;
  }
  const errorCode = options.errorCode ?? applyErrorCodeFor(options.reason);
  const warnings = [
    ...(options.warnings ?? options.patch?.summary.warnings ?? []),
  ];
  const filesChanged =
    options.filesChanged ?? options.patch?.summary.filesChanged;
  const error: ApplyManifestError = {
    code: errorCode,
    message: options.message,
    ...(options.details !== undefined ? { details: options.details } : {}),
  };
  const manifest = buildManifest({
    identity: options.identity,
    status: "failed",
    patch: options.patch,
    patchRef,
    warnings,
    filesChanged,
    preTree: options.preTree,
    preFingerprint: options.preFingerprint,
    postTree: options.postTree,
    postFingerprint: options.postFingerprint,
    reason: options.reason,
    error,
    conflictRef: null,
  });
  const log =
    options.log ??
    `apply ${options.identity.applyId} failed ${options.reason}: ${options.message}\n`;
  await writeApplyLog({
    workspaceRoot: options.workspaceRoot,
    identity: options.identity,
    log,
  });
  await writeApplyManifest({
    workspaceRoot: options.workspaceRoot,
    identity: options.identity,
    manifest,
  });
  return {
    paths,
    ...(patchRef !== undefined ? { patchRef } : {}),
    manifestRef: paths.manifest,
    logRef: paths.log,
    manifest,
  };
}

export async function checkApplyDrift(
  options: CheckApplyDriftOptions,
): Promise<ApplyDriftCheck> {
  const platform = options.platform ?? process.platform;
  const capture = options.captureBaseline ?? captureBaseline;
  const current = await capture({
    workspaceRoot: options.workspaceRoot,
    platform,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (current.fingerprint === options.baseline.fingerprint) {
    return { ok: true, baseline: current };
  }
  const changedPaths = await listTreeChangedPaths(
    options.workspaceRoot,
    options.baseline.tree,
    current.tree,
    options.signal,
  );
  return {
    ok: false,
    reason: "baseline_drift",
    message:
      "The parent workspace changed since the node baseline was captured.",
    details: {
      expectedTree: options.baseline.tree,
      expectedFingerprint: options.baseline.fingerprint,
      actualTree: current.tree,
      actualFingerprint: current.fingerprint,
      changedPaths,
    },
  };
}

/**
 * Runs stage-then-land apply for one prepared patch: verifies the parent
 * baseline, performs the cached three-way merge in a private index, persists
 * evidence and private refs, invokes the durability hook, materializes only
 * the differing paths, and verifies the post-fingerprint.
 */
export async function stageThenLandApply(
  options: StageThenLandApplyOptions,
): Promise<ApplyExecutionOutcome> {
  assertApplyIdentity(options.identity);
  assertPositiveApplyInteger(options.identity.applySequence, "Apply sequence");
  if (!isGitObjectId(options.baseline.tree)) {
    throw new Error("Apply baseline tree is not a valid git object id.");
  }
  if (!isBaselineFingerprint(options.baseline.fingerprint)) {
    throw new Error("Apply baseline fingerprint is invalid.");
  }
  if (options.patch.empty) {
    throw new Error("stageThenLandApply requires a non-empty change patch.");
  }
  const platform = options.platform ?? process.platform;
  const identity = options.identity;
  const paths = applyArtifactPaths(identity);
  const baseWarnings = [...options.patch.summary.warnings];
  const patchRef = paths.patch;
  const manifestRef = paths.manifest;
  const logRef = paths.log;
  const log: string[] = [];
  const capture = options.captureBaseline ?? captureBaseline;

  const writeLog = (line: string): void => {
    log.push(line.slice(0, MAX_LOG_LINE_LENGTH));
  };
  const logText = (): string => `${log.join("\n")}\n`;
  const baseOutcome = {
    applyId: identity.applyId,
    applySequence: options.identity.applySequence,
    patchRef,
    manifestRef,
    logRef,
    patchHash: options.patch.patchHash,
    warnings: baseWarnings,
  } as const;

  try {
    await writeApplyChangePatch({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
    });
  } catch (error) {
    return {
      ...baseOutcome,
      status: "failed",
      reason: "io_error",
      errorCode: "apply_failed",
      message: `Could not write change.patch: ${errorMessage(error)}`,
      details: { cause: "artifact_write_failed" },
    };
  }
  writeLog(
    `apply ${identity.applyId} ${identity.planId}/${identity.nodeId} attempt=${identity.attempt} applyAttempt=${identity.applyAttempt} sequence=${options.identity.applySequence}`,
  );
  writeLog(
    `patch ${options.patch.patchHash} files=${options.patch.summary.filesChanged} bytes=${options.patch.patchBytes} compressed=${options.patch.compressedBytes}`,
  );

  let current: WorkspaceBaseline;
  try {
    current = await capture({
      workspaceRoot: options.workspaceRoot,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const classification = classifyCaptureFailure(error);
    writeLog(`drift capture failed: ${classification.message}`);
    if (classification.kind === "drift") {
      const recorded = await recordApplyConflict({
        workspaceRoot: options.workspaceRoot,
        identity,
        patch: options.patch,
        reason: "baseline_drift",
        errorCode: "baseline_drift",
        message: classification.message,
        details: classification.details,
        filesChanged: options.patch.summary.filesChanged,
        log: logText(),
      });
      return {
        ...baseOutcome,
        status: "conflict",
        reason: "baseline_drift",
        errorCode: "baseline_drift",
        message: classification.message,
        details: classification.details,
        conflictRef: recorded.conflictRef,
        filesChanged: options.patch.summary.filesChanged,
      };
    }
    const recorded = await recordApplyFailure({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: classification.reason,
      errorCode: applyErrorCodeFor(classification.reason),
      message: classification.message,
      details: classification.details,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "failed",
      reason: classification.reason,
      errorCode: applyErrorCodeFor(classification.reason),
      message: classification.message,
      details: classification.details,
      filesChanged: options.patch.summary.filesChanged,
      manifestRef: recorded.manifestRef,
      patchRef: recorded.patchRef ?? patchRef,
    };
  }

  if (current.fingerprint !== options.baseline.fingerprint) {
    const changedPaths = await listTreeChangedPaths(
      options.workspaceRoot,
      options.baseline.tree,
      current.tree,
      options.signal,
    );
    const details: ApplyDriftDetails = {
      expectedTree: options.baseline.tree,
      expectedFingerprint: options.baseline.fingerprint,
      actualTree: current.tree,
      actualFingerprint: current.fingerprint,
      changedPaths,
    };
    const message =
      "The parent workspace changed since the node baseline was captured.";
    writeLog(
      `drift conflict expected=${details.expectedFingerprint} actual=${details.actualFingerprint} paths=${changedPaths.join(",")}`,
    );
    const recorded = await recordApplyConflict({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: "baseline_drift",
      errorCode: "baseline_drift",
      message,
      details: { ...details },
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "conflict",
      reason: "baseline_drift",
      errorCode: "baseline_drift",
      message,
      details: { ...details },
      conflictRef: recorded.conflictRef,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
    };
  }

  let merged: CachedMergeResult;
  try {
    merged = await runCachedMerge({
      workspaceRoot: options.workspaceRoot,
      current,
      patchPath: path.join(options.workspaceRoot, ...paths.patch.split("/")),
      patch: options.patch,
      signal: options.signal,
      writeLog,
    });
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const classification = classifyApplyFailure(error);
    writeLog(`apply failed: ${classification.message}`);
    const recorded = await recordApplyFailure({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: classification.reason,
      errorCode: applyErrorCodeFor(classification.reason),
      message: classification.message,
      details: classification.details,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "failed",
      reason: classification.reason,
      errorCode: applyErrorCodeFor(classification.reason),
      message: classification.message,
      details: classification.details,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
      manifestRef: recorded.manifestRef,
      patchRef: recorded.patchRef ?? patchRef,
    };
  }

  if (merged.kind === "failed") {
    writeLog(`cached merge failed: ${merged.message}`);
    const recorded = await recordApplyFailure({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: merged.reason,
      errorCode: applyErrorCodeFor(merged.reason),
      message: merged.message,
      details: merged.details,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "failed",
      reason: merged.reason,
      errorCode: applyErrorCodeFor(merged.reason),
      message: merged.message,
      details: merged.details,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
      manifestRef: recorded.manifestRef,
      patchRef: recorded.patchRef ?? patchRef,
    };
  }
  if (merged.kind === "conflict") {
    writeLog(`cached merge conflict ${merged.reason}: ${merged.message}`);
    const recorded = await recordApplyConflict({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: merged.reason,
      errorCode: applyErrorCodeFor(merged.reason),
      message: merged.message,
      details: merged.details,
      conflictPaths: merged.conflictPaths,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "conflict",
      reason: merged.reason,
      errorCode: applyErrorCodeFor(merged.reason),
      message: merged.message,
      details: merged.details,
      conflictRef: recorded.conflictRef,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      filesChanged: options.patch.summary.filesChanged,
    };
  }

  const mergedTree = merged.mergedTree;
  const postFingerprint = computeBaselineFingerprint({
    head: current.head,
    tree: mergedTree,
    objectFormat: current.manifest.repository.objectFormat,
    coreFileMode: current.manifest.repository.coreFileMode,
    coreSymlinks: current.manifest.repository.coreSymlinks,
    coreAutocrlf: current.manifest.repository.coreAutocrlf,
    platform: current.manifest.repository.platform,
  });
  writeLog(`merged tree=${mergedTree} postFingerprint=${postFingerprint}`);

  try {
    await retainBaselineRef(
      options.workspaceRoot,
      applyTreeRefName(identity.planId, options.identity.applySequence, "pre"),
      current.tree,
      options.signal ? { signal: options.signal } : {},
    );
    await retainBaselineRef(
      options.workspaceRoot,
      applyTreeRefName(identity.planId, options.identity.applySequence, "post"),
      mergedTree,
      options.signal ? { signal: options.signal } : {},
    );
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const classification = classifyApplyFailure(error, "io_error");
    writeLog(`could not retain apply tree refs: ${classification.message}`);
    const recorded = await recordApplyFailure({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: classification.reason,
      errorCode: applyErrorCodeFor(classification.reason),
      message: classification.message,
      details: classification.details,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "failed",
      reason: classification.reason,
      errorCode: applyErrorCodeFor(classification.reason),
      message: classification.message,
      details: classification.details,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
      manifestRef: recorded.manifestRef,
      patchRef: recorded.patchRef ?? patchRef,
    };
  }

  const prepared: ApplyPreparedEvidence = {
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    patchHash: options.patch.patchHash,
    filesChanged: options.patch.summary.filesChanged,
    patchRef,
    manifestRef,
    logRef,
  };
  const preparedManifest = buildManifest({
    identity,
    status: "prepared",
    patch: options.patch,
    patchRef,
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged: options.patch.summary.filesChanged,
    warnings: baseWarnings,
  });
  try {
    await writeApplyLog({
      workspaceRoot: options.workspaceRoot,
      identity,
      log: logText(),
    });
    await writeApplyManifest({
      workspaceRoot: options.workspaceRoot,
      identity,
      manifest: preparedManifest,
    });
  } catch (error) {
    return {
      ...baseOutcome,
      status: "failed",
      reason: "io_error",
      errorCode: "apply_failed",
      message: `Could not persist prepared apply evidence: ${errorMessage(error)}`,
      details: { cause: "artifact_write_failed" },
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
    };
  }
  if (options.onPrepared !== undefined) {
    try {
      await options.onPrepared(prepared);
    } catch (error) {
      writeLog(`prepared durability hook failed: ${errorMessage(error)}`);
      await writeApplyLog({
        workspaceRoot: options.workspaceRoot,
        identity,
        log: logText(),
      }).catch(() => undefined);
      throw error;
    }
  }

  const materialize = options.materialize ?? materializeTreeChange;
  let materializeResult: MaterializeTreeChangeResult;
  try {
    materializeResult = await materialize({
      workspaceRoot: options.workspaceRoot,
      fromTree: current.tree,
      toTree: mergedTree,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    writeLog(`materialized paths=${materializeResult.changedPaths.join(",")}`);
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    writeLog(`materialization failed: ${errorMessage(error)}`);
    let restoreError: string | undefined;
    try {
      await restoreTreeChange({
        workspaceRoot: options.workspaceRoot,
        fromTree: mergedTree,
        toTree: current.tree,
        platform,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      writeLog("restored pre-image paths after materialization failure");
    } catch (restoreCaught) {
      if (isAbortError(restoreCaught) || options.signal?.aborted) {
        throw restoreCaught;
      }
      restoreError = errorMessage(restoreCaught);
      writeLog(`pre-image restore failed: ${restoreError}`);
    }
    const details = {
      cause: "materialize_failed",
      error: errorMessage(error),
      ...(restoreError !== undefined ? { restoreError } : {}),
    };
    const message = `Materializing the patch failed: ${errorMessage(error)}`;
    const recorded = await recordApplyConflict({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: "materialize_failed",
      errorCode: "apply_conflict",
      message,
      details: { ...details },
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "conflict",
      reason: "materialize_failed",
      errorCode: "apply_conflict",
      message,
      details,
      conflictRef: recorded.conflictRef,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
    };
  }

  let actual: WorkspaceBaseline;
  try {
    actual = await capture({
      workspaceRoot: options.workspaceRoot,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const message = `Could not verify the applied workspace: ${errorMessage(error)}`;
    writeLog(`post-check capture failed: ${errorMessage(error)}`);
    const details = {
      cause: "post_check_capture_failed",
      error: errorMessage(error),
    };
    const recorded = await recordApplyConflict({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: "apply_race",
      errorCode: "apply_conflict",
      message,
      details: { ...details },
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "conflict",
      reason: "apply_race",
      errorCode: "apply_conflict",
      message,
      details,
      conflictRef: recorded.conflictRef,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
    };
  }
  if (actual.fingerprint !== postFingerprint || actual.tree !== mergedTree) {
    const race = actual.fingerprint !== current.fingerprint;
    const reason: ApplyConflictReason = race
      ? "apply_race"
      : "materialize_failed";
    const message = race
      ? "The parent workspace changed during materialization; evidence was preserved without automatic restore."
      : "Materialization did not produce the expected post-image.";
    const details = {
      cause: race ? "post_fingerprint_mismatch" : "post_check_returned_pre",
      expectedPostTree: mergedTree,
      expectedPostFingerprint: postFingerprint,
      actualTree: actual.tree,
      actualFingerprint: actual.fingerprint,
    };
    writeLog(
      `post-check ${reason} actual=${actual.fingerprint} expected=${postFingerprint}`,
    );
    const recorded = await recordApplyConflict({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason,
      errorCode: "apply_conflict",
      message,
      details: { ...details },
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
      log: logText(),
    });
    return {
      ...baseOutcome,
      status: "conflict",
      reason,
      errorCode: "apply_conflict",
      message,
      details,
      conflictRef: recorded.conflictRef,
      preTree: current.tree,
      preFingerprint: current.fingerprint,
      postTree: mergedTree,
      postFingerprint,
      filesChanged: options.patch.summary.filesChanged,
    };
  }

  writeLog(`applied pre=${current.tree} post=${mergedTree}`);
  const appliedManifest = buildManifest({
    identity,
    status: "applied",
    patch: options.patch,
    patchRef,
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged: options.patch.summary.filesChanged,
    warnings: baseWarnings,
    conflictRef: null,
  });
  await writeApplyLog({
    workspaceRoot: options.workspaceRoot,
    identity,
    log: logText(),
  });
  await writeApplyManifest({
    workspaceRoot: options.workspaceRoot,
    identity,
    manifest: appliedManifest,
  });
  return {
    ...baseOutcome,
    status: "applied",
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged: options.patch.summary.filesChanged,
  };
}

/**
 * Restores only the paths differing between two trees into the working tree
 * without modifying the real index. Used for apply materialization and for
 * restoring the pre-image after a failed materialization.
 */
export async function materializeTreeChange(
  options: MaterializeTreeChangeOptions,
): Promise<MaterializeTreeChangeResult> {
  return materializeTree(options, false);
}

async function restoreTreeChange(
  options: MaterializeTreeChangeOptions,
): Promise<MaterializeTreeChangeResult> {
  return materializeTree(options, true);
}

async function materializeTree(
  options: MaterializeTreeChangeOptions,
  tolerateDirectories: boolean,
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

type CachedMergeResult =
  | { readonly kind: "merged"; readonly mergedTree: string }
  | {
      readonly kind: "conflict";
      readonly reason: "merge_conflict" | "patch_rejected";
      readonly message: string;
      readonly details: Record<string, unknown>;
      readonly conflictPaths: readonly string[];
    }
  | {
      readonly kind: "failed";
      readonly reason: ApplyFailureReason;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

async function runCachedMerge(input: {
  workspaceRoot: string;
  current: WorkspaceBaseline;
  patchPath: string;
  patch: ChangePatch;
  signal?: AbortSignal;
  writeLog: (line: string) => void;
}): Promise<CachedMergeResult> {
  const env: Record<string, string> = {
    GIT_OPTIONAL_LOCKS: "0",
  };
  const tempDirectory = path.join(input.workspaceRoot, ".mini-agent", "tmp");
  await ensurePrivateDirectory(tempDirectory);
  const indexPath = path.join(tempDirectory, `.apply-index-${randomUUID()}`);
  const tempEnv = { ...env, GIT_INDEX_FILE: indexPath };
  try {
    await runGit(["read-tree", input.current.tree], {
      cwd: input.workspaceRoot,
      env: tempEnv,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    try {
      await runGit(["update-index", "-q", "--refresh", "--unmerged"], {
        cwd: input.workspaceRoot,
        env: tempEnv,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      input.writeLog(
        `git update-index refresh: ${errorMessage(error).slice(0, 500)}`,
      );
    }
    try {
      await runGit(["apply", "--check", input.patchPath], {
        cwd: input.workspaceRoot,
        env,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      input.writeLog("git apply --check: ok");
    } catch (error) {
      if (error instanceof GitCommandError) {
        input.writeLog(
          `git apply --check: exit=${String(error.exitCode)} ${error.stderr.trim().slice(0, 500)}`,
        );
      } else {
        input.writeLog(
          `git apply --check: ${errorMessage(error).slice(0, 500)}`,
        );
      }
    }
    try {
      await runGit(["apply", "--cached", "--3way", input.patchPath], {
        cwd: input.workspaceRoot,
        env: tempEnv,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      input.writeLog("git apply --cached --3way: ok");
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        throw error;
      }
      let unmergedRaw = "";
      try {
        unmergedRaw = await runGit(["ls-files", "-u", "-z"], {
          cwd: input.workspaceRoot,
          env: tempEnv,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch {
        unmergedRaw = "";
      }
      const conflictPaths = parseUnmergedPaths(unmergedRaw);
      const reason: "merge_conflict" | "patch_rejected" =
        unmergedRaw !== "" ? "merge_conflict" : "patch_rejected";
      const message =
        reason === "merge_conflict"
          ? "The patch conflicts with the current parent workspace."
          : `The patch could not be applied: ${errorMessage(error)}`;
      input.writeLog(
        `git apply --cached --3way failed (${reason}): ${errorMessage(error).slice(0, 500)}`,
      );
      return {
        kind: "conflict",
        reason,
        message,
        details: {
          cause:
            reason === "merge_conflict" ? "merge_conflict" : "patch_rejected",
          stderr:
            error instanceof GitCommandError
              ? error.stderr.trim().slice(0, 1_000)
              : undefined,
        },
        conflictPaths,
      };
    }
    const mergedTree = (
      await runGit(["write-tree"], {
        cwd: input.workspaceRoot,
        env: tempEnv,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    ).trim();
    if (!isGitObjectId(mergedTree)) {
      return {
        kind: "failed",
        reason: "io_error",
        message: "git write-tree returned an invalid tree object id.",
        details: { cause: "invalid_merged_tree" },
      };
    }
    return { kind: "merged", mergedTree };
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw error;
    }
    return {
      kind: "failed",
      ...classifyApplyFailure(error),
    };
  } finally {
    await rm(indexPath, { force: true }).catch(() => undefined);
    await rm(`${indexPath}.lock`, { force: true }).catch(() => undefined);
  }
}

function buildManifest(input: {
  identity: ApplyIdentity;
  status: ApplyManifest["status"];
  patch?: ChangePatch;
  patchRef?: string;
  preTree?: string;
  preFingerprint?: string;
  postTree?: string;
  postFingerprint?: string;
  filesChanged?: number;
  warnings: readonly string[];
  reason?: string;
  error?: ApplyManifestError;
  conflictRef?: string | null;
}): ApplyManifest {
  return {
    version: APPLY_MANIFEST_VERSION,
    policy: APPLY_POLICY,
    applyId: input.identity.applyId,
    planId: input.identity.planId,
    nodeId: input.identity.nodeId,
    attempt: input.identity.attempt,
    applyAttempt: input.identity.applyAttempt,
    ...(input.identity.applySequence !== undefined
      ? { applySequence: input.identity.applySequence }
      : {}),
    status: input.status,
    ...(input.preTree !== undefined ? { preTree: input.preTree } : {}),
    ...(input.preFingerprint !== undefined
      ? { preFingerprint: input.preFingerprint }
      : {}),
    ...(input.postTree !== undefined ? { postTree: input.postTree } : {}),
    ...(input.postFingerprint !== undefined
      ? { postFingerprint: input.postFingerprint }
      : {}),
    ...(input.patchRef !== undefined ? { patchRef: input.patchRef } : {}),
    ...(input.patch !== undefined
      ? {
          patchHash: input.patch.patchHash,
          files: input.patch.summary.files,
          binaryFiles: input.patch.summary.binaryFiles,
          modeChanges: input.patch.summary.modeChanges,
          symlinks: input.patch.summary.symlinks,
        }
      : {}),
    ...(input.filesChanged !== undefined
      ? { filesChanged: input.filesChanged }
      : input.patch !== undefined
        ? { filesChanged: input.patch.summary.filesChanged }
        : {}),
    ...(input.warnings.length > 0 ? { warnings: input.warnings } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    ...(input.conflictRef !== undefined
      ? { conflictRef: input.conflictRef }
      : {}),
  };
}

function classifyCaptureFailure(error: unknown):
  | {
      readonly kind: "failed";
      readonly reason: ApplyFailureReason;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    }
  | {
      readonly kind: "drift";
      readonly message: string;
      readonly details: Record<string, unknown>;
    } {
  if (isGitUnavailable(error)) {
    return {
      kind: "failed",
      reason: "git_unavailable",
      message: "Git is not available to verify the parent baseline.",
      details: { cause: "git_unavailable" },
    };
  }
  if (error instanceof BaselineError) {
    if (error.details.cause === "excluded_path_changed") {
      return {
        kind: "drift",
        message: error.message,
        details: { cause: "excluded_path_changed", ...error.details },
      };
    }
    if (error.details.cause === "agent_state_unsafe") {
      return {
        kind: "failed",
        reason: "io_error",
        message: error.message,
        details: { cause: "agent_state_unsafe" },
      };
    }
  }
  return {
    kind: "failed",
    reason: "io_error",
    message: error instanceof Error ? error.message : String(error),
    details: { cause: "capture_failed" },
  };
}

function classifyApplyFailure(
  error: unknown,
  fallback: ApplyFailureReason = "io_error",
): {
  readonly reason: ApplyFailureReason;
  readonly message: string;
  readonly details?: Record<string, unknown>;
} {
  if (isGitUnavailable(error)) {
    return {
      reason: "git_unavailable",
      message: "Git is not available to execute apply.",
      details: { cause: "git_unavailable" },
    };
  }
  return {
    reason: fallback,
    message: error instanceof Error ? error.message : String(error),
    details: { cause: "apply_failed" },
  };
}

function isGitUnavailable(error: unknown): boolean {
  return error instanceof GitCommandError && error.spawnCode === "ENOENT";
}

function assertApplyIdentity(identity: ApplyIdentity): void {
  applyArtifactPaths(identity);
  if (!APPLY_ID_PATTERN.test(identity.applyId)) {
    throw new Error(`Unsafe apply id: ${identity.applyId}`);
  }
  if (identity.applySequence !== undefined) {
    assertPositiveApplyInteger(identity.applySequence, "Apply sequence");
  }
}

function assertMaterializePath(
  repoPath: string,
  platform: NodeJS.Platform,
): void {
  if (
    !isSafeRelativePosixPath(repoPath) ||
    !isSafeRepoPath(repoPath, platform)
  ) {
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

async function listTreeChangedPaths(
  workspaceRoot: string,
  fromTree: string,
  toTree: string,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  try {
    const raw = await runGit(
      [
        "diff-tree",
        "-r",
        "--name-only",
        "--no-renames",
        "-z",
        fromTree,
        toTree,
      ],
      {
        cwd: workspaceRoot,
        env: { GIT_OPTIONAL_LOCKS: "0" },
        ...(signal ? { signal } : {}),
      },
    );
    return raw
      .split("\0")
      .filter((entry) => entry !== "")
      .sort()
      .slice(0, MAX_CONFLICT_PATHS);
  } catch {
    return [];
  }
}

function parseUnmergedPaths(raw: string): string[] {
  const paths = new Set<string>();
  for (const record of raw.split("\0")) {
    if (record === "") {
      continue;
    }
    const tab = record.indexOf("\t");
    const value = tab >= 0 ? record.slice(tab + 1) : record;
    if (value !== "") {
      paths.add(value);
    }
  }
  return [...paths].sort().slice(0, MAX_CONFLICT_PATHS);
}

async function writePrivateFile(
  workspaceRoot: string,
  relativePosix: string,
  content: string,
): Promise<void> {
  const target = path.join(workspaceRoot, ...relativePosix.split("/"));
  await ensurePrivateDirectory(path.dirname(target));
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => undefined);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
