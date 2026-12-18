import type { PermissionMode } from "../permissions.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import type { NodeEnvelope } from "./graph-result.js";
import type { ApplyStatus, GraphCounts, RejectionIssue } from "./protocol.js";

/** Bounds the record schema only; independent of the protocol version. */
export const RECORD_VERSION = 1;

/** The isolation a graph ran under. */
export type IsolationMode = "none" | "worktree" | "serial-unisolated";

/** Whether a Stage 5 worktree plan owes ordered applies. */
export type ApplyMode = "not_applicable" | "pending";

/** Bounded approval facts recorded on apply records. */
export type ApplyApprovalFacts =
  | { required: false }
  | {
      required: true;
      outcome: "allowed" | "denied";
      attributedTo: string;
    };

/** Bounded apply error recorded on terminal apply records. */
export interface ApplyRecordError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** Effective statuses carried by `apply_recovered`; `pending` starts a retry. */
export type ApplyRecoveredStatus =
  "applied" | "conflict" | "failed" | "pending";

/** A rollback audit step; never changes graph or apply status. */
export interface ApplyRollbackRange {
  readonly from: number;
  readonly to: number;
}

/** Baseline facts recorded for an accepted worktree plan. */
export interface GraphBaselineFacts {
  readonly tree: string;
  readonly fingerprint: string;
}

/** Worktree facts recorded when an implementer attempt starts. */
export interface NodeWorktreeFacts {
  readonly path: string;
  readonly nodeBaselineTree: string;
  readonly baselineFingerprint: string;
}

/** Graph statuses a live finalizer may record. */
export type LiveGraphStatus = "completed" | "partial" | "failed" | "cancelled";

/** Whether a node ran read-only or as an isolated implementer. */
export type NodeKind = "read-only" | "implementer";

/** Node statuses a record may carry; `interrupted` is derived, never live. */
export type RecordedNodeStatus =
  "completed" | "failed" | "blocked" | "cancelled" | "budget_exceeded";

export interface GraphRecordEnvelope {
  recordVersion: typeof RECORD_VERSION;
  planId: string;
  /** 1 for the original graph run; resume increments it. */
  graphAttempt: number;
  /** Contiguous per plan, assigned in append order. */
  graphSeq: number;
  /** ISO-8601 commit time; ordering uses `graphSeq`. */
  at: string;
}

export interface PlanStartedNode {
  id: string;
  type: SubagentType;
  dependsOn: string[];
  prompt: string;
}

/** Stages that reject a plan after the engine has given it an identity. */
export type PlanRejectionStage = "validation" | "preflight";

/** Who asked to cancel a graph; a resume only completes the intent. */
export type CancelSource = "parent_run" | "user";

/** What a resume does with an interrupted graph attempt. */
export type ResumeAction = "continue" | "cancel";

/** The attempt transition carried by a `graph_resumed` record. */
export interface GraphResumedFields {
  priorGraphAttempt: number;
  resumeAction: ResumeAction;
  /** Bounded audit warnings discovered while validating the resume. */
  warnings?: string[];
}

/** Prompt-free plan node metadata carried additively by `graph_resumed`. */
export interface GraphResumedNode {
  id: string;
  type: SubagentType;
  dependsOn: string[];
}

/** Bounded budget fact reported when a node exhausts tokens or time. */
export interface NodeBudgetFact {
  kind: "tokens" | "time";
  limit: number;
  observed: number;
}

