import type { PermissionMode } from "../permissions.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import type { GraphReport } from "./graph-report.js";
import type { GraphResult } from "./graph-result.js";
import { MAX_TRANSCRIPT_PATH_LENGTH } from "./isolation-paths.js";
import type { ApplyStatus, GraphCounts, RejectionIssue } from "./protocol.js";
import type {
  ApplyApprovalFacts,
  ApplyRecoveredStatus,
  CancelSource,
  GraphRecord,
  LiveGraphStatus,
  NodeBudgetFact,
  NodeKind,
  PlanRejectionStage,
  RecordedNodeStatus,
  ResumeAction,
} from "./records.js";
import { projectRejection } from "./rejection.js";
import { truncateCodePoints } from "./text.js";

export const NODE_FINISHED_SUMMARY_CODE_POINTS = 1_000;
export const EVENT_ERROR_MESSAGE_CODE_POINTS = 1_000;

/** Bounded plan node facts carried by graph lifecycle events (never prompts). */
export interface GraphNodeMetadata {
  id: string;
  type: SubagentType;
  dependsOn: string[];
}

/** Fields shared by every lifecycle event, matching its committed record. */
export interface GraphEventEnvelope {
  planId: string;
  graphAttempt: number;
  graphSeq: number;
  at: string;
}

export interface GraphStartedEvent extends GraphEventEnvelope {
  type: "graph_started";
  protocolVersion: 1;
  nodeIds: string[];
  nodeCount: number;
  nodes: GraphNodeMetadata[];
  budgets: { tokens: number; timeMs: number };
  permissionMode: PermissionMode;
}

export interface GraphRejectedEvent extends GraphEventEnvelope {
  type: "graph_rejected";
  stage: PlanRejectionStage;
  errors: RejectionIssue[];
  errorsOmitted?: number;
}

export interface GraphCancelRequestedEvent extends GraphEventEnvelope {
  type: "graph_cancel_requested";
  source: CancelSource;
  reason?: string;
}

export interface NodeReadyEvent extends GraphEventEnvelope {
  type: "node_ready";
  nodeId: string;
  attempt: number;
  dependencyIds: string[];
}

export interface NodeStartedEvent extends GraphEventEnvelope {
  type: "node_started";
  nodeId: string;
  attempt: number;
  subagentType: SubagentType;
  kind: NodeKind;
  resumed: boolean;
}

export interface NodeFinishedEvent extends GraphEventEnvelope {
  type: "node_finished";
  nodeId: string;
  attempt: number;
  status: RecordedNodeStatus;
  usage: Usage;
  durationMs: number;
  finishedAt: string;
  reason?: string;
  startedAt?: string;
  transcriptPath?: string;
  summary?: string;
  error?: { code: string; message: string };
  applyStatus?: ApplyStatus;
  budget?: NodeBudgetFact;
}

/** Identity shared by every apply lifecycle event. */
export interface ApplyEventIdentity {
  nodeId: string;
  attempt: number;
  applyAttempt: number;
  applyId: string;
}

export interface ApplyStartedEvent
  extends GraphEventEnvelope,
    ApplyEventIdentity {
  type: "apply_started";
  applySequence: number;
  patchRef: string;
  preFingerprint: string;
  approval: ApplyApprovalFacts;
  safetyCheckpointId?: string;
}

export interface ApplyPreparedEvent
  extends GraphEventEnvelope,
    ApplyEventIdentity {
  type: "apply_prepared";
  applySequence: number;
  preTree: string;
  preFingerprint: string;
  mergedTree: string;
  postFingerprint: string;
  patchHash: string;
  filesChanged: number;
}

export interface ApplyFinishedEvent
  extends GraphEventEnvelope,
    ApplyEventIdentity {
  type: "apply_finished";
  status: "applied" | "conflict" | "failed" | "skipped";
  applySequence?: number;
  preTree?: string;
  postTree?: string;
  preFingerprint?: string;
  postFingerprint?: string;
  filesChanged?: number;
  patchRef?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  reason?: string;
  error?: { code: string; message: string };
  conflictRef?: string;
  approval: ApplyApprovalFacts;
  checkpointId?: string;
  worktreePreserved: boolean;
  warnings?: string[];
}

export interface ApplyRecoveredEvent
  extends GraphEventEnvelope,
    ApplyEventIdentity {
  type: "apply_recovered";
  applySequence?: number;
  status: ApplyRecoveredStatus;
  reason: string;
  preTree?: string;
  postTree?: string;
  preFingerprint?: string;
  postFingerprint?: string;
  filesChanged?: number;
  patchRef?: string;
  error?: { code: string; message: string };
  conflictRef?: string;
  checkpointId?: string;
  worktreePreserved?: boolean;
  warnings?: string[];
}

export interface GraphResumedEvent extends GraphEventEnvelope {
  type: "graph_resumed";
  priorGraphAttempt: number;
  resumeAction: ResumeAction;
  warnings?: string[];
  nodeIds: string[];
  nodeCount: number;
  nodes: GraphNodeMetadata[];
}

