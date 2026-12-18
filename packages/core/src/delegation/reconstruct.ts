import type { PermissionMode } from "../permissions.js";
import { decodeSessionJsonl } from "../session-reader.js";
import { SUBAGENT_TYPES, type SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import { addUsage, emptyUsage } from "../usage.js";
import { MAX_APPLY_RELATIVE_PATH } from "./apply-paths.js";
import {
  type GraphResult,
  type GraphTimings,
  type NodeEnvelope,
  type NodeError,
  type NodeTimings,
  type NodeWorktreeEvidence,
  projectGraphResult,
} from "./graph-result.js";
import {
  isBaselineFingerprint,
  isGitObjectId,
  isSafeRelativePosixPath,
  MAX_TRANSCRIPT_PATH_LENGTH,
  MAX_WORKTREE_RELATIVE_PATH,
  worktreeRelativePath,
} from "./isolation-paths.js";
import { PATCH_HASH_PATTERN } from "./patch.js";
import {
  APPLY_STATUSES,
  type ApplyStatus,
  applyStatusBlocksDependents,
  applyStatusSucceeded,
  countGraphStatuses,
  type GraphCounts,
  NODE_STATUSES,
  type NodeStatus,
  nodeStatusBlocksDependents,
  type RejectionIssue,
} from "./protocol.js";
import {
  type ApplyApprovalFacts,
  type ApplyMode,
  type GraphBaselineFacts,
  type GraphRecord,
  type GraphResumedNode,
  type IsolationMode,
  type LiveGraphStatus,
  type NodeBudgetFact,
  type NodeWorktreeFacts,
  type PlanRejectionStage,
  type PlanStartedNode,
  RECORD_VERSION,
  type RecordedNodeStatus,
  type ResumeAction,
} from "./records.js";
import { projectRejection, type RejectionEnvelope } from "./rejection.js";
import type { TranscriptIndexAttempt } from "./transcript-index.js";

/** Stable statuses reconstruction can derive from durable records. */
export type ReconstructionStatus =
  DerivedGraphStatus | "rejected" | "unsupported" | "none";

type DerivedGraphStatus = LiveGraphStatus | "interrupted";

/** Stable reasons a plan's records fail closed as corrupt. */
export type CorruptionReason = "record_corrupt" | "record_conflict";

const STATE_DELEGATION_TYPES = [
  "plan_started",
  "plan_rejected",
  "node_started",
  "node_finished",
  "graph_finished",
  "graph_resumed",
  "cancel_requested",
  "apply_started",
  "apply_prepared",
  "apply_finished",
  "apply_recovered",
  "apply_rollback_finished",
] as const;

const APPLY_RECORD_TYPES = [
  "apply_started",
  "apply_prepared",
  "apply_finished",
  "apply_recovered",
  "apply_rollback_finished",
] as const;

// `graph_interrupted` is advisory recovery metadata; it keeps its sequence
// placeholder but is never authoritative for state.
const IGNORED_DELEGATION_TYPES = ["graph_interrupted"] as const;

type StateDelegationRecordType = (typeof STATE_DELEGATION_TYPES)[number];
type ApplyDelegationRecordType = (typeof APPLY_RECORD_TYPES)[number];
type IgnoredDelegationRecordType = (typeof IGNORED_DELEGATION_TYPES)[number];
type KnownDelegationRecordType =
  StateDelegationRecordType | IgnoredDelegationRecordType;

const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "ask", "auto"];
const ISOLATION_MODES: readonly IsolationMode[] = [
  "none",
  "worktree",
  "serial-unisolated",
];
const RECORDED_NODE_STATUSES: readonly RecordedNodeStatus[] = [
  "completed",
  "failed",
  "blocked",
  "cancelled",
  "budget_exceeded",
];
const LIVE_GRAPH_STATUSES: readonly LiveGraphStatus[] = [
  "completed",
  "partial",
  "failed",
  "cancelled",
];
const ENVELOPE_STATUSES = [
  "completed",
  "budget_exceeded",
  "cancelled",
  "error",
] as const;
const EPOCH = "1970-01-01T00:00:00.000Z";
const INTERRUPTED_ERROR: NodeError = {
  code: "interrupted",
  message: "Node was interrupted before finishing.",
};

/** A known record from a newer schema version; the plan is unsupported. */
export interface UnsupportedGraphRecord {
  type: KnownDelegationRecordType;
  recordVersion: number;
  planId: string;
  graphAttempt?: number;
  graphSeq?: number;
}

/**
 * An unknown or future-stage record kept only for sequence continuity and
 * duplicate comparison. Its state is ignored, but its payload stays intact so
 * a conflicting duplicate at the same `(planId, graphSeq)` is still detected.
 */
export interface IgnoredGraphRecord {
  ignored: true;
  type: string;
  recordVersion: typeof RECORD_VERSION;
  planId: string;
  graphAttempt: number;
  graphSeq: number;
  at: string;
  payload: Record<string, unknown>;
}

/**
 * A known Stage 5 apply record whose envelope or body failed strict parsing.
 * Its plan fails closed because a partial apply journal is never guessed at.
 */
export interface MalformedGraphRecord {
  malformed: true;
  type: KnownDelegationRecordType;
  planId: string;
  graphAttempt?: number;
  graphSeq?: number;
}

export type ScannedDelegationRecord =
  | GraphRecord
  | UnsupportedGraphRecord
  | IgnoredGraphRecord
  | MalformedGraphRecord;

export interface DelegationScan {
  records: ScannedDelegationRecord[];
  warnings: string[];
}

export interface UnsupportedGraphResult {
  status: "unsupported";
  planId: string;
  recordVersion: number;
  warnings?: string[];
}

export interface NoneGraphResult {
  status: "none";
  planId: string;
  warnings?: string[];
}

export type ReconstructedResult =
  GraphResult | RejectionEnvelope | UnsupportedGraphResult | NoneGraphResult;

export interface ReconstructedPlan {
  readonly nodes: readonly PlanStartedNode[];
  readonly budgets: { readonly tokens: number; readonly timeMs: number };
  readonly permissionMode: PermissionMode;
  readonly isolationMode: IsolationMode;
  readonly isolationSource?: string;
  readonly baseline?: GraphBaselineFacts;
  readonly applyMode?: ApplyMode;
  readonly taskCallId?: string;
  readonly warnings: readonly string[];
}

export interface ReconstructedApply {
  readonly status: ApplyStatus;
  readonly reason?: string;
  readonly error: NodeError | null;
  readonly conflictRef: string | null;
}

/** One validated post-terminal rollback audit fact. */
export interface ReconstructedRollback {
  readonly nodeId: string;
  readonly applyId: string;
  readonly rollbackId: string;
  readonly status: "rolled_back" | "conflict";
  readonly applySequenceRange: readonly [number, number];
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly reason: string;
  readonly conflictRef?: string | null;
  readonly preTree?: string;
  readonly postTree?: string;
  readonly preFingerprint?: string;
  readonly postFingerprint?: string;
}

/**
 * Internal apply journal facts retained for resume recovery. Never projected
 * into the model-facing Graph result.
 */
export interface ReconstructedApplyEvidence {
  readonly applyAttempt: number;
  readonly applyId?: string;
  readonly applySequence?: number;
  readonly status: ApplyStatus;
  readonly state:
    | "pending"
    | "running"
    | "prepared"
    | "pending_retry"
    | "terminal";
  readonly reason?: string;
  readonly error: NodeError | null;
  readonly conflictRef: string | null;
  readonly worktreePreserved?: boolean;
  readonly preTree?: string;
  readonly postTree?: string;
  readonly preFingerprint?: string;
  readonly postFingerprint?: string;
  readonly patchHash?: string;
  readonly patchRef?: string;
  readonly filesChanged?: number;
  readonly durationMs?: number;
  readonly safetyCheckpointId?: string;
  readonly checkpointId?: string;
  readonly approval?: ApplyApprovalFacts;
  readonly pendingRecoveryReason?: string;
}

export interface ReconstructedNode {
  readonly id: string;
  readonly type: SubagentType;
  readonly status: NodeStatus;
  /** Effective attempt: highest terminal attempt, else highest started one. */
  readonly attempt: number | null;
  readonly started: boolean;
  readonly usage: Usage;
  readonly timings: NodeTimings;
  readonly transcriptPath: string | null;
  /** Live transcript pointer preserved when worktree archiving was unavailable. */
  readonly liveTranscriptPath?: string;
  readonly worktree?: NodeWorktreeEvidence;
  readonly apply?: ReconstructedApply;
  readonly envelope: NodeEnvelope | null;
  readonly error: NodeError | null;
  /** Recorded live node reason when present (for example `upstream_failed`). */
  readonly reason?: string;
  readonly blockedBy?: readonly string[];
  /** Internal: full worktree start facts required to resume an apply. */
  readonly worktreeFacts?: NodeWorktreeFacts;
  /** Internal: apply journal evidence for recovery and replay. */
  readonly applyEvidence?: ReconstructedApplyEvidence;
  /** Internal: true when a `node_finished` record produced this node. */
  readonly recordedFinish?: boolean;
  /** Internal: node completion order by `graphSeq`. */
  readonly finishedSeq?: number;
}

export interface ReconstructedGraph {
  readonly planId: string;
  readonly status: ReconstructionStatus;
  readonly graphAttempt: number;
  readonly resumable: boolean;
  readonly resumeAction: ResumeAction;
  readonly reason?: CorruptionReason;
  readonly result: ReconstructedResult;
  readonly warnings: readonly string[];
  readonly nodes?: readonly ReconstructedNode[];
  /** Every effective and historical node attempt, in plan/attempt order. */
  readonly attempts?: readonly TranscriptIndexAttempt[];
  readonly plan?: ReconstructedPlan;
  readonly nextGraphSeq?: number;
  /** Highest assigned apply sequence, or 0 when none was started. */
  readonly applySequence?: number;
  /** Latest recorded complete safety checkpoint id, if any. */
  readonly safetyCheckpointId?: string;
  /** Post-terminal rollback audit facts in record order. */
  readonly rollbacks?: readonly ReconstructedRollback[];
}

export interface ReconstructOptions {
  /** Session-level scan warnings to carry into the reconstruction. */
  readonly warnings?: readonly string[];
}

/**
 * Tolerantly scans one session's JSONL for delegation records. Malformed lines
 * and malformed known records become warnings; unknown record types and fields
 * are ignored. Future-schema plans are marked unsupported, never guessed at.
 */
export function scanDelegationRecords(content: string): DelegationScan {
  const records: ScannedDelegationRecord[] = [];
  const warnings: string[] = [];

  for (const entry of decodeSessionJsonl(content)) {
    if ("malformed" in entry) {
      warnings.push(
        `Skipped malformed session record at line ${entry.lineNumber}.`,
      );
      continue;
    }
    const { lineNumber, record: raw } = entry;
    if (typeof raw.type !== "string" || raw.type === "") {
      warnings.push(`Skipped malformed session record at line ${lineNumber}.`);
      continue;
    }
    const type = raw.type;
    const isState = isStateDelegationType(type);
    const isKnownFuture = isIgnoredDelegationType(type);
    const isApply = isApplyDelegationType(type);
    if (
      typeof raw.recordVersion !== "number" ||
      !Number.isInteger(raw.recordVersion) ||
      raw.recordVersion < 1
    ) {
      if (isState || isKnownFuture) {
        warnings.push(
          `Skipped malformed session record at line ${lineNumber}.`,
        );
        if (isApply) {
          pushMalformedApply(records, type, raw);
        }
      }
      continue;
    }
    if (raw.recordVersion > RECORD_VERSION) {
      if (
        typeof raw.planId === "string" &&
        raw.planId !== "" &&
        (isState || isKnownFuture)
      ) {
        records.push({
          type: type as KnownDelegationRecordType,
          recordVersion: raw.recordVersion,
          planId: raw.planId,
          ...(isPositiveInteger(raw.graphAttempt)
            ? { graphAttempt: raw.graphAttempt }
            : {}),
          ...(isPositiveInteger(raw.graphSeq)
            ? { graphSeq: raw.graphSeq }
            : {}),
        });
        warnings.push(
          `Delegation record at line ${lineNumber} uses unsupported recordVersion ${raw.recordVersion}.`,
        );
      }
      continue;
    }

    if (typeof raw.planId !== "string" || raw.planId === "") {
      if (isState || isKnownFuture) {
        warnings.push(
          `Skipped malformed session record at line ${lineNumber}.`,
        );
      }
      continue;
    }
    const planId = raw.planId;
    const envelope = parseEnvelope(raw, planId);
    if (!isState) {
      if (!envelope) {
        if (isKnownFuture) {
          warnings.push(
            `Skipped malformed session record at line ${lineNumber}.`,
          );
        }
        continue;
      }
      records.push({
        ignored: true,
        type,
        recordVersion: RECORD_VERSION,
        planId,
        graphAttempt: envelope.graphAttempt,
        graphSeq: envelope.graphSeq,
        at: envelope.at,
        payload: { ...raw },
      });
      continue;
    }
    if (!envelope) {
      warnings.push(`Skipped malformed session record at line ${lineNumber}.`);
      if (isApply) {
        pushMalformedApply(records, type, raw);
      }
      continue;
    }
    const body = parseRecordBody(type as StateDelegationRecordType, raw);
    if (!body) {
      warnings.push(`Skipped malformed session record at line ${lineNumber}.`);
      if (isApply) {
        pushMalformedApply(records, type, raw);
      }
      continue;
    }
    records.push({ ...envelope, ...body } as GraphRecord);
  }

  return { records, warnings };
}

function pushMalformedApply(
  records: ScannedDelegationRecord[],
  type: ApplyDelegationRecordType,
  raw: Record<string, unknown>,
): void {
  if (typeof raw.planId !== "string" || raw.planId === "") {
    return;
  }
  records.push({
    malformed: true,
    type,
    planId: raw.planId,
    ...(isPositiveInteger(raw.graphAttempt)
      ? { graphAttempt: raw.graphAttempt }
      : {}),
    ...(isPositiveInteger(raw.graphSeq) ? { graphSeq: raw.graphSeq } : {}),
  });
}

/** Unique plan ids in scan order, ignoring records Stage 3 does not read. */
export function planIdsInRecords(
  records: readonly ScannedDelegationRecord[],
): string[] {
  const seen = new Set<string>();
  const planIds: string[] = [];
  for (const record of records) {
    if (isIgnoredRecord(record)) {
      continue;
    }
    if (!seen.has(record.planId)) {
      seen.add(record.planId);
      planIds.push(record.planId);
    }
  }
  return planIds;
}

/**
 * Pure reconstruction of one plan from scanned delegation records. Records are
 * the only state source: prompts, transcripts, and envelopes never decide a
 * status. Anything that cannot be verified fails closed as non-resumable.
 */
