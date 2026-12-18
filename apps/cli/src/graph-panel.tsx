import {
  type AgentEvent,
  type ApplyStatus,
  addUsage,
  buildGraphReportFromReconstructed,
  countGraphStatuses,
  emptyUsage,
  type GraphCounts,
  type GraphNodeMetadata,
  type GraphReport,
  type GraphReportNode,
  type GraphStatus,
  isReconstructedGraphResult,
  type NodeStatus,
  type ReconstructedGraph,
  type RejectionIssue,
  type ResumeAction,
  type SubagentType,
  type Usage,
} from "@mini-agent/core";
import { Box, Text } from "ink";
import type React from "react";
import { useEffect, useState } from "react";
import { renderGraphReportSummaryLines } from "./graph-event-text.js";

export type GraphPanelStatus = GraphStatus | "cancelling" | "rejected";

export interface GraphPanelNode {
  id: string;
  type: SubagentType;
  dependsOn: string[];
  status: NodeStatus;
  attempt?: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  usage: Usage;
  applyStatus?: ApplyStatus;
  applyReason?: string;
  applyErrorCode?: string;
  applyDurationMs?: number;
  applyFilesChanged?: number;
  reason?: string;
  errorCode?: string;
  transcriptPath?: string | null;
}

export interface GraphPanelRejection {
  stage?: string;
  errors: readonly RejectionIssue[];
  errorsOmitted?: number;
}

export interface GraphPanelGraphState {
  planId: string;
  graphAttempt: number;
  status: GraphPanelStatus;
  nodes: GraphPanelNode[];
  budgets: { tokens: number; timeMs: number };
  usage: Usage;
  counts: GraphCounts;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  warnings: string[];
  frozen: boolean;
  report?: GraphReport;
  rejected?: GraphPanelRejection;
}

export interface GraphPanelState {
  activePlanId?: string;
  graphs: Readonly<Record<string, GraphPanelGraphState>>;
}

export function createGraphPanelState(): GraphPanelState {
  return { graphs: {} };
}

function cloneUsage(usage: Usage): Usage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

function recomputeCounts(nodes: readonly GraphPanelNode[]): GraphCounts {
  return countGraphStatuses(
    nodes.map((node) => ({
      status: node.status,
      applyStatus: node.applyStatus ?? "not_applicable",
    })),
  );
}

function emptyGraphState(
  planId: string,
  graphAttempt: number,
): GraphPanelGraphState {
  return {
    planId,
    graphAttempt,
    status: "running",
    nodes: [],
    budgets: { tokens: 0, timeMs: 0 },
    usage: emptyUsage(),
    counts: recomputeCounts([]),
    warnings: [],
    frozen: false,
  };
}

function replaceGraph(
  state: GraphPanelState,
  planId: string,
  graph: GraphPanelGraphState,
  activate: boolean,
): GraphPanelState {
  const shouldActivate =
    activate ||
    state.activePlanId === undefined ||
    state.activePlanId === planId;
  return {
    ...state,
    ...(shouldActivate ? { activePlanId: planId } : {}),
    graphs: { ...state.graphs, [planId]: graph },
  };
}

function updateNodeGraph(
  state: GraphPanelState,
  planId: string,
  nodeId: string,
  update: (node: GraphPanelNode) => GraphPanelNode,
  graphUpdate?: (graph: GraphPanelGraphState) => Partial<GraphPanelGraphState>,
): GraphPanelState {
  const current = state.graphs[planId];
  if (current === undefined || current.frozen) {
    return state;
  }
  const nodes = updateNode(current, nodeId, update);
  if (nodes === current.nodes) {
    return state;
  }
  const graph: GraphPanelGraphState = {
    ...current,
    ...(graphUpdate?.(current) ?? {}),
    nodes,
    counts: recomputeCounts(nodes),
  };
  return replaceGraph(state, planId, graph, false);
}

function updateNode(
  graph: GraphPanelGraphState,
  nodeId: string,
  update: (node: GraphPanelNode) => GraphPanelNode,
): GraphPanelNode[] {
  let changed = false;
  const nodes = graph.nodes.map((node) => {
    if (node.id !== nodeId) {
      return node;
    }
    changed = true;
    return update(node);
  });
  return changed ? nodes : graph.nodes;
}

