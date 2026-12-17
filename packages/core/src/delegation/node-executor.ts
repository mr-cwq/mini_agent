import type { DelegationLease } from "../delegation-scheduler.js";
import type {
  SubagentBudgetKind,
  SubagentTaskResult,
  SubagentType,
} from "../subagent.js";
import type { Usage } from "../types.js";
import type { NodeWorktreeFacts } from "./records.js";

export type DelegationFailureCode =
  "missing_subagent_result" | "subagent_error" | "internal_error";

export interface DelegationFailure {
  code: DelegationFailureCode;
  message: string;
}

/**
 * The facts one subagent execution exposes to a graph engine. The graph engine
 * consumes these instead of parsing an envelope's message text.
 */
export interface DelegationExecutionFacts {
  envelope: SubagentTaskResult;
  usage: Usage;
  transcriptPath?: string;
  budgetExceededBy?: SubagentBudgetKind;
  failure?: DelegationFailure;
}

/** Everything one node run needs from the engine's perspective. */
export interface NodeExecutionInput {
  planId: string;
  nodeId: string;
  type: SubagentType;
  prompt: string;
  /** 1 in Stage 1; resume creates higher attempts. */
  attempt: number;
  /**
   * Resolved workspace root for this node's child Run. Worktree-isolated
   * implementers receive their worktree root here; absent means the parent
   * workspace root.
   */
  executionRoot?: string;
  sessionId?: string;
  signal: AbortSignal;
  /**
   * True when the engine retains the capacity lease after the child Run so
   * implementer exclusivity spans the subsequent apply. The executor must not
   * release the lease; the engine releases it when the apply settles.
   */
  retainLease?: boolean;
  /**
   * Capacity the engine already holds for this node. The adapter runs the
   * child under this lease instead of acquiring another one; ownership of the
   * release transfers with it, and the engine's release stays idempotent.
   */
  lease?: DelegationLease;
}

/**
 * The engine's only injected side effect. The tool adapts it to subagent
 * execution; tests replace it with a script.
 */
export interface NodeExecutor {
  execute(input: NodeExecutionInput): Promise<DelegationExecutionFacts>;
}

/** Worktree facts prepared before a worktree-isolated node starts. */
export interface NodeIsolationStart {
  readonly worktree: NodeWorktreeFacts;
  /** Absolute execution root the executor must run against. */
  readonly executionRoot?: string;
}

/** Worktree outcome resolved after an isolated node settles. */
export interface NodeIsolationFinish {
  readonly worktreePreserved: boolean;
  /** Canonical transcript pointer when archiving succeeded. */
  readonly transcriptPath?: string;
  readonly liveTranscriptPath?: string;
  /** Bounded warnings from archiving, result capture, or cleanup. */
  readonly warnings?: readonly string[];
}

/** Result of post-apply cleanup for a preserved worktree. */
export interface NodeIsolationCleanup {
  readonly worktreePreserved: boolean;
  readonly warnings?: readonly string[];
}

/**
 * Optional engine-facing isolation hooks. The engine owns the lifecycle:
 * prepare runs before `node_started`; finalize runs before `node_finished`.
 */
export interface NodeIsolation {
  prepare(input: NodeExecutionInput): Promise<NodeIsolationStart | undefined>;
  finalize(input: {
    input: NodeExecutionInput;
    facts: DelegationExecutionFacts;
    worktree: NodeWorktreeFacts;
  }): Promise<NodeIsolationFinish>;
  /**
   * Removes a worktree prepared for an attempt that was never recorded as
   * started (for example, the `node_started` append failed or cancellation won
   * before start). Optional so tests can provide only prepare/finalize.
   */
  discard?(
    input: NodeExecutionInput,
    worktree: NodeWorktreeFacts,
  ): Promise<void>;
  /**
   * Removes a completed implementer's preserved worktree after a durable
   * `applied` or `skipped(empty_patch)` outcome. Returns whether the worktree
   * remains; cleanup failures preserve it with a warning.
   */
  cleanupApplied?(input: {
    input: NodeExecutionInput;
    worktree: NodeWorktreeFacts;
  }): Promise<NodeIsolationCleanup>;
}
