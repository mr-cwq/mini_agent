import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { ensurePrivateDirectory } from "../private-dir.js";
import {
  type ApplyConflictReason,
  type ApplyErrorCode,
  type ApplyFailureReason,
  type ApplyIdentity,
  applyErrorCodeFor,
  assertApplyIdentity,
  boundMessage,
  buildApplyManifest,
  recordApplyConflict,
  recordApplyFailure,
  writeApplyChangePatch,
  writeApplyLog,
  writeApplyManifest,
} from "./apply-artifacts.js";
import {
  type MaterializeTreeChangeOptions,
  type MaterializeTreeChangeResult,
  materializeTreeChange,
} from "./apply-materialize.js";
import {
  applyArtifactPaths,
  applyTreeRefName,
  assertPositiveApplyInteger,
} from "./apply-paths.js";
import {
  BaselineError,
  captureBaseline,
  computeBaselineTreeFingerprint,
  retainBaselineRef,
  type WorkspaceBaseline,
} from "./baseline.js";
import { GitCommandError, runGit } from "./git.js";
import { errorMessage, isAbortError } from "./isolation-fs.js";
import { isBaselineFingerprint, isGitObjectId } from "./isolation-paths.js";
import type {
  ChangePatch,
  PatchFileChange,
  PatchFileSummary,
  PatchModeChange,
  PatchSymlinkChange,
} from "./patch.js";

export * from "./apply-artifacts.js";
export type {
  MaterializeTreeChangeBehavior,
  MaterializeTreeChangeOptions,
  MaterializeTreeChangeResult,
} from "./apply-materialize.js";
export { materializeTreeChange } from "./apply-materialize.js";

const MAX_CONFLICT_PATHS = 100;
const MAX_LOG_LINE_LENGTH = 2_000;

/** Facts the engine recorded for an interrupted apply attempt. */
export interface ApplyRetrySource {
  readonly applyAttempt: number;
  readonly applyId: string;
  readonly applySequence?: number;
  readonly preTree?: string;
  readonly postTree?: string;
  readonly preFingerprint?: string;
  readonly postFingerprint?: string;
  readonly patchHash?: string;
  readonly patchRef?: string;
  readonly filesChanged?: number;
}

export interface LoadStoredApplyPatchOptions {
  readonly workspaceRoot: string;
  readonly identity: {
    readonly planId: string;
    readonly nodeId: string;
    readonly attempt: number;
    readonly applyAttempt: number;
  };
  readonly expected: ApplyRetrySource;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
}

export interface LoadedStoredApplyPatch {
  readonly patch: ChangePatch;
  readonly identity: LoadStoredApplyPatchOptions["identity"];
  readonly applyId: string;
  readonly applySequence?: number;
  readonly patchRef: string;
  readonly manifestRef?: string;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged: number;
  readonly patchHash: string;
  readonly warnings: readonly string[];
}