function planNodesFromMetadata(
  metadata: readonly GraphNodeMetadata[],
  priorNodes: readonly GraphPanelNode[] = [],
): GraphPanelNode[] {
  const priorById = new Map(priorNodes.map((node) => [node.id, node]));
  return metadata.map((meta): GraphPanelNode => {
    const prior = priorById.get(meta.id);
    if (prior !== undefined) {
      return {
        ...prior,
        type: meta.type,
        dependsOn: [...meta.dependsOn],
      };
    }
    return {
      id: meta.id,
      type: meta.type,
      dependsOn: [...meta.dependsOn],
      status: "pending",
      usage: emptyUsage(),
    };
  });
}

interface PanelNodePrior {
  dependsOn: readonly string[];
  attempt?: number;
}

function reportNodeToPanelNode(
  node: GraphReportNode,
  prior?: PanelNodePrior,
): GraphPanelNode {
  return {
    id: node.id,
    type: node.type,
    dependsOn: prior ? [...prior.dependsOn] : [],
    status: node.status,
    ...(prior?.attempt !== undefined ? { attempt: prior.attempt } : {}),
    ...(node.timings.startedAt !== null
      ? { startedAt: node.timings.startedAt }
      : {}),
    ...(node.timings.finishedAt !== null
      ? { finishedAt: node.timings.finishedAt }
      : {}),
    ...(node.timings.durationMs !== null
      ? { durationMs: node.timings.durationMs }
      : {}),
    usage: cloneUsage(node.usage),
    applyStatus: node.apply.status,
    ...(node.apply.reason !== undefined
      ? { applyReason: node.apply.reason }
      : {}),
    ...(node.apply.errorCode !== undefined
      ? { applyErrorCode: node.apply.errorCode }
      : {}),
    ...(node.apply.durationMs !== undefined
      ? { applyDurationMs: node.apply.durationMs }
      : {}),
    ...(node.apply.filesChanged !== undefined
      ? { applyFilesChanged: node.apply.filesChanged }
      : {}),
    ...(node.reason !== undefined ? { reason: node.reason } : {}),
    ...(node.error !== null ? { errorCode: node.error.code } : {}),
    transcriptPath: node.transcriptPath,
  };
}

function graphResultNodes(
  report: GraphReport,
  priorById: ReadonlyMap<string, PanelNodePrior>,
): GraphPanelNode[] {
  return report.nodes.map((node) =>
    reportNodeToPanelNode(node, priorById.get(node.id)),
  );
}

/**
 * Pure graph-event reducer. Non-graph events are ignored. A graph freezes on
 * `graph_result` so late or duplicate lifecycle events cannot change it.
 */
