import type { GraphReport } from "@mini-agent/core";

/** Renders one Graph report as deterministic human-readable lines. */
export function renderGraphReportLines(report: GraphReport): string[] {
  const lines = [
    "Graph report:",
    `Plan ${report.planId} attempt ${report.graphAttempt}: ${report.status}`,
    `Budgets: tokens=${report.budgets.tokens} timeMs=${report.budgets.timeMs}`,
    `Tokens: input=${report.usage.inputTokens} output=${report.usage.outputTokens} total=${report.usage.totalTokens}`,
    `Timings: started=${report.timings.startedAt} finished=${report.timings.finishedAt} durationMs=${report.timings.durationMs}`,
    `Counts: completed=${report.counts.nodes.completed} failed=${report.counts.nodes.failed} blocked=${report.counts.nodes.blocked} cancelled=${report.counts.nodes.cancelled} budget_exceeded=${report.counts.nodes.budget_exceeded} interrupted=${report.counts.nodes.interrupted}`,
    "Nodes:",
  ];
  for (const node of report.nodes) {
    let line = `  - ${node.id} (${node.type}): ${node.status}`;
    if (node.reason !== undefined) {
      line += `; reason=${node.reason}`;
    }
    if (node.error !== null) {
      line += `; error=${node.error.code}`;
    }
    if (node.apply.status !== "not_applicable") {
      const reason =
        node.apply.reason === undefined ? "" : `(${node.apply.reason})`;
      line += `; apply=${node.apply.status}${reason}`;
    }
    if (node.apply.errorCode !== undefined) {
      line += `; applyError=${node.apply.errorCode}`;
    }
    if (node.apply.durationMs !== undefined) {
      line += `; applyDurationMs=${node.apply.durationMs}`;
    }
    if (node.apply.filesChanged !== undefined) {
      line += `; filesChanged=${node.apply.filesChanged}`;
    }
    line += `; tokens=${node.usage.totalTokens}`;
    if (node.timings.durationMs !== null) {
      line += `; durationMs=${node.timings.durationMs}`;
    }
    if (node.transcriptPath !== null) {
      line += `; transcript=${node.transcriptPath}`;
    }
    lines.push(line);
  }
  if (report.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  return lines;
}

export function renderGraphReportText(report: GraphReport): string {
  return `${renderGraphReportLines(report).join("\n")}\n`;
}