export type LoadStoredApplyPatchOutcome =
  | { readonly ok: true; readonly value: LoadedStoredApplyPatch }
  | {
      readonly ok: false;
      readonly cause: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

export interface ReplayStoredApplyOptions {
  readonly workspaceRoot: string;
  readonly stored: LoadedStoredApplyPatch;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly captureBaseline?: typeof captureBaseline;
  readonly materialize?: (
    options: MaterializeTreeChangeOptions,
  ) => Promise<MaterializeTreeChangeResult>;
}

export type ReplayStoredApplyOutcome =
  | {
      readonly ok: true;
      readonly preTree: string;
      readonly preFingerprint: string;
      readonly postTree: string;
      readonly postFingerprint: string;
      readonly changedPaths: readonly string[];
    }
  | {
      readonly ok: false;
      readonly cause: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

/**
 * Validates and loads the immutable patch evidence of one prior apply attempt.
 * The patch file hash, manifest identity, and recorded engine facts must agree
 * before recovery may retry or replay anything.
 */
export async function loadStoredApplyPatch(
  options: LoadStoredApplyPatchOptions,
): Promise<LoadStoredApplyPatchOutcome> {
  const paths = applyArtifactPaths(options.identity);
  const patchPath = path.join(options.workspaceRoot, ...paths.patch.split("/"));
  let patchText: string;
  try {
    patchText = await readFile(patchPath, "utf8");
  } catch (error) {
    return storedFailure(
      "patch_missing",
      `Stored change.patch could not be read: ${errorMessage(error)}`,
    );
  }
  if (patchText === "") {
    return storedFailure("patch_missing", "Stored change.patch is empty.");
  }
  const patchHash = `sha256-${createHash("sha256")
    .update(patchText, "utf8")
    .digest("hex")}`;
  if (
    options.expected.patchHash !== undefined &&
    options.expected.patchHash !== patchHash
  ) {
    return storedFailure(
      "patch_hash_mismatch",
      "Stored change.patch does not match its recorded hash.",
      {
        expected: options.expected.patchHash,
        actual: patchHash,
      },
    );
  }
  if (
    options.expected.patchRef !== undefined &&
    options.expected.patchRef !== paths.patch
  ) {
    return storedFailure(
      "patch_ref_mismatch",
      "Recorded patchRef does not point at this apply attempt's change.patch.",
      { expected: options.expected.patchRef, actual: paths.patch },
    );
  }

  const manifestPath = path.join(
    options.workspaceRoot,
    ...paths.manifest.split("/"),
  );
  let manifestText: string | undefined;
  try {
    manifestText = await readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return storedFailure(
        "manifest_read_failed",
        `Stored apply manifest could not be read: ${errorMessage(error)}`,
      );
    }
  }
  let summary: ChangePatch["summary"] | undefined;
  let manifestFacts:
    | {
        preTree?: string;
        postTree?: string;
        preFingerprint?: string;
        postFingerprint?: string;
        filesChanged?: number;
        patchHash: string;
        warnings: readonly string[];
      }
    | undefined;
  if (manifestText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestText);
    } catch (error) {
      return storedFailure(
        "manifest_invalid",
        `Stored apply manifest is invalid JSON: ${errorMessage(error)}`,
      );
    }
    const validation = validateStoredManifest(
      parsed,
      options.identity,
      options.expected,
      patchHash,
    );
    if (!validation.ok) {
      return validation;
    }
    manifestFacts = validation.facts;
    summary = validation.summary;
  } else if (
    options.expected.preTree !== undefined ||
    options.expected.postFingerprint !== undefined ||
    options.expected.postTree !== undefined
  ) {
    return storedFailure(
      "manifest_missing",
      "Stored apply manifest is missing for prepared apply evidence.",
    );
  }

  if (summary === undefined) {
    const fallback = await summarizeStoredPatch(
      options.workspaceRoot,
      patchPath,
      patchText,
    );
    if (!fallback.ok) {
      return fallback;
    }
    summary = fallback.summary;
  }
  const patchBytes = Buffer.byteLength(patchText, "utf8");
  const compressedBytes = gzipSync(Buffer.from(patchText, "utf8")).length;
  if (
    options.maxPatchFiles !== undefined &&
    summary.filesChanged > options.maxPatchFiles
  ) {
    return storedFailure(
      "patch_too_large",
      `Stored patch changes ${summary.filesChanged} files, exceeding the ${options.maxPatchFiles}-file cap.`,
      { limit: options.maxPatchFiles, observed: summary.filesChanged },
    );
  }
  if (
    options.maxPatchBytes !== undefined &&
    compressedBytes > options.maxPatchBytes
  ) {
    return storedFailure(
      "patch_too_large",
      `Stored patch compressed size ${compressedBytes} exceeds the ${options.maxPatchBytes}-byte cap.`,
      { limit: options.maxPatchBytes, observed: compressedBytes },
    );
  }
  const preTree = manifestFacts?.preTree ?? options.expected.preTree ?? "";
  const postTree = manifestFacts?.postTree ?? options.expected.postTree ?? "";
  const preFingerprint =
    manifestFacts?.preFingerprint ?? options.expected.preFingerprint;
  const postFingerprint =
    manifestFacts?.postFingerprint ?? options.expected.postFingerprint;
  if (
    options.expected.preFingerprint !== undefined &&
    manifestFacts?.preFingerprint !== undefined &&
    options.expected.preFingerprint !== manifestFacts.preFingerprint
  ) {
    return storedFailure(
      "manifest_mismatch",
      "Stored apply manifest does not match the recorded pre-fingerprint.",
    );
  }
  if (
    options.expected.postFingerprint !== undefined &&
    manifestFacts?.postFingerprint !== undefined &&
    options.expected.postFingerprint !== manifestFacts.postFingerprint
  ) {
    return storedFailure(
      "manifest_mismatch",
      "Stored apply manifest does not match the recorded post-fingerprint.",
    );
  }
  if (
    options.expected.preTree !== undefined &&
    manifestFacts?.preTree !== undefined &&
    options.expected.preTree !== manifestFacts.preTree
  ) {
    return storedFailure(
      "manifest_mismatch",
      "Stored apply manifest does not match the recorded pre-tree.",
    );
  }
  if (
    options.expected.postTree !== undefined &&
    manifestFacts?.postTree !== undefined &&
    options.expected.postTree !== manifestFacts.postTree
  ) {
    return storedFailure(
      "manifest_mismatch",
      "Stored apply manifest does not match the recorded post-tree.",
    );
  }
  const filesChanged =
    manifestFacts?.filesChanged ??
    options.expected.filesChanged ??
    summary.filesChanged;
  if (
    options.expected.filesChanged !== undefined &&
    manifestFacts?.filesChanged !== undefined &&
    options.expected.filesChanged !== manifestFacts.filesChanged
  ) {
    return storedFailure(
      "manifest_mismatch",
      "Stored apply manifest does not match the recorded filesChanged count.",
    );
  }
  const patch: ChangePatch = {
    fromTree: preTree,
    toTree: postTree,
    patch: patchText,
    patchHash,
    patchBytes,
    compressedBytes,
    summary: { ...summary, filesChanged },
    empty: false,
  };
  return {
    ok: true,
    value: {
      patch,
      identity: options.identity,
      applyId: options.expected.applyId,
      ...(options.expected.applySequence !== undefined
        ? { applySequence: options.expected.applySequence }
        : {}),
      patchRef: paths.patch,
      ...(manifestText !== undefined ? { manifestRef: paths.manifest } : {}),
      ...(preTree !== "" ? { preTree } : {}),
      ...(preFingerprint !== undefined ? { preFingerprint } : {}),
      ...(postTree !== "" ? { postTree } : {}),
      ...(postFingerprint !== undefined ? { postFingerprint } : {}),
      filesChanged,
      patchHash,
      warnings: manifestFacts?.warnings ?? summary.warnings,
    },
  };
}