export function reconstructGraph(
  records: readonly ScannedDelegationRecord[],
  planId: string,
  options: ReconstructOptions = {},
): ReconstructedGraph {
  const scanWarnings = [...(options.warnings ?? [])];
  const planRecords = records.filter((record) => record.planId === planId);
  const meaningful = planRecords.filter((record) => !isIgnoredRecord(record));
  if (meaningful.length === 0) {
    return noneResult(planId, scanWarnings);
  }

  const unsupported = meaningful.filter(isUnsupportedRecord);
  if (unsupported.length > 0) {
    return unsupportedResult(planId, meaningful, unsupported, scanWarnings);
  }

  const malformed = planRecords.filter(isMalformedRecord);
  if (malformed.length > 0) {
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: "record_corrupt",
      scanWarnings: [
        ...scanWarnings,
        `Delegation graph ${planId} has a malformed apply record; it cannot be resumed.`,
      ],
    });
  }

  const activeAll = meaningful.filter(isGraphRecord);
  const ignored = planRecords.filter(isIgnoredRecord);
  if (activeAll.length === 0) {
    return noneResult(planId, scanWarnings);
  }

  const sequenced = [
    ...activeAll.map((record, index) => ({
      record,
      index,
      graphSeq: record.graphSeq,
    })),
    ...ignored.map((record, index) => ({
      record,
      index: activeAll.length + index,
      graphSeq: record.graphSeq,
    })),
  ].sort((left, right) =>
    left.graphSeq === right.graphSeq
      ? left.index - right.index
      : left.graphSeq - right.graphSeq,
  );

  // Equal duplicates are ignored; a conflicting duplicate invalidates the plan.
  const deduped: typeof sequenced = [];
  for (const entry of sequenced) {
    const previous = deduped.at(-1);
    if (previous && previous.graphSeq === entry.graphSeq) {
      if (!deepEqual(previous.record, entry.record)) {
        return buildCorruptGraph({
          planId,
          records: meaningful,
          reason: "record_conflict",
          scanWarnings: [
            ...scanWarnings,
            `Delegation graph ${planId} has conflicting records at graphSeq ${entry.graphSeq}; it cannot be resumed.`,
          ],
        });
      }
      continue;
    }
    deduped.push(entry);
  }

  for (const [position, entry] of deduped.entries()) {
    if (entry.graphSeq !== position + 1) {
      return buildCorruptGraph({
        planId,
        records: meaningful,
        reason: "record_corrupt",
        scanWarnings: [
          ...scanWarnings,
          `Delegation graph ${planId} has a graphSeq gap before its last record; it cannot be resumed.`,
        ],
      });
    }
  }

  const active = deduped.map((entry) => entry.record).filter(isGraphRecord);
  const maxSeq = deduped.at(-1)?.graphSeq ?? 0;

  const rejectedRecords = active.filter(
    (record) => record.type === "plan_rejected",
  );
  if (rejectedRecords.length > 0) {
    if (active.length === 1 && rejectedRecords.length === 1) {
      const rejected = rejectedRecords[0];
      if (rejected?.type === "plan_rejected") {
        return rejectedResult(planId, rejected, scanWarnings);
      }
    }
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: "record_corrupt",
      scanWarnings: [
        ...scanWarnings,
        `Delegation graph ${planId} combines a rejection with graph records.`,
      ],
    });
  }

  const planStartedRecords = active.filter(
    (record) => record.type === "plan_started",
  );
  if (planStartedRecords.length > 1) {
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: "record_corrupt",
      scanWarnings: [
        ...scanWarnings,
        `Delegation graph ${planId} has more than one plan_started record.`,
      ],
    });
  }
  const first = active[0];
  if (first?.type !== "plan_started") {
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: "record_corrupt",
      scanWarnings: [
        ...scanWarnings,
        `Delegation graph ${planId} is missing plan_started as its first record.`,
      ],
    });
  }
  if (first.graphAttempt !== 1) {
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: "record_corrupt",
      scanWarnings: [
        ...scanWarnings,
        `Delegation graph ${planId} has an invalid initial graphAttempt.`,
      ],
    });
  }
  const planError = validatePlanRecord(first);
  if (planError !== undefined) {
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: "record_corrupt",
      scanWarnings: [
        ...scanWarnings,
        `Delegation graph ${planId} has an invalid plan: ${planError}.`,
      ],
    });
  }

  const plan = toReconstructedPlan(first);
  const planWarnings = [...(first.warnings ?? [])];
  const preWalkWarnings = [...planWarnings, ...scanWarnings];
  const walk = walkActiveRecords(first, active, plan);
  if (!walk.ok) {
    return buildCorruptGraph({
      planId,
      records: meaningful,
      reason: walk.reason,
      scanWarnings: [...preWalkWarnings, walk.warning],
      ...(walk.nodes ? { nodes: walk.nodes } : {}),
    });
  }

  const { state } = walk;
  const durableWarnings: string[] = [];
  for (const record of active) {
    if (
      record.type === "apply_finished" ||
      record.type === "apply_recovered" ||
      record.type === "node_finished"
    ) {
      for (const warning of record.warnings ?? []) {
        if (!durableWarnings.includes(warning)) {
          durableWarnings.push(warning);
        }
      }
    }
  }
  const baseWarnings = [
    ...new Set([
      ...preWalkWarnings,
      ...state.resumeWarnings,
      ...durableWarnings,
    ]),
  ];
  const derivation = deriveEffectiveState(plan, state);
  const effective = derivation.nodes;
  const attempts = reconstructAttempts(plan, state, effective);
  const usage = sumUsage(state.finishRecords);
  const nodesInput = toNodeInputs(plan.nodes, effective);

  if (state.finalRecord) {
    const final = state.finalRecord;
    if (!isLiveGraphStatus(final.status)) {
      return buildCorruptGraph({
        planId,
        records: meaningful,
        reason: "record_corrupt",
        scanWarnings: [
          ...baseWarnings,
          `Delegation graph ${planId} has a graph_finished with a non-terminal status.`,
        ],
        nodes: effective,
      });
    }
    if (
      plan.applyMode === "pending" &&
      effective.some(
        (node) =>
          node.type === "implementer" &&
          node.status === "completed" &&
          node.apply?.status === "pending",
      )
    ) {
      return buildCorruptGraph({
        planId,
        records: meaningful,
        reason: "record_corrupt",
        scanWarnings: [
          ...baseWarnings,
          `Delegation graph ${planId} finalized with a completed implementer whose apply has no terminal outcome.`,
        ],
        nodes: effective,
      });
    }
    const recomputedStatuses = recomputedFinalStatuses(
      effective,
      state.cancelResumeAttempt,
    );
    const recomputedCounts = countGraphStatuses(
      effective.map((node) => ({
        status: node.status,
        applyStatus: node.apply?.status ?? "not_applicable",
      })),
    );
    const finalValid =
      recomputedStatuses.includes(final.status) &&
      deepEqual(final.counts, recomputedCounts) &&
      deepEqual(final.usage, usage);
    if (!finalValid) {
      return buildCorruptGraph({
        planId,
        records: meaningful,
        reason: "record_corrupt",
        scanWarnings: [
          ...baseWarnings,
          `Delegation graph ${planId} has a graph_finished that contradicts its reconstructed facts.`,
        ],
        nodes: effective,
      });
    }

    const result = projectGraphResult({
      planId,
      status: final.status,
      usage,
      timings: {
        startedAt: final.startedAt,
        finishedAt: final.finishedAt,
        durationMs: final.durationMs,
      },
      nodes: nodesInput,
      ...(baseWarnings.length > 0 ? { warnings: baseWarnings } : {}),
    });
    return {
      planId,
      status: final.status,
      graphAttempt: state.graphAttempt,
      resumable: false,
      resumeAction: state.cancelIntent ? "cancel" : "continue",
      result,
      warnings: baseWarnings,
      nodes: effective,
      attempts,
      plan,
      nextGraphSeq: maxSeq + 1,
      ...(derivation.applySequence !== undefined
        ? { applySequence: derivation.applySequence }
        : {}),
      ...(derivation.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: derivation.safetyCheckpointId }
        : {}),
      ...(state.rollbackRecords.length > 0
        ? { rollbacks: state.rollbackRecords }
        : {}),
    };
  }

  const timings = currentAttemptTimings(
    state.attemptStartedAt,
    state.attemptLastAt,
  );
  const result = projectGraphResult({
    planId,
    status: "interrupted",
    usage,
    timings,
    nodes: nodesInput,
    ...(baseWarnings.length > 0 ? { warnings: baseWarnings } : {}),
  });
  return {
    planId,
    status: "interrupted",
    graphAttempt: state.graphAttempt,
    resumable: true,
    resumeAction: state.cancelIntent ? "cancel" : "continue",
    result,
    warnings: baseWarnings,
    nodes: effective,
    attempts,
    plan,
    nextGraphSeq: maxSeq + 1,
    ...(derivation.applySequence !== undefined
      ? { applySequence: derivation.applySequence }
      : {}),
    ...(derivation.safetyCheckpointId !== undefined
      ? { safetyCheckpointId: derivation.safetyCheckpointId }
      : {}),
  };
}

const GRAPH_RESULT_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "partial",
  "failed",
  "cancelled",
  "interrupted",
]);

/** True when reconstruction produced a Graph result rather than an envelope. */
export function isReconstructedGraphResult(
  result: ReconstructedResult,
): result is GraphResult {
  return (
    GRAPH_RESULT_STATUSES.has(result.status) &&
    "protocolVersion" in result &&
    "counts" in result &&
    "nodes" in result
  );
}

/**
 * Projects every node attempt: prior interrupted starts become historical
 * entries, and the effective reconstructed node contributes its own attempt.
 * Nodes with neither a start nor a finish record have no entry.
 */
function reconstructAttempts(
  plan: ReconstructedPlan,
  state: WalkState,
  effective: readonly ReconstructedNode[],
): TranscriptIndexAttempt[] {
  const byId = new Map(effective.map((node) => [node.id, node]));
  const pendingApplyMode = plan.applyMode === "pending";
  const attempts: TranscriptIndexAttempt[] = [];
  for (const planNode of plan.nodes) {
    const node = byId.get(planNode.id);
    if (!node) {
      continue;
    }
    const tracker = state.trackers.get(planNode.id);
    const starts = tracker
      ? [...tracker.starts.values()].sort(
          (left, right) => left.attempt - right.attempt,
        )
      : [];
    for (const start of starts) {
      if (node.attempt !== null && start.attempt === node.attempt) {
        continue;
      }
      attempts.push({
        nodeId: planNode.id,
        attempt: start.attempt,
        type: planNode.type,
        status: "interrupted",
        applyStatus:
          planNode.type === "implementer" && pendingApplyMode
            ? "skipped"
            : "not_applicable",
        transcriptPath: null,
        startedAt: start.startedAt,
        finishedAt: null,
        durationMs: null,
        usage: emptyUsage(),
      });
    }
    if (node.attempt === null) {
      continue;
    }
    const effectiveAttempt = reconstructedNodeAttempt(node);
    if (effectiveAttempt !== undefined) {
      attempts.push(effectiveAttempt);
    }
  }
  return attempts;
}

/** Projects one reconstructed node's effective attempt when it has one. */
export function reconstructedNodeAttempt(
  node: ReconstructedNode,
): TranscriptIndexAttempt | undefined {
  if (node.attempt === null) {
    return undefined;
  }
  return {
    nodeId: node.id,
    attempt: node.attempt,
    type: node.type,
    status: node.status,
    applyStatus: node.apply?.status ?? "not_applicable",
    transcriptPath: node.transcriptPath,
    ...(node.liveTranscriptPath !== undefined
      ? { liveTranscriptPath: node.liveTranscriptPath }
      : {}),
    startedAt: node.timings.startedAt,
    finishedAt: node.timings.finishedAt,
    durationMs: node.timings.durationMs,
    usage: { ...node.usage },
  };
}

interface WalkSuccess {
  ok: true;
  state: WalkState;
}

interface WalkFailure {
  ok: false;
  reason: CorruptionReason;
  warning: string;
  nodes?: readonly ReconstructedNode[];
}

interface WalkState {
  graphAttempt: number;
  planId: string;
  isolationMode: IsolationMode;
  attemptStartedAt: string;
  attemptLastAt: string;
  /** Sticky across attempts: cancellation was requested or a resume cancelled. */
  cancelIntent: boolean;
  /** Current attempt was opened by `graph_resumed(resumeAction: cancel)`. */
  cancelResumeAttempt: boolean;
  finalRecord?: Extract<GraphRecord, { type: "graph_finished" }>;
  trackers: Map<string, NodeTracker>;
  finishRecords: Extract<GraphRecord, { type: "node_finished" }>[];
  resumeWarnings: string[];
  applyTrackers: Map<string, NodeApplyTracker>;
  applyIds: Set<string>;
  applySequence: number;
  safetyCheckpointId?: string;
  rollbackRecords: ReconstructedRollback[];
}

interface ApplyAttemptState {
  readonly applyAttempt: number;
  readonly applyId: string;
  readonly graphAttempt: number;
  readonly started?: Extract<GraphRecord, { type: "apply_started" }>;
  prepared?: Extract<GraphRecord, { type: "apply_prepared" }>;
  state: "running" | "prepared" | "terminal" | "pending_retry";
  terminal?: ApplyTerminalEvidence;
  pendingRecovery?: Extract<GraphRecord, { type: "apply_recovered" }>;
}

interface ApplyTerminalEvidence {
  readonly status: "applied" | "conflict" | "failed" | "skipped";
  readonly reason?: string;
  readonly error: NodeError | null;
  readonly conflictRef: string | null;
  readonly worktreePreserved: boolean;
  readonly applySequence?: number;
  readonly preTree?: string;
  readonly postTree?: string;
  readonly preFingerprint?: string;
  readonly postFingerprint?: string;
  readonly filesChanged?: number;
  readonly durationMs?: number;
  readonly patchRef?: string;
  readonly patchHash?: string;
  readonly safetyCheckpointId?: string;
  readonly checkpointId?: string;
  readonly approval?: ApplyApprovalFacts;
}

interface NodeApplyTracker {
  readonly nodeId: string;
  readonly attempt: number;
  readonly attempts: Map<number, ApplyAttemptState>;
}

interface NodeTracker {
  readonly planNode: PlanStartedNode;
  readonly starts: Map<number, StartInfo>;
  finish?: Extract<GraphRecord, { type: "node_finished" }>;
}

interface StartInfo {
  readonly attempt: number;
  readonly graphAttempt: number;
  readonly graphSeq: number;
  readonly startedAt: string;
  readonly worktree?: NodeWorktreeFacts;
}

