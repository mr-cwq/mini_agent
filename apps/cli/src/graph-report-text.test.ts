import { buildGraphReport, type GraphReport } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  renderGraphReportLines,
  renderGraphReportText,
} from "./graph-report-text.js";

function reportOf(
  overrides: Partial<Parameters<typeof buildGraphReport>[0]> = {},
): GraphReport {
  return buildGraphReport({
    planId: "plan_x",
    graphAttempt: 2,
    status: "partial",
    usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
    timings: {
      startedAt: "2026-12-18T00:00:01.000Z",
      finishedAt: "2026-12-18T00:00:05.000Z",
      durationMs: 4_000,
    },
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    warnings: ["be careful"],
    nodes: [
      {
        id: "build",
        type: "implementer",
        status: "completed",
        error: null,
        apply: { status: "applied", durationMs: 250, filesChanged: 2 },
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        timings: {
          startedAt: "2026-12-18T00:00:01.000Z",
          finishedAt: "2026-12-18T00:00:02.000Z",
          durationMs: 1_000,
        },
        transcriptPath: "transcripts/build.jsonl",
      },
      {
        id: "review",
        type: "reviewer",
        status: "blocked",
        reason: "upstream_apply_conflict",
        error: {
          code: "blocked_by_dependency",
          message: "blocked",
          details: { upstreamIds: ["build"] },
        },
        apply: { status: "skipped", reason: "node_blocked" },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        timings: { startedAt: null, finishedAt: null, durationMs: null },
        transcriptPath: null,
      },
    ],
    ...overrides,
  });
}

describe("renderGraphReportText", () => {
  it("GR-02 renders budgets, usage, timings, counts, nodes, apply facts, and warnings", () => {
    expect(renderGraphReportText(reportOf())).toBe(
      [
        "Graph report:",
        "Plan plan_x attempt 2: partial",
        "Budgets: tokens=500000 timeMs=1800000",
        "Tokens: input=30 output=15 total=45",
        "Timings: started=2026-12-18T00:00:01.000Z finished=2026-12-18T00:00:05.000Z durationMs=4000",
        "Counts: completed=1 failed=0 blocked=1 cancelled=0 budget_exceeded=0 interrupted=0",
        "Nodes:",
        "  - build (implementer): completed; apply=applied; applyDurationMs=250; filesChanged=2; tokens=30; durationMs=1000; transcript=transcripts/build.jsonl",
        "  - review (reviewer): blocked; reason=upstream_apply_conflict; error=blocked_by_dependency; apply=skipped(node_blocked); tokens=0",
        "Warnings:",
        "- be careful",
        "",
      ].join("\n"),
    );
  });

  it("GR-02 omits the warnings section when there are no warnings", () => {
    const lines = renderGraphReportLines(reportOf({ warnings: [] }));

    expect(lines.at(-1)).toBe(
      "  - review (reviewer): blocked; reason=upstream_apply_conflict; error=blocked_by_dependency; apply=skipped(node_blocked); tokens=0",
    );
    expect(lines).not.toContain("Warnings:");
  });
});
