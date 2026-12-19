import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { RunLockGuard } from "../run-lock.js";
import { mergeChangePatchInTempIndex } from "./apply.js";
import {
  type ApplyManifestError,
  boundMessage,
  boundWarnings,
  writePrivateArtifactFile,
} from "./apply-artifacts.js";
import {
  type MaterializeTreeChangeOptions,
  type MaterializeTreeChangeResult,
  materializeTreeChange,
} from "./apply-materialize.js";
import {
  applyTreeRefName,
  createRollbackId,
  MAX_APPLY_RELATIVE_PATH,
  ROLLBACK_ID_PATTERN,
} from "./apply-paths.js";
import { captureBaseline, type WorkspaceBaseline } from "./baseline.js";
import { GitCommandError, runGit } from "./git.js";
import { errorMessage, isAbortError } from "./isolation-fs.js";
import {
  assertSafePlanId,
  isBaselineFingerprint,
  isGitObjectId,
  isSafeRelativePosixPath,
} from "./isolation-paths.js";
import {
  type ChangePatch,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  generateTreePatch,
  PatchError,
} from "./patch.js";
import type {
  ReconstructedGraph,
  ReconstructedRollback,
} from "./reconstruct.js";
import { GraphRecorder, type RecordClock } from "./recorder.js";
import type { GraphRecordSink } from "./records.js";

const ROLLBACK_POLICY = "delegation-rollback-v1";
const ROLLBACK_MANIFEST_VERSION = 1;
const ROLLBACK_CONFLICT_VERSION = 1;

export type RollbackFailureCode =
  | "graph_not_rollbackable"
  | "nothing_to_rollback"
  | "rollback_conflict"
  | "run_lock_lost";

/** A stable rollback refusal; the CLI exits non-zero with this code. */
export class RollbackError extends Error {
  readonly code: RollbackFailureCode;
  readonly planId: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: RollbackFailureCode,
    planId: string,
    message: string,
    options: {
      reason?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : {});
    this.name = "RollbackError";
    this.code = code;
    this.planId = planId;
    if (options.reason !== undefined) {
      this.reason = options.reason;
    }
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

/** Workspace-relative immutable rollback artifacts for one rollback attempt. */
export interface RollbackArtifactPaths {
  readonly directory: string;
  readonly manifest: string;
  readonly log: string;
  readonly conflict: string;
  /** Reverse patch for the first executed step (and single-step rollbacks). */
  readonly reversePatch: string;
  /** Per-step reverse patch; defined only when an apply sequence is supplied. */
  readonly stepReversePatch?: string;
}

export function rollbackArtifactPaths(
  planId: string,
  rollbackId: string,
  applySequence?: number,
): RollbackArtifactPaths {
  assertSafePlanId(planId);
  if (!ROLLBACK_ID_PATTERN.test(rollbackId)) {
    throw new Error(`Unsafe rollback id: ${rollbackId}`);
  }
  const directory = `.mini-agent/delegation/${planId}/rollback/${rollbackId}`;
  if (
    !isSafeRelativePosixPath(directory, {
      maxLength: MAX_APPLY_RELATIVE_PATH,
    })
  ) {
    throw new Error(
      `Rollback artifact path is invalid or too long: ${directory}`,
    );
  }
  const reversePatch = `${directory}/reverse.patch`;
  if (
    !isSafeRelativePosixPath(reversePatch, {
      maxLength: MAX_APPLY_RELATIVE_PATH,
    })
  ) {
    throw new Error(
      `Rollback artifact path is invalid or too long: ${reversePatch}`,
    );
  }
  const base = {
    directory,
    manifest: `${directory}/rollback-manifest.json`,
    log: `${directory}/rollback.log`,
    conflict: `${directory}/conflict.json`,
    reversePatch,
  };
  if (applySequence === undefined) {
    return Object.freeze(base);
  }
  if (!Number.isInteger(applySequence) || applySequence < 1) {
    throw new Error(
      `Apply sequence must be a positive integer, got ${applySequence}.`,
    );
  }
  const stepDirectory = `${directory}/apply-${applySequence}`;
  const stepReversePatch = `${stepDirectory}/reverse.patch`;
  if (
    !isSafeRelativePosixPath(stepDirectory, {
      maxLength: MAX_APPLY_RELATIVE_PATH,
    }) ||
    !isSafeRelativePosixPath(stepReversePatch, {
      maxLength: MAX_APPLY_RELATIVE_PATH,
    })
  ) {
    throw new Error(`Rollback step artifact path is invalid or too long.`);
  }
  return Object.freeze({
    ...base,
    stepReversePatch,
  });
}

export type RollbackStepStatus = "rolled_back" | "conflict";

/** One rollback audit fact; apply status always remains `applied`. */
export interface RollbackStepResult {
  readonly nodeId: string;
  readonly applyId: string;
  readonly applySequence: number;
  readonly status: RollbackStepStatus;
  readonly reason: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly preTree: string;
  readonly postTree: string;
  readonly preFingerprint: string;
  readonly postFingerprint: string;
  readonly conflictRef?: string;
  readonly cause?: string;
}

export interface RollbackRestorationResult {
  readonly status: "restored" | "failed";
  readonly restoredNodeIds: readonly string[];
  readonly failedNodeId?: string;
  readonly message?: string;
}

export interface RollbackResult {
  readonly planId: string;
  readonly graphAttempt: number;
  readonly rollbackId: string;
  readonly status: RollbackStepStatus;
  /** True when this result finalized a previously interrupted rollback. */
  readonly aligned?: true;
  readonly fromNodeId?: string;
  readonly applySequenceRange: readonly [number, number];
  readonly manifestRef: string;
  readonly logRef: string;
  readonly conflictRef: string | null;
  readonly steps: readonly RollbackStepResult[];
  readonly restoration?: RollbackRestorationResult;
  readonly warnings?: readonly string[];
}

export interface RollbackGraphOptions {
  readonly reconstruction: ReconstructedGraph;
  readonly workspaceRoot: string;
  readonly fromNodeId?: string;
  readonly recordSink?: GraphRecordSink;
  readonly clock?: RecordClock;
  readonly lock?: RunLockGuard;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
  readonly captureBaseline?: typeof captureBaseline;
  readonly materialize?: (
    options: MaterializeTreeChangeOptions,
  ) => Promise<MaterializeTreeChangeResult>;
  readonly createRollbackId?: () => string;
}

export type RollbackServiceOptions = Omit<
  RollbackGraphOptions,
  "reconstruction" | "fromNodeId"
>;

/**
 * Runtime-facing rollback seam: holds the parent workspace, lock, and
 * artifact/record callbacks while each call supplies a reconstructed graph.
 */
export class RollbackService {
  private readonly options: RollbackServiceOptions;

  constructor(options: RollbackServiceOptions) {
    this.options = options;
  }