function storedFailure(
  cause: string,
  message: string,
  details?: Record<string, unknown>,
): {
  readonly ok: false;
  readonly cause: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
} {
  return {
    ok: false,
    cause,
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

function validateStoredManifest(
  value: unknown,
  identity: LoadStoredApplyPatchOptions["identity"],
  expected: ApplyRetrySource,
  patchHash: string,
):
  | {
      readonly ok: true;
      readonly facts: {
        preTree?: string;
        postTree?: string;
        preFingerprint?: string;
        postFingerprint?: string;
        filesChanged?: number;
        patchHash: string;
        warnings: readonly string[];
      };
      readonly summary: ChangePatch["summary"];
    }
  | { readonly ok: false; readonly cause: string; readonly message: string } {
  if (!isPlainRecord(value)) {
    return storedFailure(
      "manifest_invalid",
      "Stored apply manifest is invalid.",
    );
  }
  if (
    value.applyId !== expected.applyId ||
    value.planId !== identity.planId ||
    value.nodeId !== identity.nodeId ||
    value.attempt !== identity.attempt ||
    value.applyAttempt !== identity.applyAttempt ||
    (expected.applySequence !== undefined &&
      value.applySequence !== expected.applySequence) ||
    value.patchHash !== patchHash ||
    (value.status !== "prepared" &&
      value.status !== "applied" &&
      value.status !== "conflict" &&
      value.status !== "failed")
  ) {
    return storedFailure(
      "manifest_identity_mismatch",
      "Stored apply manifest does not match its apply identity or hash.",
    );
  }
  const preTree = optionalString(value.preTree);
  const postTree = optionalString(value.postTree);
  const preFingerprint = optionalString(value.preFingerprint);
  const postFingerprint = optionalString(value.postFingerprint);
  if (
    (value.preTree !== undefined && preTree === undefined) ||
    (value.postTree !== undefined && postTree === undefined) ||
    (value.preFingerprint !== undefined && preFingerprint === undefined) ||
    (value.postFingerprint !== undefined && postFingerprint === undefined) ||
    (preTree !== undefined && !isGitObjectId(preTree)) ||
    (postTree !== undefined && !isGitObjectId(postTree)) ||
    (preFingerprint !== undefined && !isBaselineFingerprint(preFingerprint)) ||
    (postFingerprint !== undefined &&
      !isBaselineFingerprint(postFingerprint)) ||
    (value.filesChanged !== undefined &&
      (typeof value.filesChanged !== "number" ||
        !Number.isInteger(value.filesChanged) ||
        value.filesChanged < 0))
  ) {
    return storedFailure(
      "manifest_invalid",
      "Stored apply manifest has invalid tree or fingerprint facts.",
    );
  }
  const files = parseStoredFiles(value.files);
  const binaryFiles = stringArray(value.binaryFiles);
  const modeChanges = parseStoredModeChanges(value.modeChanges);
  const symlinks = parseStoredSymlinks(value.symlinks);
  const warnings = stringArray(value.warnings) ?? [];
  if (
    files === undefined ||
    binaryFiles === undefined ||
    modeChanges === undefined ||
    symlinks === undefined
  ) {
    return storedFailure(
      "manifest_invalid",
      "Stored apply manifest has invalid file summary facts.",
    );
  }
  const insertions = files.reduce((sum, file) => sum + file.insertions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const filesChanged =
    typeof value.filesChanged === "number" ? value.filesChanged : files.length;
  return {
    ok: true,
    facts: {
      ...(preTree !== undefined ? { preTree } : {}),
      ...(postTree !== undefined ? { postTree } : {}),
      ...(preFingerprint !== undefined ? { preFingerprint } : {}),
      ...(postFingerprint !== undefined ? { postFingerprint } : {}),
      filesChanged,
      patchHash,
      warnings,
    },
    summary: {
      filesChanged,
      insertions,
      deletions,
      files,
      binaryFiles,
      modeChanges,
      symlinks,
      warnings,
    },
  };
}

async function summarizeStoredPatch(
  workspaceRoot: string,
  patchPath: string,
  patchText: string,
): Promise<
  | { readonly ok: true; readonly summary: ChangePatch["summary"] }
  | { readonly ok: false; readonly cause: string; readonly message: string }
> {
  let raw: string;
  try {
    raw = await runGit(["apply", "--numstat", patchPath], {
      cwd: workspaceRoot,
      env: { GIT_OPTIONAL_LOCKS: "0" },
    });
  } catch (error) {
    return storedFailure(
      "patch_summary_failed",
      `Stored patch summary could not be computed: ${errorMessage(error)}`,
    );
  }
  const files: PatchFileSummary[] = [];
  let insertions = 0;
  let deletions = 0;
  const binaryFiles: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line === "") {
      continue;
    }
    const parts = line.split("\t");
    const pathValue = parts.slice(2).join("\t");
    if (pathValue === "") {
      continue;
    }
    const added = parts[0] === "-" ? 0 : Number(parts[0]);
    const removed = parts[1] === "-" ? 0 : Number(parts[1]);
    const binary = parts[0] === "-" || parts[1] === "-";
    if (!Number.isFinite(added) || !Number.isFinite(removed)) {
      return storedFailure(
        "patch_summary_failed",
        "Stored patch numstat output is malformed.",
      );
    }
    insertions += added;
    deletions += removed;
    if (binary) {
      binaryFiles.push(pathValue);
    }
    files.push({
      path: pathValue,
      change: "modify",
      binary,
      insertions: added,
      deletions: removed,
      oldMode: "",
      newMode: "",
    });
  }
  if (files.length === 0 && patchText.trim() !== "") {
    return storedFailure(
      "patch_summary_failed",
      "Stored patch has no readable file summary.",
    );
  }
  return {
    ok: true,
    summary: {
      filesChanged: files.length,
      insertions,
      deletions,
      files,
      binaryFiles,
      modeChanges: [],
      symlinks: [],
      warnings: [],
    },
  };
}

function parseStoredFiles(value: unknown): PatchFileSummary[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const files: PatchFileSummary[] = [];
  for (const entry of value) {
    if (!isPlainRecord(entry)) {
      return undefined;
    }
    if (
      typeof entry.path !== "string" ||
      (entry.change !== "add" &&
        entry.change !== "modify" &&
        entry.change !== "delete") ||
      typeof entry.binary !== "boolean" ||
      typeof entry.insertions !== "number" ||
      !Number.isFinite(entry.insertions) ||
      typeof entry.deletions !== "number" ||
      !Number.isFinite(entry.deletions) ||
      typeof entry.oldMode !== "string" ||
      typeof entry.newMode !== "string" ||
      (entry.symlinkTarget !== undefined &&
        typeof entry.symlinkTarget !== "string")
    ) {
      return undefined;
    }
    files.push({
      path: entry.path,
      change: entry.change as PatchFileChange,
      binary: entry.binary,
      insertions: entry.insertions,
      deletions: entry.deletions,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      ...(typeof entry.symlinkTarget === "string"
        ? { symlinkTarget: entry.symlinkTarget }
        : {}),
    });
  }
  return files;
}

function parseStoredModeChanges(value: unknown): PatchModeChange[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const changes: PatchModeChange[] = [];
  for (const entry of value) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.from !== "string" ||
      typeof entry.to !== "string"
    ) {
      return undefined;
    }
    changes.push({ path: entry.path, from: entry.from, to: entry.to });
  }
  return changes;
}

