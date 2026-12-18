import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import type {
  GraphResult,
  GraphTimings,
  NodeError,
  NodeTimings,
} from "./graph-result.js";
import {
  type ApplyStatus,
  countGraphStatuses,
  type GraphCounts,
  type GraphStatus,
  type NodeStatus,
} from "./protocol.js";
import type { ReconstructedGraph, ReconstructedResult } from "./reconstruct.js";

export const GRAPH_REPORT_VERSION = 1;

export interface GraphReportApply {
  status: ApplyStatus;
  reason?: string;
  errorCode?: string;
  durationMs?: number;
  filesChanged?: number;
}

export interface GraphReportNode {
  id: string;
  type: SubagentType;
  status: NodeStatus;
  reason?: string;
  error: NodeError | null;
  apply: GraphReportApply;
  usage: Usage;
  timings: NodeTimings;
  transcriptPath: string | null;
}

/** Diagnostic view of one Delegation graph, distinct from the Graph summary. */
export interface GraphReport {
  reportVersion: typeof GRAPH_REPORT_VERSION;
  planId: string;
  graphAttempt: number;
  status: GraphStatus;
  counts: GraphCounts;
  usage: Usage;
  timings: GraphTimings;
  budgets: { tokens: number; timeMs: number };
  warnings: string[];
  nodes: GraphReportNode[];
}

export interface GraphReportApplyInput {
  status: ApplyStatus;
  reason?: string;
  error?: NodeError | null;
  errorCode?: string;
  durationMs?: number | null;
  filesChanged?: number | null;
}

export interface GraphReportNodeInput {
  id: string;
  type: SubagentType;
  status: NodeStatus;
  reason?: string;
  error?: NodeError | null;
  apply: GraphReportApplyInput;
  usage: Usage;
  timings: NodeTimings;
  transcriptPath: string | null;
}

export interface GraphReportInput {
  planId: string;
  graphAttempt: number;
  status: GraphStatus;
  usage: Usage;
  timings: GraphTimings;
  budgets: { tokens: number; timeMs: number };
  warnings?: readonly string[];
  nodes: readonly GraphReportNodeInput[];
}

function copyError(error: NodeError | null | undefined): NodeError | null {
  if (error === null || error === undefined) {
    return null;
  }
  return {
    code: error.code,
    message: error.message,
    ...(error.details !== undefined ? { details: { ...error.details } } : {}),
  };
}

function reportApply(apply: GraphReportApplyInput): GraphReportApply {
  const errorCode = apply.errorCode ?? apply.error?.code;
  return {
    status: apply.status,
    ...(apply.reason !== undefined ? { reason: apply.reason } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(apply.durationMs !== undefined && apply.durationMs !== null
      ? { durationMs: apply.durationMs }
      : {}),
    ...(apply.filesChanged !== undefined && apply.filesChanged !== null
      ? { filesChanged: apply.filesChanged }
      : {}),
  };
}

/**
 * Pure builder shared by the live engine and offline reconstruction. Counts
 * always derive from the projected nodes, so they cannot disagree with them.
 */
export function buildGraphReport(input: GraphReportInput): GraphReport {
  const nodes: GraphReportNode[] = input.nodes.map((node) => ({
    id: node.id,
    type: node.type,
    status: node.status,
    ...(node.reason !== undefined ? { reason: node.reason } : {}),
    error: copyError(node.error ?? null),
    apply: reportApply(node.apply),
    usage: { ...node.usage },
    timings: { ...node.timings },
    transcriptPath: node.transcriptPath,
  }));
  return {
    reportVersion: GRAPH_REPORT_VERSION,
    planId: input.planId,
    graphAttempt: input.graphAttempt,
    status: input.status,
    counts: countGraphStatuses(
      nodes.map((node) => ({
        status: node.status,
        applyStatus: node.apply.status,
      })),
    ),
    usage: { ...input.usage },
    timings: { ...input.timings },
    budgets: {
      tokens: input.budgets.tokens,
      timeMs: input.budgets.timeMs,
    },
    warnings: [...(input.warnings ?? [])],
    nodes,
  };
}

const RECONSTRUCTED_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "partial",
  "failed",
  "cancelled",
  "interrupted",
]);

function isGraphResult(result: ReconstructedResult): result is GraphResult {
  return (
    RECONSTRUCTED_STATUSES.has(result.status) &&
    "protocolVersion" in result &&
    "counts" in result &&
    "nodes" in result
  );
}

/**
 * Derives the Graph report from a reconstructed terminal or interrupted graph.
 * Rejected, unsupported, or record-less plans have no report.
 */
export function buildGraphReportFromReconstructed(
  graph: ReconstructedGraph,
): GraphReport | undefined {
  const { plan, nodes, result } = graph;
  if (!plan || !nodes || !isGraphResult(result)) {
    return undefined;
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const reportNodes: GraphReportNodeInput[] = [];
  for (const planNode of plan.nodes) {
    const node = byId.get(planNode.id);
    if (!node) {
      return undefined;
    }
    const evidence = node.applyEvidence;
    const apply = node.apply;
    reportNodes.push({
      id: node.id,
      type: node.type,
      status: node.status,
      ...(node.reason !== undefined ? { reason: node.reason } : {}),
      error: node.error,
      apply: {
        status: apply?.status ?? "not_applicable",
        ...(apply?.reason !== undefined ? { reason: apply.reason } : {}),
        error: apply?.error ?? null,
        ...(evidence?.durationMs !== undefined
          ? { durationMs: evidence.durationMs }
          : {}),
        ...(evidence?.filesChanged !== undefined
          ? { filesChanged: evidence.filesChanged }
          : {}),
      },
      usage: node.usage,
      timings: node.timings,
      transcriptPath: node.transcriptPath,
    });
  }
  return buildGraphReport({
    planId: graph.planId,
    graphAttempt: graph.graphAttempt,
    status: result.status,
    usage: result.usage,
    timings: result.timings,
    budgets: plan.budgets,
    warnings: graph.warnings,
    nodes: reportNodes,
  });
}
