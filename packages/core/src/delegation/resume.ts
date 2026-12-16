import type { RunLockGuard } from "../run-lock.js";
import type { NodeBudgetAllowance } from "./budget.js";
import {
  type DelegationGate,
  type GraphClock,
  type GraphResumeSeedNode,
  runGraph,
} from "./graph-engine.js";
import type { GraphResult } from "./graph-result.js";
import { createAcceptedPlan, type SeedNodeStatus } from "./graph-state.js";
import type { NodeExecutor } from "./node-executor.js";
import type { NodeStatus } from "./protocol.js";
import { TERMINAL_NODE_STATUSES } from "./protocol.js";
import type { ReconstructedGraph } from "./reconstruct.js";
import type { GraphRecordSink } from "./records.js";

/** The stable refusal code for a graph that cannot be resumed. */
export const GRAPH_NOT_RESUMABLE = "graph_not_resumable" as const;

/** The refusal code for records written by a newer record schema. */
export const RECORD_SCHEMA_UNSUPPORTED = "record_schema_unsupported" as const;

export type GraphResumeRefusalCode =
  typeof GRAPH_NOT_RESUMABLE | typeof RECORD_SCHEMA_UNSUPPORTED;

export class GraphResumeError extends Error {
  readonly code: GraphResumeRefusalCode;
  readonly planId: string;

  constructor(
    planId: string,
    message: string,
    code: GraphResumeRefusalCode = GRAPH_NOT_RESUMABLE,
  ) {
    super(message);
    this.name = "GraphResumeError";
    this.code = code;
    this.planId = planId;
  }
}

export interface ResumeGraphOptions {
  /** Reconstruction of the interrupted plan; the only source of prior state. */
  reconstruction: ReconstructedGraph;
  executor: NodeExecutor;
  signal: AbortSignal;
  gate: DelegationGate;
  clock?: GraphClock;
  sessionId?: string;
  recordSink?: GraphRecordSink;
  /** Current runtime per-node allowance; subagent defaults apply when omitted. */
  nodeAllowance?: NodeBudgetAllowance;
  /** Finalize as cancelled without starting nodes, even if records say continue. */
  cancel?: boolean;
  /** Workspace Run lock verified before the attempt, each admission, and finalization. */
  lock?: RunLockGuard;
}

/**
 * Composes reconstruction with the seeded engine: opens the next graph
 * attempt, preserves terminal nodes and their evidence, and runs only the
 * non-terminal ones. Corrupt, terminal, rejected, unsupported, or missing
 * plans are refused with `GraphResumeError`.
 */
export async function resumeGraph(
  options: ResumeGraphOptions,
): Promise<GraphResult> {
  const graph = options.reconstruction;
  const plan = graph.plan;
  const nodes = graph.nodes;
  const priorResult = graph.result;
  if (graph.status === "unsupported") {
    throw new GraphResumeError(
      graph.planId,
      graphNotResumableMessage(graph),
      RECORD_SCHEMA_UNSUPPORTED,
    );
  }
  if (
    graph.status !== "interrupted" ||
    !graph.resumable ||
    plan === undefined ||
    nodes === undefined ||
    graph.nextGraphSeq === undefined ||
    !isGraphResult(priorResult)
  ) {
    throw new GraphResumeError(graph.planId, graphNotResumableMessage(graph));
  }
  if (!Number.isInteger(plan.budgets.tokens) || plan.budgets.tokens <= 0) {
    throw new GraphResumeError(
      graph.planId,
      `Delegation graph ${graph.planId} cannot be resumed: its recorded token budget is invalid.`,
    );
  }
  const priorUsage = priorResult.usage;
  if (
    !isTokenCount(priorUsage.inputTokens) ||
    !isTokenCount(priorUsage.outputTokens) ||
    !isTokenCount(priorUsage.totalTokens)
  ) {
    throw new GraphResumeError(
      graph.planId,
      `Delegation graph ${graph.planId} cannot be resumed: its recorded usage is invalid.`,
    );
  }

  const acceptedPlan = createAcceptedPlan({
    planId: graph.planId,
    nodes: plan.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      prompt: node.prompt,
      dependsOn: node.dependsOn,
    })),
  });
  const seedNodes: GraphResumeSeedNode[] = nodes.map((node) => ({
    id: node.id,
    status: toSeedStatus(node.status, graph.planId),
    attempt: node.attempt,
    started: node.started,
    usage: node.usage,
    timings: node.timings,
    transcriptPath: node.transcriptPath,
    envelope: node.envelope,
    error: node.error,
    ...(node.blockedBy !== undefined ? { blockedBy: node.blockedBy } : {}),
  }));
  const cancel = options.cancel === true || graph.resumeAction === "cancel";

  return runGraph({
    plan: acceptedPlan,
    executor: options.executor,
    signal: options.signal,
    gate: options.gate,
    permissionMode: plan.permissionMode,
    isolationMode: plan.isolationMode,
    ...(plan.isolationSource !== undefined
      ? { isolationSource: plan.isolationSource }
      : {}),
    warnings: plan.warnings,
    graphBudget: {
      maxTokens: plan.budgets.tokens,
      timeMs: plan.budgets.timeMs,
    },
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.sessionId !== undefined
      ? { sessionId: options.sessionId }
      : {}),
    ...(options.recordSink !== undefined
      ? { recordSink: options.recordSink }
      : {}),
    ...(options.nodeAllowance !== undefined
      ? { nodeAllowance: options.nodeAllowance }
      : {}),
    ...(options.lock !== undefined ? { lock: options.lock } : {}),
    resume: {
      priorGraphAttempt: graph.graphAttempt,
      resumeAction: cancel ? "cancel" : "continue",
      nextGraphSeq: graph.nextGraphSeq,
      // Cumulative consumption of every prior attempt feeds the ledger.
      priorUsage,
      seed: { nodes: seedNodes },
    },
  });
}

function isGraphResult(
  result: ReconstructedGraph["result"],
): result is GraphResult {
  return "protocolVersion" in result && "nodes" in result && "counts" in result;
}

/** The stable explanation for why a reconstruction cannot be resumed. */
export function graphNotResumableMessage(graph: ReconstructedGraph): string {
  if (graph.status !== "interrupted") {
    return `Delegation graph ${graph.planId} cannot be resumed: status is "${graph.status}".`;
  }
  if (!graph.resumable) {
    return `Delegation graph ${graph.planId} cannot be resumed: its records are corrupt (${graph.reason ?? "record_corrupt"}).`;
  }
  return `Delegation graph ${graph.planId} cannot be resumed: its reconstructed state is incomplete.`;
}

const SEED_NODE_STATUSES = new Set<string>(TERMINAL_NODE_STATUSES);

function toSeedStatus(status: NodeStatus, planId: string): SeedNodeStatus {
  if (!SEED_NODE_STATUSES.has(status)) {
    throw new GraphResumeError(
      planId,
      `Delegation graph ${planId} cannot be resumed: node status "${status}" is not a reconstructed state.`,
    );
  }
  return status as SeedNodeStatus;
}

function isTokenCount(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}