function walkActiveRecords(
  planStarted: Extract<GraphRecord, { type: "plan_started" }>,
  active: readonly GraphRecord[],
  plan: ReconstructedPlan,
): WalkSuccess | WalkFailure {
  const trackers = new Map<string, NodeTracker>(
    plan.nodes.map((node) => [node.id, { planNode: node, starts: new Map() }]),
  );
  const state: WalkState = {
    graphAttempt: 1,
    planId: planStarted.planId,
    isolationMode: plan.isolationMode,
    attemptStartedAt: planStarted.at,
    attemptLastAt: planStarted.at,
    cancelIntent: false,
    cancelResumeAttempt: false,
    trackers,
    finishRecords: [],
    resumeWarnings: [],
    applyTrackers: new Map(),
    applyIds: new Set(),
    applySequence: 0,
    rollbackRecords: [],
  };
  const completed = new Set<string>();
  const fail = (warning: string): WalkFailure => ({
    ok: false,
    reason: "record_corrupt",
    warning,
  });

  for (const [index, record] of active.entries()) {
    if (index === 0) {
      continue;
    }
    if (record.type === "graph_resumed") {
      if (
        record.graphAttempt !== state.graphAttempt + 1 ||
        record.priorGraphAttempt !== state.graphAttempt ||
        (record.resumeAction !== "continue" &&
          record.resumeAction !== "cancel") ||
        (state.cancelIntent && record.resumeAction !== "cancel")
      ) {
        return fail(
          `Delegation graph ${planStarted.planId} has an illegal graph_resumed ordering.`,
        );
      }
      state.graphAttempt = record.graphAttempt;
      state.attemptStartedAt = record.at;
      state.attemptLastAt = record.at;
      state.cancelResumeAttempt = record.resumeAction === "cancel";
      if (record.warnings !== undefined) {
        state.resumeWarnings.push(...record.warnings);
      }
      if (record.resumeAction === "cancel") {
        state.cancelIntent = true;
      }
      continue;
    }
    if (record.graphAttempt !== state.graphAttempt) {
      return fail(
        `Delegation graph ${planStarted.planId} has a record for graphAttempt ${record.graphAttempt} outside its attempt.`,
      );
    }
    if (
      state.finalRecord !== undefined &&
      record.type !== "apply_rollback_finished"
    ) {
      return fail(
        `Delegation graph ${planStarted.planId} has records after graph_finished.`,
      );
    }
    state.attemptLastAt = record.at;

    switch (record.type) {
      case "plan_started":
        return fail(
          `Delegation graph ${planStarted.planId} repeats plan_started.`,
        );
      case "plan_rejected":
        return fail(
          `Delegation graph ${planStarted.planId} mixes plan_rejected with graph records.`,
        );
      case "node_started": {
        const failure = applyStart(record, state, completed);
        if (failure !== undefined) {
          return fail(failure);
        }
        break;
      }
      case "node_finished": {
        const failure = applyFinish(record, state, completed);
        if (failure !== undefined) {
          return fail(failure);
        }
        break;
      }
      case "cancel_requested": {
        if (record.source !== "parent_run" && record.source !== "user") {
          return fail(
            `Delegation graph ${planStarted.planId} has a cancel_requested with an unknown source.`,
          );
        }
        state.cancelIntent = true;
        break;
      }
      case "graph_finished": {
        if (state.finalRecord !== undefined) {
          return fail(
            `Delegation graph ${planStarted.planId} repeats graph_finished.`,
          );
        }
        state.finalRecord = record;
        break;
      }
      case "apply_started": {
        if (plan.applyMode !== "pending") {
          break;
        }
        const failure = walkApplyStarted(record, state, plan);
        if (failure !== undefined) {
          return fail(failure);
        }
        break;
      }
      case "apply_prepared": {
        if (plan.applyMode !== "pending") {
          break;
        }
        const failure = walkApplyPrepared(record, state, plan);
        if (failure !== undefined) {
          return fail(failure);
        }
        break;
      }
      case "apply_finished": {
        if (plan.applyMode !== "pending") {
          break;
        }
        const failure = walkApplyFinished(record, state, plan);
        if (failure !== undefined) {
          return fail(failure);
        }
        break;
      }
      case "apply_recovered": {
        if (plan.applyMode !== "pending") {
          break;
        }
        const failure = walkApplyRecovered(record, state, plan);
        if (failure !== undefined) {
          return fail(failure);
        }
        break;
      }
      case "apply_rollback_finished": {
        if (plan.applyMode !== "pending") {
          break;
        }
        const failure = walkApplyRollback(record, state, plan);
        if (failure !== undefined) {
          return fail(failure);
        }
        state.rollbackRecords.push({
          nodeId: record.nodeId,
          applyId: record.applyId,
          rollbackId: record.rollbackId,
          status: record.status,
          applySequenceRange: record.applySequenceRange,
          startedAt: record.startedAt,
          finishedAt: record.finishedAt,
          reason: record.reason,
          ...(record.conflictRef !== undefined
            ? { conflictRef: record.conflictRef }
            : {}),
          ...(record.preTree !== undefined ? { preTree: record.preTree } : {}),
          ...(record.postTree !== undefined
            ? { postTree: record.postTree }
            : {}),
          ...(record.preFingerprint !== undefined
            ? { preFingerprint: record.preFingerprint }
            : {}),
          ...(record.postFingerprint !== undefined
            ? { postFingerprint: record.postFingerprint }
            : {}),
        });
        break;
      }
    }
  }

  return { ok: true, state };
}

function applyStart(
  record: Extract<GraphRecord, { type: "node_started" }>,
  state: WalkState,
  completed: ReadonlySet<string>,
): string | undefined {
  const tracker = state.trackers.get(record.nodeId);
  if (!tracker) {
    return `Node "${record.nodeId}" is not in the accepted plan.`;
  }
  if (state.cancelIntent) {
    return `Node "${record.nodeId}" started after cancellation was requested.`;
  }
  if (tracker.finish) {
    return `Node "${record.nodeId}" started again after a terminal finish.`;
  }
  const expectedKind =
    tracker.planNode.type === "implementer" ? "implementer" : "read-only";
  if (
    record.subagentType !== tracker.planNode.type ||
    record.kind !== expectedKind
  ) {
    return `Node "${record.nodeId}" does not match its accepted plan type.`;
  }
  const isImplementer = tracker.planNode.type === "implementer";
  if (state.isolationMode === "worktree") {
    if (isImplementer && record.worktree === undefined) {
      return `Node "${record.nodeId}" is missing worktree facts.`;
    }
    if (!isImplementer && record.worktree !== undefined) {
      return `Node "${record.nodeId}" is read-only but carries worktree facts.`;
    }
  } else if (record.worktree !== undefined) {
    return `Node "${record.nodeId}" carries worktree facts outside worktree mode.`;
  }
  if (record.worktree !== undefined) {
    let expectedPath: string | undefined;
    try {
      expectedPath = worktreeRelativePath(
        state.planId,
        record.nodeId,
        record.attempt,
      );
    } catch {
      expectedPath = undefined;
    }
    if (expectedPath === undefined || record.worktree.path !== expectedPath) {
      return `Node "${record.nodeId}" has worktree facts for a different worktree identity.`;
    }
  }
  const maxStart =
    tracker.starts.size === 0 ? 0 : Math.max(...tracker.starts.keys());
  const expectedAttempt = maxStart + 1;
  if (record.attempt !== expectedAttempt) {
    return `Node "${record.nodeId}" has an illegal attempt ${record.attempt}.`;
  }
  const shouldBeResumed = record.attempt > 1;
  if (record.resumed !== shouldBeResumed) {
    return `Node "${record.nodeId}" has a resumed flag inconsistent with attempt ${record.attempt}.`;
  }
  if (maxStart > 0) {
    const previous = tracker.starts.get(maxStart);
    if (!previous || record.graphAttempt <= previous.graphAttempt) {
      return `Node "${record.nodeId}" retried outside a new graph attempt.`;
    }
  }
  for (const dependencyId of tracker.planNode.dependsOn) {
    if (!completed.has(dependencyId)) {
      return `Node "${record.nodeId}" started before dependency "${dependencyId}" completed.`;
    }
  }
  tracker.starts.set(record.attempt, {
    attempt: record.attempt,
    graphAttempt: record.graphAttempt,
    graphSeq: record.graphSeq,
    startedAt: record.startedAt,
    ...(record.worktree !== undefined ? { worktree: record.worktree } : {}),
  });
  return undefined;
}

function applyFinish(
  record: Extract<GraphRecord, { type: "node_finished" }>,
  state: WalkState,
  completed: Set<string>,
): string | undefined {
  const tracker = state.trackers.get(record.nodeId);
  if (!tracker) {
    return `Node "${record.nodeId}" is not in the accepted plan.`;
  }
  if (tracker.finish) {
    return `Node "${record.nodeId}" has more than one terminal finish.`;
  }
  if (!RECORDED_NODE_STATUSES.includes(record.status)) {
    return `Node "${record.nodeId}" has an unrecordable status "${record.status}".`;
  }
  if (tracker.starts.size > 0) {
    const maxStart = Math.max(...tracker.starts.keys());
    const start = tracker.starts.get(record.attempt);
    if (start) {
      if (record.attempt !== maxStart) {
        return `Node "${record.nodeId}" finished a superseded attempt.`;
      }
      if (record.graphAttempt !== start.graphAttempt) {
        return `Node "${record.nodeId}" finished outside its start's graph attempt.`;
      }
      if (record.status === "blocked") {
        return `Node "${record.nodeId}" was blocked after it started.`;
      }
      if (start.worktree !== undefined) {
        if (typeof record.worktreePreserved !== "boolean") {
          return `Node "${record.nodeId}" is missing worktreePreserved.`;
        }
      } else if (record.worktreePreserved !== undefined) {
        return `Node "${record.nodeId}" has worktreePreserved without a worktree start.`;
      }
      if (record.liveTranscriptPath !== undefined) {
        if (start.worktree === undefined || record.worktreePreserved !== true) {
          return `Node "${record.nodeId}" has a live transcript without a preserved worktree.`;
        }
        if (
          !isSafeRelativePosixPath(record.liveTranscriptPath, {
            maxLength: MAX_TRANSCRIPT_PATH_LENGTH,
          })
        ) {
          return `Node "${record.nodeId}" has an invalid live transcript pointer.`;
        }
      }
    } else {
      // A resumed attempt may finish without a start for the same statuses
      // allowed on a first attempt, but only as the next attempt in a new
      // graph attempt.
      if (record.attempt !== maxStart + 1) {
        return `Node "${record.nodeId}" finished attempt ${record.attempt} without that start.`;
      }
      const previousStart = tracker.starts.get(maxStart);
      if (!previousStart || record.graphAttempt <= previousStart.graphAttempt) {
        return `Node "${record.nodeId}" finished outside a new graph attempt.`;
      }
      const violation = noStartFinishViolation(record.nodeId, record);
      if (violation !== undefined) {
        return violation;
      }
    }
  } else {
    if (record.attempt !== 1) {
      return `Node "${record.nodeId}" finished attempt ${record.attempt} without a start record.`;
    }
    const violation = noStartFinishViolation(record.nodeId, record);
    if (violation !== undefined) {
      return violation;
    }
  }
  tracker.finish = record;
  if (record.status === "completed") {
    completed.add(record.nodeId);
  }
  state.finishRecords.push(record);
  return undefined;
}

function completedImplementerViolation(
  record: { nodeId: string; attempt: number },
  state: WalkState,
  plan: ReconstructedPlan,
): string | undefined {
  const planNode = plan.nodes.find((node) => node.id === record.nodeId);
  if (!planNode) {
    return `Apply record references unknown node "${record.nodeId}".`;
  }
  if (planNode.type !== "implementer") {
    return `Node "${record.nodeId}" is read-only and cannot carry apply records.`;
  }
  const tracker = state.trackers.get(record.nodeId);
  if (!tracker?.finish) {
    return `Node "${record.nodeId}" has an apply record before a terminal finish.`;
  }
  if (tracker.finish.status !== "completed") {
    return `Node "${record.nodeId}" has an apply record without a completed finish.`;
  }
  if (tracker.finish.attempt !== record.attempt) {
    return `Node "${record.nodeId}" has an apply record for a different attempt.`;
  }
  return undefined;
}

function nodeApplyTracker(
  state: WalkState,
  nodeId: string,
  attempt: number,
): NodeApplyTracker {
  const key = `${nodeId}\0${attempt}`;
  let tracker = state.applyTrackers.get(key);
  if (!tracker) {
    tracker = { nodeId, attempt, attempts: new Map() };
    state.applyTrackers.set(key, tracker);
  }
  return tracker;
}

function latestAttempt(
  tracker: NodeApplyTracker | undefined,
): ApplyAttemptState | undefined {
  let latest: ApplyAttemptState | undefined;
  for (const entry of tracker?.attempts.values() ?? []) {
    if (!latest || entry.applyAttempt > latest.applyAttempt) {
      latest = entry;
    }
  }
  return latest;
}

function applyAttemptFor(
  state: WalkState,
  nodeId: string,
  attempt: number,
): ApplyAttemptState | undefined {
  return latestAttempt(state.applyTrackers.get(`${nodeId}\0${attempt}`));
}

function recordSafetyCheckpoint(
  state: WalkState,
  checkpointId: string | undefined,
): void {
  if (checkpointId !== undefined && checkpointId !== "") {
    state.safetyCheckpointId = checkpointId;
  }
}

function nextApplyAttemptViolation(
  state: WalkState,
  nodeId: string,
  attempt: number,
  applyAttempt: number,
):
  | {
      readonly tracker: NodeApplyTracker;
      readonly previous?: ApplyAttemptState;
    }
  | string {
  const tracker = nodeApplyTracker(state, nodeId, attempt);
  const maxAttempt =
    tracker.attempts.size === 0 ? 0 : Math.max(...tracker.attempts.keys());
  const expected = maxAttempt + 1;
  if (applyAttempt !== expected) {
    return `Node "${nodeId}" has an illegal applyAttempt ${applyAttempt}; expected ${expected}.`;
  }
  const previous = tracker.attempts.get(maxAttempt);
  if (maxAttempt > 0 && previous?.state !== "pending_retry") {
    return `Node "${nodeId}" started apply attempt ${applyAttempt} without a pending recovery.`;
  }
  return { tracker, ...(previous ? { previous } : {}) };
}

function walkApplyStarted(
  record: Extract<GraphRecord, { type: "apply_started" }>,
  state: WalkState,
  plan: ReconstructedPlan,
): string | undefined {
  const violation = completedImplementerViolation(record, state, plan);
  if (violation !== undefined) {
    return violation;
  }
  const next = nextApplyAttemptViolation(
    state,
    record.nodeId,
    record.attempt,
    record.applyAttempt,
  );
  if (typeof next === "string") {
    return next;
  }
  if (state.applyIds.has(record.applyId)) {
    return `Apply id "${record.applyId}" is reused within the graph.`;
  }
  state.applyIds.add(record.applyId);
  if (record.applySequence !== state.applySequence + 1) {
    return `Node "${record.nodeId}" has an illegal applySequence ${record.applySequence}.`;
  }
  state.applySequence = record.applySequence;
  next.tracker.attempts.set(record.applyAttempt, {
    applyAttempt: record.applyAttempt,
    applyId: record.applyId,
    graphAttempt: record.graphAttempt,
    started: record,
    state: "running",
  });
  recordSafetyCheckpoint(state, record.safetyCheckpointId);
  return undefined;
}

function walkApplyPrepared(
  record: Extract<GraphRecord, { type: "apply_prepared" }>,
  state: WalkState,
  plan: ReconstructedPlan,
): string | undefined {
  const violation = completedImplementerViolation(record, state, plan);
  if (violation !== undefined) {
    return violation;
  }
  const tracker = state.applyTrackers.get(
    `${record.nodeId}\0${record.attempt}`,
  );
  const attempt = tracker?.attempts.get(record.applyAttempt);
  if (!attempt?.started) {
    return `Node "${record.nodeId}" has apply_prepared without apply_started.`;
  }
  if (attempt.applyId !== record.applyId) {
    return `Node "${record.nodeId}" has apply_prepared for a different apply id.`;
  }
  if (attempt.state !== "running") {
    return `Node "${record.nodeId}" has apply_prepared out of order.`;
  }
  if (attempt.started.applySequence !== record.applySequence) {
    return `Node "${record.nodeId}" has apply_prepared for a different sequence.`;
  }
  if (attempt.started.preFingerprint !== record.preFingerprint) {
    return `Node "${record.nodeId}" has apply_prepared for a different baseline.`;
  }
  attempt.prepared = record;
  attempt.state = "prepared";
  return undefined;
}

