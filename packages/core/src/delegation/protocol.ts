import { z } from "zod";

export const PROTOCOL_VERSION = 1;

/** The v1 protocol limits. Safety-only parser caps are separate. */
export const PLAN_LIMITS = {
  minNodes: 1,
  maxNodes: 8,
  maxNodeIdCodePoints: 64,
  maxDependenciesPerNode: 7,
  maxPromptCodePoints: 8_000,
  maxPlanPromptCodePoints: 32_000,
  maxRejectionBytes: 49_152,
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

export type GraphStatus =
  "running" | "completed" | "partial" | "failed" | "cancelled" | "interrupted";

export type NodeStatus =
  | "pending"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled"
  | "budget_exceeded"
  | "interrupted";

export type ApplyStatus =
  | "not_applicable"
  | "pending"
  | "running"
  | "applied"
  | "conflict"
  | "failed"
  | "skipped";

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
