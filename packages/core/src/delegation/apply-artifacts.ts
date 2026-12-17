import { randomUUID } from "node:crypto";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDirectory } from "../private-dir.js";
import {
  APPLY_ID_PATTERN,
  type ApplyArtifactPaths,
  type ApplyAttemptIdentity,
  applyArtifactPaths,
  assertPositiveApplyInteger,
} from "./apply-paths.js";
import type {
  ChangePatch,
  PatchFileSummary,
  PatchModeChange,
  PatchSymlinkChange,
} from "./patch.js";

export const APPLY_POLICY = "delegation-apply-v1";
export const APPLY_MANIFEST_VERSION = 1;
export const APPLY_CONFLICT_VERSION = 1;
const MAX_CONFLICT_PATHS = 100;
const MAX_MESSAGE_LENGTH = 1_000;
const MAX_WARNINGS = 50;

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
  readonly status: "prepared" | "applied" | "conflict" | "failed" | "skipped";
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

export interface WriteApplyChangePatchOptions {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly patch: ChangePatch;
}

interface RecordApplyBaseOptions {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly patch?: ChangePatch;
  readonly patchRef?: string;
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

export interface RecordApplyConflictOptions extends RecordApplyBaseOptions {
  readonly reason: ApplyConflictReason;
  readonly errorCode?: ApplyErrorCode;
  readonly conflictPaths?: readonly string[];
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

export interface RecordApplyFailureOptions extends RecordApplyBaseOptions {
  readonly reason: ApplyFailureReason;
  readonly errorCode?: ApplyErrorCode;
}

export interface RecordedApplyFailure {
  readonly paths: ApplyArtifactPaths;
  readonly patchRef?: string;
  readonly manifestRef: string;
  readonly logRef: string;
  readonly manifest: ApplyManifest;
}

export interface RecordApplySkippedOptions extends RecordApplyBaseOptions {
  readonly reason: string;
  readonly errorCode?: ApplyErrorCode;
  readonly error?: ApplyManifestError | null;
}

export interface RecordedApplySkipped {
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
  await writePrivateArtifactFile(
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
  await writePrivateArtifactFile(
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
  await writePrivateArtifactFile(options.workspaceRoot, paths.log, options.log);
  return paths.log;
}

export async function writeApplyConflictJson(options: {
  readonly workspaceRoot: string;
  readonly identity: ApplyIdentity;
  readonly conflict: ApplyConflictArtifact;
}): Promise<string> {
  const paths = applyArtifactPaths(options.identity);
  await writePrivateArtifactFile(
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
  return writeRecordedOutcome(
    "conflict",
    options,
  ) as Promise<RecordedApplyConflict>;
}

/**
 * Persists terminal failure evidence (patch when known, manifest, and log)
 * without creating a conflict pointer.
 */
export async function recordApplyFailure(
  options: RecordApplyFailureOptions,
): Promise<RecordedApplyFailure> {
  return writeRecordedOutcome(
    "failed",
    options,
  ) as Promise<RecordedApplyFailure>;
}

/**
 * Persists terminal skipped evidence (patch when known, manifest, and log)
 * without a conflict pointer or error entry by default.
 */
export async function recordApplySkipped(
  options: RecordApplySkippedOptions,
): Promise<RecordedApplySkipped> {
  return writeRecordedOutcome(
    "skipped",
    options,
  ) as Promise<RecordedApplySkipped>;
}

export function assertApplyIdentity(identity: ApplyIdentity): void {
  applyArtifactPaths(identity);
  if (!APPLY_ID_PATTERN.test(identity.applyId)) {
    throw new Error(`Unsafe apply id: ${identity.applyId}`);
  }
  if (identity.applySequence !== undefined) {
    assertPositiveApplyInteger(identity.applySequence, "Apply sequence");
  }
}

export function boundMessage(value: string): string {
  if (value.length <= MAX_MESSAGE_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
}

export function boundWarnings(warnings: readonly string[]): string[] {
  const bounded = warnings.slice(0, MAX_WARNINGS);
  if (warnings.length > MAX_WARNINGS) {
    bounded.push(`... ${warnings.length - MAX_WARNINGS} more warning(s)`);
  }
  return bounded;
}

export function buildApplyManifest(input: {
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
    ...(input.warnings.length > 0
      ? { warnings: boundWarnings(input.warnings) }
      : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    ...(input.conflictRef !== undefined
      ? { conflictRef: input.conflictRef }
      : {}),
  };
}

async function writeRecordedOutcome<
  TKind extends "conflict" | "failed" | "skipped",
  TOptions extends
    | RecordApplyConflictOptions
    | RecordApplyFailureOptions
    | RecordApplySkippedOptions,
>(
  kind: TKind,
  options: TOptions,
): Promise<
  RecordedApplyConflict | RecordedApplyFailure | RecordedApplySkipped
> {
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
  const conflictErrorCode =
    options.errorCode ??
    (kind === "skipped"
      ? undefined
      : applyErrorCodeFor(
          options.reason as ApplyConflictReason | ApplyFailureReason,
        ));
  const errorCode = conflictErrorCode ?? "apply_conflict";
  const warnings = boundWarnings([
    ...(options.warnings ?? options.patch?.summary.warnings ?? []),
  ]);
  const filesChanged =
    options.filesChanged ?? options.patch?.summary.filesChanged;
  const message = boundMessage(options.message);
  const skippedError =
    kind === "skipped"
      ? (options as RecordApplySkippedOptions).error
      : undefined;
  const error: ApplyManifestError | undefined =
    kind === "skipped"
      ? skippedError === undefined || skippedError === null
        ? undefined
        : skippedError
      : {
          code: errorCode,
          message,
          ...(options.details !== undefined
            ? { details: options.details }
            : {}),
        };
  const conflictRef = kind === "conflict" ? paths.conflict : null;
  const manifest = buildApplyManifest({
    identity: options.identity,
    status: kind,
    patch: options.patch,
    patchRef,
    warnings,
    filesChanged,
    preTree: options.preTree,
    preFingerprint: options.preFingerprint,
    postTree: options.postTree,
    postFingerprint: options.postFingerprint,
    reason: options.reason,
    ...(error !== undefined ? { error } : {}),
    conflictRef,
  });
  const log =
    options.log ??
    `apply ${options.identity.applyId} ${kind} ${options.reason}: ${message}\n`;
  await writeApplyLog({
    workspaceRoot: options.workspaceRoot,
    identity: options.identity,
    log,
  });
  if (kind === "conflict") {
    const conflictOptions = options as RecordApplyConflictOptions;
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
      reason: conflictOptions.reason,
      errorCode,
      message,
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
      ...(conflictOptions.conflictPaths !== undefined &&
      conflictOptions.conflictPaths.length > 0
        ? {
            conflictPaths: conflictOptions.conflictPaths.slice(
              0,
              MAX_CONFLICT_PATHS,
            ),
          }
        : {}),
    };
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

export async function writePrivateArtifactFile(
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