function walkApplyFinished(
  record: Extract<GraphRecord, { type: "apply_finished" }>,
  state: WalkState,
  plan: ReconstructedPlan,
): string | undefined {
  const violation = completedImplementerViolation(record, state, plan);
  if (violation !== undefined) {
    return violation;
  }
  const semantic = applyFinishedSemanticsViolation(record);
  if (semantic !== undefined) {
    return semantic;
  }
  const tracker = state.applyTrackers.get(
    `${record.nodeId}\0${record.attempt}`,
  );
  const existing = tracker?.attempts.get(record.applyAttempt);
  if (existing) {
    if (existing.applyId !== record.applyId) {
      return `Node "${record.nodeId}" has apply_finished for a different apply id.`;
    }
    if (existing.state === "terminal" || existing.state === "pending_retry") {
      return `Node "${record.nodeId}" has more than one terminal apply outcome.`;
    }
    if (record.applySequence === undefined) {
      return `Node "${record.nodeId}" has a started apply finished without a sequence.`;
    }
    if (existing.started?.applySequence !== record.applySequence) {
      return `Node "${record.nodeId}" has apply_finished for a different sequence.`;
    }
    if (
      existing.started?.patchRef !== undefined &&
      record.patchRef !== undefined
    ) {
      if (record.patchRef !== existing.started.patchRef) {
        return `Node "${record.nodeId}" has apply_finished for a different patch.`;
      }
    }
    if (record.status === "skipped") {
      return `Node "${record.nodeId}" has a started apply skip.`;
    }
    if (record.status === "applied" && existing.state !== "prepared") {
      return `Node "${record.nodeId}" applied without a prepared apply.`;
    }
    const prepared = existing.prepared;
    if (prepared) {
      if (
        record.preFingerprint !== undefined &&
        record.preFingerprint !== prepared.preFingerprint
      ) {
        return `Node "${record.nodeId}" has apply_finished for a different pre-fingerprint.`;
      }
      if (
        record.postFingerprint !== undefined &&
        record.postFingerprint !== prepared.postFingerprint
      ) {
        return `Node "${record.nodeId}" has apply_finished for a different post-fingerprint.`;
      }
      if (record.preTree !== undefined && record.preTree !== prepared.preTree) {
        return `Node "${record.nodeId}" has apply_finished for a different pre-tree.`;
      }
      if (
        record.postTree !== undefined &&
        record.postTree !== prepared.mergedTree
      ) {
        return `Node "${record.nodeId}" has apply_finished for a different post-tree.`;
      }
      if (
        record.filesChanged !== undefined &&
        record.filesChanged !== prepared.filesChanged
      ) {
        return `Node "${record.nodeId}" has apply_finished for different filesChanged.`;
      }
    } else if (
      record.preFingerprint !== undefined &&
      record.preFingerprint !== existing.started?.preFingerprint
    ) {
      return `Node "${record.nodeId}" has apply_finished for a different pre-fingerprint.`;
    }
    if (record.status === "applied") {
      if (
        existing.started === undefined ||
        prepared === undefined ||
        record.preTree !== prepared.preTree ||
        record.postTree !== prepared.mergedTree ||
        record.preFingerprint !== prepared.preFingerprint ||
        record.postFingerprint !== prepared.postFingerprint ||
        record.filesChanged !== prepared.filesChanged ||
        record.patchRef !== existing.started.patchRef
      ) {
        return `Node "${record.nodeId}" has an incomplete applied outcome.`;
      }
    }
    const terminal: ApplyTerminalEvidence = {
      status: record.status,
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      error: record.error,
      conflictRef: record.conflictRef,
      worktreePreserved: record.worktreePreserved,
      ...(record.applySequence !== undefined
        ? { applySequence: record.applySequence }
        : {}),
      ...(record.preTree !== undefined ? { preTree: record.preTree } : {}),
      ...(record.postTree !== undefined ? { postTree: record.postTree } : {}),
      ...(record.preFingerprint !== undefined
        ? { preFingerprint: record.preFingerprint }
        : {}),
      ...(record.postFingerprint !== undefined
        ? { postFingerprint: record.postFingerprint }
        : {}),
      ...(record.filesChanged !== undefined
        ? { filesChanged: record.filesChanged }
        : {}),
      ...(record.durationMs !== undefined
        ? { durationMs: record.durationMs }
        : {}),
      ...(record.patchRef !== undefined ? { patchRef: record.patchRef } : {}),
      ...(prepared !== undefined ? { patchHash: prepared.patchHash } : {}),
      ...(existing.started?.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: existing.started.safetyCheckpointId }
        : {}),
      ...(record.checkpointId !== undefined
        ? { checkpointId: record.checkpointId }
        : {}),
      approval: record.approval,
    };
    existing.state = "terminal";
    existing.terminal = terminal;
    recordSafetyCheckpoint(
      state,
      record.checkpointId ?? existing.started?.safetyCheckpointId,
    );
    return undefined;
  }

  // Pre-start terminal outcome: no apply_started, sequence, or tree evidence.
  if (record.applySequence !== undefined) {
    return `Node "${record.nodeId}" has apply_finished without apply_started.`;
  }
  if (record.status === "applied") {
    return `Node "${record.nodeId}" applied without apply_started.`;
  }
  const next = nextApplyAttemptViolation(
    state,
    record.nodeId,
    record.attempt,
    record.applyAttempt,
  );
  if (typeof next === "string") {
    return next;
  }
  if (state.applyIds.has(record.applyId)) {
    return `Apply id "${record.applyId}" is reused within the graph.`;
  }
  state.applyIds.add(record.applyId);
  next.tracker.attempts.set(record.applyAttempt, {
    applyAttempt: record.applyAttempt,
    applyId: record.applyId,
    graphAttempt: record.graphAttempt,
    state: "terminal",
    terminal: {
      status: record.status,
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      error: record.error,
      conflictRef: record.conflictRef,
      worktreePreserved: record.worktreePreserved,
      approval: record.approval,
      ...(record.durationMs !== undefined
        ? { durationMs: record.durationMs }
        : {}),
      ...(record.checkpointId !== undefined
        ? { checkpointId: record.checkpointId }
        : {}),
    },
  });
  recordSafetyCheckpoint(state, record.checkpointId);
  return undefined;
}

function applyFinishedSemanticsViolation(
  record: Extract<GraphRecord, { type: "apply_finished" }>,
): string | undefined {
  const hasSequence = record.applySequence !== undefined;
  if (hasSequence) {
    if (
      record.startedAt === undefined ||
      record.finishedAt === undefined ||
      record.durationMs === undefined
    ) {
      return `Node "${record.nodeId}" has a started apply_finished without timing facts.`;
    }
  } else if (
    record.preTree !== undefined ||
    record.postTree !== undefined ||
    record.preFingerprint !== undefined ||
    record.postFingerprint !== undefined ||
    record.filesChanged !== undefined ||
    record.patchRef !== undefined
  ) {
    return `Node "${record.nodeId}" has pre-start apply_finished with prepared evidence.`;
  }

  switch (record.status) {
    case "applied":
      if (!hasSequence) {
        return `Node "${record.nodeId}" applied without apply_started.`;
      }
      if (
        record.preTree === undefined ||
        record.postTree === undefined ||
        record.preFingerprint === undefined ||
        record.postFingerprint === undefined ||
        record.filesChanged === undefined ||
        record.patchRef === undefined
      ) {
        return `Node "${record.nodeId}" applied without complete evidence.`;
      }
      if (record.error !== null || record.conflictRef !== null) {
        return `Node "${record.nodeId}" applied with an error or conflict pointer.`;
      }
      return undefined;
    case "conflict":
      if (typeof record.reason !== "string" || record.reason === "") {
        return `Node "${record.nodeId}" conflict is missing a reason.`;
      }
      if (record.error === null) {
        return `Node "${record.nodeId}" conflict is missing an error.`;
      }
      return undefined;
    case "failed":
      if (typeof record.reason !== "string" || record.reason === "") {
        return `Node "${record.nodeId}" failure is missing a reason.`;
      }
      if (record.error === null) {
        return `Node "${record.nodeId}" failure is missing an error.`;
      }
      if (record.conflictRef !== null) {
        return `Node "${record.nodeId}" failure carries a conflict pointer.`;
      }
      return undefined;
    case "skipped": {
      const allowed =
        record.reason === "empty_patch" ||
        record.reason === "approval_denied" ||
        record.reason === "graph_cancelled";
      if (!allowed) {
        return `Node "${record.nodeId}" has an invalid apply skip reason.`;
      }
      if (record.conflictRef !== null) {
        return `Node "${record.nodeId}" skipped apply carries a conflict pointer.`;
      }
      if (record.reason === "approval_denied") {
        if (
          record.error === null ||
          record.error.code !== "apply_approval_denied"
        ) {
          return `Node "${record.nodeId}" denied apply is missing its error.`;
        }
      } else if (record.error !== null) {
        return `Node "${record.nodeId}" skipped apply carries an error.`;
      }
      return undefined;
    }
  }
}

function walkApplyRecovered(
  record: Extract<GraphRecord, { type: "apply_recovered" }>,
  state: WalkState,
  plan: ReconstructedPlan,
): string | undefined {
  const violation = completedImplementerViolation(record, state, plan);
  if (violation !== undefined) {
    return violation;
  }
  const trackerKey = `${record.nodeId}\0${record.attempt}`;
  const tracker = state.applyTrackers.get(trackerKey);
  const attempt = tracker?.attempts.get(record.applyAttempt);
  if (attempt === undefined) {
    const previous = tracker === undefined ? undefined : latestAttempt(tracker);
    if (
      tracker === undefined ||
      previous?.state !== "pending_retry" ||
      record.applyAttempt !== previous.applyAttempt + 1
    ) {
      return `Node "${record.nodeId}" recovered an apply that never started.`;
    }
    if (record.status === "pending" || record.status === "applied") {
      return `Node "${record.nodeId}" recovered an unstarted retry as "${record.status}".`;
    }
    if (record.applySequence !== undefined) {
      return `Node "${record.nodeId}" recovered an unstarted retry with a sequence.`;
    }
    if (state.applyIds.has(record.applyId)) {
      return `Apply id "${record.applyId}" is reused within the graph.`;
    }
    state.applyIds.add(record.applyId);
    tracker.attempts.set(record.applyAttempt, {
      applyAttempt: record.applyAttempt,
      applyId: record.applyId,
      graphAttempt: record.graphAttempt,
      state: "terminal",
      terminal: {
        status: record.status,
        reason: record.reason,
        error: record.error ?? {
          code:
            record.status === "conflict" ? "apply_conflict" : "apply_failed",
          message: "The interrupted apply retry did not start.",
          details: { cause: "apply_interrupted" },
        },
        conflictRef: record.conflictRef ?? null,
        worktreePreserved: record.worktreePreserved ?? true,
        ...(record.preTree !== undefined ? { preTree: record.preTree } : {}),
        ...(record.postTree !== undefined ? { postTree: record.postTree } : {}),
        ...(record.preFingerprint !== undefined
          ? { preFingerprint: record.preFingerprint }
          : {}),
        ...(record.postFingerprint !== undefined
          ? { postFingerprint: record.postFingerprint }
          : {}),
        ...(record.filesChanged !== undefined
          ? { filesChanged: record.filesChanged }
          : {}),
        ...(previous.started?.patchRef !== undefined
          ? { patchRef: previous.started.patchRef }
          : {}),
        ...(previous.prepared?.patchHash !== undefined
          ? { patchHash: previous.prepared.patchHash }
          : {}),
        ...(previous.started?.safetyCheckpointId !== undefined
          ? { safetyCheckpointId: previous.started.safetyCheckpointId }
          : {}),
        ...(previous.started?.approval !== undefined
          ? { approval: previous.started.approval }
          : {}),
      },
    });
    recordSafetyCheckpoint(state, record.checkpointId);
    return undefined;
  }
  if (!attempt.started) {
    return `Node "${record.nodeId}" recovered an apply that never started.`;
  }
  if (attempt.applyId !== record.applyId) {
    return `Node "${record.nodeId}" recovered an apply with a different apply id.`;
  }
  if (attempt.state === "terminal") {
    return `Node "${record.nodeId}" recovered an apply that is already terminal.`;
  }
  if (attempt.state === "pending_retry") {
    return `Node "${record.nodeId}" has apply_recovered after a pending recovery.`;
  }
  if (
    record.applySequence !== undefined &&
    record.applySequence !== attempt.started.applySequence
  ) {
    return `Node "${record.nodeId}" recovered an apply with a different sequence.`;
  }
  const evidenceViolation = recoveredEvidenceViolation(record, attempt);
  if (evidenceViolation !== undefined) {
    return evidenceViolation;
  }

  if (record.status === "pending") {
    if (record.error !== undefined && record.error !== null) {
      return `Node "${record.nodeId}" pending apply recovery carries an error.`;
    }
    if (record.conflictRef !== undefined && record.conflictRef !== null) {
      return `Node "${record.nodeId}" pending apply recovery carries a conflict pointer.`;
    }
    if (
      record.worktreePreserved !== undefined &&
      record.worktreePreserved !== true
    ) {
      return `Node "${record.nodeId}" pending apply recovery removed its worktree.`;
    }
    attempt.state = "pending_retry";
    attempt.pendingRecovery = record;
    recordSafetyCheckpoint(state, record.checkpointId);
    return undefined;
  }

  const terminal = recoveredTerminalEvidence(record, attempt, record.status);
  if (typeof terminal === "string") {
    return terminal;
  }
  attempt.state = "terminal";
  attempt.terminal = terminal;
  recordSafetyCheckpoint(state, record.checkpointId);
  return undefined;
}

function recoveredEvidenceViolation(
  record: Extract<GraphRecord, { type: "apply_recovered" }>,
  attempt: ApplyAttemptState,
): string | undefined {
  const started = attempt.started;
  const prepared = attempt.prepared;
  if (record.preFingerprint !== undefined) {
    const expected = prepared?.preFingerprint ?? started?.preFingerprint;
    if (expected === undefined || record.preFingerprint !== expected) {
      return `Node "${record.nodeId}" recovered apply with a different pre-fingerprint.`;
    }
  }
  if (record.postFingerprint !== undefined) {
    if (
      prepared === undefined ||
      record.postFingerprint !== prepared.postFingerprint
    ) {
      return `Node "${record.nodeId}" recovered apply with a different post-fingerprint.`;
    }
  }
  if (record.preTree !== undefined) {
    if (prepared === undefined || record.preTree !== prepared.preTree) {
      return `Node "${record.nodeId}" recovered apply with a different pre-tree.`;
    }
  }
  if (record.postTree !== undefined) {
    if (prepared === undefined || record.postTree !== prepared.mergedTree) {
      return `Node "${record.nodeId}" recovered apply with a different post-tree.`;
    }
  }
  if (record.filesChanged !== undefined) {
    if (
      prepared === undefined ||
      record.filesChanged !== prepared.filesChanged
    ) {
      return `Node "${record.nodeId}" recovered apply with different filesChanged.`;
    }
  }
  if (
    record.patchRef !== undefined &&
    started?.patchRef !== undefined &&
    record.patchRef !== started.patchRef
  ) {
    return `Node "${record.nodeId}" recovered apply with a different patch.`;
  }
  return undefined;
}