function parseStoredSymlinks(value: unknown): PatchSymlinkChange[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const symlinks: PatchSymlinkChange[] = [];
  for (const entry of value) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.path !== "string" ||
      (entry.change !== "add" &&
        entry.change !== "modify" &&
        entry.change !== "delete") ||
      (entry.target !== undefined && typeof entry.target !== "string")
    ) {
      return undefined;
    }
    symlinks.push({
      path: entry.path,
      change: entry.change as PatchFileChange,
      ...(typeof entry.target === "string" ? { target: entry.target } : {}),
    });
  }
  return symlinks;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((entry) => typeof entry === "string")
    ? [...(value as string[])]
    : value === undefined
      ? []
      : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Replays one already-applied stored patch onto the current parent after a
 * checkpoint restore. It verifies the expected pre-fingerprint, merges in a
 * private index, materializes only differing paths, and requires the recorded
 * post-fingerprint and post-tree.
 */
export async function replayStoredApplyPatch(
  options: ReplayStoredApplyOptions,
): Promise<ReplayStoredApplyOutcome> {
  const { stored } = options;
  if (
    stored.preTree === undefined ||
    stored.postTree === undefined ||
    stored.preFingerprint === undefined ||
    stored.postFingerprint === undefined
  ) {
    return replayFailure(
      "evidence_incomplete",
      "Stored patch evidence lacks pre/post trees or fingerprints.",
    );
  }
  const platform = options.platform ?? process.platform;
  const capture = options.captureBaseline ?? captureBaseline;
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
    return replayFailure(
      "capture_failed",
      `Could not capture the parent workspace: ${errorMessage(error)}`,
    );
  }
  if (current.fingerprint !== stored.preFingerprint) {
    return replayFailure(
      "pre_fingerprint_mismatch",
      "Parent fingerprint does not match the stored apply's pre-fingerprint.",
      {
        expectedFingerprint: stored.preFingerprint,
        actualFingerprint: current.fingerprint,
      },
    );
  }
  const patchPath = path.join(
    options.workspaceRoot,
    ...stored.patchRef.split("/"),
  );
  let merged: TempIndexMergeResult;
  try {
    merged = await mergeChangePatchInTempIndex({
      workspaceRoot: options.workspaceRoot,
      current,
      patchPath,
      patch: stored.patch,
      ...(options.signal ? { signal: options.signal } : {}),
      writeLog: () => undefined,
    });
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    return replayFailure(
      "merge_failed",
      `Stored patch merge failed: ${errorMessage(error)}`,
    );
  }
  if (merged.kind === "failed" || merged.kind === "conflict") {
    return replayFailure(`merge_${merged.kind}`, merged.message, {
      reason: merged.kind === "conflict" ? merged.reason : merged.reason,
    });
  }
  if (merged.mergedTree !== stored.postTree) {
    return replayFailure(
      "post_tree_mismatch",
      "Stored patch merged to a different tree than recorded.",
      { expectedTree: stored.postTree, actualTree: merged.mergedTree },
    );
  }
  const materialize = options.materialize ?? materializeTreeChange;
  let changedPaths: readonly string[];
  try {
    const result = await materialize({
      workspaceRoot: options.workspaceRoot,
      fromTree: current.tree,
      toTree: merged.mergedTree,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    changedPaths = result.changedPaths;
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    let restoreError: string | undefined;
    try {
      await materializeTreeChange(
        {
          workspaceRoot: options.workspaceRoot,
          fromTree: merged.mergedTree,
          toTree: current.tree,
          platform,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        { tolerateDirectories: true },
      );
    } catch (restoreCaught) {
      if (isAbortError(restoreCaught) || options.signal?.aborted) {
        throw restoreCaught;
      }
      restoreError = errorMessage(restoreCaught);
    }
    return replayFailure(
      "materialize_failed",
      `Replaying the stored patch failed: ${errorMessage(error)}`,
      { ...(restoreError !== undefined ? { restoreError } : {}) },
    );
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
    return replayFailure(
      "post_check_failed",
      `Could not verify the replayed parent workspace: ${errorMessage(error)}`,
      { changedPaths: [...changedPaths] },
    );
  }
  if (
    actual.fingerprint !== stored.postFingerprint ||
    actual.tree !== stored.postTree
  ) {
    return replayFailure(
      "post_fingerprint_mismatch",
      "Replayed patch did not produce the recorded post-fingerprint.",
      {
        expectedFingerprint: stored.postFingerprint,
        actualFingerprint: actual.fingerprint,
        expectedTree: stored.postTree,
        actualTree: actual.tree,
      },
    );
  }
  return {
    ok: true,
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: merged.mergedTree,
    postFingerprint: actual.fingerprint,
    changedPaths,
  };
}

function replayFailure(
  cause: string,
  message: string,
  details?: Record<string, unknown>,
): ReplayStoredApplyOutcome {
  return {
    ok: false,
    cause,
    message,
    ...(details !== undefined ? { details } : {}),
  };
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
  readonly patchHash: string;
  readonly warnings: readonly string[];
}

interface ApplyTreeFacts {
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
}

export interface ApplyAppliedOutcome extends ApplyExecutionBase {
  readonly status: "applied";
  readonly patchRef: string;
  readonly manifestRef: string;
  readonly logRef: string;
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
  readonly patchRef: string;
  readonly manifestRef: string;
  readonly logRef: string;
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
  readonly patchRef?: string;
  readonly manifestRef?: string;
  readonly logRef?: string;
  readonly preTree?: string;
  readonly preFingerprint?: string;
  readonly postTree?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
}

export type ApplyExecutionOutcome =
  ApplyAppliedOutcome | ApplyConflictOutcome | ApplyFailedOutcome;

export type TempIndexMergeResult =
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

export interface TempIndexMergeInput {
  readonly workspaceRoot: string;
  readonly current: WorkspaceBaseline;
  readonly patchPath: string;
  readonly patch: ChangePatch;
  readonly signal?: AbortSignal;
  readonly writeLog: (line: string) => void;
}

type CaptureFailureClassification =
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
    };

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
  const details = await describeDrift(
    options.workspaceRoot,
    options.baseline,
    current,
    options.signal,
  );
  return {
    ok: false,
    reason: "baseline_drift",
    message:
      "The parent workspace changed since the node baseline was captured.",
    details,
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
  const log: string[] = [];
  const capture = options.captureBaseline ?? captureBaseline;
  const filesChanged = options.patch.summary.filesChanged;
  const outcomeBase = {
    applyId: identity.applyId,
    applySequence: options.identity.applySequence,
    patchHash: options.patch.patchHash,
    warnings: baseWarnings,
  } as const;

  const writeLog = (line: string): void => {
    log.push(line.slice(0, MAX_LOG_LINE_LENGTH));
  };
  const logText = (): string => `${log.join("\n")}\n`;

  const failed = async (input: {
    reason: ApplyFailureReason;
    errorCode?: ApplyErrorCode;
    message: string;
    details?: Record<string, unknown>;
    trees?: ApplyTreeFacts;
    writeArtifacts?: boolean;
  }): Promise<ApplyFailedOutcome> => {
    const errorCode = input.errorCode ?? applyErrorCodeFor(input.reason);
    const message = boundMessage(input.message);
    const trees = input.trees ?? {};
    if (input.writeArtifacts === false) {
      return {
        ...outcomeBase,
        status: "failed",
        reason: input.reason,
        errorCode,
        message,
        ...(input.details !== undefined ? { details: input.details } : {}),
        ...trees,
      };
    }
    const recorded = await recordApplyFailure({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: input.reason,
      errorCode,
      message,
      ...(input.details !== undefined ? { details: input.details } : {}),
      ...trees,
      log: logText(),
    });
    return {
      ...outcomeBase,
      status: "failed",
      reason: input.reason,
      errorCode,
      message,
      ...(input.details !== undefined ? { details: input.details } : {}),
      ...trees,
      patchRef: recorded.patchRef,
      manifestRef: recorded.manifestRef,
      logRef: recorded.logRef,
    };
  };

  const conflicted = async (input: {
    reason: ApplyConflictReason;
    errorCode?: ApplyErrorCode;
    message: string;
    details?: Record<string, unknown>;
    conflictPaths?: readonly string[];
    trees?: ApplyTreeFacts;
  }): Promise<ApplyConflictOutcome> => {
    const errorCode = input.errorCode ?? applyErrorCodeFor(input.reason);
    const message = boundMessage(input.message);
    const trees = input.trees ?? {};
    const recorded = await recordApplyConflict({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
      reason: input.reason,
      errorCode,
      message,
      ...(input.details !== undefined ? { details: input.details } : {}),
      ...(input.conflictPaths !== undefined
        ? { conflictPaths: input.conflictPaths }
        : {}),
      ...trees,
      log: logText(),
    });
    return {
      ...outcomeBase,
      status: "conflict",
      reason: input.reason,
      errorCode,
      message,
      ...(input.details !== undefined ? { details: input.details } : {}),
      ...trees,
      patchRef: recorded.patchRef ?? patchRef,
      manifestRef: recorded.manifestRef,
      logRef: recorded.logRef,
      conflictRef: recorded.conflictRef,
    };
  };

  try {
    await writeApplyChangePatch({
      workspaceRoot: options.workspaceRoot,
      identity,
      patch: options.patch,
    });
  } catch (error) {
    return failed({
      reason: "io_error",
      message: `Could not write change.patch: ${errorMessage(error)}`,
      details: { cause: "artifact_write_failed" },
      writeArtifacts: false,
    });
  }
  writeLog(
    `apply ${identity.applyId} ${identity.planId}/${identity.nodeId} attempt=${identity.attempt} applyAttempt=${identity.applyAttempt} sequence=${identity.applySequence}`,
  );
  writeLog(
    `patch ${options.patch.patchHash} files=${filesChanged} bytes=${options.patch.patchBytes} compressed=${options.patch.compressedBytes}`,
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
      return conflicted({
        reason: "baseline_drift",
        errorCode: "baseline_drift",
        message: classification.message,
        details: classification.details,
        trees: { filesChanged },
      });
    }
    return failed({
      reason: classification.reason,
      message: classification.message,
      details: classification.details,
      trees: { filesChanged },
    });
  }

  if (current.fingerprint !== options.baseline.fingerprint) {
    const details = await describeDrift(
      options.workspaceRoot,
      options.baseline,
      current,
      options.signal,
    );
    writeLog(
      `drift conflict expected=${details.expectedFingerprint} actual=${details.actualFingerprint} paths=${details.changedPaths.join(",")}`,
    );
    return conflicted({
      reason: "baseline_drift",
      errorCode: "baseline_drift",
      message:
        "The parent workspace changed since the node baseline was captured.",
      details: { ...details },
      trees: {
        preTree: current.tree,
        preFingerprint: current.fingerprint,
        filesChanged,
      },
    });
  }

  let merged: TempIndexMergeResult;
  try {
    merged = await mergeChangePatchInTempIndex({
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
    return failed({
      reason: classification.reason,
      message: classification.message,
      details: classification.details,
      trees: {
        preTree: current.tree,
        preFingerprint: current.fingerprint,
        filesChanged,
      },
    });
  }

  if (merged.kind === "failed") {
    writeLog(`cached merge failed: ${merged.message}`);
    return failed({
      reason: merged.reason,
      message: merged.message,
      details: merged.details,
      trees: {
        preTree: current.tree,
        preFingerprint: current.fingerprint,
        filesChanged,
      },
    });
  }
  if (merged.kind === "conflict") {
    writeLog(`cached merge conflict ${merged.reason}: ${merged.message}`);
    return conflicted({
      reason: merged.reason,
      message: merged.message,
      details: merged.details,
      conflictPaths: merged.conflictPaths,
      trees: {
        preTree: current.tree,
        preFingerprint: current.fingerprint,
        filesChanged,
      },
    });
  }

  const mergedTree = merged.mergedTree;
  const postFingerprint = computeBaselineTreeFingerprint(current, mergedTree);
  writeLog(`merged tree=${mergedTree} postFingerprint=${postFingerprint}`);

  try {
    await retainBaselineRef(
      options.workspaceRoot,
      applyTreeRefName(identity.planId, identity.applySequence, "pre"),
      current.tree,
      options.signal ? { signal: options.signal } : {},
    );
    await retainBaselineRef(
      options.workspaceRoot,
      applyTreeRefName(identity.planId, identity.applySequence, "post"),
      mergedTree,
      options.signal ? { signal: options.signal } : {},
    );
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const classification = classifyApplyFailure(error, "io_error");
    writeLog(`could not retain apply tree refs: ${classification.message}`);
    return failed({
      reason: classification.reason,
      message: classification.message,
      details: classification.details,
      trees: {
        preTree: current.tree,
        preFingerprint: current.fingerprint,
        postTree: mergedTree,
        postFingerprint,
        filesChanged,
      },
    });
  }

  const prepared: ApplyPreparedEvidence = {
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    patchHash: options.patch.patchHash,
    filesChanged,
    patchRef,
    manifestRef: paths.manifest,
    logRef: paths.log,
  };
  const preparedManifest = buildApplyManifest({
    identity,
    status: "prepared",
    patch: options.patch,
    patchRef,
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged,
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
    return failed({
      reason: "io_error",
      message: `Could not persist prepared apply evidence: ${errorMessage(error)}`,
      details: { cause: "artifact_write_failed" },
      trees: {
        preTree: current.tree,
        preFingerprint: current.fingerprint,
        postTree: mergedTree,
        postFingerprint,
        filesChanged,
      },
    });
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

  const treeFacts: ApplyTreeFacts = {
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged,
  };
  const materialize = options.materialize ?? materializeTreeChange;
  try {
    const result = await materialize({
      workspaceRoot: options.workspaceRoot,
      fromTree: current.tree,
      toTree: mergedTree,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    writeLog(`materialized paths=${result.changedPaths.join(",")}`);
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    writeLog(`materialization failed: ${errorMessage(error)}`);
    let restoreError: string | undefined;
    try {
      await materializeTreeChange(
        {
          workspaceRoot: options.workspaceRoot,
          fromTree: mergedTree,
          toTree: current.tree,
          platform,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        { tolerateDirectories: true },
      );
      writeLog("restored pre-image paths after materialization failure");
    } catch (restoreCaught) {
      if (isAbortError(restoreCaught) || options.signal?.aborted) {
        throw restoreCaught;
      }
      restoreError = boundMessage(errorMessage(restoreCaught));
      writeLog(`pre-image restore failed: ${restoreError}`);
    }
    const failureMessage = boundMessage(errorMessage(error));
    return conflicted({
      reason: "materialize_failed",
      errorCode: "apply_conflict",
      message: `Materializing the patch failed: ${failureMessage}`,
      details: {
        cause: "materialize_failed",
        error: failureMessage,
        ...(restoreError !== undefined ? { restoreError } : {}),
      },
      trees: treeFacts,
    });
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
    const captureMessage = boundMessage(errorMessage(error));
    writeLog(`post-check capture failed: ${captureMessage}`);
    return conflicted({
      reason: "apply_race",
      errorCode: "apply_conflict",
      message: `Could not verify the applied workspace: ${captureMessage}`,
      details: {
        cause: "post_check_capture_failed",
        error: captureMessage,
      },
      trees: treeFacts,
    });
  }
  if (actual.fingerprint !== postFingerprint || actual.tree !== mergedTree) {
    const race = actual.fingerprint !== current.fingerprint;
    const reason: ApplyConflictReason = race
      ? "apply_race"
      : "materialize_failed";
    const message = race
      ? "The parent workspace changed during materialization; evidence was preserved without automatic restore."
      : "Materialization did not produce the expected post-image.";
    writeLog(
      `post-check ${reason} actual=${actual.fingerprint} expected=${postFingerprint}`,
    );
    return conflicted({
      reason,
      errorCode: "apply_conflict",
      message,
      details: {
        cause: race ? "post_fingerprint_mismatch" : "post_check_returned_pre",
        expectedPostTree: mergedTree,
        expectedPostFingerprint: postFingerprint,
        actualTree: actual.tree,
        actualFingerprint: actual.fingerprint,
      },
      trees: treeFacts,
    });
  }

  writeLog(`applied pre=${current.tree} post=${mergedTree}`);
  const appliedManifest = buildApplyManifest({
    identity,
    status: "applied",
    patch: options.patch,
    patchRef,
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged,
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
    ...outcomeBase,
    status: "applied",
    patchRef,
    manifestRef: paths.manifest,
    logRef: paths.log,
    preTree: current.tree,
    preFingerprint: current.fingerprint,
    postTree: mergedTree,
    postFingerprint,
    filesChanged,
  };
}

/**
 * Applies a validated change patch to a private temp index seeded from the
 * current parent tree, then returns the resulting merged tree. The real index
 * and working tree are never touched.
 */
export async function mergeChangePatchInTempIndex(
  input: TempIndexMergeInput,
): Promise<TempIndexMergeResult> {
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
        `git update-index refresh: ${boundMessage(errorMessage(error))}`,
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
          `git apply --check: exit=${String(error.exitCode)} ${boundMessage(error.stderr.trim())}`,
        );
      } else {
        input.writeLog(
          `git apply --check: ${boundMessage(errorMessage(error))}`,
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
      const shortError = boundMessage(errorMessage(error));
      const message =
        reason === "merge_conflict"
          ? "The patch conflicts with the current parent workspace."
          : `The patch could not be applied: ${shortError}`;
      const stderr =
        error instanceof GitCommandError
          ? boundMessage(error.stderr.trim())
          : undefined;
      input.writeLog(
        `git apply --cached --3way failed (${reason}): ${shortError}`,
      );
      return {
        kind: "conflict",
        reason,
        message,
        details: {
          cause:
            reason === "merge_conflict" ? "merge_conflict" : "patch_rejected",
          ...(stderr !== undefined && stderr !== "" ? { stderr } : {}),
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

async function describeDrift(
  workspaceRoot: string,
  baseline: { readonly tree: string; readonly fingerprint: string },
  current: WorkspaceBaseline,
  signal: AbortSignal | undefined,
): Promise<ApplyDriftDetails> {
  return {
    expectedTree: baseline.tree,
    expectedFingerprint: baseline.fingerprint,
    actualTree: current.tree,
    actualFingerprint: current.fingerprint,
    changedPaths: await listTreeChangedPaths(
      workspaceRoot,
      baseline.tree,
      current.tree,
      signal,
    ),
  };
}

function classifyCaptureFailure(error: unknown): CaptureFailureClassification {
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