export interface GraphFinishedEvent extends GraphEventEnvelope {
  type: "graph_finished";
  status: LiveGraphStatus;
  counts: GraphCounts;
  usage: Usage;
  durationMs: number;
  finishedAt: string;
  reason?: string;
}

/**
 * Recovery-derived interruption event. Never emitted by a live attempt; the
 * type exists so consumers can model an observed interrupted graph.
 */
export interface GraphInterruptedEvent extends GraphEventEnvelope {
  type: "graph_interrupted";
  status: "interrupted";
  reason: "process_exit" | "host_termination" | "run_lock_lost";
  counts: GraphCounts;
  resumable: boolean;
  detectedAt?: string;
}

export type GraphLifecycleEvent =
  | GraphStartedEvent
  | GraphRejectedEvent
  | GraphCancelRequestedEvent
  | NodeReadyEvent
  | NodeStartedEvent
  | NodeFinishedEvent
  | ApplyStartedEvent
  | ApplyPreparedEvent
  | ApplyFinishedEvent
  | ApplyRecoveredEvent
  | GraphResumedEvent
  | GraphFinishedEvent
  | GraphInterruptedEvent;

/** Agent-level terminal payload; not a lifecycle event and without graphSeq. */
export interface GraphResultEvent {
  type: "graph_result";
  planId: string;
  result: GraphResult;
  report: GraphReport;
}

export interface GraphEventProjectionContext {
  /** Plan nodes used to add metadata to graph_resumed events. */
  readonly nodes?: readonly GraphNodeMetadata[];
}

/** Projects plan nodes to the prompt-free metadata carried by events. */
export function graphNodeMetadata(
  nodes: readonly {
    id: string;
    type: SubagentType;
    dependsOn: readonly string[];
  }[],
): GraphNodeMetadata[] {
  return nodes.map((node) => ({
    id: node.id,
    type: node.type,
    dependsOn: [...node.dependsOn],
  }));
}

function cloneUsage(usage: Usage): Usage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

function cloneCounts(counts: GraphCounts): GraphCounts {
  return {
    total: counts.total,
    nodes: { ...counts.nodes },
    apply: { ...counts.apply },
  };
}

function cloneApproval(approval: ApplyApprovalFacts): ApplyApprovalFacts {
  return approval.required
    ? {
        required: true,
        outcome: approval.outcome,
        attributedTo: approval.attributedTo,
      }
    : { required: false };
}

function eventError(
  error: { code: string; message: string } | null | undefined,
): { code: string; message: string } | undefined {
  if (error === null || error === undefined) {
    return undefined;
  }
  return {
    code: error.code,
    message: truncateCodePoints(error.message, EVENT_ERROR_MESSAGE_CODE_POINTS),
  };
}

interface ApplyEvidenceSource {
  preTree?: string;
  postTree?: string;
  preFingerprint?: string;
  postFingerprint?: string;
  filesChanged?: number;
  patchRef?: string;
  error?: { code: string; message: string } | null;
  conflictRef?: string | null;
  checkpointId?: string;
  warnings?: readonly string[];
}

