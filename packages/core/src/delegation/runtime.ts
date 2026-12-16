import {
  type DelegationKind,
  type DelegationLease,
  DelegationScheduler,
} from "../delegation-scheduler.js";
import type { RejectionIssue } from "./protocol.js";
import {
  type GraphRecordSink,
  GraphRecordWriter,
  type PlanRejectionStage,
} from "./records.js";

/** The session sink a graph uses for its append-only records. */
export type DelegationRecordSink = GraphRecordSink;

export interface DelegationRuntimeOptions {
  /** 0 for the orchestrator, 1 for a subagent Run. */
  depth?: number;
  recordSink?: DelegationRecordSink;
}

/**
 * The delegation state one Run shares with every delegating tool it calls: the
 * scheduler for `task` and graph nodes, the single active graph lease, the
 * delegation depth, and the session record sink.
 */
export class DelegationRuntime {
  readonly depth: number;
  readonly recordSink?: DelegationRecordSink;
  private readonly scheduler = new DelegationScheduler();
  private graphPlanId: string | undefined;

  constructor(options: DelegationRuntimeOptions = {}) {
    this.depth = options.depth ?? 0;
    if (options.recordSink) {
      this.recordSink = options.recordSink;
    }
  }

  get activePlanId(): string | undefined {
    return this.graphPlanId;
  }

  /** Runs subagent work through the Run's read-only/exclusive gate. */
  run<T>(
    kind: DelegationKind,
    work: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return this.scheduler.run(kind, work, signal);
  }

  /**
   * Takes capacity from the Run's shared gate without starting work, so a
   * delegating tool can hold a lease while its child Run executes. The lease is
   * released by whoever takes ownership: the delegating execution releases it
   * when handed over, otherwise the acquiring caller must release it.
   */
  acquire(
    kind: DelegationKind,
    signal?: AbortSignal,
  ): Promise<DelegationLease> {
    return this.scheduler.acquire(kind, signal);
  }

  /**
   * Takes the Run's one graph lease. The check and assignment are synchronous,
   * so concurrent tool calls cannot both be admitted. A child Run never owns a
   * graph.
   */
  tryAcquireGraph(planId: string): boolean {
    if (this.depth > 0 || this.graphPlanId !== undefined) {
      return false;
    }
    this.graphPlanId = planId;
    return true;
  }

  /** Releases the lease only for the plan that owns it. Idempotent. */
  releaseGraph(planId: string): void {
    if (this.graphPlanId === planId) {
      this.graphPlanId = undefined;
    }
  }

  /**
   * Writes the one durable record a rejected plan gets. Without a sink nothing
   * is written; a failed append is swallowed by the writer and never fails the
   * tool call.
   */
  async recordPlanRejection(
    planId: string,
    stage: PlanRejectionStage,
    errors: RejectionIssue[],
  ): Promise<void> {
    if (!this.recordSink) {
      return;
    }

    const writer = new GraphRecordWriter({
      planId,
      clock: { nowIso: () => new Date().toISOString() },
      sink: this.recordSink,
    });
    await writer.record({ type: "plan_rejected", stage, errors });
  }
}
