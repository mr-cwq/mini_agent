import type { TranscriptIndex } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  renderTranscriptIndexLines,
  renderTranscriptIndexText,
} from "./transcript-index-text.js";

function indexOf(overrides: Partial<TranscriptIndex> = {}): TranscriptIndex {
  return {
    indexVersion: 1,
    planId: "plan_x",
    graphAttempt: 2,
    graphStatus: "partial",
    entries: [
      {
        nodeId: "build",
        attempt: 1,
        type: "implementer",
        status: "completed",
        applyStatus: "applied",
        transcriptPath:
          ".mini-agent/delegation/plan_x/node-build/attempt-1/transcript.jsonl",
        liveTranscriptPath:
          ".mini-agent/worktrees/plan_x/node-build/attempt-1/live.jsonl",
        transcriptSource: "archive",
        startedAt: "2026-12-18T00:00:01.000Z",
        finishedAt: "2026-12-18T00:00:02.000Z",
        durationMs: 1_000,
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      },
      {
        nodeId: "scan",
        attempt: 1,
        type: "explore",
        status: "interrupted",
        applyStatus: "not_applicable",
        transcriptPath: null,
        transcriptSource: "none",
        startedAt: "2026-12-18T00:00:03.000Z",
        finishedAt: null,
        durationMs: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
    ],
    ...overrides,
  };
}

describe("renderTranscriptIndexText", () => {
  it("TI-02 renders plan, attempt, status, sources, and bounded facts", () => {
    expect(renderTranscriptIndexText(indexOf())).toBe(
      [
        "Transcript index:",
        "Plan plan_x attempt 2: partial",
        "  - build (implementer) attempt=1: completed; apply=applied; source=archive; transcript=.mini-agent/delegation/plan_x/node-build/attempt-1/transcript.jsonl; liveTranscript=.mini-agent/worktrees/plan_x/node-build/attempt-1/live.jsonl; started=2026-12-18T00:00:01.000Z; finished=2026-12-18T00:00:02.000Z; durationMs=1000; tokens=30",
        "  - scan (explore) attempt=1: interrupted; apply=not_applicable; source=none; started=2026-12-18T00:00:03.000Z; finished=none; durationMs=none; tokens=0",
        "",
      ].join("\n"),
    );
  });

  it("TI-02 renders an empty index without attempt rows", () => {
    const lines = renderTranscriptIndexLines(indexOf({ entries: [] }));

    expect(lines).toEqual([
      "Transcript index:",
      "Plan plan_x attempt 2: partial",
      "  (no node attempts)",
    ]);
  });
});