export function reduceGraphPanel(
  state: GraphPanelState,
  event: AgentEvent,
): GraphPanelState {
  switch (event.type) {
    case "graph_started": {
      const nodes = planNodesFromMetadata(event.nodes);
      const graph: GraphPanelGraphState = {
        planId: event.planId,
        graphAttempt: event.graphAttempt,
        status: "running",
        nodes,
        budgets: { ...event.budgets },
        usage: emptyUsage(),
        counts: recomputeCounts(nodes),
        startedAt: event.at,
        warnings: [],
        frozen: false,
      };
      return replaceGraph(state, event.planId, graph, true);
    }
    case "graph_resumed": {
      const current = state.graphs[event.planId];
      if (current?.frozen) {
        return state;
      }
      const nodes = planNodesFromMetadata(event.nodes, current?.nodes);
      const graph: GraphPanelGraphState = {
        ...(current ?? emptyGraphState(event.planId, event.graphAttempt)),
        planId: event.planId,
        graphAttempt: event.graphAttempt,
        status: "running",
        nodes,
        usage: current ? current.usage : emptyUsage(),
        counts: recomputeCounts(nodes),
        startedAt: event.at,
        finishedAt: undefined,
        durationMs: undefined,
        warnings: [...(current?.warnings ?? []), ...(event.warnings ?? [])],
        frozen: false,
        report: undefined,
        rejected: undefined,
      };
      return replaceGraph(state, event.planId, graph, true);
    }
    case "graph_rejected": {
      const current = state.graphs[event.planId];
      if (current?.frozen) {
        return state;
      }
      const graph: GraphPanelGraphState = {
        ...(current ?? emptyGraphState(event.planId, event.graphAttempt)),
        planId: event.planId,
        graphAttempt: event.graphAttempt,
        status: "rejected",
        nodes: [],
        usage: emptyUsage(),
        counts: recomputeCounts([]),
        startedAt: event.at,
        warnings: [],
        frozen: true,
        rejected: {
          stage: event.stage,
          errors: event.errors,
          ...(event.errorsOmitted !== undefined
            ? { errorsOmitted: event.errorsOmitted }
            : {}),
        },
      };
      return replaceGraph(state, event.planId, graph, true);
    }
    case "graph_cancel_requested": {
      const current = state.graphs[event.planId];
      if (current === undefined || current.frozen) {
        return state;
      }
      const graph: GraphPanelGraphState = {
        ...current,
        status: current.status === "running" ? "cancelling" : current.status,
      };
      return replaceGraph(state, event.planId, graph, false);
    }
    case "node_ready": {
      return updateNodeGraph(state, event.planId, event.nodeId, (node) => ({
        ...node,
        status: "ready",
        attempt: event.attempt,
      }));
    }
    case "node_started": {
      return updateNodeGraph(state, event.planId, event.nodeId, (node) => ({
        ...node,
        type: event.subagentType,
        status: "running",
        attempt: event.attempt,
        startedAt: event.at,
        finishedAt: undefined,
        durationMs: undefined,
        usage: emptyUsage(),
        reason: undefined,
        errorCode: undefined,
        transcriptPath: undefined,
        applyStatus: undefined,
        applyReason: undefined,
        applyErrorCode: undefined,
        applyDurationMs: undefined,
        applyFilesChanged: undefined,
      }));
    }
    case "node_finished": {
      return updateNodeGraph(
        state,
        event.planId,
        event.nodeId,
        (node) => ({
          ...node,
          status: event.status,
          attempt: event.attempt,
          ...(event.startedAt !== undefined
            ? { startedAt: event.startedAt }
            : {}),
          finishedAt: event.finishedAt,
          durationMs: event.durationMs,
          usage: cloneUsage(event.usage),
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          ...(event.error !== undefined ? { errorCode: event.error.code } : {}),
          ...(event.transcriptPath !== undefined
            ? { transcriptPath: event.transcriptPath }
            : {}),
          ...(event.applyStatus !== undefined
            ? { applyStatus: event.applyStatus }
            : {}),
        }),
        (graph) => ({ usage: addUsage(graph.usage, event.usage) }),
      );
    }
    case "apply_started": {
      return updateNodeGraph(state, event.planId, event.nodeId, (node) => ({
        ...node,
        applyStatus: "running",
        applyReason: undefined,
        applyErrorCode: undefined,
      }));
    }
    case "apply_prepared": {
      return updateNodeGraph(state, event.planId, event.nodeId, (node) => ({
        ...node,
        applyStatus: "running",
        applyFilesChanged: event.filesChanged,
      }));
    }
    case "apply_finished": {
      return updateNodeGraph(state, event.planId, event.nodeId, (node) => ({
        ...node,
        applyStatus: event.status,
        ...(event.reason !== undefined
          ? { applyReason: event.reason }
          : { applyReason: undefined }),
        ...(event.error !== undefined
          ? { applyErrorCode: event.error.code }
          : { applyErrorCode: undefined }),
        ...(event.durationMs !== undefined
          ? { applyDurationMs: event.durationMs }
          : {}),
        ...(event.filesChanged !== undefined
          ? { applyFilesChanged: event.filesChanged }
          : {}),
      }));
    }
    case "apply_recovered": {
      return updateNodeGraph(state, event.planId, event.nodeId, (node) => ({
        ...node,
        applyStatus: event.status,
        applyReason: event.reason,
        ...(event.error !== undefined
          ? { applyErrorCode: event.error.code }
          : { applyErrorCode: undefined }),
        ...(event.filesChanged !== undefined
          ? { applyFilesChanged: event.filesChanged }
          : {}),
      }));
    }
    case "graph_finished": {
      const current = state.graphs[event.planId];
      if (current === undefined || current.frozen) {
        return state;
      }
      const graph: GraphPanelGraphState = {
        ...current,
        status: event.status,
        counts: event.counts,
        usage: cloneUsage(event.usage),
        durationMs: event.durationMs,
        finishedAt: event.finishedAt,
      };
      return replaceGraph(state, event.planId, graph, false);
    }
    case "graph_interrupted": {
      const current = state.graphs[event.planId];
      if (current === undefined || current.frozen) {
        return state;
      }
      const graph: GraphPanelGraphState = {
        ...current,
        status: "interrupted",
        counts: event.counts,
      };
      return replaceGraph(state, event.planId, graph, false);
    }
    case "graph_result": {
      const current = state.graphs[event.planId];
      if (current?.frozen) {
        return state;
      }
      const base =
        current ?? emptyGraphState(event.planId, event.report.graphAttempt);
      const priorById = new Map<string, PanelNodePrior>(
        base.nodes.map((node) => [
          node.id,
          {
            dependsOn: node.dependsOn,
            ...(node.attempt !== undefined ? { attempt: node.attempt } : {}),
          },
        ]),
      );
      const graph: GraphPanelGraphState = {
        ...base,
        graphAttempt: event.report.graphAttempt,
        status: event.report.status,
        nodes: graphResultNodes(event.report, priorById),
        budgets: { ...event.report.budgets },
        usage: cloneUsage(event.report.usage),
        counts: event.report.counts,
        startedAt: event.report.timings.startedAt,
        finishedAt: event.report.timings.finishedAt,
        durationMs: event.report.timings.durationMs,
        warnings: [...event.report.warnings],
        frozen: true,
        report: event.report,
        rejected: undefined,
      };
      return replaceGraph(state, event.planId, graph, false);
    }
    default: {
      return state;
    }
  }
}

