import type { SubagentBudgetKind, SubagentTaskResult } from "../subagent.js";
import type { Usage } from "../types.js";

export type DelegationFailureCode =
  "missing_subagent_result" | "subagent_error";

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