function recoveredTerminalEvidence(
  record: Extract<GraphRecord, { type: "apply_recovered" }>,
  attempt: ApplyAttemptState,
  status: "applied" | "conflict" | "failed",
): ApplyTerminalEvidence | string {
  const prepared = attempt.prepared;
  const started = attempt.started;
  const base = {
    applySequence: started?.applySequence,
    preTree: prepared?.preTree,
    postTree: prepared?.mergedTree,
    preFingerprint: prepared?.preFingerprint ?? started?.preFingerprint,
    postFingerprint: prepared?.postFingerprint,
    filesChanged: prepared?.filesChanged,
    patchRef: started?.patchRef,
    patchHash: prepared?.patchHash,
    safetyCheckpointId: started?.safetyCheckpointId,
    ...(record.checkpointId !== undefined
      ? { checkpointId: record.checkpointId }
      : {}),
    ...(started?.approval !== undefined ? { approval: started.approval } : {}),
  };
  if (status === "applied") {
    if (prepared === undefined) {
      return `Node "${record.nodeId}" recovered applied without prepared evidence.`;
    }
    if (
      (record.error !== undefined && record.error !== null) ||
      (record.conflictRef !== undefined && record.conflictRef !== null)
    ) {
      return `Node "${record.nodeId}" recovered applied carries an error or conflict pointer.`;
    }
    return {
      status: "applied",
      reason: record.reason,
      error: null,
      conflictRef: null,
      worktreePreserved: record.worktreePreserved ?? true,
      applySequence: base.applySequence,
      preTree: base.preTree,
      postTree: base.postTree,
      preFingerprint: base.preFingerprint,
      postFingerprint: base.postFingerprint,
      filesChanged: base.filesChanged,
      patchRef: base.patchRef,
      patchHash: base.patchHash,
      ...(base.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: base.safetyCheckpointId }
        : {}),
      ...(base.checkpointId !== undefined
        ? { checkpointId: base.checkpointId }
        : {}),
      ...(base.approval !== undefined ? { approval: base.approval } : {}),
    };
  }
  if (status === "conflict") {
    return {
      status: "conflict",
      reason: record.reason,
      error: record.error ?? {
        code: "apply_conflict",
        message: "The interrupted apply could not be recovered safely.",
        details: { cause: "apply_interrupted" },
      },
      conflictRef: record.conflictRef ?? null,
      worktreePreserved: record.worktreePreserved ?? true,
      ...(base.applySequence !== undefined
        ? { applySequence: base.applySequence }
        : {}),
      ...(record.preTree !== undefined || base.preTree !== undefined
        ? { preTree: record.preTree ?? base.preTree }
        : {}),
      ...(record.postTree !== undefined || base.postTree !== undefined
        ? { postTree: record.postTree ?? base.postTree }
        : {}),
      ...(record.preFingerprint !== undefined ||
      base.preFingerprint !== undefined
        ? { preFingerprint: record.preFingerprint ?? base.preFingerprint }
        : {}),
      ...(record.postFingerprint !== undefined ||
      base.postFingerprint !== undefined
        ? {
            postFingerprint: record.postFingerprint ?? base.postFingerprint,
          }
        : {}),
      ...(record.filesChanged !== undefined || base.filesChanged !== undefined
        ? { filesChanged: record.filesChanged ?? base.filesChanged }
        : {}),
      ...(base.patchRef !== undefined ? { patchRef: base.patchRef } : {}),
      ...(base.patchHash !== undefined ? { patchHash: base.patchHash } : {}),
      ...(base.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: base.safetyCheckpointId }
        : {}),
      ...(base.checkpointId !== undefined
        ? { checkpointId: base.checkpointId }
        : {}),
      ...(base.approval !== undefined ? { approval: base.approval } : {}),
    };
  }
  return {
    status: "failed",
    reason: record.reason,
    error: record.error ?? {
      code: "apply_failed",
      message: "The interrupted apply failed during recovery.",
      details: { cause: "recovery_failed" },
    },
    conflictRef: null,
    worktreePreserved: record.worktreePreserved ?? true,
    ...(base.applySequence !== undefined
      ? { applySequence: base.applySequence }
      : {}),
    ...(record.preTree !== undefined || base.preTree !== undefined
      ? { preTree: record.preTree ?? base.preTree }
      : {}),
    ...(record.postTree !== undefined || base.postTree !== undefined
      ? { postTree: record.postTree ?? base.postTree }
      : {}),
    ...(record.preFingerprint !== undefined || base.preFingerprint !== undefined
      ? { preFingerprint: record.preFingerprint ?? base.preFingerprint }
      : {}),
    ...(record.postFingerprint !== undefined ||
    base.postFingerprint !== undefined
      ? { postFingerprint: record.postFingerprint ?? base.postFingerprint }
      : {}),
    ...(record.filesChanged !== undefined || base.filesChanged !== undefined
      ? { filesChanged: record.filesChanged ?? base.filesChanged }
      : {}),
    ...(base.patchRef !== undefined ? { patchRef: base.patchRef } : {}),
    ...(base.patchHash !== undefined ? { patchHash: base.patchHash } : {}),
    ...(base.safetyCheckpointId !== undefined
      ? { safetyCheckpointId: base.safetyCheckpointId }
      : {}),
    ...(base.checkpointId !== undefined
      ? { checkpointId: base.checkpointId }
      : {}),
    ...(base.approval !== undefined ? { approval: base.approval } : {}),
  };
}

function walkApplyRollback(
  record: Extract<GraphRecord, { type: "apply_rollback_finished" }>,
  state: WalkState,
  plan: ReconstructedPlan,
): string | undefined {
  if (state.finalRecord === undefined) {
    return `Node "${record.nodeId}" has a rollback audit record before graph_finished.`;
  }
  const planNode = plan.nodes.find((node) => node.id === record.nodeId);
  if (planNode?.type !== "implementer") {
    return `Rollback audit references unknown node "${record.nodeId}".`;
  }
  const tracker = state.trackers.get(record.nodeId);
  const finish = tracker?.finish;
  if (finish?.status !== "completed") {
    return `Rollback audit references node "${record.nodeId}" without a completed finish.`;
  }
  const attempt = applyAttemptFor(state, record.nodeId, finish.attempt);
  if (attempt?.state !== "terminal" || attempt.terminal?.status !== "applied") {
    return `Rollback audit references node "${record.nodeId}" without an applied outcome.`;
  }
  if (attempt.applyId !== record.applyId) {
    return `Rollback audit references a different apply for node "${record.nodeId}".`;
  }
  const sequence = attempt.terminal.applySequence;
  const [from, to] = record.applySequenceRange;
  if (sequence === undefined || from > sequence || to < sequence || from > to) {
    return `Rollback audit for node "${record.nodeId}" has a sequence range outside its apply.`;
  }
  return undefined;
}

function noStartFinishViolation(
  nodeId: string,
  record: Extract<GraphRecord, { type: "node_finished" }>,
): string | undefined {
  if (
    record.worktreePreserved !== undefined ||
    record.liveTranscriptPath !== undefined
  ) {
    return `Node "${nodeId}" has worktree finish facts without a start record.`;
  }
  if (record.status === "completed") {
    return `Node "${nodeId}" completed without a start record.`;
  }
  if (record.status === "failed" && !isProvisioningFailure(record)) {
    return `Node "${nodeId}" failed without a start outside execution-root provisioning.`;
  }
  if (record.status === "budget_exceeded" && !isGraphBudgetExceeded(record)) {
    return `Node "${nodeId}" exceeded budget without a start outside the graph budget.`;
  }
  return undefined;
}

function isProvisioningFailure(
  record: Extract<GraphRecord, { type: "node_finished" }>,
): boolean {
  return (
    record.error?.code === "worktree_creation_failed" ||
    record.error?.code === "execution_root_failed" ||
    record.error?.code === "worktree_error"
  );
}

function isGraphBudgetExceeded(
  record: Extract<GraphRecord, { type: "node_finished" }>,
): boolean {
  return (
    record.reason === "graph_tokens" ||
    record.reason === "graph_time" ||
    record.error?.code === "graph_budget_exceeded"
  );
}

interface EffectiveDerivation {
  readonly nodes: ReconstructedNode[];
  readonly applySequence?: number;
  readonly safetyCheckpointId?: string;
}

function deriveEffectiveState(
  plan: ReconstructedPlan,
  state: WalkState,
): EffectiveDerivation {
  const pendingMode = plan.applyMode === "pending";
  const nodes = new Map<string, ReconstructedNode>();

  for (const planNode of plan.nodes) {
    const tracker = state.trackers.get(planNode.id);
    if (!tracker) {
      continue;
    }
    if (tracker.finish) {
      const finish = tracker.finish;
      const node = finishedNode(
        planNode,
        finish,
        tracker.starts.get(finish.attempt),
      );
      nodes.set(
        planNode.id,
        pendingMode ? applyPendingModeNode(planNode, node, state) : node,
      );
    } else if (tracker.starts.size > 0) {
      const attempt = Math.max(...tracker.starts.keys());
      const node = interruptedNode(
        planNode,
        attempt,
        tracker.starts.get(attempt),
      );
      nodes.set(
        planNode.id,
        pendingMode ? applyPendingModeNode(planNode, node, state) : node,
      );
    }
  }

  // Unresolved never-started nodes whose dependency failed or whose apply
  // outcome blocks dependents become blocked; blockedness propagates.
  let changed = true;
  while (changed) {
    changed = false;
    for (const planNode of plan.nodes) {
      if (nodes.has(planNode.id)) {
        continue;
      }
      const blockers = blockersOf(planNode, nodes);
      if (blockers.length === 0) {
        continue;
      }
      const blocked = blockedNode(planNode, blockers);
      nodes.set(
        planNode.id,
        pendingMode
          ? withSkippedApply(planNode, blocked, "node_blocked")
          : blocked,
      );
      changed = true;
    }
  }

  for (const planNode of plan.nodes) {
    if (!nodes.has(planNode.id)) {
      const node = interruptedNode(planNode, null, undefined);
      nodes.set(
        planNode.id,
        pendingMode
          ? withSkippedApply(planNode, node, "node_interrupted")
          : node,
      );
    }
  }

  const result = plan.nodes.map((planNode) => {
    const node = nodes.get(planNode.id);
    if (!node) {
      throw new Error(`Reconstruction lost node "${planNode.id}".`);
    }
    if (node.status !== "blocked" || node.blockedBy !== undefined) {
      return node;
    }
    const blockers = blockersOf(planNode, nodes);
    if (blockers.length === 0) {
      return node;
    }
    return { ...node, blockedBy: blockers, error: blockedError(blockers) };
  });

  return {
    nodes: result,
    ...(state.applySequence > 0 ? { applySequence: state.applySequence } : {}),
    ...(state.safetyCheckpointId !== undefined
      ? { safetyCheckpointId: state.safetyCheckpointId }
      : {}),
  };
}

/**
 * Assigns the effective Stage 5 apply facts to one reconstructed node. Nodes
 * that never reached completion do not owe a terminal apply outcome.
 */
function applyPendingModeNode(
  planNode: PlanStartedNode,
  node: ReconstructedNode,
  state: WalkState,
): ReconstructedNode {
  if (planNode.type !== "implementer") {
    return withApply(node, {
      status: "not_applicable",
      error: null,
      conflictRef: null,
    });
  }
  if (node.status !== "completed") {
    // The graph budget refuses unstarted nodes before they owe an apply.
    if (
      node.status === "budget_exceeded" &&
      !node.started &&
      node.error?.code === "graph_budget_exceeded"
    ) {
      return withApply(node, {
        status: "not_applicable",
        error: null,
        conflictRef: null,
      });
    }
    const reason = skippedApplyReasonFor(node);
    return withApply(node, {
      status: "skipped",
      ...(reason !== undefined ? { reason } : {}),
      error: null,
      conflictRef: null,
    });
  }
  const tracker =
    node.attempt === null
      ? undefined
      : state.applyTrackers.get(`${node.id}\0${node.attempt}`);
  const latest = latestAttempt(tracker);
  if (latest === undefined) {
    return {
      ...node,
      apply: { status: "pending", error: null, conflictRef: null },
      applyEvidence: {
        applyAttempt: 1,
        status: "pending",
        state: "pending",
        error: null,
        conflictRef: null,
        worktreePreserved: true,
      },
    };
  }
  if (latest.state === "terminal" && latest.terminal !== undefined) {
    const terminal = latest.terminal;
    const apply: ReconstructedApply = {
      status: terminal.status,
      ...(terminal.reason !== undefined ? { reason: terminal.reason } : {}),
      error: terminal.error,
      conflictRef: terminal.conflictRef,
    };
    const evidence: ReconstructedApplyEvidence = {
      applyAttempt: latest.applyAttempt,
      applyId: latest.applyId,
      ...(terminal.applySequence !== undefined
        ? { applySequence: terminal.applySequence }
        : {}),
      status: terminal.status,
      state: "terminal",
      ...(terminal.reason !== undefined ? { reason: terminal.reason } : {}),
      error: terminal.error,
      conflictRef: terminal.conflictRef,
      worktreePreserved: terminal.worktreePreserved,
      ...(terminal.preTree !== undefined ? { preTree: terminal.preTree } : {}),
      ...(terminal.postTree !== undefined
        ? { postTree: terminal.postTree }
        : {}),
      ...(terminal.preFingerprint !== undefined
        ? { preFingerprint: terminal.preFingerprint }
        : {}),
      ...(terminal.postFingerprint !== undefined
        ? { postFingerprint: terminal.postFingerprint }
        : {}),
      ...(terminal.patchHash !== undefined
        ? { patchHash: terminal.patchHash }
        : {}),
      ...(terminal.patchRef !== undefined
        ? { patchRef: terminal.patchRef }
        : {}),
      ...(terminal.filesChanged !== undefined
        ? { filesChanged: terminal.filesChanged }
        : {}),
      ...(terminal.durationMs !== undefined
        ? { durationMs: terminal.durationMs }
        : {}),
      ...(terminal.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: terminal.safetyCheckpointId }
        : {}),
      ...(terminal.checkpointId !== undefined
        ? { checkpointId: terminal.checkpointId }
        : {}),
      ...(terminal.approval !== undefined
        ? { approval: terminal.approval }
        : {}),
    };
    return {
      ...node,
      ...(node.worktree
        ? {
            worktree: {
              ...node.worktree,
              status: terminal.worktreePreserved ? "preserved" : "removed",
            },
          }
        : {}),
      apply,
      applyEvidence: evidence,
    };
  }
  const pendingState =
    latest.state === "pending_retry"
      ? "pending_retry"
      : latest.state === "prepared"
        ? "prepared"
        : "running";
  const evidence: ReconstructedApplyEvidence = {
    applyAttempt: latest.applyAttempt,
    applyId: latest.applyId,
    ...(latest.started?.applySequence !== undefined
      ? { applySequence: latest.started.applySequence }
      : {}),
    status: "pending",
    state: pendingState,
    error: null,
    conflictRef: null,
    worktreePreserved: latest.pendingRecovery?.worktreePreserved ?? true,
    ...(latest.prepared?.preTree !== undefined
      ? { preTree: latest.prepared.preTree }
      : {}),
    ...(latest.prepared?.mergedTree !== undefined
      ? { postTree: latest.prepared.mergedTree }
      : {}),
    ...(latest.prepared?.preFingerprint !== undefined
      ? { preFingerprint: latest.prepared.preFingerprint }
      : latest.started?.preFingerprint !== undefined
        ? { preFingerprint: latest.started.preFingerprint }
        : {}),
    ...(latest.prepared?.postFingerprint !== undefined
      ? { postFingerprint: latest.prepared.postFingerprint }
      : {}),
    ...(latest.prepared?.patchHash !== undefined
      ? { patchHash: latest.prepared.patchHash }
      : {}),
    ...(latest.started?.patchRef !== undefined
      ? { patchRef: latest.started.patchRef }
      : {}),
    ...(latest.prepared?.filesChanged !== undefined
      ? { filesChanged: latest.prepared.filesChanged }
      : {}),
    ...(latest.started?.safetyCheckpointId !== undefined
      ? { safetyCheckpointId: latest.started.safetyCheckpointId }
      : {}),
    ...(latest.started?.approval !== undefined
      ? { approval: latest.started.approval }
      : {}),
    ...(latest.pendingRecovery !== undefined
      ? { pendingRecoveryReason: latest.pendingRecovery.reason }
      : {}),
  };
  return {
    ...node,
    apply: { status: "pending", error: null, conflictRef: null },
    applyEvidence: evidence,
  };
}

function withApply(
  node: ReconstructedNode,
  apply: ReconstructedApply,
): ReconstructedNode {
  return { ...node, apply };
}

function withSkippedApply(
  planNode: PlanStartedNode,
  node: ReconstructedNode,
  reason: string,
): ReconstructedNode {
  if (planNode.type !== "implementer") {
    return withApply(node, {
      status: "not_applicable",
      error: null,
      conflictRef: null,
    });
  }
  return withApply(node, {
    status: "skipped",
    reason,
    error: null,
    conflictRef: null,
  });
}

function skippedApplyReasonFor(node: ReconstructedNode): string | undefined {
  switch (node.status) {
    case "failed":
      return "node_failed";
    case "budget_exceeded":
      return "node_budget_exceeded";
    case "blocked":
      return "node_blocked";
    case "cancelled":
      return node.started ? "node_not_completed" : "node_cancelled";
    case "interrupted":
      return "node_interrupted";
    default:
      return undefined;
  }
}

function dependencyBlocks(dependency: ReconstructedNode): boolean {
  if (nodeStatusBlocksDependents(dependency.status)) {
    return true;
  }
  if (dependency.status !== "completed" || dependency.apply === undefined) {
    return false;
  }
  const status = dependency.apply.status;
  return applyStatusBlocksDependents(status, dependency.apply.reason);
}

function blockersOf(
  planNode: PlanStartedNode,
  nodes: ReadonlyMap<string, ReconstructedNode>,
): string[] {
  return planNode.dependsOn.filter((dependencyId) => {
    const dependency = nodes.get(dependencyId);
    return dependency !== undefined && dependencyBlocks(dependency);
  });
}

