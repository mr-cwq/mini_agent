import { z } from "zod";

export const PROTOCOL_VERSION = 1;

const MAX_RESULT_BYTES = 49_152;

/** The v1 protocol limits. Safety-only parser caps are separate. */
export const PLAN_LIMITS = {
  minNodes: 1,
  maxNodes: 8,
  maxNodeIdCodePoints: 64,
  maxPromptCodePoints: 8_000,
  maxPlanPromptCodePoints: 32_000,
  maxRejectionBytes: MAX_RESULT_BYTES,
  maxGraphResultBytes: MAX_RESULT_BYTES,
  maxNodeResultBytes: 8_192,
  maxErrorMessageCodePoints: 1_000,
  maxInputNodes: 256,
  maxInputDependencies: 64,
  maxInputStringLength: 64_000,
} as const;

export const NODE_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * Strictly checks the argument shape. Semantic limits are deliberately loose:
 * an over-long prompt, invalid id, unknown type, or over-cap node list must
 * reach the validator so it can report every protocol error at once. The
 * safety caps only bound argument parsing.
 */
export const planNodeShapeSchema = z
  .object({
    id: z.string().max(PLAN_LIMITS.maxInputStringLength),
    type: z.string().max(PLAN_LIMITS.maxInputStringLength),
    prompt: z.string().max(PLAN_LIMITS.maxInputStringLength),
    dependsOn: z
      .array(z.string().max(PLAN_LIMITS.maxInputStringLength))
      .max(PLAN_LIMITS.maxInputDependencies),
  })
  .strict();

export const planShapeSchema = z
  .object({
    protocolVersion: z.number().int(),
    nodes: z.array(planNodeShapeSchema).max(PLAN_LIMITS.maxInputNodes),
  })
  .strict();

export type PlanNodeShape = z.infer<typeof planNodeShapeSchema>;
export type PlanShape = z.infer<typeof planShapeSchema>;

export const GRAPH_STATUSES = [
  "running",
  "completed",
  "partial",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export type GraphStatus = (typeof GRAPH_STATUSES)[number];

export const NODE_STATUSES = [
  "pending",
  "ready",
  "running",
  "completed",
  "failed",
  "blocked",
  "cancelled",
  "budget_exceeded",
  "interrupted",
] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

export const APPLY_STATUSES = [
  "not_applicable",
  "pending",
  "running",
  "applied",
  "conflict",
  "failed",
  "skipped",
] as const;

export type ApplyStatus = (typeof APPLY_STATUSES)[number];

export const TERMINAL_NODE_STATUSES = [
  "completed",
  "failed",
  "blocked",
  "cancelled",
  "budget_exceeded",
  "interrupted",
] as const satisfies readonly NodeStatus[];

export const TERMINAL_APPLY_STATUSES = [
  "not_applicable",
  "applied",
  "conflict",
  "failed",
  "skipped",
] as const satisfies readonly ApplyStatus[];

/** Terminal node statuses whose dependents are blocked. */
export function nodeStatusBlocksDependents(status: NodeStatus): boolean {
  return (
    status === "failed" || status === "blocked" || status === "budget_exceeded"
  );
}

/** Apply statuses that satisfy dependents and count as a successful landing. */
export function applyStatusSucceeded(
  status: ApplyStatus,
  reason?: string,
): boolean {
  return (
    status === "applied" ||
    status === "not_applicable" ||
    (status === "skipped" && reason === "empty_patch")
  );
}

/** Terminal apply outcomes other than success block dependent nodes. */
export function applyStatusBlocksDependents(
  status: ApplyStatus,
  reason?: string,
): boolean {
  return (
    (TERMINAL_APPLY_STATUSES as readonly string[]).includes(status) &&
    !applyStatusSucceeded(status, reason)
  );
}

export type ApplySkipReason =
  | "empty_patch"
  | "node_failed"
  | "node_blocked"
  | "node_cancelled"
  | "node_budget_exceeded"
  | "node_interrupted"
  | "node_not_completed"
  | "graph_cancelled"
  | "approval_denied";

export interface GraphCounts {
  readonly total: number;
  readonly nodes: Readonly<Record<NodeStatus, number>>;
  readonly apply: Readonly<Record<ApplyStatus, number>>;
}

/** Counts every node and apply status; both maps sum to the total. */
export function countGraphStatuses(
  entries: readonly { status: NodeStatus; applyStatus: ApplyStatus }[],
): GraphCounts {
  const nodes = Object.fromEntries(
    NODE_STATUSES.map((status) => [status, 0]),
  ) as Record<NodeStatus, number>;
  const apply = Object.fromEntries(
    APPLY_STATUSES.map((status) => [status, 0]),
  ) as Record<ApplyStatus, number>;

  for (const entry of entries) {
    nodes[entry.status] += 1;
    apply[entry.applyStatus] += 1;
  }

  return { total: entries.length, nodes, apply };
}

export type ValidationErrorCode =
  | "protocol_version_unsupported"
  | "plan_empty"
  | "node_limit_exceeded"
  | "plan_prompt_too_long"
  | "node_id_invalid"
  | "duplicate_node_id"
  | "unknown_node_type"
  | "empty_prompt"
  | "prompt_too_long"
  | "duplicate_dependency"
  | "self_dependency"
  | "unknown_dependency"
  | "dependency_cycle"
  | "plan_mode_implementer_forbidden";

/** Codes a preflight check reports after semantic validation passes. */
export type PreflightErrorCode = "isolation_unavailable";

/** Codes a control check reports before a plan is admitted. */
export type ControlErrorCode =
  | "delegation_unavailable"
  | "nested_delegation_forbidden"
  | "graph_already_active";

/** Every stable rejection code the tool can return. */
export type ProtocolErrorCode =
  ValidationErrorCode | PreflightErrorCode | ControlErrorCode;

/** One reason a plan or a control check was refused. */
export interface RejectionIssue {
  code: ProtocolErrorCode;
  message: string;
  path?: string;
  nodeId?: string;
  details?: Record<string, unknown>;
}