/** Seeds a panel graph from durable reconstruction before resumed events. */
export function seedGraphPanelFromReconstruction(
  state: GraphPanelState,
  reconstructed: ReconstructedGraph,
): GraphPanelState {
  const plan = reconstructed.plan;
  const report = buildGraphReportFromReconstructed(reconstructed);
  const result = isReconstructedGraphResult(reconstructed.result)
    ? reconstructed.result
    : undefined;
  if (plan === undefined && report === undefined) {
    return state;
  }
  const attemptsById = new Map(
    (reconstructed.nodes ?? []).map((node) => [node.id, node]),
  );
  const priorById = new Map<string, PanelNodePrior>();
  for (const planNode of plan?.nodes ?? []) {
    const attempt = attemptsById.get(planNode.id)?.attempt;
    priorById.set(planNode.id, {
      dependsOn: planNode.dependsOn,
      ...(attempt !== undefined && attempt !== null ? { attempt } : {}),
    });
  }
  let nodes: GraphPanelNode[];
  if (report !== undefined) {
    nodes = graphResultNodes(report, priorById);
  } else if (plan !== undefined) {
    nodes = plan.nodes.map((planNode): GraphPanelNode => {
      const node = attemptsById.get(planNode.id);
      return {
        id: planNode.id,
        type: planNode.type,
        dependsOn: [...planNode.dependsOn],
        status: node?.status ?? "pending",
        ...(node?.attempt !== null && node?.attempt !== undefined
          ? { attempt: node.attempt }
          : {}),
        ...(node?.timings.startedAt !== null &&
        node?.timings.startedAt !== undefined
          ? { startedAt: node.timings.startedAt }
          : {}),
        ...(node?.timings.finishedAt !== null &&
        node?.timings.finishedAt !== undefined
          ? { finishedAt: node.timings.finishedAt }
          : {}),
        ...(node?.timings.durationMs !== null &&
        node?.timings.durationMs !== undefined
          ? { durationMs: node.timings.durationMs }
          : {}),
        usage: node ? cloneUsage(node.usage) : emptyUsage(),
        ...(node?.apply !== undefined
          ? {
              applyStatus: node.apply.status,
              ...(node.apply.reason !== undefined
                ? { applyReason: node.apply.reason }
                : {}),
              ...(node.apply.error !== null
                ? { applyErrorCode: node.apply.error.code }
                : {}),
            }
          : {}),
        ...(node?.reason !== undefined ? { reason: node.reason } : {}),
        ...(node?.error !== null && node?.error !== undefined
          ? { errorCode: node.error.code }
          : {}),
        ...(node?.transcriptPath !== undefined
          ? { transcriptPath: node.transcriptPath }
          : {}),
      };
    });
  } else {
    nodes = [];
  }

  if (
    reconstructed.status === "unsupported" ||
    reconstructed.status === "none"
  ) {
    return state;
  }
  const status: GraphPanelStatus = reconstructed.status;
  const graph: GraphPanelGraphState = {
    planId: reconstructed.planId,
    graphAttempt: reconstructed.graphAttempt,
    status,
    nodes,
    budgets: report?.budgets ?? plan?.budgets ?? { tokens: 0, timeMs: 0 },
    usage: report?.usage ?? result?.usage ?? emptyUsage(),
    counts: report?.counts ?? recomputeCounts(nodes),
    ...(report?.timings.startedAt !== undefined
      ? { startedAt: report.timings.startedAt }
      : result?.timings.startedAt !== undefined
        ? { startedAt: result.timings.startedAt }
        : {}),
    ...(report?.timings.finishedAt !== undefined
      ? { finishedAt: report.timings.finishedAt }
      : result?.timings.finishedAt !== undefined
        ? { finishedAt: result.timings.finishedAt }
        : {}),
    ...(report?.timings.durationMs !== undefined
      ? { durationMs: report.timings.durationMs }
      : result?.timings.durationMs !== undefined
        ? { durationMs: result.timings.durationMs }
        : {}),
    warnings: report?.warnings ?? [...reconstructed.warnings],
    frozen: reconstructed.status !== "interrupted",
    ...(report !== undefined ? { report } : {}),
    ...(reconstructed.result.status === "rejected"
      ? {
          rejected: {
            errors: reconstructed.result.errors,
            ...(reconstructed.result.errorsOmitted !== undefined
              ? { errorsOmitted: reconstructed.result.errorsOmitted }
              : {}),
          },
        }
      : {}),
  };
  return replaceGraph(state, reconstructed.planId, graph, true);
}