/** Bounded evidence shared by terminal and recovery apply events. */
function projectApplyEvidence(record: ApplyEvidenceSource) {
  const error = eventError(record.error);
  return {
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
    ...(record.patchRef !== undefined ? { patchRef: record.patchRef } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(record.conflictRef !== undefined && record.conflictRef !== null
      ? { conflictRef: record.conflictRef }
      : {}),
    ...(record.checkpointId !== undefined
      ? { checkpointId: record.checkpointId }
      : {}),
    ...(record.warnings !== undefined
      ? { warnings: [...record.warnings] }
      : {}),
  };
}

/**
 * Pure projection of one committed graph record into its public lifecycle
 * event. Record-only audit records (`apply_rollback_finished`) project to
 * nothing; every lifecycle event carries the record's exact stamp.
 */
export function projectGraphRecordEvent(
  record: GraphRecord,
  context: GraphEventProjectionContext = {},
): GraphLifecycleEvent | undefined {
  const envelope: GraphEventEnvelope = {
    planId: record.planId,
    graphAttempt: record.graphAttempt,
    graphSeq: record.graphSeq,
    at: record.at,
  };
  switch (record.type) {
    case "plan_started": {
      const nodes = graphNodeMetadata(record.nodes);
      return {
        type: "graph_started",
        ...envelope,
        protocolVersion: record.protocolVersion,
        nodeIds: record.nodes.map((node) => node.id),
        nodeCount: record.nodes.length,
        nodes,
        budgets: {
          tokens: record.budgets.tokens,
          timeMs: record.budgets.timeMs,
        },
        permissionMode: record.permissionMode,
      };
    }
    case "plan_rejected": {
      const projection =
        record.errors.length > 0
          ? projectRejection(record.planId, record.errors).envelope
          : { errors: [] as RejectionIssue[] };
      return {
        type: "graph_rejected",
        ...envelope,
        stage: record.stage,
        errors: projection.errors.map((error) => ({
          ...error,
          ...(error.details !== undefined
            ? { details: { ...error.details } }
            : {}),
        })),
        ...("errorsOmitted" in projection &&
        projection.errorsOmitted !== undefined
          ? { errorsOmitted: projection.errorsOmitted }
          : {}),
      };
    }
    case "cancel_requested":
      return {
        type: "graph_cancel_requested",
        ...envelope,
        source: record.source,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      };
    case "node_ready":
      return {
        type: "node_ready",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        dependencyIds: [...record.dependencyIds],
      };
    case "node_started":
      return {
        type: "node_started",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        subagentType: record.subagentType,
        kind: record.kind,
        resumed: record.resumed,
      };
    case "node_finished": {
      const summary = record.envelope?.summary;
      const error = eventError(record.error);
      return {
        type: "node_finished",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        status: record.status,
        usage: cloneUsage(record.usage),
        durationMs: record.durationMs,
        finishedAt: record.finishedAt,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        ...(record.startedAt !== null ? { startedAt: record.startedAt } : {}),
        ...(record.transcriptPath !== undefined
          ? {
              transcriptPath: truncateCodePoints(
                record.transcriptPath,
                MAX_TRANSCRIPT_PATH_LENGTH,
              ),
            }
          : {}),
        ...(summary !== undefined
          ? {
              summary: truncateCodePoints(
                summary,
                NODE_FINISHED_SUMMARY_CODE_POINTS,
              ),
            }
          : {}),
        ...(error !== undefined ? { error } : {}),
        ...(record.applyStatus !== undefined
          ? { applyStatus: record.applyStatus }
          : {}),
        ...(record.budget !== undefined
          ? { budget: { ...record.budget } }
          : {}),
      };
    }
    case "graph_finished":
      return {
        type: "graph_finished",
        ...envelope,
        status: record.status,
        counts: cloneCounts(record.counts),
        usage: cloneUsage(record.usage),
        durationMs: record.durationMs,
        finishedAt: record.finishedAt,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      };
    case "apply_started":
      return {
        type: "apply_started",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        applyAttempt: record.applyAttempt,
        applyId: record.applyId,
        applySequence: record.applySequence,
        patchRef: record.patchRef,
        preFingerprint: record.preFingerprint,
        approval: cloneApproval(record.approval),
        ...(record.safetyCheckpointId !== undefined
          ? { safetyCheckpointId: record.safetyCheckpointId }
          : {}),
      };
    case "apply_prepared":
      return {
        type: "apply_prepared",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        applyAttempt: record.applyAttempt,
        applyId: record.applyId,
        applySequence: record.applySequence,
        preTree: record.preTree,
        preFingerprint: record.preFingerprint,
        mergedTree: record.mergedTree,
        postFingerprint: record.postFingerprint,
        patchHash: record.patchHash,
        filesChanged: record.filesChanged,
      };
    case "apply_finished":
      return {
        type: "apply_finished",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        applyAttempt: record.applyAttempt,
        applyId: record.applyId,
        status: record.status,
        ...(record.applySequence !== undefined
          ? { applySequence: record.applySequence }
          : {}),
        ...projectApplyEvidence(record),
        ...(record.startedAt !== undefined
          ? { startedAt: record.startedAt }
          : {}),
        ...(record.finishedAt !== undefined
          ? { finishedAt: record.finishedAt }
          : {}),
        ...(record.durationMs !== undefined
          ? { durationMs: record.durationMs }
          : {}),
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        approval: cloneApproval(record.approval),
        worktreePreserved: record.worktreePreserved,
      };
    case "apply_recovered":
      return {
        type: "apply_recovered",
        ...envelope,
        nodeId: record.nodeId,
        attempt: record.attempt,
        applyAttempt: record.applyAttempt,
        applyId: record.applyId,
        ...(record.applySequence !== undefined
          ? { applySequence: record.applySequence }
          : {}),
        status: record.status,
        reason: record.reason,
        ...projectApplyEvidence(record),
        ...(record.worktreePreserved !== undefined
          ? { worktreePreserved: record.worktreePreserved }
          : {}),
      };
    case "graph_resumed": {
      const nodes = graphNodeMetadata(record.nodes ?? context.nodes ?? []);
      return {
        type: "graph_resumed",
        ...envelope,
        priorGraphAttempt: record.priorGraphAttempt,
        resumeAction: record.resumeAction,
        ...(record.warnings !== undefined && record.warnings.length > 0
          ? { warnings: [...record.warnings] }
          : {}),
        nodeIds: nodes.map((node) => node.id),
        nodeCount: nodes.length,
        nodes,
      };
    }
    case "apply_rollback_finished":
      return undefined;
  }
}
