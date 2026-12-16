import {
  type DelegationKind,
  DelegationScheduler,
} from "../delegation-scheduler.js";

/**
 * The session sink a graph uses for its append-only records. The record shape
 * is owned by the durable-record ticket (#74); the runtime only routes it.
 */
export type DelegationRecordSink = (record: unknown) => Promise<void>;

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
}