export function formatDurationMs(
  durationMs: number | undefined | null,
): string {
  if (durationMs === undefined || durationMs === null) {
    return "-";
  }
  const value = Math.max(0, Math.round(durationMs));
  return value < 1_000 ? `${value}ms` : `${(value / 1_000).toFixed(1)}s`;
}

/** Elapsed time from event timestamps for live graphs, or frozen duration. */
export function graphPanelElapsedMs(
  graph: GraphPanelGraphState,
  nowMs: number,
): number {
  const running = graph.status === "running" || graph.status === "cancelling";
  if (running && graph.startedAt !== undefined) {
    const started = Date.parse(graph.startedAt);
    if (Number.isFinite(started)) {
      return Math.max(0, nowMs - started);
    }
  }
  return graph.durationMs ?? 0;
}

export function renderGraphPanelHeader(
  graph: GraphPanelGraphState,
  nowMs: number,
): string {
  const counts = graph.counts;
  const elapsed = formatDurationMs(graphPanelElapsedMs(graph, nowMs));
  return `Graph ${graph.planId.slice(0, 8)} · attempt ${graph.graphAttempt} · ${graph.status} · elapsed ${elapsed} · tokens ${graph.usage.totalTokens}/${graph.budgets.tokens} · counts total=${counts.total} completed=${counts.nodes.completed} failed=${counts.nodes.failed} blocked=${counts.nodes.blocked} cancelled=${counts.nodes.cancelled} budget_exceeded=${counts.nodes.budget_exceeded} interrupted=${counts.nodes.interrupted} applied=${counts.apply.applied} skipped=${counts.apply.skipped}`;
}

function truncatePointer(value: string): string {
  const max = 48;
  const characters = Array.from(value);
  if (characters.length <= max) {
    return value;
  }
  return `…${characters.slice(-(max - 1)).join("")}`;
}

