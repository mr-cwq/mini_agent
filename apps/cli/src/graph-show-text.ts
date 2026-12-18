import {
  buildGraphReportFromReconstructed,
  buildTranscriptIndexFromReconstructed,
  type GraphReport,
  type GraphResult,
  isReconstructedGraphResult,
  type ReconstructedGraph,
} from "@mini-agent/core";
import { renderGraphReportLines } from "./graph-report-text.js";
import { renderTranscriptIndexLines } from "./transcript-index-text.js";

export interface GraphLiveRunHint {
  live: boolean;
  pid?: number;
}

export function renderGraphLiveRunLine(liveRun: GraphLiveRunHint): string {
  const pid = liveRun.pid !== undefined ? ` (pid ${liveRun.pid})` : "";
  return `Live run: active${pid}; status is reconstructed from records only.\n`;
}

/** Renders one reconstructed graph for the offline `graph show` / `/graph show` view. */
export function renderGraphShowText(
  reconstructed: ReconstructedGraph,
  liveRun?: GraphLiveRunHint,
): string {
  const lines = [
    `Plan ${reconstructed.planId}: ${reconstructed.status}`,
    `Attempt: ${reconstructed.graphAttempt}`,
    `Resumable: ${reconstructed.resumable ? "yes" : "no"} (${reconstructed.resumeAction})`,
  ];
  if (reconstructed.reason !== undefined) {
    lines.push(`Reason: ${reconstructed.reason}`);
  }
  const result = reconstructed.result;
  const report = buildGraphReportFromReconstructed(reconstructed);
  const transcriptIndex = buildTranscriptIndexFromReconstructed(reconstructed);
  if (reconstructed.warnings.length > 0 && report === undefined) {
    lines.push("Warnings:");
    for (const warning of reconstructed.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  if (isReconstructedGraphResult(result)) {
    lines.push(result.summary);
    lines.push(
      ...(report
        ? renderGraphReportLines(report)
        : renderGraphResultLines(result)),
    );
  } else if (result.status === "rejected") {
    lines.push("Errors:");
    for (const error of result.errors) {
      lines.push(`- ${error.code}: ${error.message}`);
    }
  } else if (result.status === "unsupported") {
    lines.push(
      `Record schema: recordVersion ${result.recordVersion} (unsupported)`,
    );
  } else if (result.status === "none") {
    lines.push("No records found for this plan.");
  }
  if (
    reconstructed.rollbacks !== undefined &&
    reconstructed.rollbacks.length > 0
  ) {
    lines.push("Rollbacks:");
    for (const rollback of reconstructed.rollbacks) {
      let line = `  - ${rollback.nodeId} apply=${rollback.applyId} rollback=${rollback.rollbackId} status=${rollback.status} range=${rollback.applySequenceRange[0]}-${rollback.applySequenceRange[1]} reason=${rollback.reason}`;
      if (rollback.conflictRef !== undefined && rollback.conflictRef !== null) {
        line += ` conflict=${rollback.conflictRef}`;
      }
      lines.push(line);
    }
  }
  if (transcriptIndex !== undefined) {
    lines.push(...renderTranscriptIndexLines(transcriptIndex));
  }
  if (liveRun?.live) {
    lines.push(renderGraphLiveRunLine(liveRun).trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

export function renderGraphResultLines(result: GraphResult): string[] {
  const lines = [
    `Tokens: input=${result.usage.inputTokens} output=${result.usage.outputTokens} total=${result.usage.totalTokens}`,
    `Timings: started=${result.timings.startedAt} finished=${result.timings.finishedAt} durationMs=${result.timings.durationMs}`,
    `Counts: completed=${result.counts.nodes.completed} failed=${result.counts.nodes.failed} blocked=${result.counts.nodes.blocked} cancelled=${result.counts.nodes.cancelled} budget_exceeded=${result.counts.nodes.budget_exceeded} interrupted=${result.counts.nodes.interrupted}`,
    "Nodes:",
  ];
  for (const node of result.nodes) {
    let line = `  - ${node.id} (${node.type}): ${node.status}`;
    if (node.apply.status !== "not_applicable") {
      line += `; apply=${node.apply.status}`;
    }
    line += `; tokens=${node.usage.totalTokens}`;
    if (node.timings.durationMs !== null) {
      line += `; durationMs=${node.timings.durationMs}`;
    }
    if (node.blockedBy !== undefined && node.blockedBy.length > 0) {
      line += `; blockedBy=${node.blockedBy.join(",")}`;
    }
    if (node.error !== null) {
      line += `; error=${node.error.code}`;
    }
    lines.push(line);
  }
  return lines;
}

export function renderGraphResumeResultText(
  result: GraphResult,
  report?: GraphReport,
): string {
  if (report !== undefined) {
    return `${[result.summary, ...renderGraphReportLines(report)].join("\n")}\n`;
  }
  const lines = [result.summary, ...renderGraphResultLines(result)];
  if (result.warnings && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
