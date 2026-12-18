import {
  type ApplyMode,
  createAcceptedPlan,
  createPlanId,
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
  DEFAULT_NON_GIT_IMPLEMENTERS,
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  type DelegationContext,
  type GraphBaselineFacts,
  type NodeExecutor,
  type NodeIsolation,
  type PlanRejectionStage,
  planShapeSchema,
  preflightPlan,
  prepareGraphBaseline,
  projectRejection,
  type ReadOnlyTool,
  type RejectionEnvelope,
  type RejectionIssue,
  runGraph,
  SessionNotDurableError,
  type SubagentType,
  type ToolResult,
  validatePlan,
  WorktreeApplyService,
  WorktreeIsolation,
} from "@mini-agent/core";
import { runDelegationExecution } from "./delegation.js";

/**
 * Runs an engine-validated plan. The model submits no identity: the engine
 * mints the plan id before validation so a rejection is still attributable,
 * while control rejections stay anonymous. The Run's graph lease is taken
 * synchronously before any await and released on every path.
 */
export const taskPlanTool: ReadOnlyTool = {
  name: "task_plan",
  description:
    "Run a plan of up to 8 subagent nodes in dependency order. Each node has a kebab-case id, a type (explore, reviewer, planner, or implementer), a prompt, and dependsOn ids; a node starts only after its dependencies complete. Independent read-only nodes run concurrently (up to three) and an implementer runs alone. Results follow plan order and include every node's status, usage, timings, transcript path, and bounded result. Implementer nodes run in isolated worktrees when the workspace is the root of a git repository; a non-git workspace is rejected unless configuration explicitly opts into serial, unisolated execution. Returns a Graph result; an invalid plan returns a rejection.",
  schema: planShapeSchema,
  readOnly: true,
  async execute(args, context) {
    const plan = planShapeSchema.parse(args);
    const delegation = context.delegation;

    if (!delegation) {
      return rejection(null, [
        {
          code: "delegation_unavailable",
          message: "The task_plan tool requires an active delegation context.",
        },
      ]);
    }

    const runtime = delegation.runtime;
    if (runtime.depth > 0) {
      return rejection(null, [
        {
          code: "nested_delegation_forbidden",
          message: "A subagent cannot start another delegation graph.",
        },
      ]);
    }

    const planId = createPlanId();
    if (!runtime.tryAcquireGraph(planId)) {
      const activePlanId = runtime.activePlanId;
      return rejection(null, [
        {
          code: "graph_already_active",
          message:
            activePlanId !== undefined
              ? `Delegation graph ${activePlanId} is still active; wait for it to finish before submitting another plan.`
              : "A delegation graph is still active; wait for it to finish before submitting another plan.",
          ...(activePlanId !== undefined ? { details: { activePlanId } } : {}),
        },
      ]);
    }

    try {
      const permissionMode = delegation.execution.permissions.mode;
      const delegationPolicy = delegation.execution.delegationPolicy;
      const subagentBudget = delegation.execution.subagentBudget;
      const validation = validatePlan(plan, { permissionMode });
      if (!validation.ok) {
        return await rejectAndRecord(
          delegation,
          planId,
          "validation",
          validation.errors,
        );
      }

      const preflight = await preflightPlan({
        nodes: plan.nodes,
        workspaceRoot: context.workspaceRoot,
        policy:
          delegation.execution.delegationPolicy?.nonGitImplementers ??
          DEFAULT_NON_GIT_IMPLEMENTERS,
      });
      if (!preflight.ok) {
        return await rejectAndRecord(
          delegation,
          planId,
          "preflight",
          preflight.issues,
        );
      }

      let baseline: GraphBaselineFacts | undefined;
      let isolation: NodeIsolation | undefined;
      let applyMode: ApplyMode = "not_applicable";
      const taskCallId = context.toolCallId ?? "task_plan";
      if (preflight.isolationMode === "worktree") {
        const implementerNodeIds = plan.nodes
          .filter((node) => node.type === "implementer")
          .map((node) => node.id);
        const baselineOutcome = await prepareGraphBaseline({
          workspaceRoot: context.workspaceRoot,
          planId,
          implementerNodeIds,
          signal: context.signal,
        });
        if (!baselineOutcome.ok) {
          return await rejectAndRecord(delegation, planId, "preflight", [
            {
              code: "isolation_unavailable",
              message: baselineOutcome.message,
              details: {
                ...baselineOutcome.details,
                reason: baselineOutcome.reason,
                nodeIds: implementerNodeIds,
              },
            },
          ]);
        }
        baseline = baselineOutcome.baseline;
        isolation = new WorktreeIsolation({
          workspaceRoot: context.workspaceRoot,
        });
        applyMode = "pending";
      }
      const apply =
        applyMode === "pending"
          ? new WorktreeApplyService({
              ...(delegationPolicy?.applyMaxPatchBytes !== undefined
                ? { maxPatchBytes: delegationPolicy.applyMaxPatchBytes }
                : {}),
              ...(delegationPolicy?.applyMaxPatchFiles !== undefined
                ? { maxPatchFiles: delegationPolicy.applyMaxPatchFiles }
                : {}),
            })
          : undefined;

      const result = await runGraph({
        plan: createAcceptedPlan({
          planId,
          nodes: plan.nodes.map((node) => ({
            id: node.id,
            // validatePlan accepted the type against SUBAGENT_TYPES.
            type: node.type as SubagentType,
            prompt: node.prompt,
            dependsOn: node.dependsOn,
          })),
        }),
        executor: createNodeExecutor(delegation, taskCallId),
        gate: runtime,
        signal: context.signal,
        permissionMode,
        graphBudget: {
          maxTokens:
            delegationPolicy?.graphMaxTokens ?? DEFAULT_GRAPH_MAX_TOKENS,
          timeMs: delegationPolicy?.graphTimeoutMs ?? DEFAULT_GRAPH_TIMEOUT_MS,
        },
        nodeAllowance: {
          maxTokens: subagentBudget?.maxTokens ?? DEFAULT_SUBAGENT_MAX_TOKENS,
          timeoutMs: subagentBudget?.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS,
        },
        isolationMode: preflight.isolationMode,
        applyMode,
        workspaceRoot: context.workspaceRoot,
        taskCallId,
        ...(apply !== undefined ? { apply } : {}),
        applyRuntime: {
          ...(delegation.execution.approver !== undefined
            ? { approver: delegation.execution.approver }
            : {}),
          ...(delegation.execution.checkpoint !== undefined
            ? { checkpoint: delegation.execution.checkpoint }
            : {}),
          emit: delegation.emit,
          ...(delegation.onApprovalResolved !== undefined
            ? { onApprovalResolved: delegation.onApprovalResolved }
            : {}),
          taskCallId,
        },
        ...(baseline !== undefined ? { baseline } : {}),
        ...(isolation !== undefined ? { isolation } : {}),
        ...(preflight.isolationSource !== undefined
          ? { isolationSource: preflight.isolationSource }
          : {}),
        ...(preflight.warnings.length > 0
          ? { warnings: preflight.warnings }
          : {}),
        ...(context.sessionId !== undefined
          ? { sessionId: context.sessionId }
          : {}),
        ...(runtime.recordSink !== undefined
          ? { recordSink: runtime.recordSink }
          : {}),
        emit: delegation.emit,
      });

      return { content: JSON.stringify(result), isError: false };
    } catch (error) {
      if (error instanceof SessionNotDurableError) {
        return sessionNotDurableResult(error);
      }
      throw error;
    } finally {
      runtime.releaseGraph(planId);
    }
  },
};