export function renderGraphPanelNodeLine(node: GraphPanelNode): string {
  const marker = node.dependsOn.length > 0 ? "↳" : "•";
  const transcript =
    node.transcriptPath === undefined || node.transcriptPath === null
      ? "-"
      : truncatePointer(node.transcriptPath);
  let line = `${marker} ${node.id} ${node.type} status=${node.status} apply=${node.applyStatus ?? "-"} duration=${formatDurationMs(node.durationMs)} tokens=${node.usage.totalTokens}`;
  if (node.reason !== undefined) {
    line += ` reason=${node.reason}`;
  }
  if (node.errorCode !== undefined) {
    line += ` error=${node.errorCode}`;
  }
  if (node.applyReason !== undefined) {
    line += ` applyReason=${node.applyReason}`;
  }
  if (node.applyErrorCode !== undefined) {
    line += ` applyError=${node.applyErrorCode}`;
  }
  if (node.applyDurationMs !== undefined) {
    line += ` applyDuration=${formatDurationMs(node.applyDurationMs)}`;
  }
  if (node.applyFilesChanged !== undefined) {
    line += ` applyFiles=${node.applyFilesChanged}`;
  }
  line += ` transcript=${transcript}`;
  return line;
}

export interface GraphPanelProps {
  state: GraphPanelState;
  /** Fixed clock for tests; otherwise a local tick drives live elapsed time. */
  nowMs?: number;
}

export function GraphPanel({
  state,
  nowMs,
}: GraphPanelProps): React.ReactElement | null {
  const active =
    state.activePlanId === undefined
      ? undefined
      : state.graphs[state.activePlanId];
  const running =
    active !== undefined &&
    (active.status === "running" || active.status === "cancelling");
  const [, setTick] = useState(0);

  useEffect(() => {
    if (nowMs !== undefined || !running) {
      return;
    }
    const timer = setInterval(() => setTick((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [nowMs, running]);

  if (active === undefined) {
    return null;
  }

  const now = nowMs ?? Date.now();
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="cyan"
      paddingX={1}
    >
      <Text color="cyan" bold>
        {renderGraphPanelHeader(active, now)}
      </Text>
      {active.nodes.map((node) => (
        <Text key={node.id}>{renderGraphPanelNodeLine(node)}</Text>
      ))}
      {active.warnings.length > 0 ? (
        <Text color="yellow">
          {active.warnings.map((warning) => `warning: ${warning}`).join("\n")}
        </Text>
      ) : null}
      {active.rejected !== undefined ? (
        <>
          <Text color="red">
            Rejected{active.rejected.stage ? ` (${active.rejected.stage})` : ""}
            {active.rejected.errorsOmitted !== undefined
              ? ` (+${active.rejected.errorsOmitted} omitted)`
              : ""}
            :
          </Text>
          {active.rejected.errors.map((error) => (
            <Text key={`${error.code}:${error.message}`} color="red">
              - {error.code}: {error.message}
            </Text>
          ))}
        </>
      ) : null}
      {active.frozen && active.report !== undefined ? (
        <Text color="green">
          {renderGraphReportSummaryLines(active.report).join("\n")}
        </Text>
      ) : null}
    </Box>
  );
}

export interface GraphInterruptedBannerInfo {
  planId: string;
  resumable: boolean;
  resumeAction: ResumeAction;
}

export function GraphInterruptedBanner({
  graphs,
}: {
  graphs: readonly GraphInterruptedBannerInfo[];
}): React.ReactElement | null {
  if (graphs.length === 0) {
    return null;
  }
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="yellow"
      paddingX={1}
    >
      {graphs.map((graph) => (
        <Text key={graph.planId} color="yellow">
          {graph.resumable
            ? `⚠ Graph ${graph.planId.slice(0, 8)} interrupted — /graph resume ${graph.planId}${graph.resumeAction === "cancel" ? " --cancel" : ""}`
            : `⚠ Graph ${graph.planId.slice(0, 8)} interrupted — not resumable`}
        </Text>
      ))}
    </Box>
  );
}
