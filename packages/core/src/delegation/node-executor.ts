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
  sessionId?: string;
  signal: AbortSignal;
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
}

/** Worktree outcome resolved after an isolated node settles. */
export interface NodeIsolationFinish {
  readonly worktreePreserved: boolean;
  readonly liveTranscriptPath?: string;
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
}