function finishedNode(
  planNode: PlanStartedNode,
  finish: Extract<GraphRecord, { type: "node_finished" }>,
  start: { startedAt: string; worktree?: NodeWorktreeFacts } | undefined,
): ReconstructedNode {
  const isBlocked = finish.status === "blocked";
  const blockedBy =
    isBlocked && finish.blockedBy !== undefined
      ? [...finish.blockedBy]
      : undefined;
  const worktree: NodeWorktreeEvidence | undefined = toWorktreeEvidence(
    start?.worktree,
    finish.worktreePreserved === false ? "removed" : "preserved",
  );
  return {
    id: planNode.id,
    type: planNode.type,
    status: finish.status,
    attempt: finish.attempt,
    started: start !== undefined,
    usage: finish.usage,
    // A node that never started has no effective attempt timings, matching
    // the live Graph result for blocked, cancelled, and budget-refused nodes.
    timings: start
      ? {
          startedAt: finish.startedAt ?? start.startedAt,
          finishedAt: finish.finishedAt,
          durationMs: finish.durationMs,
        }
      : { startedAt: null, finishedAt: null, durationMs: null },
    transcriptPath: finish.transcriptPath ?? null,
    ...(finish.liveTranscriptPath !== undefined
      ? { liveTranscriptPath: finish.liveTranscriptPath }
      : {}),
    ...(worktree ? { worktree } : {}),
    ...(start?.worktree ? { worktreeFacts: { ...start.worktree } } : {}),
    envelope: finish.envelope ?? null,
    error: finish.error ?? (isBlocked ? blockedError(blockedBy ?? []) : null),
    ...(finish.reason !== undefined ? { reason: finish.reason } : {}),
    ...(isBlocked && blockedBy !== undefined ? { blockedBy } : {}),
    recordedFinish: true,
    finishedSeq: finish.graphSeq,
  };
}

function interruptedNode(
  planNode: PlanStartedNode,
  attempt: number | null,
  start: { startedAt: string; worktree?: NodeWorktreeFacts } | undefined,
): ReconstructedNode {
  const worktree = toWorktreeEvidence(start?.worktree, "preserved");
  return {
    id: planNode.id,
    type: planNode.type,
    status: "interrupted",
    attempt,
    started: start !== undefined,
    usage: emptyUsage(),
    timings: {
      startedAt: start?.startedAt ?? null,
      finishedAt: null,
      durationMs: null,
    },
    transcriptPath: null,
    ...(worktree ? { worktree } : {}),
    ...(start?.worktree ? { worktreeFacts: { ...start.worktree } } : {}),
    envelope: null,
    error: INTERRUPTED_ERROR,
    recordedFinish: false,
  };
}

function toWorktreeEvidence(
  facts: NodeWorktreeFacts | undefined,
  status: NodeWorktreeEvidence["status"],
): NodeWorktreeEvidence | undefined {
  if (
    facts === undefined ||
    !isSafeRelativePosixPath(facts.path, {
      maxLength: MAX_WORKTREE_RELATIVE_PATH,
    }) ||
    !isBaselineFingerprint(facts.baselineFingerprint)
  ) {
    return undefined;
  }
  return {
    path: facts.path,
    baselineFingerprint: facts.baselineFingerprint,
    status,
  };
}

function blockedNode(
  planNode: PlanStartedNode,
  blockers: readonly string[],
): ReconstructedNode {
  return {
    id: planNode.id,
    type: planNode.type,
    status: "blocked",
    attempt: null,
    started: false,
    usage: emptyUsage(),
    timings: { startedAt: null, finishedAt: null, durationMs: null },
    transcriptPath: null,
    envelope: null,
    error: blockedError(blockers),
    blockedBy: blockers,
    recordedFinish: false,
  };
}

function blockedError(upstreamIds: readonly string[]): NodeError {
  return {
    code: "blocked_by_dependency",
    message: "Node was blocked by an upstream dependency.",
    ...(upstreamIds.length > 0
      ? { details: { upstreamIds: [...upstreamIds] } }
      : {}),
  };
}

function toNodeInputs(
  planNodes: readonly PlanStartedNode[],
  effective: readonly ReconstructedNode[],
) {
  const byId = new Map(effective.map((node) => [node.id, node]));
  return planNodes.map((planNode) => {
    const node = byId.get(planNode.id);
    if (!node) {
      throw new Error(`Reconstruction lost node "${planNode.id}".`);
    }
    return {
      id: node.id,
      type: node.type,
      status: node.status,
      apply: node.apply
        ? {
            status: node.apply.status,
            ...(node.apply.reason !== undefined
              ? { reason: node.apply.reason }
              : {}),
            error: node.apply.error,
            conflictRef: node.apply.conflictRef,
          }
        : {
            status: "not_applicable" as const,
            error: null,
            conflictRef: null,
          },
      usage: node.usage,
      timings: node.timings,
      transcriptPath: node.transcriptPath,
      ...(node.worktree ? { worktree: { ...node.worktree } } : {}),
      envelope: node.envelope,
      error: node.error,
      ...(node.blockedBy !== undefined
        ? { blockedBy: [...node.blockedBy] }
        : {}),
    };
  });
}

/**
 * Terminal statuses consistent with the reconstructed facts. Interrupted
 * nodes and an all-terminal cancel resume finalize cancelled; cancellation
 * requested during a live attempt only yields cancelled when the sweep
 * actually marked a node cancelled.
 */
function recomputedFinalStatuses(
  nodes: readonly ReconstructedNode[],
  cancelResumeAttempt: boolean,
): readonly LiveGraphStatus[] {
  if (nodes.some((node) => node.status === "interrupted")) {
    return cancelResumeAttempt ? ["cancelled"] : [];
  }
  if (
    cancelResumeAttempt ||
    nodes.some((node) => node.status === "cancelled")
  ) {
    return ["cancelled"];
  }
  const completed = nodes.filter((node) => node.status === "completed").length;
  const natural: LiveGraphStatus =
    completed === 0
      ? "failed"
      : nodes.every((node) => nodeSucceeded(node))
        ? "completed"
        : "partial";
  return [natural];
}

function nodeSucceeded(node: ReconstructedNode): boolean {
  if (node.status !== "completed") {
    return false;
  }
  const apply = node.apply;
  return apply === undefined
    ? true
    : applyStatusSucceeded(apply.status, apply.reason);
}

function sumUsage(
  finishes: readonly Extract<GraphRecord, { type: "node_finished" }>[],
): Usage {
  let usage = emptyUsage();
  for (const finish of finishes) {
    usage = addUsage(usage, finish.usage);
  }
  return usage;
}

function currentAttemptTimings(
  startedAt: string,
  finishedAt: string,
): GraphTimings {
  const startedMs = Date.parse(startedAt);
  const finishedMs = Date.parse(finishedAt);
  const durationMs =
    Number.isFinite(startedMs) && Number.isFinite(finishedMs)
      ? Math.max(0, finishedMs - startedMs)
      : 0;
  return { startedAt, finishedAt, durationMs };
}

function rejectedResult(
  planId: string,
  record: Extract<GraphRecord, { type: "plan_rejected" }>,
  warnings: readonly string[],
): ReconstructedGraph {
  const projection = projectRejection(planId, record.errors);
  const result: RejectionEnvelope = {
    ...projection.envelope,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  };
  return {
    planId,
    status: "rejected",
    graphAttempt: record.graphAttempt,
    resumable: false,
    resumeAction: "continue",
    result,
    warnings: [...warnings],
  };
}

function unsupportedResult(
  planId: string,
  records: readonly ScannedDelegationRecord[],
  unsupported: readonly UnsupportedGraphRecord[],
  warnings: readonly string[],
): ReconstructedGraph {
  const recordVersion = Math.max(
    ...unsupported.map((record) => record.recordVersion),
  );
  const graphAttempt = maxGraphAttempt(records);
  const result: UnsupportedGraphResult = {
    status: "unsupported",
    planId,
    recordVersion,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  };
  return {
    planId,
    status: "unsupported",
    graphAttempt,
    resumable: false,
    resumeAction: "continue",
    result,
    warnings: [...warnings],
  };
}

function noneResult(
  planId: string,
  warnings: readonly string[],
): ReconstructedGraph {
  const result: NoneGraphResult = {
    status: "none",
    planId,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  };
  return {
    planId,
    status: "none",
    graphAttempt: 0,
    resumable: false,
    resumeAction: "continue",
    result,
    warnings: [...warnings],
  };
}

interface CorruptInput {
  planId: string;
  records: readonly ScannedDelegationRecord[];
  reason: CorruptionReason;
  scanWarnings: readonly string[];
  nodes?: readonly ReconstructedNode[];
}

function buildCorruptGraph(input: CorruptInput): ReconstructedGraph {
  const graphRecords = input.records.filter(isGraphRecord);
  const planStarted = graphRecords.find(
    (record) => record.type === "plan_started",
  );
  const validPlan =
    planStarted !== undefined &&
    planStarted.type === "plan_started" &&
    validatePlanRecord(planStarted) === undefined
      ? toReconstructedPlan(planStarted)
      : undefined;
  const active = graphRecords;
  const nodes =
    input.nodes ??
    (validPlan ? buildLenientNodes(validPlan.nodes, active) : []);
  const usage = sumUsage(
    active.filter(
      (record): record is Extract<GraphRecord, { type: "node_finished" }> =>
        record.type === "node_finished",
    ),
  );
  const timings = corruptTimings(active);
  const warnings = [...input.scanWarnings];
  const result = projectGraphResult({
    planId: input.planId,
    status: "interrupted",
    usage,
    timings,
    nodes:
      validPlan && nodes.length > 0 ? toNodeInputs(validPlan.nodes, nodes) : [],
    ...(warnings.length > 0 ? { warnings } : {}),
  });
  const maxSeq = maxGraphSeq(input.records);
  const hasCancel = active.some(
    (record) =>
      record.type === "cancel_requested" ||
      (record.type === "graph_resumed" && record.resumeAction === "cancel"),
  );
  return {
    planId: input.planId,
    status: "interrupted",
    graphAttempt: Math.max(1, maxGraphAttempt(input.records)),
    resumable: false,
    resumeAction: hasCancel ? "cancel" : "continue",
    reason: input.reason,
    result,
    warnings,
    nodes: validPlan ? nodes : undefined,
    ...(validPlan ? { plan: validPlan } : {}),
    ...(maxSeq > 0 ? { nextGraphSeq: maxSeq + 1 } : {}),
  };
}

function buildLenientNodes(
  planNodes: readonly PlanStartedNode[],
  active: readonly GraphRecord[],
): ReconstructedNode[] {
  const startedByNode = new Map<
    string,
    Extract<GraphRecord, { type: "node_started" }>[]
  >();
  const finishByNode = new Map<
    string,
    Extract<GraphRecord, { type: "node_finished" }>[]
  >();
  for (const record of active) {
    if (record.type === "node_started") {
      const list = startedByNode.get(record.nodeId) ?? [];
      list.push(record);
      startedByNode.set(record.nodeId, list);
    } else if (record.type === "node_finished") {
      const list = finishByNode.get(record.nodeId) ?? [];
      list.push(record);
      finishByNode.set(record.nodeId, list);
    }
  }
  return planNodes.map((planNode) => {
    const finishes = finishByNode.get(planNode.id) ?? [];
    const starts = startedByNode.get(planNode.id) ?? [];
    const finish = finishes.reduce<
      Extract<GraphRecord, { type: "node_finished" }> | undefined
    >(
      (best, candidate) =>
        !best ||
        candidate.attempt > best.attempt ||
        (candidate.attempt === best.attempt &&
          candidate.graphSeq >= best.graphSeq)
          ? candidate
          : best,
      undefined,
    );
    if (finish) {
      const start = starts.find(
        (candidate) => candidate.attempt === finish.attempt,
      );
      return finishedNode(planNode, finish, start);
    }
    const start = starts.reduce<
      Extract<GraphRecord, { type: "node_started" }> | undefined
    >(
      (best, candidate) =>
        !best || candidate.attempt > best.attempt ? candidate : best,
      undefined,
    );
    return interruptedNode(planNode, start?.attempt ?? null, start);
  });
}

function corruptTimings(active: readonly GraphRecord[]): GraphTimings {
  const sorted = [...active].sort(
    (left, right) => left.graphSeq - right.graphSeq,
  );
  const first = sorted[0];
  const last = sorted.at(-1);
  const startedAt = first && isIsoTime(first.at) ? first.at : EPOCH;
  const finishedAt = last && isIsoTime(last.at) ? last.at : startedAt;
  return currentAttemptTimings(startedAt, finishedAt);
}

function toReconstructedPlan(
  record: Extract<GraphRecord, { type: "plan_started" }>,
): ReconstructedPlan {
  return {
    nodes: record.nodes,
    budgets: record.budgets,
    permissionMode: record.permissionMode,
    isolationMode: record.isolationMode,
    ...(record.isolationSource !== undefined
      ? { isolationSource: record.isolationSource }
      : {}),
    ...(record.baseline !== undefined
      ? { baseline: { ...record.baseline } }
      : {}),
    ...(record.applyMode !== undefined ? { applyMode: record.applyMode } : {}),
    ...(record.taskCallId !== undefined
      ? { taskCallId: record.taskCallId }
      : {}),
    warnings: record.warnings ?? [],
  };
}

function validatePlanRecord(
  record: Extract<GraphRecord, { type: "plan_started" }>,
): string | undefined {
  const nodeError = validatePlanNodes(record.nodes);
  if (nodeError !== undefined) {
    return nodeError;
  }
  if (record.isolationMode === "worktree" && record.baseline === undefined) {
    return "worktree plan is missing baseline facts";
  }
  if (
    record.applyMode === "pending" &&
    (record.isolationMode !== "worktree" ||
      record.baseline === undefined ||
      !record.nodes.some((node) => node.type === "implementer"))
  ) {
    return "pending apply mode requires a worktree plan with an implementer";
  }
  return undefined;
}

function validatePlanNodes(
  nodes: readonly PlanStartedNode[],
): string | undefined {
  if (nodes.length === 0) {
    return "plan has no nodes";
  }
  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) {
      return `duplicate node id "${node.id}"`;
    }
    ids.add(node.id);
  }
  for (const node of nodes) {
    for (const dependencyId of node.dependsOn) {
      if (dependencyId === node.id) {
        return `node "${node.id}" depends on itself`;
      }
      if (!ids.has(dependencyId)) {
        return `node "${node.id}" has unknown dependency "${dependencyId}"`;
      }
    }
  }
  return hasCycle(nodes) ? "plan dependencies contain a cycle" : undefined;
}

function hasCycle(nodes: readonly PlanStartedNode[]): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string): boolean => {
    const status = state.get(id);
    if (status === "visiting") {
      return true;
    }
    if (status === "done") {
      return false;
    }
    state.set(id, "visiting");
    for (const dependencyId of byId.get(id)?.dependsOn ?? []) {
      if (visit(dependencyId)) {
        return true;
      }
    }
    state.set(id, "done");
    return false;
  };
  return nodes.some((node) => visit(node.id));
}

function maxGraphAttempt(records: readonly ScannedDelegationRecord[]): number {
  let max = 0;
  for (const record of records) {
    const attempt = envelopePosition(record).graphAttempt;
    if (Number.isInteger(attempt) && attempt > max) {
      max = attempt;
    }
  }
  return max;
}

function maxGraphSeq(records: readonly ScannedDelegationRecord[]): number {
  let max = 0;
  for (const record of records) {
    const seq = envelopePosition(record).graphSeq;
    if (Number.isInteger(seq) && seq > max) {
      max = seq;
    }
  }
  return max;
}

