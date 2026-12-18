import type { TranscriptIndex } from "@mini-agent/core";

/** Renders one Transcript index as deterministic human-readable lines. */
export function renderTranscriptIndexLines(index: TranscriptIndex): string[] {
  const lines = [
    "Transcript index:",
    `Plan ${index.planId} attempt ${index.graphAttempt}: ${index.graphStatus}`,
  ];
  if (index.entries.length === 0) {
    lines.push("  (no node attempts)");
    return lines;
  }
  for (const entry of index.entries) {
    let line = `  - ${entry.nodeId} (${entry.type}) attempt=${entry.attempt}: ${entry.status}`;
    if (entry.applyStatus !== undefined) {
      line += `; apply=${entry.applyStatus}`;
    }
    line += `; source=${entry.transcriptSource}`;
    if (entry.transcriptPath !== null) {
      line += `; transcript=${entry.transcriptPath}`;
    }
    if (entry.liveTranscriptPath !== undefined) {
      line += `; liveTranscript=${entry.liveTranscriptPath}`;
    }
    line += `; started=${entry.startedAt ?? "none"}; finished=${entry.finishedAt ?? "none"}; durationMs=${entry.durationMs ?? "none"}; tokens=${entry.usage.totalTokens}`;
    lines.push(line);
  }
  return lines;
}

export function renderTranscriptIndexText(index: TranscriptIndex): string {
  return `${renderTranscriptIndexLines(index).join("\n")}\n`;
}
