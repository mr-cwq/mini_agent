import type { PermissionMode } from "../permissions.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import type { NodeEnvelope } from "./graph-result.js";
import type { GraphCounts, RejectionIssue } from "./protocol.js";

/** Bounds the record schema only; independent of the protocol version. */
export const RECORD_VERSION = 1;

/** The isolation a graph ran under. Worktrees arrive in a later stage. */
export type IsolationMode = "none" | "serial-unisolated";

/** Graph statuses a live finalizer may record. */
export type LiveGraphStatus = "completed" | "partial" | "failed" | "cancelled";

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
}

// Records stay additive across stages: Stage 1 carried the engine's live
// facts, Stage 3 adds resume attempts and cancellation intent, and later
// stages add worktree and apply facts without changing recordVersion 1.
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
      type: "node_started";
      nodeId: string;
      attempt: number;
      subagentType: SubagentType;
      kind: "read-only" | "implementer";
      /** True only when this attempt retries a previously started node. */
      resumed: boolean;
      startedAt: string;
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
  | ({
      type: "graph_resumed";
    } & GraphResumedFields)
  | {
      type: "cancel_requested";
      source: CancelSource;
      reason?: string;
    };

export type GraphRecord = GraphRecordEnvelope & GraphRecordBody;

export type GraphRecordSink = (record: GraphRecord) => Promise<void>;