function createNodeExecutor(
  delegation: DelegationContext,
  toolCallId: string | undefined,
): NodeExecutor {
  return {
    execute: (input) =>
      runDelegationExecution(
        {
          type: input.type,
          prompt: input.prompt,
          ...(input.sessionId !== undefined
            ? { sessionId: input.sessionId }
            : {}),
          toolCallId: toolCallId ?? "delegation",
          graphNode: {
            planId: input.planId,
            nodeId: input.nodeId,
            attempt: input.attempt,
          },
          ...(input.executionRoot !== undefined
            ? { executionRoot: input.executionRoot }
            : {}),
          ...(input.retainLease === true ? { holdLease: true } : {}),
        },
        // The engine's signal also aborts when the session turns non-durable,
        // so in-flight children stop with the graph.
        { ...delegation, signal: input.signal },
        input.lease,
      ),
  };
}

/** A failed durable append is a tool error, never a fabricated Graph result. */
function sessionNotDurableResult(error: SessionNotDurableError): ToolResult {
  return {
    content: JSON.stringify({
      status: "error",
      code: error.code,
      message: error.message,
      planId: error.planId,
    }),
    isError: true,
  };
}

/** Warning added when a rejection's best-effort audit append fails. */
const REJECTION_RECORD_WARNING =
  "The plan rejection could not be recorded; the session audit trail is incomplete.";

/**
 * Returns the bounded model-facing rejection and, when the Run records, the
 * durable `plan_rejected` audit record. The record keeps every error the
 * validator produced; only the envelope is capped. A failed append is
 * best-effort: the rejection is still returned, with a warning.
 */
async function rejectAndRecord(
  delegation: DelegationContext,
  planId: string,
  stage: PlanRejectionStage,
  errors: RejectionIssue[],
): Promise<ToolResult> {
  const projection = projectRejection(planId, errors);
  const recorded = await delegation.runtime.recordPlanRejection(
    planId,
    stage,
    projection.allErrors,
    delegation.emit,
  );
  const envelope: RejectionEnvelope = recorded
    ? projection.envelope
    : { ...projection.envelope, warnings: [REJECTION_RECORD_WARNING] };
  return rejectionResult(envelope);
}

function rejection(
  planId: string | null,
  errors: RejectionIssue[],
): ToolResult {
  return rejectionResult(projectRejection(planId, errors).envelope);
}

function rejectionResult(envelope: RejectionEnvelope): ToolResult {
  return { content: JSON.stringify(envelope), isError: true };
}