  rollback(
    reconstruction: ReconstructedGraph,
    options: { readonly fromNodeId?: string } = {},
  ): Promise<RollbackResult> {
    return rollbackGraph({
      ...this.options,
      reconstruction,
      ...(options.fromNodeId !== undefined
        ? { fromNodeId: options.fromNodeId }
        : {}),
    });
  }
}

type ManifestStepStatus =
  "pending" | "in_progress" | "rolled_back" | "conflict" | "restored";

interface RollbackManifestStep {
  readonly nodeId: string;
  readonly applyId: string;
  readonly applySequence: number;
  readonly attempt: number;
  status: ManifestStepStatus;
  readonly preTree: string;
  readonly postTree: string;
  readonly preFingerprint: string;
  readonly postFingerprint: string;
  filesChanged?: number;
  reversePatchRef?: string;
  reversePatchHash?: string;
  startedAt?: string;
  finishedAt?: string;
  reason?: string;
  cause?: string;
  conflictRef?: string | null;
  error?: ApplyManifestError;
}

interface RollbackManifestRestoration {
  readonly status: "restored" | "failed";
  readonly restoredNodeIds: readonly string[];
  readonly failedNodeId?: string;
  readonly message?: string;
}

interface RollbackManifest {
  readonly version: typeof ROLLBACK_MANIFEST_VERSION;
  readonly policy: typeof ROLLBACK_POLICY;
  readonly rollbackId: string;
  readonly planId: string;
  status: "in_progress" | "rolled_back" | "conflict" | "discarded";
  readonly startedAt: string;
  finishedAt?: string;
  readonly fromNodeId?: string;
  readonly applySequenceRange: readonly [number, number];
  readonly initialFingerprint: string;
  readonly finalFingerprint: string;
  readonly steps: RollbackManifestStep[];
  conflictRef?: string | null;
  restoration?: RollbackManifestRestoration;
  readonly warnings?: readonly string[];
  reason?: string;
}

interface RollbackConflictArtifact {
  readonly version: typeof ROLLBACK_CONFLICT_VERSION;
  readonly policy: typeof ROLLBACK_POLICY;
  readonly rollbackId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly applyId: string;
  readonly applySequence: number;
  readonly code: "rollback_conflict";
  readonly reason: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly reversePatchRef?: string;
  readonly reversePatchHash?: string;
  readonly preTree: string;
  readonly postTree: string;
  readonly preFingerprint: string;
  readonly postFingerprint: string;
  readonly filesChanged?: number;
  readonly conflictPaths?: readonly string[];
  readonly warnings?: readonly string[];
}

export interface RollbackTarget {
  readonly nodeId: string;
  readonly applyId: string;
  readonly applySequence: number;
  readonly attempt: number;
  readonly preTree: string;
  readonly postTree: string;
  readonly preFingerprint: string;
  readonly postFingerprint: string;
  readonly filesChanged?: number;
}

const TERMINAL_GRAPH_STATUSES = new Set([
  "completed",
  "partial",
  "failed",
  "cancelled",
]);

function systemClock(): RecordClock {
  return { nowIso: () => new Date().toISOString() };
}

/**
 * Rolls back a terminal delegation graph against the real parent workspace.
 * Targets run in reverse applySequence order with post-pre-fingerprint checks,
 * a durable rollback manifest, forward restoration after a reverse conflict,
 * and post-terminal audit records that never change apply status.
 */
export async function rollbackGraph(
  options: RollbackGraphOptions,
): Promise<RollbackResult> {
  const { reconstruction } = options;
  const planId = reconstruction.planId;
  assertTerminalGraph(reconstruction);

  const clock = options.clock ?? systemClock();
  const recorder = new GraphRecorder({
    planId,
    graphAttempt: reconstruction.graphAttempt,
    nextGraphSeq: reconstruction.nextGraphSeq ?? 1,
    clock,
    ...(options.recordSink !== undefined ? { sink: options.recordSink } : {}),
  });
  const existingRollbacks: ReconstructedRollback[] = [
    ...(reconstruction.rollbacks ?? []),
  ];
  const existingKeys = new Set(existingRollbacks.map(rollbackRecordKey));
  const warnings: string[] = [];
  const capture = options.captureBaseline ?? captureBaseline;
  const materialize = options.materialize ?? materializeTreeChange;
  const platform = options.platform ?? process.platform;
  const maxPatchBytes = options.maxPatchBytes ?? DEFAULT_APPLY_MAX_PATCH_BYTES;
  const maxPatchFiles = options.maxPatchFiles ?? DEFAULT_APPLY_MAX_PATCH_FILES;
  const lock = options.lock;

  await assertLockHeld(lock, planId);

  const aligned = await alignInterruptedRollbacks({
    workspaceRoot: options.workspaceRoot,
    planId,
    clock,
    recorder,
    existingRollbacks,
    existingKeys,
    capture,
    platform,
    lock,
    signal: options.signal,
    warnings,
  });

  let targets: RollbackTarget[];
  try {
    targets = rollbackTargets(
      reconstruction,
      options.fromNodeId,
      existingRollbacks,
    );
  } catch (error) {
    if (
      aligned !== undefined &&
      error instanceof RollbackError &&
      error.code === "nothing_to_rollback"
    ) {
      return aligned;
    }
    throw error;
  }
  if (targets.length === 0) {
    if (aligned !== undefined) {
      return aligned;
    }
    throw new RollbackError(
      "nothing_to_rollback",
      planId,
      `Delegation graph ${planId} has no applied nodes to roll back.`,
      { reason: "no_applied_nodes" },
    );
  }

  await assertRollbackEvidenceRefs({
    workspaceRoot: options.workspaceRoot,
    planId,
    targets,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  const rollbackId = (options.createRollbackId ?? createRollbackId)();
  const paths = rollbackArtifactPaths(planId, rollbackId);
  const ascending = [...targets].sort(
    (left, right) => left.applySequence - right.applySequence,
  );
  const descending = [...ascending].reverse();
  const firstTarget = ascending[0];
  const lastTarget = ascending.at(-1);
  if (firstTarget === undefined || lastTarget === undefined) {
    throw new RollbackError(
      "nothing_to_rollback",
      planId,
      `Delegation graph ${planId} has no applied nodes to roll back.`,
    );
  }
  const range: [number, number] = [
    firstTarget.applySequence,
    lastTarget.applySequence,
  ];

  let initial: WorkspaceBaseline;
  try {
    initial = await capture({
      workspaceRoot: options.workspaceRoot,
      platform,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    throw new RollbackError(
      "rollback_conflict",
      planId,
      `Could not inspect the parent workspace before rollback: ${errorMessage(error)}`,
      { reason: "parent_capture_failed" },
    );
  }

  const startedAt = clock.nowIso();
  const manifest: RollbackManifest = {
    version: ROLLBACK_MANIFEST_VERSION,
    policy: ROLLBACK_POLICY,
    rollbackId,
    planId,
    status: "in_progress",
    startedAt,
    ...(options.fromNodeId !== undefined
      ? { fromNodeId: options.fromNodeId }
      : {}),
    applySequenceRange: range,
    initialFingerprint: initial.fingerprint,
    finalFingerprint: firstTarget.preFingerprint,
    steps: descending.map((target) => ({
      nodeId: target.nodeId,
      applyId: target.applyId,
      applySequence: target.applySequence,
      attempt: target.attempt,
      status: "pending",
      preTree: target.preTree,
      postTree: target.postTree,
      preFingerprint: target.preFingerprint,
      postFingerprint: target.postFingerprint,
      ...(target.filesChanged !== undefined
        ? { filesChanged: target.filesChanged }
        : {}),
    })),
  };
  const log: string[] = [
    `rollback ${rollbackId} plan=${planId} range=${range[0]}-${range[1]} initial=${initial.tree}`,
  ];
  const writeLog = (line: string): void => {
    log.push(line.slice(0, 2_000));
  };
  await persistManifest(options.workspaceRoot, paths, manifest);
  await persistLog(options.workspaceRoot, paths, log);

  const reversedSteps: RollbackManifestStep[] = [];
  let blockingStep: RollbackManifestStep | undefined;
  let outcome: RollbackStepStatus = "rolled_back";
  let restoration: RollbackRestorationResult | undefined;

  for (const [index, step] of manifest.steps.entries()) {
    await assertLockHeld(lock, planId);
    const stepPaths = rollbackArtifactPaths(
      planId,
      rollbackId,
      step.applySequence,
    );
    const reversePatchRef =
      index === 0 ? paths.reversePatch : stepPaths.stepReversePatch;
    if (reversePatchRef === undefined) {
      throw new Error("Rollback step reverse patch path is unavailable.");
    }
    step.startedAt = clock.nowIso();
    step.status = "in_progress";
    writeLog(
      `step applySequence=${step.applySequence} node=${step.nodeId} apply=${step.applyId} starting`,
    );
    await persistManifest(options.workspaceRoot, paths, manifest);
    await persistLog(options.workspaceRoot, paths, log);

    const result = await reverseStep({
      workspaceRoot: options.workspaceRoot,
      planId,
      step,
      reversePatchRef,
      writeLog,
      capture,
      materialize,
      platform,
      lock,
      signal: options.signal,
      maxPatchBytes,
      maxPatchFiles,
      persistManifest: () =>
        persistManifest(options.workspaceRoot, paths, manifest),
      persistLog: () => persistLog(options.workspaceRoot, paths, log),
    });
    if (!result.ok) {
      step.status = "conflict";
      step.finishedAt = clock.nowIso();
      step.reason = "rollback_conflict";
      step.cause = result.cause;
      step.conflictRef = paths.conflict;
      step.error = {
        code: "rollback_conflict",
        message: boundMessage(result.message),
        ...(result.details !== undefined ? { details: result.details } : {}),
      };
      blockingStep = step;
      outcome = "conflict";
      manifest.conflictRef = paths.conflict;
      writeLog(
        `step applySequence=${step.applySequence} conflict cause=${result.cause}: ${boundMessage(result.message)}`,
      );
      await writeConflictArtifact({
        workspaceRoot: options.workspaceRoot,
        paths,
        conflict: {
          version: ROLLBACK_CONFLICT_VERSION,
          policy: ROLLBACK_POLICY,
          rollbackId,
          planId,
          nodeId: step.nodeId,
          applyId: step.applyId,
          applySequence: step.applySequence,
          code: "rollback_conflict",
          reason: result.cause,
          message: boundMessage(result.message),
          ...(result.details !== undefined ? { details: result.details } : {}),
          ...(step.reversePatchRef !== undefined
            ? { reversePatchRef: step.reversePatchRef }
            : {}),
          ...(step.reversePatchHash !== undefined
            ? { reversePatchHash: step.reversePatchHash }
            : {}),
          preTree: step.preTree,
          postTree: step.postTree,
          preFingerprint: step.preFingerprint,
          postFingerprint: step.postFingerprint,
          ...(step.filesChanged !== undefined
            ? { filesChanged: step.filesChanged }
            : {}),
          ...(result.conflictPaths !== undefined
            ? { conflictPaths: result.conflictPaths }
            : {}),
          ...(manifest.warnings !== undefined
            ? { warnings: manifest.warnings }
            : {}),
        },
      });
      break;
    }

    step.status = "rolled_back";
    step.finishedAt = clock.nowIso();
    step.reason = "rolled_back";
    reversedSteps.push(step);
    writeLog(
      `step applySequence=${step.applySequence} rolled_back pre=${step.preTree}`,
    );
    await persistManifest(options.workspaceRoot, paths, manifest);
    await persistLog(options.workspaceRoot, paths, log);
  }

  if (outcome === "conflict" && blockingStep !== undefined) {
    restoration = await restoreReversedSteps({
      workspaceRoot: options.workspaceRoot,
      planId,
      rollbackId,
      reversedSteps,
      writeLog,
      capture,
      materialize,
      platform,
      lock,
      signal: options.signal,
      maxPatchBytes,
      maxPatchFiles,
      persistManifest: () =>
        persistManifest(options.workspaceRoot, paths, manifest),
      persistLog: () => persistLog(options.workspaceRoot, paths, log),
    });
    manifest.restoration = restoration;
    writeLog(
      `restoration status=${restoration.status} restored=${restoration.restoredNodeIds.join(",")}${restoration.failedNodeId !== undefined ? ` failed=${restoration.failedNodeId}` : ""}${restoration.message !== undefined ? ` message=${restoration.message}` : ""}`,
    );
    await persistManifest(options.workspaceRoot, paths, manifest);
    await persistLog(options.workspaceRoot, paths, log);
  }

  const auditSteps = buildAuditSteps(manifest, blockingStep, outcome);
  for (const step of auditSteps) {
    await emitRollbackFact({
      fact: auditFact(rollbackId, step, paths, manifest),
      recorder,
      existingRollbacks,
      existingKeys,
      lock,
      planId,
    });
  }

  manifest.status = outcome;
  manifest.finishedAt = clock.nowIso();
  await persistManifest(options.workspaceRoot, paths, manifest);
  await persistLog(options.workspaceRoot, paths, log);

  return {
    planId,
    graphAttempt: reconstruction.graphAttempt,
    rollbackId,
    status: outcome,
    ...(options.fromNodeId !== undefined
      ? { fromNodeId: options.fromNodeId }
      : {}),
    applySequenceRange: range,
    manifestRef: paths.manifest,
    logRef: paths.log,
    conflictRef: outcome === "conflict" ? paths.conflict : null,
    steps: auditSteps.map((step) => stepResult(step, paths, manifest)),
    ...(restoration !== undefined ? { restoration } : {}),
    ...(warnings.length > 0 ? { warnings: boundWarnings(warnings) } : {}),
  };
}

interface AlignOptions {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly clock: RecordClock;
  readonly recorder: GraphRecorder;
  readonly existingRollbacks: ReconstructedRollback[];
  readonly existingKeys: Set<string>;
  readonly capture: typeof captureBaseline;
  readonly platform: NodeJS.Platform;
  readonly lock: RunLockGuard | undefined;
  readonly signal: AbortSignal | undefined;
  readonly warnings: string[];
}

async function alignInterruptedRollbacks(
  options: AlignOptions,
): Promise<RollbackResult | undefined> {
  const rollbackRoot = path.join(
    options.workspaceRoot,
    ".mini-agent",
    "delegation",
    options.planId,
    "rollback",
  );
  let entries: Dirent[];
  try {
    entries = await readdir(rollbackRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (directories.length === 0) {
    return undefined;
  }

  let current: WorkspaceBaseline | undefined;
  let alignedResult: RollbackResult | undefined;
  for (const name of directories) {
    let paths: RollbackArtifactPaths;
    try {
      paths = rollbackArtifactPaths(options.planId, name);
    } catch (error) {
      throw new RollbackError(
        "rollback_conflict",
        options.planId,
        `Rollback directory "${name}" is not a valid rollback identity.`,
        {
          reason: "rollback_manifest_corrupt",
          details: { directory: name, error: errorMessage(error) },
        },
      );
    }
    const manifestPath = path.join(
      options.workspaceRoot,
      ...paths.manifest.split("/"),
    );
    let raw: string;
    try {
      raw = await readFile(manifestPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw new RollbackError(
        "rollback_conflict",
        options.planId,
        `Could not read rollback manifest ${paths.manifest}: ${errorMessage(error)}`,
        { reason: "rollback_manifest_unreadable" },
      );
    }
    const manifest = parseRollbackManifest(raw, options.planId);
    if (manifest === undefined || manifest.rollbackId !== name) {
      throw new RollbackError(
        "rollback_conflict",
        options.planId,
        `Rollback manifest ${paths.manifest} is malformed; refusing to guess.`,
        {
          reason: "rollback_manifest_corrupt",
          details: { manifestRef: paths.manifest },
        },
      );
    }
    if (manifest.status !== "in_progress") {
      continue;
    }
    if (current === undefined) {
      try {
        current = await options.capture({
          workspaceRoot: options.workspaceRoot,
          platform: options.platform,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (isAbortError(error) || options.signal?.aborted) {
          throw error;
        }
        throw new RollbackError(
          "rollback_conflict",
          options.planId,
          `Could not inspect the parent workspace during rollback alignment: ${errorMessage(error)}`,
          { reason: "parent_capture_failed" },
        );
      }
    }
    if (current.fingerprint === manifest.finalFingerprint) {
      await assertLockHeld(options.lock, options.planId);
      const steps = manifest.steps.filter((step) => {
        if (step.status === "rolled_back") {
          return true;
        }
        if (
          step.status === "in_progress" &&
          step.preFingerprint === manifest.finalFingerprint
        ) {
          step.status = "rolled_back";
          step.finishedAt = step.finishedAt ?? options.clock.nowIso();
          step.reason = "rolled_back";
          return true;
        }
        return false;
      });
      if (steps.length === 0) {
        throw new RollbackError(
          "rollback_conflict",
          options.planId,
          `Interrupted rollback ${manifest.rollbackId} has no completed steps to audit.`,
          { reason: "rollback_manifest_corrupt" },
        );
      }
      const facts = steps.map((step) =>
        auditFact(manifest.rollbackId, step, paths, manifest),
      );
      for (const fact of facts) {
        await emitRollbackFact({
          fact,
          recorder: options.recorder,
          existingRollbacks: options.existingRollbacks,
          existingKeys: options.existingKeys,
          lock: options.lock,
          planId: options.planId,
        });
      }
      manifest.status = "rolled_back";
      manifest.finishedAt = options.clock.nowIso();
      await persistManifest(options.workspaceRoot, paths, manifest);
      await appendLog(options.workspaceRoot, paths, [
        `aligned completed rollback ${manifest.rollbackId}; audited ${facts.length} step(s)`,
      ]);
      alignedResult = {
        planId: options.planId,
        graphAttempt: options.recorder.graphAttempt,
        rollbackId: manifest.rollbackId,
        status: "rolled_back",
        aligned: true,
        ...(manifest.fromNodeId !== undefined
          ? { fromNodeId: manifest.fromNodeId }
          : {}),
        applySequenceRange: manifest.applySequenceRange,
        manifestRef: paths.manifest,
        logRef: paths.log,
        conflictRef: null,
        steps: steps.map((step) => stepResult(step, paths, manifest)),
      };
      continue;
    }
    if (current.fingerprint === manifest.initialFingerprint) {
      await assertLockHeld(options.lock, options.planId);
      manifest.status = "discarded";
      manifest.finishedAt = options.clock.nowIso();
      manifest.reason = "rollback_interrupted_before_materialization";
      await persistManifest(options.workspaceRoot, paths, manifest);
      await appendLog(options.workspaceRoot, paths, [
        `discarded interrupted rollback ${manifest.rollbackId}; workspace is at its initial fingerprint`,
      ]);
      options.warnings.push(
        `Discarded interrupted rollback ${manifest.rollbackId}; no step had landed.`,
      );
      continue;
    }
    throw new RollbackError(
      "rollback_conflict",
      options.planId,
      `Interrupted rollback ${manifest.rollbackId} does not match the current workspace; refusing to continue.`,
      {
        reason: "rollback_manifest_ambiguous",
        details: {
          manifestRef: paths.manifest,
          rollbackId: manifest.rollbackId,
        },
      },
    );
  }
  return alignedResult;
}

function assertTerminalGraph(reconstruction: ReconstructedGraph): void {
  const status = reconstruction.status;
  if (!TERMINAL_GRAPH_STATUSES.has(status)) {
    throw new RollbackError(
      "graph_not_rollbackable",
      reconstruction.planId,
      `Delegation graph ${reconstruction.planId} is ${status}; only terminal graphs can be rolled back.`,
      { reason: status },
    );
  }
  if (reconstruction.plan === undefined || reconstruction.nodes === undefined) {
    throw new RollbackError(
      "graph_not_rollbackable",
      reconstruction.planId,
      `Delegation graph ${reconstruction.planId} has no reconstructable plan.`,
      { reason: "record_corrupt" },
    );
  }
}

/**
 * Pure rollback target selection: effective applied implementers not already
 * rolled back by the latest audit fact, in ascending applySequence order.
 * `fromNodeId` restricts the result to that node and every later active apply.
 */
export function rollbackTargets(
  reconstruction: ReconstructedGraph,
  fromNodeId?: string,
  existingRollbacks: readonly ReconstructedRollback[] = reconstruction.rollbacks ??
    [],
): RollbackTarget[] {
  const nodes = reconstruction.nodes ?? [];
  const rolledBack = rolledBackApplyIds(existingRollbacks);
  const applied: RollbackTarget[] = [];
  for (const node of nodes) {
    if (
      node.type !== "implementer" ||
      node.status !== "completed" ||
      node.apply?.status !== "applied"
    ) {
      continue;
    }
    const evidence = node.applyEvidence;
    if (
      evidence === undefined ||
      evidence.applyId === undefined ||
      evidence.applySequence === undefined ||
      evidence.preTree === undefined ||
      evidence.postTree === undefined ||
      evidence.preFingerprint === undefined ||
      evidence.postFingerprint === undefined
    ) {
      throw new RollbackError(
        "graph_not_rollbackable",
        reconstruction.planId,
        `Node "${node.id}" is applied without complete rollback evidence.`,
        {
          reason: "apply_evidence_incomplete",
          details: { nodeId: node.id },
        },
      );
    }
    if (rolledBack.has(evidence.applyId)) {
      continue;
    }
    applied.push({
      nodeId: node.id,
      applyId: evidence.applyId,
      applySequence: evidence.applySequence,
      attempt: node.attempt ?? 1,
      preTree: evidence.preTree,
      postTree: evidence.postTree,
      preFingerprint: evidence.preFingerprint,
      postFingerprint: evidence.postFingerprint,
      ...(evidence.filesChanged !== undefined
        ? { filesChanged: evidence.filesChanged }
        : {}),
    });
  }
  applied.sort((left, right) => left.applySequence - right.applySequence);
  if (fromNodeId !== undefined) {
    const from = applied.find((target) => target.nodeId === fromNodeId);
    if (from === undefined) {
      throw new RollbackError(
        "nothing_to_rollback",
        reconstruction.planId,
        `Node "${fromNodeId}" is not an effective applied node available to roll back.`,
        { reason: "from_not_applied", details: { fromNodeId } },
      );
    }
    return applied.filter(
      (target) => target.applySequence >= from.applySequence,
    );
  }
  return applied;
}

function rolledBackApplyIds(
  rollbacks: readonly ReconstructedRollback[],
): Set<string> {
  const latest = new Map<string, ReconstructedRollback>();
  for (const rollback of rollbacks) {
    latest.set(rollback.applyId, rollback);
  }
  const rolledBack = new Set<string>();
  for (const [applyId, rollback] of latest) {
    if (rollback.status === "rolled_back") {
      rolledBack.add(applyId);
    }
  }
  return rolledBack;
}

function patchConflict(error: unknown, cause: string): TreeTransitionResult {
  if (error instanceof PatchError) {
    return {
      ok: false,
      cause: error.reason,
      message: error.message,
      details: { ...error.details, stage: cause },
    };
  }
  return {
    ok: false,
    cause: "io_error",
    message: errorMessage(error),
    details: { stage: cause },
  };
}

interface ReverseStepInput {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly step: RollbackManifestStep;
  readonly reversePatchRef: string;
  readonly writeLog: (line: string) => void;
  readonly capture: typeof captureBaseline;
  readonly materialize: (
    options: MaterializeTreeChangeOptions,
  ) => Promise<MaterializeTreeChangeResult>;
  readonly platform: NodeJS.Platform;
  readonly lock: RunLockGuard | undefined;
  readonly signal: AbortSignal | undefined;
  readonly maxPatchBytes: number;
  readonly maxPatchFiles: number;
  readonly persistManifest: () => Promise<void>;
  readonly persistLog: () => Promise<void>;
}

type TreeTransitionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly cause: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly conflictPaths?: readonly string[];
    };

type SourceCaptureResult =
  | { readonly ok: true; readonly current: WorkspaceBaseline }
  | Extract<TreeTransitionResult, { readonly ok: false }>;

async function captureSourceBaseline(input: {
  readonly workspaceRoot: string;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal | undefined;
  readonly capture: typeof captureBaseline;
  readonly source: { readonly tree: string; readonly fingerprint: string };
}): Promise<SourceCaptureResult> {
  let current: WorkspaceBaseline;
  try {
    current = await input.capture({
      workspaceRoot: input.workspaceRoot,
      platform: input.platform,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw error;
    }
    return {
      ok: false,
      cause: "io_error",
      message: `Could not inspect the parent workspace: ${errorMessage(error)}`,
      details: { cause: "parent_capture_failed" },
    };
  }
  if (
    current.fingerprint !== input.source.fingerprint ||
    current.tree !== input.source.tree
  ) {
    return {
      ok: false,
      cause: "baseline_drift",
      message:
        "The parent workspace changed since this apply landed; refusing to roll it back.",
      details: {
        cause: "baseline_drift",
        expectedTree: input.source.tree,
        expectedFingerprint: input.source.fingerprint,
        actualTree: current.tree,
        actualFingerprint: current.fingerprint,
      },
    };
  }
  return { ok: true, current };
}

async function reverseStep(
  input: ReverseStepInput,
): Promise<TreeTransitionResult> {
  const { step } = input;
  const reversePatchRef = input.reversePatchRef;
  const source = {
    tree: step.postTree,
    fingerprint: step.postFingerprint,
  };
  const captured = await captureSourceBaseline({
    workspaceRoot: input.workspaceRoot,
    platform: input.platform,
    signal: input.signal,
    capture: input.capture,
    source,
  });
  if (!captured.ok) {
    return captured;
  }

  let patch: ChangePatch;
  try {
    patch = await generateTreePatch({
      workspaceRoot: input.workspaceRoot,
      fromTree: step.postTree,
      toTree: step.preTree,
      platform: input.platform,
      ...(input.signal ? { signal: input.signal } : {}),
      maxBytes: input.maxPatchBytes,
      maxFiles: input.maxPatchFiles,
    });
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw error;
    }
    return patchConflict(error, "reverse_patch_failed");
  }
  if (patch.empty) {
    return {
      ok: false,
      cause: "patch_rejected",
      message: "The generated reverse patch is empty.",
      details: { cause: "empty_reverse_patch" },
    };
  }
  try {
    await writePrivateArtifactFile(
      input.workspaceRoot,
      reversePatchRef,
      patch.patch,
    );
  } catch (error) {
    return {
      ok: false,
      cause: "io_error",
      message: `Could not write reverse.patch: ${errorMessage(error)}`,
      details: { cause: "artifact_write_failed" },
    };
  }
  step.reversePatchRef = reversePatchRef;
  step.reversePatchHash = patch.patchHash;
  step.filesChanged = patch.summary.filesChanged;
  input.writeLog(
    `reverse patch hash=${patch.patchHash} files=${patch.summary.filesChanged} bytes=${patch.patchBytes} compressed=${patch.compressedBytes}`,
  );
  await input.persistManifest();
  await input.persistLog();

  return applyTreeTransition({
    workspaceRoot: input.workspaceRoot,
    planId: input.planId,
    platform: input.platform,
    lock: input.lock,
    signal: input.signal,
    capture: input.capture,
    materialize: input.materialize,
    writeLog: input.writeLog,
    patch,
    patchPath: path.join(input.workspaceRoot, ...reversePatchRef.split("/")),
    current: captured.current,
    source,
    target: { tree: step.preTree, fingerprint: step.preFingerprint },
    label: "reverse",
    materializeFailureMessage: (error) =>
      `Materializing the reverse patch failed: ${boundMessage(errorMessage(error))}`,
    verifyFailureMessage:
      "The parent workspace did not match the expected pre-image after rollback materialization.",
  });
}

interface TreeTransitionInput {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly platform: NodeJS.Platform;
  readonly lock: RunLockGuard | undefined;
  readonly signal: AbortSignal | undefined;
  readonly capture: typeof captureBaseline;
  readonly materialize: (
    options: MaterializeTreeChangeOptions,
  ) => Promise<MaterializeTreeChangeResult>;
  readonly writeLog: (line: string) => void;
  readonly patch: ChangePatch;
  readonly patchPath: string;
  /** Pre-captured source baseline when the caller already verified it. */
  readonly current?: WorkspaceBaseline;
  readonly source: { readonly tree: string; readonly fingerprint: string };
  readonly target: { readonly tree: string; readonly fingerprint: string };
  readonly label: string;
  readonly materializeFailureMessage: (error: unknown) => string;
  readonly verifyFailureMessage: string;
}

/**
 * Shared stage-then-land tree transition used by reverse rollback steps and
 * forward conflict restoration: verify the parent matches the source tree,
 * merge in a private index, materialize only differing paths, and verify the
 * target tree and fingerprint.
 */
async function applyTreeTransition(
  input: TreeTransitionInput,
): Promise<TreeTransitionResult> {
  let current: WorkspaceBaseline;
  if (input.current !== undefined) {
    current = input.current;
  } else {
    const captured = await captureSourceBaseline({
      workspaceRoot: input.workspaceRoot,
      platform: input.platform,
      signal: input.signal,
      capture: input.capture,
      source: input.source,
    });
    if (!captured.ok) {
      return captured;
    }
    current = captured.current;
  }

  await assertLockHeld(input.lock, input.planId);
  input.writeLog(`${input.label}: git apply --check / --cached --3way`);
  const merged = await mergeChangePatchInTempIndex({
    workspaceRoot: input.workspaceRoot,
    current,
    patchPath: input.patchPath,
    patch: input.patch,
    ...(input.signal ? { signal: input.signal } : {}),
    writeLog: input.writeLog,
  });
  if (merged.kind === "failed") {
    return {
      ok: false,
      cause: merged.reason,
      message: merged.message,
      ...(merged.details !== undefined ? { details: merged.details } : {}),
    };
  }
  if (merged.kind === "conflict") {
    return {
      ok: false,
      cause: merged.reason,
      message: merged.message,
      details: merged.details,
      conflictPaths: merged.conflictPaths,
    };
  }
  if (merged.mergedTree !== input.target.tree) {
    return {
      ok: false,
      cause: "patch_rejected",
      message: `${input.label} merge did not produce the expected tree.`,
      details: {
        cause: "tree_mismatch",
        expectedTree: input.target.tree,
        actualTree: merged.mergedTree,
      },
    };
  }

  await assertLockHeld(input.lock, input.planId);
  try {
    await input.materialize({
      workspaceRoot: input.workspaceRoot,
      fromTree: current.tree,
      toTree: input.target.tree,
      platform: input.platform,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.writeLog(`${input.label}: materialized tree=${input.target.tree}`);
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw error;
    }
    input.writeLog(
      `${input.label}: materialization failed: ${errorMessage(error)}`,
    );
    let restoreError: string | undefined;
    try {
      await input.materialize({
        workspaceRoot: input.workspaceRoot,
        fromTree: input.target.tree,
        toTree: current.tree,
        platform: input.platform,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      input.writeLog(
        `${input.label}: restored tree=${current.tree} after materialization failure`,
      );
    } catch (restoreCaught) {
      if (isAbortError(restoreCaught) || input.signal?.aborted) {
        throw restoreCaught;
      }
      restoreError = boundMessage(errorMessage(restoreCaught));
      input.writeLog(`${input.label}: restore failed: ${restoreError}`);
    }
    return {
      ok: false,
      cause: "materialize_failed",
      message: input.materializeFailureMessage(error),
      details: {
        cause: "materialize_failed",
        ...(restoreError !== undefined ? { restoreError } : {}),
      },
    };
  }

  let actual: WorkspaceBaseline;
  try {
    actual = await input.capture({
      workspaceRoot: input.workspaceRoot,
      platform: input.platform,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw error;
    }
    return {
      ok: false,
      cause: "apply_race",
      message: `Could not verify the ${input.label} workspace: ${errorMessage(error)}`,
      details: {
        cause: "post_check_capture_failed",
        error: boundMessage(errorMessage(error)),
      },
    };
  }
  if (
    actual.fingerprint !== input.target.fingerprint ||
    actual.tree !== input.target.tree
  ) {
    let restoreError: string | undefined;
    if (actual.tree === input.target.tree) {
      await assertLockHeld(input.lock, input.planId);
      try {
        await input.materialize({
          workspaceRoot: input.workspaceRoot,
          fromTree: input.target.tree,
          toTree: current.tree,
          platform: input.platform,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        input.writeLog(
          `${input.label}: restored source tree=${current.tree} after post-check mismatch`,
        );
      } catch (restoreCaught) {
        if (isAbortError(restoreCaught) || input.signal?.aborted) {
          throw restoreCaught;
        }
        restoreError = boundMessage(errorMessage(restoreCaught));
        input.writeLog(
          `${input.label}: post-check restore failed: ${restoreError}`,
        );
      }
    }
    return {
      ok: false,
      cause: "apply_race",
      message: input.verifyFailureMessage,
      details: {
        cause: "post_fingerprint_mismatch",
        expectedTree: input.target.tree,
        expectedFingerprint: input.target.fingerprint,
        actualTree: actual.tree,
        actualFingerprint: actual.fingerprint,
        ...(restoreError !== undefined ? { restoreError } : {}),
      },
    };
  }
  input.writeLog(
    `${input.label}: verified tree=${input.target.tree} fingerprint=${input.target.fingerprint}`,
  );
  return { ok: true };
}

interface RestoreInput {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly rollbackId: string;
  readonly reversedSteps: readonly RollbackManifestStep[];
  readonly writeLog: (line: string) => void;
  readonly capture: typeof captureBaseline;
  readonly materialize: (
    options: MaterializeTreeChangeOptions,
  ) => Promise<MaterializeTreeChangeResult>;
  readonly platform: NodeJS.Platform;
  readonly lock: RunLockGuard | undefined;
  readonly signal: AbortSignal | undefined;
  readonly maxPatchBytes: number;
  readonly maxPatchFiles: number;
  readonly persistManifest: () => Promise<void>;
  readonly persistLog: () => Promise<void>;
}

async function restoreReversedSteps(
  input: RestoreInput,
): Promise<RollbackRestorationResult> {
  const ascending = [...input.reversedSteps].sort(
    (left, right) => left.applySequence - right.applySequence,
  );
  const restoredNodeIds: string[] = [];
  for (const step of ascending) {
    await assertLockHeld(input.lock, input.planId);
    const failed = (message: string): RollbackRestorationResult => {
      input.writeLog(`restore ${step.nodeId} failed: ${message}`);
      return {
        status: "failed",
        restoredNodeIds: [...restoredNodeIds],
        failedNodeId: step.nodeId,
        message,
      };
    };

    let forward: ChangePatch;
    try {
      forward = await generateTreePatch({
        workspaceRoot: input.workspaceRoot,
        fromTree: step.preTree,
        toTree: step.postTree,
        platform: input.platform,
        ...(input.signal ? { signal: input.signal } : {}),
        maxBytes: input.maxPatchBytes,
        maxFiles: input.maxPatchFiles,
      });
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        throw error;
      }
      return failed(
        `Could not generate the forward restoration patch for "${step.nodeId}": ${errorMessage(error)}`,
      );
    }
    if (forward.empty) {
      return failed(`Forward restoration patch for "${step.nodeId}" is empty.`);
    }

    const forwardRef = `.mini-agent/tmp/rollback-${input.rollbackId}-${step.applySequence}-${randomUUID()}.patch`;
    const forwardAbs = path.join(input.workspaceRoot, ...forwardRef.split("/"));
    try {
      await writePrivateArtifactFile(
        input.workspaceRoot,
        forwardRef,
        forward.patch,
      );
    } catch (error) {
      return failed(
        `Could not write the forward restoration patch for "${step.nodeId}": ${errorMessage(error)}`,
      );
    }
    try {
      input.writeLog(
        `restore applySequence=${step.applySequence} node=${step.nodeId} forward patch=${forward.patchHash}`,
      );
      const result = await applyTreeTransition({
        workspaceRoot: input.workspaceRoot,
        planId: input.planId,
        platform: input.platform,
        lock: input.lock,
        signal: input.signal,
        capture: input.capture,
        materialize: input.materialize,
        writeLog: input.writeLog,
        patch: forward,
        patchPath: forwardAbs,
        source: { tree: step.preTree, fingerprint: step.preFingerprint },
        target: { tree: step.postTree, fingerprint: step.postFingerprint },
        label: `restore ${step.nodeId}`,
        materializeFailureMessage: (error) =>
          `Forward restoration materialization failed for node "${step.nodeId}": ${boundMessage(errorMessage(error))}`,
        verifyFailureMessage: `Forward restoration of node "${step.nodeId}" did not match its post fingerprint.`,
      });
      if (!result.ok) {
        const message =
          result.cause === "baseline_drift"
            ? `Forward restoration of node "${step.nodeId}" did not start at its reversed state.`
            : result.message;
        return failed(message);
      }
      step.status = "restored";
      restoredNodeIds.push(step.nodeId);
      await input.persistManifest();
      await input.persistLog();
    } finally {
      await rm(forwardAbs, { force: true }).catch(() => undefined);
    }
  }
  return { status: "restored", restoredNodeIds };
}

function buildAuditSteps(
  manifest: RollbackManifest,
  blockingStep: RollbackManifestStep | undefined,
  outcome: RollbackStepStatus,
): RollbackManifestStep[] {
  if (outcome === "rolled_back") {
    return manifest.steps.filter((step) => step.status === "rolled_back");
  }
  const stillReversed = manifest.steps.filter(
    (step) => step.status === "rolled_back",
  );
  return blockingStep === undefined
    ? stillReversed
    : [...stillReversed, blockingStep];
}

function auditStatus(step: RollbackManifestStep): {
  readonly status: RollbackStepStatus;
  readonly reason: string;
} {
  return step.status === "conflict"
    ? { status: "conflict", reason: "rollback_conflict" }
    : { status: "rolled_back", reason: "rolled_back" };
}

function auditTiming(
  step: RollbackManifestStep,
  manifest: RollbackManifest,
): { readonly startedAt: string; readonly finishedAt: string } {
  return {
    startedAt: step.startedAt ?? manifest.startedAt,
    finishedAt: step.finishedAt ?? manifest.finishedAt ?? manifest.startedAt,
  };
}

function auditFact(
  rollbackId: string,
  step: RollbackManifestStep,
  paths: RollbackArtifactPaths,
  manifest: RollbackManifest,
): ReconstructedRollback {
  const { status, reason } = auditStatus(step);
  return {
    nodeId: step.nodeId,
    applyId: step.applyId,
    rollbackId,
    status,
    applySequenceRange: manifest.applySequenceRange,
    ...auditTiming(step, manifest),
    reason,
    ...(status === "conflict" ? { conflictRef: paths.conflict } : {}),
    preTree: step.preTree,
    postTree: step.postTree,
    preFingerprint: step.preFingerprint,
    postFingerprint: step.postFingerprint,
  };
}

function stepResult(
  step: RollbackManifestStep,
  paths: RollbackArtifactPaths,
  manifest: RollbackManifest,
): RollbackStepResult {
  const { status, reason } = auditStatus(step);
  return {
    nodeId: step.nodeId,
    applyId: step.applyId,
    applySequence: step.applySequence,
    status,
    reason,
    ...auditTiming(step, manifest),
    preTree: step.preTree,
    postTree: step.postTree,
    preFingerprint: step.preFingerprint,
    postFingerprint: step.postFingerprint,
    ...(status === "conflict" ? { conflictRef: paths.conflict } : {}),
    ...(step.cause !== undefined ? { cause: step.cause } : {}),
  };
}

function rollbackRecordKey(
  record: Pick<
    ReconstructedRollback,
    "rollbackId" | "nodeId" | "applyId" | "status"
  >,
): string {
  return `${record.rollbackId}\0${record.nodeId}\0${record.applyId}\0${record.status}`;
}

async function assertRollbackEvidenceRefs(input: {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly targets: readonly RollbackTarget[];
  readonly signal?: AbortSignal;
}): Promise<void> {
  for (const target of input.targets) {
    for (const kind of ["pre", "post"] as const) {
      const ref = applyTreeRefName(input.planId, target.applySequence, kind);
      const expectedTree = kind === "pre" ? target.preTree : target.postTree;
      let actualTree: string;
      try {
        actualTree = (
          await runGit(["rev-parse", "--verify", "--quiet", ref], {
            cwd: input.workspaceRoot,
            env: { GIT_OPTIONAL_LOCKS: "0" },
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          })
        ).trim();
      } catch (error) {
        if (isAbortError(error) || input.signal?.aborted) {
          throw error;
        }
        throw new RollbackError(
          "graph_not_rollbackable",
          input.planId,
          `Rollback evidence ref ${ref} is missing for node "${target.nodeId}"; Graph GC purge removed it or it was never retained.`,
          {
            reason: "rollback_evidence_missing",
            details: {
              nodeId: target.nodeId,
              applySequence: target.applySequence,
              kind,
              ref,
              ...(error instanceof GitCommandError
                ? {
                    ...(error.exitCode !== undefined
                      ? { exitCode: error.exitCode }
                      : {}),
                    stderr: error.stderr.trim().slice(0, 200),
                  }
                : {}),
            },
            cause: error,
          },
        );
      }
      if (actualTree !== expectedTree) {
        throw new RollbackError(
          "graph_not_rollbackable",
          input.planId,
          `Rollback evidence ref ${ref} does not match the recorded ${kind} tree for node "${target.nodeId}".`,
          {
            reason: "rollback_evidence_mismatch",
            details: {
              nodeId: target.nodeId,
              applySequence: target.applySequence,
              kind,
              ref,
              expectedTree,
              actualTree,
            },
          },
        );
      }
    }
  }
}

async function assertLockHeld(
  lock: RunLockGuard | undefined,
  planId: string,
): Promise<void> {
  if (lock === undefined) {
    return;
  }
  let held = false;
  try {
    held = await lock.verify();
  } catch {
    held = false;
  }
  if (!held) {
    throw new RollbackError(
      "run_lock_lost",
      planId,
      "The workspace Run lock was lost during rollback.",
    );
  }
}

async function persistManifest(
  workspaceRoot: string,
  paths: RollbackArtifactPaths,
  manifest: RollbackManifest,
): Promise<void> {
  await writePrivateArtifactFile(
    workspaceRoot,
    paths.manifest,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

async function persistLog(
  workspaceRoot: string,
  paths: RollbackArtifactPaths,
  lines: readonly string[],
): Promise<void> {
  await writePrivateArtifactFile(
    workspaceRoot,
    paths.log,
    `${lines.join("\n")}\n`,
  );
}

async function appendLog(
  workspaceRoot: string,
  paths: RollbackArtifactPaths,
  lines: readonly string[],
): Promise<void> {
  let existing = "";
  try {
    existing = await readFile(
      path.join(workspaceRoot, ...paths.log.split("/")),
      "utf8",
    );
  } catch {
    existing = "";
  }
  const prefix =
    existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  const combined = `${prefix}${lines.join("\n")}\n`;
  await writePrivateArtifactFile(workspaceRoot, paths.log, combined);
}

async function writeConflictArtifact(input: {
  readonly workspaceRoot: string;
  readonly paths: RollbackArtifactPaths;
  readonly conflict: RollbackConflictArtifact;
}): Promise<void> {
  await writePrivateArtifactFile(
    input.workspaceRoot,
    input.paths.conflict,
    `${JSON.stringify(input.conflict, null, 2)}\n`,
  );
}

function parseRollbackManifest(
  raw: string,
  planId: string,
): RollbackManifest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    value.version !== ROLLBACK_MANIFEST_VERSION ||
    value.policy !== ROLLBACK_POLICY ||
    typeof value.rollbackId !== "string" ||
    !ROLLBACK_ID_PATTERN.test(value.rollbackId) ||
    value.planId !== planId ||
    (value.status !== "in_progress" &&
      value.status !== "rolled_back" &&
      value.status !== "conflict" &&
      value.status !== "discarded") ||
    typeof value.startedAt !== "string" ||
    value.startedAt === "" ||
    !isBaselineFingerprint(value.initialFingerprint) ||
    !isBaselineFingerprint(value.finalFingerprint) ||
    !isSequenceRange(value.applySequenceRange) ||
    !Array.isArray(value.steps) ||
    value.steps.length === 0
  ) {
    return undefined;
  }
  const steps: RollbackManifestStep[] = [];
  for (const entry of value.steps) {
    if (!isRecord(entry)) {
      return undefined;
    }
    if (
      typeof entry.nodeId !== "string" ||
      entry.nodeId === "" ||
      typeof entry.applyId !== "string" ||
      entry.applyId === "" ||
      !isPositiveInteger(entry.applySequence) ||
      !isPositiveInteger(entry.attempt) ||
      (entry.status !== "pending" &&
        entry.status !== "in_progress" &&
        entry.status !== "rolled_back" &&
        entry.status !== "conflict" &&
        entry.status !== "restored") ||
      !isGitObjectId(entry.preTree) ||
      !isGitObjectId(entry.postTree) ||
      !isBaselineFingerprint(entry.preFingerprint) ||
      !isBaselineFingerprint(entry.postFingerprint)
    ) {
      return undefined;
    }
    steps.push({
      nodeId: entry.nodeId,
      applyId: entry.applyId,
      applySequence: entry.applySequence,
      attempt: entry.attempt,
      status: entry.status,
      preTree: entry.preTree,
      postTree: entry.postTree,
      preFingerprint: entry.preFingerprint,
      postFingerprint: entry.postFingerprint,
      ...(typeof entry.filesChanged === "number" &&
      Number.isInteger(entry.filesChanged) &&
      entry.filesChanged >= 0
        ? { filesChanged: entry.filesChanged }
        : {}),
      ...(typeof entry.reversePatchRef === "string"
        ? { reversePatchRef: entry.reversePatchRef }
        : {}),
      ...(typeof entry.reversePatchHash === "string"
        ? { reversePatchHash: entry.reversePatchHash }
        : {}),
      ...(typeof entry.startedAt === "string"
        ? { startedAt: entry.startedAt }
        : {}),
      ...(typeof entry.finishedAt === "string"
        ? { finishedAt: entry.finishedAt }
        : {}),
      ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
      ...(typeof entry.cause === "string" ? { cause: entry.cause } : {}),
      ...(entry.conflictRef === null || typeof entry.conflictRef === "string"
        ? { conflictRef: entry.conflictRef }
        : {}),
    });
  }
  return {
    version: ROLLBACK_MANIFEST_VERSION,
    policy: ROLLBACK_POLICY,
    rollbackId: value.rollbackId,
    planId,
    status: value.status,
    startedAt: value.startedAt,
    ...(typeof value.finishedAt === "string"
      ? { finishedAt: value.finishedAt }
      : {}),
    ...(typeof value.fromNodeId === "string"
      ? { fromNodeId: value.fromNodeId }
      : {}),
    applySequenceRange: [
      value.applySequenceRange[0],
      value.applySequenceRange[1],
    ],
    initialFingerprint: value.initialFingerprint,
    finalFingerprint: value.finalFingerprint,
    steps,
    ...(value.conflictRef === null || typeof value.conflictRef === "string"
      ? { conflictRef: value.conflictRef }
      : {}),
    ...(isRecord(value.restoration) &&
    (value.restoration.status === "restored" ||
      value.restoration.status === "failed")
      ? {
          restoration: {
            status: value.restoration.status,
            restoredNodeIds: Array.isArray(value.restoration.restoredNodeIds)
              ? value.restoration.restoredNodeIds.filter(
                  (nodeId): nodeId is string => typeof nodeId === "string",
                )
              : [],
            ...(typeof value.restoration.failedNodeId === "string"
              ? { failedNodeId: value.restoration.failedNodeId }
              : {}),
            ...(typeof value.restoration.message === "string"
              ? { message: value.restoration.message }
              : {}),
          },
        }
      : {}),
    ...(Array.isArray(value.warnings)
      ? {
          warnings: value.warnings.filter(
            (warning): warning is string => typeof warning === "string",
          ),
        }
      : {}),
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  };
}

function isSequenceRange(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isPositiveInteger(value[0]) &&
    isPositiveInteger(value[1]) &&
    value[0] <= value[1]
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function emitRollbackFact(input: {
  readonly fact: ReconstructedRollback;
  readonly recorder: GraphRecorder;
  readonly existingRollbacks: ReconstructedRollback[];
  readonly existingKeys: Set<string>;
  readonly lock: RunLockGuard | undefined;
  readonly planId: string;
}): Promise<void> {
  const key = rollbackRecordKey(input.fact);
  if (input.existingKeys.has(key)) {
    return;
  }
  await assertLockHeld(input.lock, input.planId);
  const { fact } = input;
  await input.recorder.record({
    type: "apply_rollback_finished",
    nodeId: fact.nodeId,
    applyId: fact.applyId,
    rollbackId: fact.rollbackId,
    status: fact.status,
    applySequenceRange: [
      fact.applySequenceRange[0],
      fact.applySequenceRange[1],
    ],
    startedAt: fact.startedAt,
    finishedAt: fact.finishedAt,
    reason: fact.reason,
    ...(fact.conflictRef !== undefined
      ? { conflictRef: fact.conflictRef }
      : {}),
    ...(fact.preTree !== undefined ? { preTree: fact.preTree } : {}),
    ...(fact.postTree !== undefined ? { postTree: fact.postTree } : {}),
    ...(fact.preFingerprint !== undefined
      ? { preFingerprint: fact.preFingerprint }
      : {}),
    ...(fact.postFingerprint !== undefined
      ? { postFingerprint: fact.postFingerprint }
      : {}),
  });
  input.existingKeys.add(key);
  input.existingRollbacks.push(fact);
}
