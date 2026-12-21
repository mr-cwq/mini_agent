import type { ApprovalResolution, Approver } from "./approval.js";
import type { ApprovalRuleStore } from "./approval-rules.js";
import type {
  CheckpointOutcome,
  RestoreCounts,
  RestoreOptions,
} from "./checkpoint.js";
import type { Compaction } from "./compaction.js";
import type { DelegationConfig } from "./config.js";
import type { DelegationRuntime } from "./delegation/runtime.js";
import type { AgentEvent } from "./events.js";
import type { PermissionPolicy } from "./permissions.js";
import type { LLMProvider } from "./provider.js";
import type { GenerationOptions } from "./provider-schemas.js";
import type { SubagentBudget } from "./subagent.js";

/** The Run's single checkpoint, created on first state change. */
export interface RunCheckpoint {
  createCheckpoint(): Promise<CheckpointOutcome>;
  /** Optional inspection used to reuse a recorded complete checkpoint. */
  inspectCheckpoint?(checkpointId: string): Promise<CheckpointOutcome>;
  /** Optional owner-aware restore used only by CR-03 apply recovery. */
  restore?(
    checkpointId: string,
    options?: RestoreOptions,
  ): Promise<RestoreCounts>;
}

/**
 * Configuration and dependencies shared by a parent Run and every child Run it
 * delegates to. Adding a Run dependency belongs here, so the orchestrator and
 * delegated tools read the same object instead of mirroring fields.
 *
 * Per-run values are deliberately absent: the AbortSignal, tools, session id,
 * initial messages, system prompt, event and recording callbacks, and
 * per-delegation approval attribution are supplied by each Run.
 */
export interface RunExecutionContext {
  provider: LLMProvider;
  model: string;
  subagentProvider?: LLMProvider;
  subagentModel?: string;
  subagentBudget?: SubagentBudget;
  permissions: PermissionPolicy;
  workspaceRoot: string;
  approvalRules?: ApprovalRuleStore;
  approver?: Approver;
  checkpoint?: RunCheckpoint;
  compaction?: Compaction;
  maxSteps?: number;
  temperature?: number;
  maxOutputTokens?: number;
  generation?: GenerationOptions;
  /** Delegation policy resolved from configuration. */
  delegationPolicy?: DelegationConfig;
}

/**
 * The parent Run wiring a delegating tool needs: the shared execution context
 * plus the parent Run's signal, the runtime shared by every delegation in the
 * Run, and the event sink.
 *
 * `onApprovalResolved` is per-run recording wiring, not shared configuration:
 * a child Run reports its approvals to the same recorder as its parent.
 */
export interface DelegationContext {
  execution: RunExecutionContext;
  signal: AbortSignal;
  runtime: DelegationRuntime;
  emit(event: AgentEvent): void;
  onApprovalResolved?: (resolution: ApprovalResolution) => void;
}