function envelopePosition(record: ScannedDelegationRecord): {
  graphAttempt: number;
  graphSeq: number;
} {
  if (isIgnoredRecord(record)) {
    return { graphAttempt: record.graphAttempt, graphSeq: record.graphSeq };
  }
  if (isMalformedRecord(record)) {
    return {
      graphAttempt: record.graphAttempt ?? 0,
      graphSeq: record.graphSeq ?? 0,
    };
  }
  if (record.recordVersion !== RECORD_VERSION) {
    return {
      graphAttempt: record.graphAttempt ?? 0,
      graphSeq: record.graphSeq ?? 0,
    };
  }
  const graphRecord = record as GraphRecord;
  return {
    graphAttempt: graphRecord.graphAttempt,
    graphSeq: graphRecord.graphSeq,
  };
}

function isGraphRecord(record: ScannedDelegationRecord): record is GraphRecord {
  return (
    !isIgnoredRecord(record) &&
    !isMalformedRecord(record) &&
    record.recordVersion === RECORD_VERSION
  );
}

function isUnsupportedRecord(
  record: ScannedDelegationRecord,
): record is UnsupportedGraphRecord {
  return (
    !isIgnoredRecord(record) &&
    !isMalformedRecord(record) &&
    record.recordVersion !== RECORD_VERSION
  );
}

function isIgnoredRecord(
  record: ScannedDelegationRecord,
): record is IgnoredGraphRecord {
  return "ignored" in record && record.ignored === true;
}

function isMalformedRecord(
  record: ScannedDelegationRecord,
): record is MalformedGraphRecord {
  return "malformed" in record && record.malformed === true;
}

function isStateDelegationType(
  type: string,
): type is StateDelegationRecordType {
  return (STATE_DELEGATION_TYPES as readonly string[]).includes(type);
}

function isApplyDelegationType(
  type: string,
): type is ApplyDelegationRecordType {
  return (APPLY_RECORD_TYPES as readonly string[]).includes(type);
}

function isIgnoredDelegationType(
  type: string,
): type is IgnoredDelegationRecordType {
  return (IGNORED_DELEGATION_TYPES as readonly string[]).includes(type);
}

function isApplyStatusValue(value: unknown): value is ApplyStatus {
  return (
    typeof value === "string" &&
    (APPLY_STATUSES as readonly string[]).includes(value)
  );
}

function isLiveGraphStatus(status: string): status is LiveGraphStatus {
  return (LIVE_GRAPH_STATUSES as readonly string[]).includes(status);
}

interface ParsedEnvelope {
  recordVersion: typeof RECORD_VERSION;
  planId: string;
  graphAttempt: number;
  graphSeq: number;
  at: string;
}

function parseEnvelope(
  raw: Record<string, unknown>,
  planId: string,
): ParsedEnvelope | undefined {
  if (
    !isPositiveInteger(raw.graphAttempt) ||
    !isPositiveInteger(raw.graphSeq) ||
    !isIsoTime(raw.at)
  ) {
    return undefined;
  }
  return {
    recordVersion: RECORD_VERSION,
    planId,
    graphAttempt: raw.graphAttempt,
    graphSeq: raw.graphSeq,
    at: raw.at,
  };
}

type NormalizedBody =
  | Omit<Extract<GraphRecord, { type: "plan_started" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "plan_rejected" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "node_started" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "node_finished" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "graph_finished" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "graph_resumed" }>, keyof ParsedEnvelope>
  | Omit<
      Extract<GraphRecord, { type: "cancel_requested" }>,
      keyof ParsedEnvelope
    >
  | Omit<Extract<GraphRecord, { type: "apply_started" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "apply_prepared" }>, keyof ParsedEnvelope>
  | Omit<Extract<GraphRecord, { type: "apply_finished" }>, keyof ParsedEnvelope>
  | Omit<
      Extract<GraphRecord, { type: "apply_recovered" }>,
      keyof ParsedEnvelope
    >
  | Omit<
      Extract<GraphRecord, { type: "apply_rollback_finished" }>,
      keyof ParsedEnvelope
    >;

function parseRecordBody(
  type: StateDelegationRecordType,
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  switch (type) {
    case "plan_started":
      return parsePlanStarted(raw);
    case "plan_rejected":
      return parsePlanRejected(raw);
    case "node_started":
      return parseNodeStarted(raw);
    case "node_finished":
      return parseNodeFinished(raw);
    case "graph_finished":
      return parseGraphFinished(raw);
    case "graph_resumed":
      return parseGraphResumed(raw);
    case "cancel_requested":
      return parseCancelRequested(raw);
    case "apply_started":
      return parseApplyStarted(raw);
    case "apply_prepared":
      return parseApplyPrepared(raw);
    case "apply_finished":
      return parseApplyFinished(raw);
    case "apply_recovered":
      return parseApplyRecovered(raw);
    case "apply_rollback_finished":
      return parseApplyRollbackFinished(raw);
  }
}

function parsePlanStarted(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    raw.protocolVersion !== 1 ||
    !isPermissionMode(raw.permissionMode) ||
    !isIsolationMode(raw.isolationMode) ||
    !isRecord(raw.budgets) ||
    !isNonNegativeNumber(raw.budgets.tokens) ||
    !isNonNegativeNumber(raw.budgets.timeMs) ||
    !Array.isArray(raw.nodes) ||
    raw.nodes.length === 0 ||
    !raw.nodes.every(parsePlanStartedNode)
  ) {
    return undefined;
  }
  if (
    raw.isolationSource !== undefined &&
    typeof raw.isolationSource !== "string"
  ) {
    return undefined;
  }
  if (raw.warnings !== undefined && !isStringArray(raw.warnings)) {
    return undefined;
  }
  if (
    raw.applyMode !== undefined &&
    raw.applyMode !== "pending" &&
    raw.applyMode !== "not_applicable"
  ) {
    return undefined;
  }
  if (raw.taskCallId !== undefined && typeof raw.taskCallId !== "string") {
    return undefined;
  }
  const baseline = parseBaselineFacts(raw.baseline);
  return {
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: raw.permissionMode,
    isolationMode: raw.isolationMode,
    ...(typeof raw.isolationSource === "string"
      ? { isolationSource: raw.isolationSource }
      : {}),
    ...(Array.isArray(raw.warnings)
      ? { warnings: [...(raw.warnings as string[])] }
      : {}),
    ...(raw.applyMode === "pending" || raw.applyMode === "not_applicable"
      ? { applyMode: raw.applyMode }
      : {}),
    ...(typeof raw.taskCallId === "string"
      ? { taskCallId: raw.taskCallId }
      : {}),
    ...(baseline ? { baseline } : {}),
    budgets: {
      tokens: raw.budgets.tokens,
      timeMs: raw.budgets.timeMs,
    },
    nodes: (raw.nodes as unknown[]).map((node) => {
      const planNode = node as Record<string, unknown>;
      return {
        id: planNode.id as string,
        type: planNode.type as SubagentType,
        dependsOn: [...(planNode.dependsOn as string[])],
        prompt: planNode.prompt as string,
      };
    }),
  };
}

function parsePlanRejected(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    (raw.stage !== "validation" && raw.stage !== "preflight") ||
    !Array.isArray(raw.errors) ||
    raw.errors.length === 0
  ) {
    return undefined;
  }
  const errors: RejectionIssue[] = [];
  for (const error of raw.errors) {
    const issue = parseRejectionIssue(error);
    if (!issue) {
      return undefined;
    }
    errors.push(issue);
  }
  return {
    type: "plan_rejected",
    stage: raw.stage as PlanRejectionStage,
    errors,
  };
}

function parseNodeStarted(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    typeof raw.nodeId !== "string" ||
    !isPositiveInteger(raw.attempt) ||
    !isSubagentType(raw.subagentType) ||
    (raw.kind !== "read-only" && raw.kind !== "implementer") ||
    (raw.resumed !== undefined && typeof raw.resumed !== "boolean") ||
    !isIsoTime(raw.startedAt)
  ) {
    return undefined;
  }
  const worktree =
    raw.worktree === undefined
      ? undefined
      : (parseNodeWorktreeFacts(raw.worktree) ?? {
          path: "",
          nodeBaselineTree: "",
          baselineFingerprint: "",
        });
  return {
    type: "node_started",
    nodeId: raw.nodeId,
    attempt: raw.attempt,
    subagentType: raw.subagentType,
    kind: raw.kind,
    resumed: raw.resumed === true,
    startedAt: raw.startedAt,
    ...(worktree ? { worktree } : {}),
  };
}

function parseBaselineFacts(value: unknown): GraphBaselineFacts | undefined {
  if (
    !isRecord(value) ||
    !isGitObjectId(value.tree) ||
    !isBaselineFingerprint(value.fingerprint)
  ) {
    return undefined;
  }
  return { tree: value.tree, fingerprint: value.fingerprint };
}

function parseNodeWorktreeFacts(value: unknown): NodeWorktreeFacts | undefined {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    !isSafeRelativePosixPath(value.path, {
      maxLength: MAX_WORKTREE_RELATIVE_PATH,
    }) ||
    !isGitObjectId(value.nodeBaselineTree) ||
    !isBaselineFingerprint(value.baselineFingerprint)
  ) {
    return undefined;
  }
  return {
    path: value.path,
    nodeBaselineTree: value.nodeBaselineTree,
    baselineFingerprint: value.baselineFingerprint,
  };
}

function parseNodeFinished(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  const usage = parseUsage(raw.usage);
  if (
    typeof raw.nodeId !== "string" ||
    !isPositiveInteger(raw.attempt) ||
    !isRecordedNodeStatus(raw.status) ||
    !usage ||
    !(raw.startedAt === null || isIsoTime(raw.startedAt)) ||
    !isIsoTime(raw.finishedAt) ||
    !isNonNegativeNumber(raw.durationMs)
  ) {
    return undefined;
  }
  if (
    raw.transcriptPath !== undefined &&
    typeof raw.transcriptPath !== "string"
  ) {
    return undefined;
  }
  let envelope: NodeEnvelope | undefined;
  if (raw.envelope !== undefined && raw.envelope !== null) {
    const parsedEnvelope = parseNodeEnvelope(raw.envelope);
    if (!parsedEnvelope) {
      return undefined;
    }
    envelope = parsedEnvelope;
  }
  let error:
    | { code: string; message: string; details?: Record<string, unknown> }
    | undefined;
  if (raw.error !== undefined) {
    const parsedError = parseNodeError(raw.error);
    if (!parsedError) {
      return undefined;
    }
    error = parsedError;
  }
  if (raw.blockedBy !== undefined && !isStringArray(raw.blockedBy)) {
    return undefined;
  }
  if (raw.reason !== undefined && typeof raw.reason !== "string") {
    return undefined;
  }
  let budget: NodeBudgetFact | undefined;
  if (raw.budget !== undefined) {
    budget = parseNodeBudgetFact(raw.budget);
    if (budget === undefined) {
      return undefined;
    }
  }
  if (raw.applyStatus !== undefined && !isApplyStatusValue(raw.applyStatus)) {
    return undefined;
  }
  if (raw.warnings !== undefined && !isStringArray(raw.warnings)) {
    return undefined;
  }
  return {
    type: "node_finished",
    nodeId: raw.nodeId,
    attempt: raw.attempt,
    status: raw.status,
    usage,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    durationMs: raw.durationMs,
    ...(typeof raw.transcriptPath === "string"
      ? { transcriptPath: raw.transcriptPath }
      : {}),
    ...(raw.liveTranscriptPath !== undefined
      ? {
          liveTranscriptPath:
            typeof raw.liveTranscriptPath === "string"
              ? raw.liveTranscriptPath
              : "",
        }
      : {}),
    ...(raw.worktreePreserved !== undefined
      ? { worktreePreserved: raw.worktreePreserved as boolean }
      : {}),
    ...(envelope ? { envelope } : {}),
    ...(error ? { error } : {}),
    ...(Array.isArray(raw.blockedBy)
      ? { blockedBy: [...(raw.blockedBy as string[])] }
      : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(typeof raw.applyStatus === "string"
      ? { applyStatus: raw.applyStatus as ApplyStatus }
      : {}),
    ...(Array.isArray(raw.warnings)
      ? { warnings: [...(raw.warnings as string[])] }
      : {}),
  };
}

function parseGraphFinished(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  const counts = parseCounts(raw.counts);
  const usage = parseUsage(raw.usage);
  if (
    typeof raw.status !== "string" ||
    (raw.reason !== undefined && typeof raw.reason !== "string") ||
    !counts ||
    !usage ||
    !isIsoTime(raw.startedAt) ||
    !isIsoTime(raw.finishedAt) ||
    !isNonNegativeNumber(raw.durationMs) ||
    typeof raw.summary !== "string"
  ) {
    return undefined;
  }
  return {
    type: "graph_finished",
    // Non-live statuses are kept so reconstruction can reject them as corrupt.
    status: raw.status as LiveGraphStatus,
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    counts,
    usage,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    durationMs: raw.durationMs,
    summary: raw.summary,
  };
}

function parseGraphResumed(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    !isPositiveInteger(raw.priorGraphAttempt) ||
    (raw.resumeAction !== "continue" && raw.resumeAction !== "cancel") ||
    (raw.warnings !== undefined && !isStringArray(raw.warnings))
  ) {
    return undefined;
  }
  let nodes: GraphResumedNode[] | undefined;
  if (raw.nodes !== undefined) {
    if (!Array.isArray(raw.nodes) || !raw.nodes.every(isResumedNode)) {
      return undefined;
    }
    nodes = raw.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      dependsOn: [...node.dependsOn],
    }));
  }
  return {
    type: "graph_resumed",
    priorGraphAttempt: raw.priorGraphAttempt,
    resumeAction: raw.resumeAction,
    ...(Array.isArray(raw.warnings)
      ? { warnings: [...(raw.warnings as string[])] }
      : {}),
    ...(nodes !== undefined ? { nodes } : {}),
  };
}

function isResumedNode(value: unknown): value is GraphResumedNode {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id !== "" &&
    isSubagentType(value.type) &&
    isStringArray(value.dependsOn)
  );
}

function parseNodeBudgetFact(value: unknown): NodeBudgetFact | undefined {
  if (
    !isRecord(value) ||
    (value.kind !== "tokens" && value.kind !== "time") ||
    !isNonNegativeNumber(value.limit) ||
    !isNonNegativeNumber(value.observed)
  ) {
    return undefined;
  }
  return {
    kind: value.kind,
    limit: value.limit,
    observed: value.observed,
  };
}

function parseCancelRequested(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (raw.source !== "parent_run" && raw.source !== "user") {
    return undefined;
  }
  if (raw.reason !== undefined && typeof raw.reason !== "string") {
    return undefined;
  }
  return {
    type: "cancel_requested",
    source: raw.source,
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  };
}

function parseApplyStarted(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  const approval = parseApplyApprovalFacts(raw.approval);
  if (
    typeof raw.nodeId !== "string" ||
    raw.nodeId === "" ||
    !isPositiveInteger(raw.attempt) ||
    !isPositiveInteger(raw.applyAttempt) ||
    !isApplyRecordId(raw.applyId) ||
    !isPositiveInteger(raw.applySequence) ||
    !isApplyArtifactPath(raw.patchRef) ||
    !isBaselineFingerprint(raw.preFingerprint) ||
    approval === undefined ||
    (raw.safetyCheckpointId !== undefined &&
      (typeof raw.safetyCheckpointId !== "string" ||
        raw.safetyCheckpointId === ""))
  ) {
    return undefined;
  }
  return {
    type: "apply_started",
    nodeId: raw.nodeId,
    attempt: raw.attempt,
    applyAttempt: raw.applyAttempt,
    applyId: raw.applyId,
    applySequence: raw.applySequence,
    patchRef: raw.patchRef,
    preFingerprint: raw.preFingerprint,
    approval,
    ...(typeof raw.safetyCheckpointId === "string"
      ? { safetyCheckpointId: raw.safetyCheckpointId }
      : {}),
  };
}

