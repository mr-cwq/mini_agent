import type { RunCheckpoint } from "../execution-context.js";
import type { RunLockGuard } from "../run-lock.js";
import {
  type ApplyRetrySource,
  loadStoredApplyPatch,
  replayStoredApplyPatch,
} from "./apply.js";
import { boundMessage, boundWarnings } from "./apply-artifacts.js";
import { createApplyId } from "./apply-paths.js";
import { captureBaseline } from "./baseline.js";
import type { NodeError } from "./graph-result.js";
import { errorMessage, isAbortError } from "./isolation-fs.js";
import type { NodeExecutionInput, NodeIsolation } from "./node-executor.js";
import type {
  ReconstructedApplyEvidence,
  ReconstructedNode,
  ReconstructedPlan,
} from "./reconstruct.js";
import type { ApplyRecoveredBody } from "./records.js";

/** One `apply_recovered` record the resumed engine must append. */
export interface ApplyRecoveryOutcome {
  readonly record: ApplyRecoveredBody;
  readonly warnings?: readonly string[];
}

export interface ResolveApplyRecoveryOptions {
  readonly planId: string;
  readonly plan: ReconstructedPlan;
  readonly nodes: readonly ReconstructedNode[];
  readonly workspaceRoot: string;
  readonly checkpoint?: RunCheckpoint;
  readonly isolation?: NodeIsolation;
  readonly lock?: RunLockGuard;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
}

export interface ResolveApplyRecoveryResult {
  readonly nodes: readonly ReconstructedNode[];
  readonly outcomes: readonly ApplyRecoveryOutcome[];
  /** New retry source per node whose interrupted apply must retry. */
  readonly retrySources: ReadonlyMap<string, ApplyRetrySource>;
  readonly warnings: readonly string[];
}

type StoredForReplay = Extract<
  Awaited<ReturnType<typeof loadStoredApplyPatch>>,
  { ok: true }
>["value"];

/**
 * Resolves every in-flight or pending-retry apply of an interrupted graph
 * against the real parent workspace. Branch decisions follow CR-03: a
 * post-fingerprint match is already applied, a pre-fingerprint match retries
 * with validated stored evidence, and an ambiguous parent is restored from the
 * recorded safety checkpoint and replayed in apply order only when all evidence
 * is intact; otherwise it becomes an `apply_interrupted` conflict.
 */
export async function resolveApplyRecoveries(
  options: ResolveApplyRecoveryOptions,
): Promise<ResolveApplyRecoveryResult> {
  const updated = new Map<string, ReconstructedNode>();
  const outcomes: ApplyRecoveryOutcome[] = [];
  const retrySources = new Map<string, ApplyRetrySource>();
  const warnings: string[] = [];

  const unresolved = options.nodes
    .filter((node) => isUnresolvedStartedApply(node))
    .sort(
      (left, right) =>
        (left.applyEvidence?.applySequence ?? Number.MAX_SAFE_INTEGER) -
          (right.applyEvidence?.applySequence ?? Number.MAX_SAFE_INTEGER) ||
        (left.finishedSeq ?? 0) - (right.finishedSeq ?? 0),
    );

  for (const node of unresolved) {
    const evidence = node.applyEvidence;
    if (evidence === undefined) {
      continue;
    }
    const result = await resolveOne({
      planId: options.planId,
      plan: options.plan,
      nodes: options.nodes,
      node,
      evidence,
      workspaceRoot: options.workspaceRoot,
      checkpoint: options.checkpoint,
      isolation: options.isolation,
      lock: options.lock,
      signal: options.signal,
      platform: options.platform,
      maxPatchBytes: options.maxPatchBytes,
      maxPatchFiles: options.maxPatchFiles,
    });
    updated.set(node.id, result.node);
    if (result.outcome !== undefined) {
      outcomes.push(result.outcome);
      warnings.push(...(result.outcome.warnings ?? []));
    }
    if (result.retrySource !== undefined) {
      retrySources.set(node.id, result.retrySource);
    }
  }

  return {
    nodes: options.nodes.map((node) => updated.get(node.id) ?? node),
    outcomes,
    retrySources,
    warnings,
  };
}

/**
 * Offline cancel resolution: an unresolved in-flight apply cannot be verified
 * without touching the workspace, so cancel marks it as an
 * `apply_interrupted` conflict. Pending applies with no start are settled by
 * the engine's cancellation sweep.
 */
