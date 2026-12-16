import type { PermissionMode } from "../permissions.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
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

// Stage 1 records carry only what the engine can know. Fields owned by later
// stages (budgets, resume attempts, worktree and apply facts) are added with
// their stage; the Stage 1 design lists those stages as non-goals.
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
    };

export type GraphRecord = GraphRecordEnvelope & GraphRecordBody;

export type GraphRecordSink = (record: GraphRecord) => Promise<void>;

export interface GraphRecordWriterOptions {
  planId: string;
  clock: { nowIso(): string };
  sink?: GraphRecordSink;
  graphAttempt?: number;
}

/**
 * Stamps and appends one plan's records in commit order. Stage 1 writes are
 * best-effort: a failed append is counted (leaving a sequence gap) instead of
 * aborting the graph; a later stage replaces this with fail-closed durability.
 */
export class GraphRecordWriter {
  readonly planId: string;
  private readonly clock: { nowIso(): string };
  private readonly sink: GraphRecordSink | undefined;
  private readonly graphAttempt: number;
  private seq = 0;
  private failedWrites = 0;

  constructor(options: GraphRecordWriterOptions) {
    this.planId = options.planId;
    this.clock = options.clock;
    this.sink = options.sink;
    this.graphAttempt = options.graphAttempt ?? 1;
  }

  /** Append attempts that were not delivered. */
  get omissions(): number {
    return this.failedWrites;
  }

  async record(body: GraphRecordBody): Promise<void> {
    this.seq += 1;
    if (!this.sink) {
      return;
    }

    const record: GraphRecord = {
      recordVersion: RECORD_VERSION,
      planId: this.planId,
      graphAttempt: this.graphAttempt,
      graphSeq: this.seq,
      at: this.clock.nowIso(),
      ...body,
    } as GraphRecord;

    try {
      await this.sink(record);
    } catch {
      this.failedWrites += 1;
    }
  }
}