function parseApplyPrepared(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    typeof raw.nodeId !== "string" ||
    raw.nodeId === "" ||
    !isPositiveInteger(raw.attempt) ||
    !isPositiveInteger(raw.applyAttempt) ||
    !isApplyRecordId(raw.applyId) ||
    !isPositiveInteger(raw.applySequence) ||
    !isGitObjectId(raw.preTree) ||
    !isGitObjectId(raw.mergedTree) ||
    !isBaselineFingerprint(raw.preFingerprint) ||
    !isBaselineFingerprint(raw.postFingerprint) ||
    typeof raw.patchHash !== "string" ||
    !PATCH_HASH_PATTERN.test(raw.patchHash) ||
    !isPositiveInteger(raw.filesChanged)
  ) {
    return undefined;
  }
  return {
    type: "apply_prepared",
    nodeId: raw.nodeId,
    attempt: raw.attempt,
    applyAttempt: raw.applyAttempt,
    applyId: raw.applyId,
    applySequence: raw.applySequence,
    preTree: raw.preTree,
    preFingerprint: raw.preFingerprint,
    mergedTree: raw.mergedTree,
    postFingerprint: raw.postFingerprint,
    patchHash: raw.patchHash,
    filesChanged: raw.filesChanged,
  };
}

function parseApplyFinished(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  const approval = parseApplyApprovalFacts(raw.approval);
  const error = parseApplyError(raw.error);
  if (
    typeof raw.nodeId !== "string" ||
    raw.nodeId === "" ||
    !isPositiveInteger(raw.attempt) ||
    !isPositiveInteger(raw.applyAttempt) ||
    !isApplyRecordId(raw.applyId) ||
    (raw.status !== "applied" &&
      raw.status !== "conflict" &&
      raw.status !== "failed" &&
      raw.status !== "skipped") ||
    (raw.applySequence !== undefined &&
      !isPositiveInteger(raw.applySequence)) ||
    (raw.preTree !== undefined && !isGitObjectId(raw.preTree)) ||
    (raw.postTree !== undefined && !isGitObjectId(raw.postTree)) ||
    (raw.preFingerprint !== undefined &&
      !isBaselineFingerprint(raw.preFingerprint)) ||
    (raw.postFingerprint !== undefined &&
      !isBaselineFingerprint(raw.postFingerprint)) ||
    (raw.filesChanged !== undefined &&
      !isNonNegativeInteger(raw.filesChanged)) ||
    (raw.patchRef !== undefined && !isApplyArtifactPath(raw.patchRef)) ||
    (raw.startedAt !== undefined && !isIsoTime(raw.startedAt)) ||
    (raw.finishedAt !== undefined && !isIsoTime(raw.finishedAt)) ||
    (raw.durationMs !== undefined && !isNonNegativeNumber(raw.durationMs)) ||
    (raw.reason !== undefined && typeof raw.reason !== "string") ||
    raw.error === undefined ||
    error === undefined ||
    (raw.conflictRef !== null && !isApplyArtifactPath(raw.conflictRef)) ||
    approval === undefined ||
    (raw.checkpointId !== undefined &&
      (typeof raw.checkpointId !== "string" || raw.checkpointId === "")) ||
    typeof raw.worktreePreserved !== "boolean" ||
    (raw.warnings !== undefined && !isStringArray(raw.warnings))
  ) {
    return undefined;
  }
  return {
    type: "apply_finished",
    nodeId: raw.nodeId,
    attempt: raw.attempt,
    applyAttempt: raw.applyAttempt,
    applyId: raw.applyId,
    status: raw.status,
    ...(typeof raw.applySequence === "number"
      ? { applySequence: raw.applySequence }
      : {}),
    ...(typeof raw.preTree === "string" ? { preTree: raw.preTree } : {}),
    ...(typeof raw.postTree === "string" ? { postTree: raw.postTree } : {}),
    ...(typeof raw.preFingerprint === "string"
      ? { preFingerprint: raw.preFingerprint }
      : {}),
    ...(typeof raw.postFingerprint === "string"
      ? { postFingerprint: raw.postFingerprint }
      : {}),
    ...(typeof raw.filesChanged === "number"
      ? { filesChanged: raw.filesChanged }
      : {}),
    ...(typeof raw.patchRef === "string" ? { patchRef: raw.patchRef } : {}),
    ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.finishedAt === "string"
      ? { finishedAt: raw.finishedAt }
      : {}),
    ...(typeof raw.durationMs === "number"
      ? { durationMs: raw.durationMs }
      : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    error,
    conflictRef: raw.conflictRef,
    approval,
    ...(typeof raw.checkpointId === "string"
      ? { checkpointId: raw.checkpointId }
      : {}),
    worktreePreserved: raw.worktreePreserved,
    ...(Array.isArray(raw.warnings)
      ? { warnings: [...(raw.warnings as string[])] }
      : {}),
  };
}

function parseApplyRecovered(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    typeof raw.nodeId !== "string" ||
    raw.nodeId === "" ||
    !isPositiveInteger(raw.attempt) ||
    !isPositiveInteger(raw.applyAttempt) ||
    !isApplyRecordId(raw.applyId) ||
    (raw.status !== "applied" &&
      raw.status !== "conflict" &&
      raw.status !== "failed" &&
      raw.status !== "pending") ||
    typeof raw.reason !== "string" ||
    raw.reason === "" ||
    (raw.applySequence !== undefined &&
      !isPositiveInteger(raw.applySequence)) ||
    (raw.preTree !== undefined && !isGitObjectId(raw.preTree)) ||
    (raw.postTree !== undefined && !isGitObjectId(raw.postTree)) ||
    (raw.preFingerprint !== undefined &&
      !isBaselineFingerprint(raw.preFingerprint)) ||
    (raw.postFingerprint !== undefined &&
      !isBaselineFingerprint(raw.postFingerprint)) ||
    (raw.filesChanged !== undefined &&
      !isNonNegativeInteger(raw.filesChanged)) ||
    (raw.patchRef !== undefined && !isApplyArtifactPath(raw.patchRef)) ||
    (raw.conflictRef !== undefined &&
      raw.conflictRef !== null &&
      !isApplyArtifactPath(raw.conflictRef)) ||
    (raw.checkpointId !== undefined &&
      (typeof raw.checkpointId !== "string" || raw.checkpointId === "")) ||
    (raw.worktreePreserved !== undefined &&
      typeof raw.worktreePreserved !== "boolean") ||
    (raw.warnings !== undefined && !isStringArray(raw.warnings))
  ) {
    return undefined;
  }
  const error =
    raw.error === undefined ? undefined : parseApplyError(raw.error);
  if (raw.error !== undefined && error === undefined) {
    return undefined;
  }
  return {
    type: "apply_recovered",
    nodeId: raw.nodeId,
    attempt: raw.attempt,
    applyAttempt: raw.applyAttempt,
    applyId: raw.applyId,
    ...(typeof raw.applySequence === "number"
      ? { applySequence: raw.applySequence }
      : {}),
    status: raw.status,
    reason: raw.reason,
    ...(typeof raw.preTree === "string" ? { preTree: raw.preTree } : {}),
    ...(typeof raw.postTree === "string" ? { postTree: raw.postTree } : {}),
    ...(typeof raw.preFingerprint === "string"
      ? { preFingerprint: raw.preFingerprint }
      : {}),
    ...(typeof raw.postFingerprint === "string"
      ? { postFingerprint: raw.postFingerprint }
      : {}),
    ...(typeof raw.filesChanged === "number"
      ? { filesChanged: raw.filesChanged }
      : {}),
    ...(typeof raw.patchRef === "string" ? { patchRef: raw.patchRef } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(raw.conflictRef !== undefined
      ? { conflictRef: raw.conflictRef as string | null }
      : {}),
    ...(typeof raw.checkpointId === "string"
      ? { checkpointId: raw.checkpointId }
      : {}),
    ...(typeof raw.worktreePreserved === "boolean"
      ? { worktreePreserved: raw.worktreePreserved }
      : {}),
    ...(Array.isArray(raw.warnings)
      ? { warnings: [...(raw.warnings as string[])] }
      : {}),
  };
}

function parseApplyRollbackFinished(
  raw: Record<string, unknown>,
): NormalizedBody | undefined {
  if (
    typeof raw.nodeId !== "string" ||
    raw.nodeId === "" ||
    !isApplyRecordId(raw.applyId) ||
    !isApplyRecordId(raw.rollbackId) ||
    (raw.status !== "rolled_back" && raw.status !== "conflict") ||
    !Array.isArray(raw.applySequenceRange) ||
    raw.applySequenceRange.length !== 2 ||
    !isPositiveInteger(raw.applySequenceRange[0]) ||
    !isPositiveInteger(raw.applySequenceRange[1]) ||
    raw.applySequenceRange[0] > raw.applySequenceRange[1] ||
    !isIsoTime(raw.startedAt) ||
    !isIsoTime(raw.finishedAt) ||
    typeof raw.reason !== "string" ||
    raw.reason === "" ||
    (raw.conflictRef !== undefined &&
      raw.conflictRef !== null &&
      !isApplyArtifactPath(raw.conflictRef)) ||
    (raw.preTree !== undefined && !isGitObjectId(raw.preTree)) ||
    (raw.postTree !== undefined && !isGitObjectId(raw.postTree)) ||
    (raw.preFingerprint !== undefined &&
      !isBaselineFingerprint(raw.preFingerprint)) ||
    (raw.postFingerprint !== undefined &&
      !isBaselineFingerprint(raw.postFingerprint))
  ) {
    return undefined;
  }
  const range = raw.applySequenceRange as [number, number];
  return {
    type: "apply_rollback_finished",
    nodeId: raw.nodeId,
    applyId: raw.applyId,
    rollbackId: raw.rollbackId,
    status: raw.status,
    applySequenceRange: [range[0], range[1]],
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    reason: raw.reason,
    ...(raw.conflictRef !== undefined
      ? { conflictRef: raw.conflictRef as string | null }
      : {}),
    ...(typeof raw.preTree === "string" ? { preTree: raw.preTree } : {}),
    ...(typeof raw.postTree === "string" ? { postTree: raw.postTree } : {}),
    ...(typeof raw.preFingerprint === "string"
      ? { preFingerprint: raw.preFingerprint }
      : {}),
    ...(typeof raw.postFingerprint === "string"
      ? { postFingerprint: raw.postFingerprint }
      : {}),
  };
}

function parseApplyApprovalFacts(
  value: unknown,
): ApplyApprovalFacts | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (value.required === false) {
    return { required: false };
  }
  if (
    value.required === true &&
    (value.outcome === "allowed" || value.outcome === "denied") &&
    typeof value.attributedTo === "string" &&
    value.attributedTo !== ""
  ) {
    return {
      required: true,
      outcome: value.outcome,
      attributedTo: value.attributedTo,
    };
  }
  return undefined;
}

function parseApplyError(value: unknown): NodeError | null | undefined {
  if (value === null) {
    return null;
  }
  if (
    !isRecord(value) ||
    typeof value.code !== "string" ||
    value.code === "" ||
    typeof value.message !== "string"
  ) {
    return undefined;
  }
  if (value.details !== undefined && !isRecord(value.details)) {
    return undefined;
  }
  return {
    code: value.code,
    message: value.message,
    ...(value.details !== undefined ? { details: { ...value.details } } : {}),
  };
}

function isApplyRecordId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 200;
}

function isApplyArtifactPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isSafeRelativePosixPath(value, { maxLength: MAX_APPLY_RELATIVE_PATH })
  );
}

function parsePlanStartedNode(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    value.id !== "" &&
    isSubagentType(value.type) &&
    typeof value.prompt === "string" &&
    isStringArray(value.dependsOn)
  );
}

function parseRejectionIssue(value: unknown): RejectionIssue | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.code !== "string" || typeof value.message !== "string") {
    return undefined;
  }
  if (value.path !== undefined && typeof value.path !== "string") {
    return undefined;
  }
  if (value.nodeId !== undefined && typeof value.nodeId !== "string") {
    return undefined;
  }
  if (value.details !== undefined && !isRecord(value.details)) {
    return undefined;
  }
  return {
    code: value.code as RejectionIssue["code"],
    message: value.message,
    ...(typeof value.path === "string" ? { path: value.path } : {}),
    ...(typeof value.nodeId === "string" ? { nodeId: value.nodeId } : {}),
    ...(isRecord(value.details) ? { details: { ...value.details } } : {}),
  };
}

function parseNodeEnvelope(value: unknown): NodeEnvelope | undefined {
  if (!isRecord(value) || !isEnvelopeStatus(value.status)) {
    return undefined;
  }
  if (value.summary !== undefined && typeof value.summary !== "string") {
    return undefined;
  }
  if (value.error !== undefined && typeof value.error !== "string") {
    return undefined;
  }
  for (const field of ["findings", "files_touched", "next_steps"] as const) {
    if (value[field] !== undefined && !isStringArray(value[field])) {
      return undefined;
    }
  }
  if (value.omitted !== undefined && value.omitted !== true) {
    return undefined;
  }
  return {
    status: value.status,
    ...(typeof value.summary === "string" ? { summary: value.summary } : {}),
    ...(Array.isArray(value.findings)
      ? { findings: [...(value.findings as string[])] }
      : {}),
    ...(Array.isArray(value.files_touched)
      ? { files_touched: [...(value.files_touched as string[])] }
      : {}),
    ...(Array.isArray(value.next_steps)
      ? { next_steps: [...(value.next_steps as string[])] }
      : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(value.omitted === true ? { omitted: true } : {}),
  };
}

function parseNodeError(
  value: unknown,
):
  | { code: string; message: string; details?: Record<string, unknown> }
  | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.code !== "string" || typeof value.message !== "string") {
    return undefined;
  }
  if (value.details !== undefined && !isRecord(value.details)) {
    return undefined;
  }
  return {
    code: value.code,
    message: value.message,
    ...(isRecord(value.details) ? { details: { ...value.details } } : {}),
  };
}

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    !isNonNegativeNumber(value.inputTokens) ||
    !isNonNegativeNumber(value.outputTokens) ||
    !isNonNegativeNumber(value.totalTokens)
  ) {
    return undefined;
  }
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    totalTokens: value.totalTokens,
  };
}

function parseCounts(value: unknown): GraphCounts | undefined {
  if (
    !isRecord(value) ||
    !isNonNegativeInteger(value.total) ||
    !isRecord(value.nodes) ||
    !isRecord(value.apply)
  ) {
    return undefined;
  }
  const nodes = {} as Record<NodeStatus, number>;
  for (const status of NODE_STATUSES) {
    const count = value.nodes[status];
    if (!isNonNegativeInteger(count)) {
      return undefined;
    }
    nodes[status] = count;
  }
  const apply = {} as Record<ApplyStatus, number>;
  for (const status of APPLY_STATUSES) {
    const count = value.apply[status];
    if (!isNonNegativeInteger(count)) {
      return undefined;
    }
    apply[status] = count;
  }
  return { total: value.total, nodes, apply };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isIsoTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    !Number.isNaN(Date.parse(value))
  );
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return (
    typeof value === "string" &&
    (PERMISSION_MODES as readonly string[]).includes(value)
  );
}

function isIsolationMode(value: unknown): value is IsolationMode {
  return (
    typeof value === "string" &&
    (ISOLATION_MODES as readonly string[]).includes(value)
  );
}

function isSubagentType(value: unknown): value is SubagentType {
  return (
    typeof value === "string" &&
    (SUBAGENT_TYPES as readonly string[]).includes(value)
  );
}

function isRecordedNodeStatus(value: unknown): value is RecordedNodeStatus {
  return (
    typeof value === "string" &&
    (RECORDED_NODE_STATUSES as readonly string[]).includes(value)
  );
}

function isEnvelopeStatus(value: unknown): value is NodeEnvelope["status"] {
  return (
    typeof value === "string" &&
    (ENVELOPE_STATUSES as readonly string[]).includes(value)
  );
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }
    return (
      left.length === right.length &&
      left.every((item, index) => deepEqual(item, right[index]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]),
    );
  }
  return false;
}