export function resolveCancelledApplyRecoveries(
  nodes: readonly ReconstructedNode[],
): {
  readonly nodes: readonly ReconstructedNode[];
  readonly outcomes: readonly ApplyRecoveryOutcome[];
} {
  const updated = new Map<string, ReconstructedNode>();
  const outcomes: ApplyRecoveryOutcome[] = [];
  for (const node of nodes) {
    if (!isUnresolvedStartedApply(node)) {
      continue;
    }
    const evidence = node.applyEvidence;
    if (evidence === undefined) {
      continue;
    }
    const outcome = conflictOutcome({
      node,
      evidence,
      cause: "graph_cancelled",
      message:
        "The interrupted apply could not be recovered because the graph was cancelled.",
    });
    outcomes.push(outcome);
    updated.set(node.id, applyConflictNode(node, outcome));
  }
  return {
    nodes: nodes.map((node) => updated.get(node.id) ?? node),
    outcomes,
  };
}

function isUnresolvedStartedApply(node: ReconstructedNode): boolean {
  if (node.type !== "implementer" || node.status !== "completed") {
    return false;
  }
  const state = node.applyEvidence?.state;
  return (
    state === "running" || state === "prepared" || state === "pending_retry"
  );
}

interface ResolveOneInput {
  readonly planId: string;
  readonly plan: ReconstructedPlan;
  readonly nodes: readonly ReconstructedNode[];
  readonly node: ReconstructedNode;
  readonly evidence: ReconstructedApplyEvidence;
  readonly workspaceRoot: string;
  readonly checkpoint?: RunCheckpoint;
  readonly isolation?: NodeIsolation;
  readonly lock?: RunLockGuard;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
}

interface ResolveOneResult {
  readonly node: ReconstructedNode;
  readonly outcome?: ApplyRecoveryOutcome;
  readonly retrySource?: ApplyRetrySource;
}