// Records stay additive across stages: Stage 1 carried the engine's live
// facts, Stage 3 adds resume attempts and cancellation intent, Stage 4 adds
// worktree facts, and later stages add apply facts without changing
// recordVersion 1.
export type GraphRecordBody =
  | {
      type: "plan_started";
      protocolVersion: 1;
      permissionMode: PermissionMode;
      isolationMode: IsolationMode;
      /** Config that selected a non-default isolation mode. */
      isolationSource?: string;
      /** Warnings the graph starts with, such as disabled implementer isolation. */
      warnings?: string[];
      /** Present on Stage 5 worktree implementer plans; absent on legacy records. */
      applyMode?: ApplyMode;
      /** The parent task call that admitted the plan. */
      taskCallId?: string;
      /** Required for accepted worktree plans; absent on older/non-worktree records. */
      baseline?: GraphBaselineFacts;
      /** Graph token and admission-deadline limits resolved at acceptance. */
      budgets: { tokens: number; timeMs: number };
      nodes: PlanStartedNode[];
    }
  | {
      type: "plan_rejected";
      stage: PlanRejectionStage;
      /**
       * Every error the validator or preflight produced, held in full even
       * when the model-facing envelope dropped a capped suffix.
       */
      errors: RejectionIssue[];
    }
  | {
      /** Additive dependency fact; older readers ignore it but keep its seq. */
      type: "node_ready";
      nodeId: string;
      attempt: number;
      dependencyIds: string[];
    }
  | {
      type: "node_started";
      nodeId: string;
      attempt: number;
      subagentType: SubagentType;
      kind: NodeKind;
      /** True only when this attempt retries a previously started node. */
      resumed: boolean;
      startedAt: string;
      /** Present on implementer starts in worktree mode. */
      worktree?: NodeWorktreeFacts;
    }
  | {
      type: "node_finished";
      nodeId: string;
      attempt: number;
      status: RecordedNodeStatus;
      usage: Usage;
      startedAt: string | null;
      finishedAt: string;
      durationMs: number;
      transcriptPath?: string;
      /** Live transcript pointer when the worktree is preserved. */
      liveTranscriptPath?: string;
      /** Required on finishes whose start recorded a worktree. */
      worktreePreserved?: boolean;
      /** Apply lifecycle status at node finish. */
      applyStatus?: ApplyStatus;
      /** Bounded projection of the node's envelope; absent when none exists. */
      envelope?: NodeEnvelope;
      error?: {
        code: string;
        message: string;
        details?: Record<string, unknown>;
      };
      blockedBy?: string[];
      /** State-machine reason, e.g. `upstream_failed` or `graph_cancelled`. */
      reason?: string;
      /** Bounded node or graph budget fact when this status is budget_exceeded. */
      budget?: NodeBudgetFact;
      /** Bounded warnings recorded while finishing the node. */
      warnings?: string[];
    }
  | {
      type: "graph_finished";
      status: LiveGraphStatus;
      /** Present for a cancelled graph (`graph_cancelled`). */
      reason?: string;
      counts: GraphCounts;
      usage: Usage;
      startedAt: string;
      finishedAt: string;
      durationMs: number;
      summary: string;
    }
  | {
      type: "apply_started";
      nodeId: string;
      attempt: number;
      applyAttempt: number;
      applyId: string;
      applySequence: number;
      patchRef: string;
      preFingerprint: string;
      approval: ApplyApprovalFacts;
      safetyCheckpointId?: string;
    }
  | {
      type: "apply_prepared";
      nodeId: string;
      attempt: number;
      applyAttempt: number;
      applyId: string;
      applySequence: number;
      preTree: string;
      preFingerprint: string;
      mergedTree: string;
      postFingerprint: string;
      patchHash: string;
      filesChanged: number;
    }
  | {
      type: "apply_finished";
      nodeId: string;
      attempt: number;
      applyAttempt: number;
      applyId: string;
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
      error: ApplyRecordError | null;
      conflictRef: string | null;
      approval: ApplyApprovalFacts;
      checkpointId?: string;
      worktreePreserved: boolean;
      warnings?: string[];
    }
  | {
      type: "apply_recovered";
      nodeId: string;
      attempt: number;
      applyAttempt: number;
      applyId: string;
      applySequence?: number;
      status: ApplyRecoveredStatus;
      reason: string;
      preTree?: string;
      postTree?: string;
      preFingerprint?: string;
      postFingerprint?: string;
      filesChanged?: number;
      patchRef?: string;
      error?: ApplyRecordError | null;
      conflictRef?: string | null;
      checkpointId?: string;
      worktreePreserved?: boolean;
      warnings?: string[];
    }
  | {
      type: "apply_rollback_finished";
      nodeId: string;
      applyId: string;
      rollbackId: string;
      status: "rolled_back" | "conflict";
      applySequenceRange: [number, number];
      startedAt: string;
      finishedAt: string;
      reason: string;
      conflictRef?: string | null;
      preTree?: string;
      postTree?: string;
      preFingerprint?: string;
      postFingerprint?: string;
    }
  | ({
      type: "graph_resumed";
      /** Prompt-free plan node metadata for graph_resumed events. */
      nodes?: GraphResumedNode[];
    } & GraphResumedFields)
  | {
      type: "cancel_requested";
      source: CancelSource;
      reason?: string;
    };

export type GraphRecord = GraphRecordEnvelope & GraphRecordBody;

/** Apply recovery record body without the per-plan envelope. */
export type ApplyRecoveredBody = Extract<
  GraphRecordBody,
  { type: "apply_recovered" }
>;

export type GraphRecordSink = (record: GraphRecord) => Promise<void>;
