import type { AgentEvent, GraphReport } from "@mini-agent/core";

/** Compact stderr summary of the final Graph report (graph_result payload). */
export function renderGraphReportSummaryLines(report: GraphReport): string[] {
  const counts = report.counts;
  const lines = [
    `[graph] report ${report.planId} attempt=${report.graphAttempt} status=${report.status} tokens=${report.usage.totalTokens}/${report.budgets.tokens} durationMs=${report.timings.durationMs}/${report.budgets.timeMs} nodes=${counts.total} completed=${counts.nodes.completed} failed=${counts.nodes.failed} blocked=${counts.nodes.blocked} cancelled=${counts.nodes.cancelled} budget_exceeded=${counts.nodes.budget_exceeded} interrupted=${counts.nodes.interrupted} applied=${counts.apply.applied} skipped=${counts.apply.skipped}`,
  ];
  for (const warning of report.warnings) {
    lines.push(`[graph] warning ${warning}`);
  }
  return lines;
}

/**
 * Renders graph lifecycle events as compact stderr lines for headless text
 * output. Non-graph events return no lines; `graph_result` prints the final
 * report summary.
 */
export function renderGraphEventStderrLines(event: AgentEvent): string[] {
  switch (event.type) {
    case "graph_started":
      return [
        `[graph] started ${event.planId} attempt=${event.graphAttempt} nodes=${event.nodeCount} tokens=${event.budgets.tokens} timeMs=${event.budgets.timeMs}`,
      ];
    case "graph_resumed":
      return [
        `[graph] resumed ${event.planId} attempt=${event.graphAttempt} priorAttempt=${event.priorGraphAttempt} action=${event.resumeAction} nodes=${event.nodeCount}`,
      ];
    case "graph_rejected":
      return [
        `[graph] rejected ${event.planId} attempt=${event.graphAttempt} stage=${event.stage} errors=${event.errors.map((error) => error.code).join(",")}`,
      ];
    case "graph_cancel_requested":
      return [
        `[graph] cancel_requested ${event.planId} attempt=${event.graphAttempt} source=${event.source}`,
      ];
    case "graph_finished":
      return [
        `[graph] finished ${event.planId} attempt=${event.graphAttempt} status=${event.status} tokens=${event.usage.totalTokens} durationMs=${event.durationMs}`,
      ];
    case "node_ready":
      return [
        `[node] ready ${event.nodeId} attempt=${event.attempt} deps=${event.dependencyIds.length > 0 ? event.dependencyIds.join(",") : "none"}`,
      ];
    case "node_started":
      return [
        `[node] started ${event.nodeId} attempt=${event.attempt} type=${event.subagentType} kind=${event.kind}`,
      ];
    case "node_finished": {
      let line = `[node] finished ${event.nodeId} attempt=${event.attempt} status=${event.status} tokens=${event.usage.totalTokens} durationMs=${event.durationMs}`;
      if (event.reason !== undefined) {
        line += ` reason=${event.reason}`;
      }
      if (event.error !== undefined) {
        line += ` error=${event.error.code}`;
      }
      if (event.applyStatus !== undefined) {
        line += ` apply=${event.applyStatus}`;
      }
      return [line];
    }
    case "apply_started":
      return [
        `[apply] started ${event.nodeId} attempt=${event.attempt} applyAttempt=${event.applyAttempt} sequence=${event.applySequence}`,
      ];
    case "apply_prepared":
      return [
        `[apply] prepared ${event.nodeId} attempt=${event.attempt} filesChanged=${event.filesChanged}`,
      ];
    case "apply_finished": {
      let line = `[apply] finished ${event.nodeId} attempt=${event.attempt} applyAttempt=${event.applyAttempt} status=${event.status}`;
      if (event.reason !== undefined) {
        line += ` reason=${event.reason}`;
      }
      if (event.filesChanged !== undefined) {
        line += ` filesChanged=${event.filesChanged}`;
      }
      if (event.durationMs !== undefined) {
        line += ` durationMs=${event.durationMs}`;
      }
      if (event.error !== undefined) {
        line += ` error=${event.error.code}`;
      }
      return [line];
    }
    case "apply_recovered":
      return [
        `[apply] recovered ${event.nodeId} attempt=${event.attempt} applyAttempt=${event.applyAttempt} status=${event.status} reason=${event.reason}`,
      ];
    case "graph_result":
      return renderGraphReportSummaryLines(event.report);
    case "graph_interrupted":
      return [
        `[graph] interrupted ${event.planId} attempt=${event.graphAttempt} reason=${event.reason} resumable=${event.resumable ? "yes" : "no"}`,
      ];
    default:
      return [];
  }
}

/** Renders one event's stderr text, or an empty string for non-graph events. */
export function renderGraphEventStderrText(event: AgentEvent): string {
  const lines = renderGraphEventStderrLines(event);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