async function resolveOne(input: ResolveOneInput): Promise<ResolveOneResult> {
  const { node, evidence } = input;
  const applyId = evidence.applyId;
  const applyAttempt = evidence.applyAttempt;
  const attempt = node.attempt ?? 1;
  const pendingRetry = evidence.state === "pending_retry";
  const conflictForAttempt = (cause: string, message: string) =>
    pendingRetry
      ? retryConflictOutcome(node, evidence, cause, message)
      : conflictOutcome({
          node,
          evidence,
          cause,
          message,
        });
  if (applyId === undefined) {
    const outcome = conflictForAttempt(
      "evidence_incomplete",
      "Interrupted apply evidence is missing its apply id.",
    );
    return { node: applyConflictNode(node, outcome), outcome };
  }

  let currentFingerprint: string;
  try {
    const current = await captureBaseline({
      workspaceRoot: input.workspaceRoot,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    currentFingerprint = current.fingerprint;
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw error;
    }
    const outcome = conflictForAttempt(
      "parent_capture_failed",
      `The parent workspace could not be inspected: ${errorMessage(error)}`,
    );
    return { node: applyConflictNode(node, outcome), outcome };
  }

  if (
    !pendingRetry &&
    evidence.postFingerprint !== undefined &&
    currentFingerprint === evidence.postFingerprint
  ) {
    const outcome = await appliedOutcome(
      input,
      node,
      evidence,
      "post_fingerprint",
    );
    return { node: appliedRecoveryNode(node, outcome), outcome };
  }

  if (
    evidence.preFingerprint !== undefined &&
    currentFingerprint === evidence.preFingerprint
  ) {
    const loaded = await loadStoredApplyPatch({
      workspaceRoot: input.workspaceRoot,
      identity: {
        planId: input.planId,
        nodeId: node.id,
        attempt,
        applyAttempt,
      },
      expected: retrySourceFromEvidence(evidence),
      ...(input.maxPatchBytes !== undefined
        ? { maxPatchBytes: input.maxPatchBytes }
        : {}),
      ...(input.maxPatchFiles !== undefined
        ? { maxPatchFiles: input.maxPatchFiles }
        : {}),
    });
    if (!loaded.ok) {
      const outcome = conflictForAttempt(
        loaded.cause,
        `Stored patch evidence could not be validated: ${loaded.message}`,
      );
      return { node: applyConflictNode(node, outcome), outcome };
    }
    const retrySource = retrySourceFromLoaded(loaded.value);
    if (pendingRetry) {
      return { node, retrySource };
    }
    const outcome = pendingOutcome({
      node,
      evidence,
      reason: "pre_fingerprint",
    });
    return {
      node: pendingRecoveryNode(node, outcome),
      outcome,
      retrySource,
    };
  }

  // Ambiguous parent: only the recorded complete safety checkpoint with intact
  // applied patch evidence permits restore + replay.
  const ambiguous = await recoverAmbiguous({
    input,
    node,
    evidence,
    attempt,
    applyId,
    applyAttempt,
  });
  if (ambiguous.kind === "conflict") {
    const outcome = pendingRetry
      ? retryConflictOutcome(
          node,
          evidence,
          typeof ambiguous.outcome.record.error?.details?.cause === "string"
            ? ambiguous.outcome.record.error.details.cause
            : "apply_interrupted",
          ambiguous.outcome.record.error?.message ??
            "The interrupted apply could not be recovered safely.",
        )
      : ambiguous.outcome;
    return {
      node: applyConflictNode(node, outcome),
      outcome,
    };
  }
  if (pendingRetry) {
    return { node, retrySource: ambiguous.retrySource };
  }
  const outcome = pendingOutcome({
    node,
    evidence,
    reason: "checkpoint_restored",
  });
  return {
    node: pendingRecoveryNode(node, outcome),
    outcome,
    retrySource: ambiguous.retrySource,
  };
}

function retryConflictOutcome(
  node: ReconstructedNode,
  evidence: ReconstructedApplyEvidence,
  cause: string,
  rawMessage: string,
): ApplyRecoveryOutcome {
  const applyAttempt = evidence.applyAttempt + 1;
  const applyId = createApplyId();
  const message = boundMessage(rawMessage);
  const error: NodeError = {
    code: "apply_conflict",
    message,
    details: { cause },
  };
  const record: ApplyRecoveredBody = {
    type: "apply_recovered",
    nodeId: node.id,
    attempt: node.attempt ?? 1,
    applyAttempt,
    applyId,
    status: "conflict",
    reason: "apply_interrupted",
    ...stripUndefined({
      preTree: evidence.preTree,
      postTree: evidence.postTree,
      preFingerprint: evidence.preFingerprint,
      postFingerprint: evidence.postFingerprint,
      filesChanged: evidence.filesChanged,
      patchRef: evidence.patchRef,
      checkpointId: evidence.checkpointId ?? evidence.safetyCheckpointId,
    }),
    error,
    conflictRef: null,
    worktreePreserved: true,
  };
  return { record };
}

async function appliedOutcome(
  input: ResolveOneInput,
  node: ReconstructedNode,
  evidence: ReconstructedApplyEvidence,
  reason: string,
): Promise<ApplyRecoveryOutcome> {
  let worktreePreserved = true;
  const warnings: string[] = [];
  const planNode = input.plan.nodes.find((entry) => entry.id === node.id);
  if (
    node.worktreeFacts !== undefined &&
    input.isolation?.cleanupApplied !== undefined
  ) {
    const executionInput: NodeExecutionInput = {
      planId: input.planId,
      nodeId: node.id,
      type: "implementer",
      prompt: planNode?.prompt ?? "",
      attempt: node.attempt ?? 1,
      signal: input.signal ?? new AbortController().signal,
    };
    try {
      const cleanup = await input.isolation.cleanupApplied({
        input: executionInput,
        worktree: node.worktreeFacts,
      });
      worktreePreserved = cleanup.worktreePreserved;
      warnings.push(...(cleanup.warnings ?? []));
    } catch (error) {
      worktreePreserved = true;
      warnings.push(
        `Could not remove worktree ${node.worktreeFacts.path}: ${errorMessage(error)}. It was preserved.`,
      );
    }
  }
  const record: ApplyRecoveredBody = {
    type: "apply_recovered",
    nodeId: node.id,
    attempt: node.attempt ?? 1,
    applyAttempt: evidence.applyAttempt,
    applyId: evidence.applyId ?? "",
    ...(evidence.applySequence !== undefined
      ? { applySequence: evidence.applySequence }
      : {}),
    status: "applied",
    reason,
    ...stripUndefined({
      preTree: evidence.preTree,
      postTree: evidence.postTree,
      preFingerprint: evidence.preFingerprint,
      postFingerprint: evidence.postFingerprint,
      filesChanged: evidence.filesChanged,
      patchRef: evidence.patchRef,
      checkpointId: evidence.checkpointId ?? evidence.safetyCheckpointId,
    }),
    error: null,
    conflictRef: null,
    worktreePreserved,
    ...(warnings.length > 0 ? { warnings: boundWarnings(warnings) } : {}),
  };
  return {
    record,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function pendingOutcome(input: {
  node: ReconstructedNode;
  evidence: ReconstructedApplyEvidence;
  reason: string;
}): ApplyRecoveryOutcome {
  const { node, evidence } = input;
  const record: ApplyRecoveredBody = {
    type: "apply_recovered",
    nodeId: node.id,
    attempt: node.attempt ?? 1,
    applyAttempt: evidence.applyAttempt,
    applyId: evidence.applyId ?? "",
    ...(evidence.applySequence !== undefined
      ? { applySequence: evidence.applySequence }
      : {}),
    status: "pending",
    reason: input.reason,
    ...stripUndefined({
      preTree: evidence.preTree,
      postTree: evidence.postTree,
      preFingerprint: evidence.preFingerprint,
      postFingerprint: evidence.postFingerprint,
      filesChanged: evidence.filesChanged,
      patchRef: evidence.patchRef,
      checkpointId: evidence.checkpointId ?? evidence.safetyCheckpointId,
    }),
    error: null,
    conflictRef: null,
    worktreePreserved: true,
  };
  return { record };
}

function conflictOutcome(input: {
  node: ReconstructedNode;
  evidence: ReconstructedApplyEvidence;
  cause: string;
  message: string;
}): ApplyRecoveryOutcome {
  const { node, evidence } = input;
  const message = boundMessage(input.message);
  const error: NodeError = {
    code: "apply_conflict",
    message,
    details: { cause: input.cause },
  };
  const record: ApplyRecoveredBody = {
    type: "apply_recovered",
    nodeId: node.id,
    attempt: node.attempt ?? 1,
    applyAttempt: evidence.applyAttempt,
    applyId: evidence.applyId ?? "",
    ...(evidence.applySequence !== undefined
      ? { applySequence: evidence.applySequence }
      : {}),
    status: "conflict",
    reason: "apply_interrupted",
    ...stripUndefined({
      preTree: evidence.preTree,
      postTree: evidence.postTree,
      preFingerprint: evidence.preFingerprint,
      postFingerprint: evidence.postFingerprint,
      filesChanged: evidence.filesChanged,
      patchRef: evidence.patchRef,
      checkpointId: evidence.checkpointId ?? evidence.safetyCheckpointId,
    }),
    error,
    conflictRef: null,
    worktreePreserved: true,
  };
  return { record };
}

function appliedRecoveryNode(
  node: ReconstructedNode,
  outcome: ApplyRecoveryOutcome,
): ReconstructedNode {
  const preserved = outcome.record.worktreePreserved ?? true;
  return {
    ...node,
    ...(node.worktree
      ? {
          worktree: {
            ...node.worktree,
            status: preserved ? "preserved" : "removed",
          },
        }
      : {}),
    apply: { status: "applied", error: null, conflictRef: null },
    ...(node.applyEvidence
      ? {
          applyEvidence: {
            ...node.applyEvidence,
            status: "applied",
            state: "terminal",
            reason: undefined,
            error: null,
            conflictRef: null,
            worktreePreserved: preserved,
          },
        }
      : {}),
  };
}

function applyConflictNode(
  node: ReconstructedNode,
  outcome: ApplyRecoveryOutcome,
): ReconstructedNode {
  return {
    ...node,
    apply: {
      status: "conflict",
      reason: outcome.record.reason ?? "apply_interrupted",
      error: outcome.record.error ?? null,
      conflictRef: outcome.record.conflictRef ?? null,
    },
    ...(node.applyEvidence
      ? {
          applyEvidence: {
            ...node.applyEvidence,
            status: "conflict",
            state: "terminal",
            reason: outcome.record.reason ?? "apply_interrupted",
            error: outcome.record.error ?? null,
            conflictRef: outcome.record.conflictRef ?? null,
            worktreePreserved: true,
          },
        }
      : {}),
  };
}

function pendingRecoveryNode(
  node: ReconstructedNode,
  outcome: ApplyRecoveryOutcome,
): ReconstructedNode {
  return {
    ...node,
    ...(node.applyEvidence
      ? {
          applyEvidence: {
            ...node.applyEvidence,
            state: "pending_retry" as const,
            pendingRecoveryReason: outcome.record.reason,
          },
        }
      : {}),
  };
}

async function recoverAmbiguous(input: {
  input: ResolveOneInput;
  node: ReconstructedNode;
  evidence: ReconstructedApplyEvidence;
  attempt: number;
  applyId: string;
  applyAttempt: number;
}): Promise<
  | { readonly kind: "retry"; readonly retrySource: ApplyRetrySource }
  | { readonly kind: "conflict"; readonly outcome: ApplyRecoveryOutcome }
> {
  const { node, evidence } = input;
  const planId = input.input.planId;
  const fail = (
    cause: string,
    message: string,
  ): {
    readonly kind: "conflict";
    readonly outcome: ApplyRecoveryOutcome;
  } => ({
    kind: "conflict",
    outcome: conflictOutcome({
      node,
      evidence,
      cause,
      message,
    }),
  });
  if (
    evidence.postFingerprint === undefined ||
    evidence.preFingerprint === undefined ||
    evidence.applySequence === undefined
  ) {
    return fail(
      "evidence_incomplete",
      "The interrupted apply lacks prepared evidence for safe recovery.",
    );
  }
  const checkpointId = evidence.safetyCheckpointId ?? evidence.checkpointId;
  if (checkpointId === undefined) {
    return fail(
      "safety_checkpoint_missing",
      "No recorded safety checkpoint is available to recover the ambiguous apply.",
    );
  }
  const checkpoint = input.input.checkpoint;
  if (checkpoint?.restore === undefined) {
    return fail(
      "checkpoint_restore_unavailable",
      "The safety checkpoint cannot be restored by this runtime.",
    );
  }
  const interruptedPatch = await loadStoredApplyPatch({
    workspaceRoot: input.input.workspaceRoot,
    identity: {
      planId,
      nodeId: node.id,
      attempt: input.attempt,
      applyAttempt: input.applyAttempt,
    },
    expected: retrySourceFromEvidence(evidence),
    ...(input.input.maxPatchBytes !== undefined
      ? { maxPatchBytes: input.input.maxPatchBytes }
      : {}),
    ...(input.input.maxPatchFiles !== undefined
      ? { maxPatchFiles: input.input.maxPatchFiles }
      : {}),
  });
  if (!interruptedPatch.ok) {
    return fail(
      interruptedPatch.cause,
      `The interrupted apply's stored patch evidence is invalid: ${interruptedPatch.message}`,
    );
  }

  // All previously applied apply artifacts must be intact before any restore.
  const applied: Array<{
    readonly sequence: number;
    readonly stored: StoredForReplay;
  }> = [];
  for (const nodeEntry of input.input.nodes) {
    const entryEvidence = nodeEntry.applyEvidence;
    if (
      nodeEntry.type !== "implementer" ||
      nodeEntry.status !== "completed" ||
      entryEvidence?.state !== "terminal" ||
      entryEvidence.status !== "applied" ||
      entryEvidence.applySequence === undefined ||
      nodeEntry.attempt === null
    ) {
      continue;
    }
    const loaded = await loadStoredApplyPatch({
      workspaceRoot: input.input.workspaceRoot,
      identity: {
        planId,
        nodeId: nodeEntry.id,
        attempt: nodeEntry.attempt,
        applyAttempt: entryEvidence.applyAttempt,
      },
      expected: retrySourceFromEvidence(entryEvidence),
      ...(input.input.maxPatchBytes !== undefined
        ? { maxPatchBytes: input.input.maxPatchBytes }
        : {}),
      ...(input.input.maxPatchFiles !== undefined
        ? { maxPatchFiles: input.input.maxPatchFiles }
        : {}),
    });
    if (
      !loaded.ok ||
      loaded.value.preTree === undefined ||
      loaded.value.postTree === undefined ||
      loaded.value.preFingerprint === undefined ||
      loaded.value.postFingerprint === undefined
    ) {
      return fail(
        loaded.ok ? "applied_evidence_incomplete" : loaded.cause,
        `Applied patch evidence for node "${nodeEntry.id}" is incomplete or invalid${loaded.ok ? "" : `: ${loaded.message}`}.`,
      );
    }
    applied.push({
      sequence: entryEvidence.applySequence,
      stored: loaded.value,
    });
  }
  applied.sort((left, right) => left.sequence - right.sequence);

  if (checkpoint.inspectCheckpoint !== undefined) {
    let inspected: Awaited<
      ReturnType<NonNullable<RunCheckpoint["inspectCheckpoint"]>>
    >;
    try {
      inspected = await checkpoint.inspectCheckpoint(checkpointId);
    } catch (error) {
      return fail(
        "checkpoint_inspect_failed",
        `The recorded safety checkpoint could not be inspected: ${errorMessage(error)}`,
      );
    }
    if (!inspected.complete) {
      return fail(
        "safety_checkpoint_incomplete",
        `The recorded safety checkpoint is incomplete: ${inspected.reason ?? "unknown reason"}.`,
      );
    }
  }
  try {
    await checkpoint.restore(checkpointId, {
      ...(input.input.lock !== undefined
        ? { ownerLock: input.input.lock }
        : {}),
    });
  } catch (error) {
    return fail(
      "checkpoint_restore_failed",
      `Restoring the safety checkpoint failed: ${errorMessage(error)}`,
    );
  }

  let currentFingerprint: string;
  try {
    const restored = await captureBaseline({
      workspaceRoot: input.input.workspaceRoot,
      ...(input.input.platform !== undefined
        ? { platform: input.input.platform }
        : {}),
      ...(input.input.signal !== undefined
        ? { signal: input.input.signal }
        : {}),
    });
    currentFingerprint = restored.fingerprint;
  } catch (error) {
    if (isAbortError(error) || input.input.signal?.aborted) {
      throw error;
    }
    return fail(
      "restored_capture_failed",
      `Could not inspect the restored workspace: ${errorMessage(error)}`,
    );
  }

  const firstReplayIndex = applied.findIndex(
    (entry) => entry.stored.preFingerprint === currentFingerprint,
  );
  for (
    let index = firstReplayIndex;
    index >= 0 && index < applied.length;
    index += 1
  ) {
    const entry = applied[index];
    if (entry === undefined) {
      continue;
    }
    if (entry.stored.preFingerprint !== currentFingerprint) {
      return fail(
        "replay_pre_fingerprint_mismatch",
        `Replay order broke before applySequence ${entry.sequence}.`,
      );
    }
    const replay = await replayStoredApplyPatch({
      workspaceRoot: input.input.workspaceRoot,
      stored: entry.stored,
      ...(input.input.platform !== undefined
        ? { platform: input.input.platform }
        : {}),
      ...(input.input.signal !== undefined
        ? { signal: input.input.signal }
        : {}),
    });
    if (!replay.ok) {
      return fail(
        `replay_${replay.cause}`,
        `Replaying applySequence ${entry.sequence} failed: ${replay.message}`,
      );
    }
    currentFingerprint = replay.postFingerprint;
  }
  if (currentFingerprint !== evidence.preFingerprint) {
    return fail(
      "replay_final_fingerprint_mismatch",
      "Replayed applies did not return the parent to the interrupted apply's pre-fingerprint.",
    );
  }
  return {
    kind: "retry",
    retrySource: retrySourceFromLoaded(interruptedPatch.value),
  };
}

function retrySourceFromEvidence(
  evidence: ReconstructedApplyEvidence,
): ApplyRetrySource {
  return {
    applyAttempt: evidence.applyAttempt,
    applyId: evidence.applyId ?? "",
    ...(evidence.applySequence !== undefined
      ? { applySequence: evidence.applySequence }
      : {}),
    ...stripUndefined({
      preTree: evidence.preTree,
      postTree: evidence.postTree,
      preFingerprint: evidence.preFingerprint,
      postFingerprint: evidence.postFingerprint,
      patchHash: evidence.patchHash,
      patchRef: evidence.patchRef,
      filesChanged: evidence.filesChanged,
    }),
  };
}

function retrySourceFromLoaded(stored: StoredForReplay): ApplyRetrySource {
  return {
    applyAttempt: stored.identity.applyAttempt,
    applyId: stored.applyId,
    ...(stored.applySequence !== undefined
      ? { applySequence: stored.applySequence }
      : {}),
    ...stripUndefined({
      preTree: stored.preTree,
      postTree: stored.postTree,
      preFingerprint: stored.preFingerprint,
      postFingerprint: stored.postFingerprint,
      patchHash: stored.patchHash,
      patchRef: stored.patchRef,
      filesChanged: stored.filesChanged,
    }),
  };
}

function stripUndefined<T extends Record<string, unknown>>(
  value: T,
): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      result[key] = entry;
    }
  }
  return result as Partial<T>;
}
