import {
  buildGraphReport,
  type GraphLifecycleEvent,
  type GraphResult,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  renderGraphEventStderrLines,
  renderGraphReportSummaryLines,
} from "./graph-event-text.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const base = {
  planId: PLAN_ID,
  graphAttempt: 1,
  graphSeq: 1,
  at: "2026-12-18T00:00:01.000Z",
};

describe("renderGraphEventStderrLines", () => {
  it("EV-06 renders compact graph, node, and apply lifecycle lines", () => {
    const cases: Array<[GraphLifecycleEvent, string]> = [
      [
        {
          ...base,
          type: "graph_started",
          protocolVersion: 1,
          nodeIds: ["scan"],
          nodeCount: 1,
          nodes: [{ id: "scan", type: "explore", dependsOn: [] }],
          budgets: { tokens: 500_000, timeMs: 1_800_000 },
          permissionMode: "ask",
        },
        "[graph] started plan_0123456789ABCDEFGHJKMNPQRS attempt=1 nodes=1 tokens=500000 timeMs=1800000",
      ],
      [
        {
          ...base,
          graphSeq: 2,
          type: "node_ready",
          nodeId: "scan",
          attempt: 1,
          dependencyIds: [],
        },
        "[node] ready scan attempt=1 deps=none",
      ],
      [
        {
          ...base,
          graphSeq: 3,
          type: "node_started",
          nodeId: "scan",
          attempt: 1,
          subagentType: "explore",
          kind: "read-only",
          resumed: false,
        },
        "[node] started scan attempt=1 type=explore kind=read-only",
      ],
      [
        {
          ...base,
          graphSeq: 4,
          type: "node_finished",
          nodeId: "scan",
          attempt: 1,
          status: "completed",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          durationMs: 1_000,
          finishedAt: "2026-12-18T00:00:04.000Z",
          applyStatus: "not_applicable",
        },
        "[node] finished scan attempt=1 status=completed tokens=15 durationMs=1000 apply=not_applicable",
      ],
      [
        {
          ...base,
          graphSeq: 5,
          type: "apply_started",
          nodeId: "impl",
          attempt: 1,
          applyAttempt: 1,
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          applySequence: 1,
          patchRef: "patch",
          preFingerprint: "fp",
          approval: { required: false },
        },
        "[apply] started impl attempt=1 applyAttempt=1 sequence=1",
      ],
      [
        {
          ...base,
          graphSeq: 6,
          type: "apply_prepared",
          nodeId: "impl",
          attempt: 1,
          applyAttempt: 1,
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          applySequence: 1,
          preTree: "a",
          preFingerprint: "fp",
          mergedTree: "b",
          postFingerprint: "fp2",
          patchHash: "hash",
          filesChanged: 1,
        },
        "[apply] prepared impl attempt=1 filesChanged=1",
      ],
      [
        {
          ...base,
          graphSeq: 7,
          type: "apply_finished",
          nodeId: "impl",
          attempt: 1,
          applyAttempt: 1,
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          status: "applied",
          filesChanged: 1,
          durationMs: 250,
          approval: { required: false },
          worktreePreserved: false,
        },
        "[apply] finished impl attempt=1 applyAttempt=1 status=applied filesChanged=1 durationMs=250",
      ],
      [
        {
          ...base,
          graphSeq: 8,
          type: "apply_recovered",
          nodeId: "impl",
          attempt: 1,
          applyAttempt: 1,
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          status: "pending",
          reason: "apply_interrupted",
        },
        "[apply] recovered impl attempt=1 applyAttempt=1 status=pending reason=apply_interrupted",
      ],
      [
        {
          ...base,
          graphSeq: 9,
          type: "graph_resumed",
          priorGraphAttempt: 1,
          resumeAction: "continue",
          nodeIds: ["scan"],
          nodeCount: 1,
          nodes: [{ id: "scan", type: "explore", dependsOn: [] }],
        },
        "[graph] resumed plan_0123456789ABCDEFGHJKMNPQRS attempt=1 priorAttempt=1 action=continue nodes=1",
      ],
      [
        {
          ...base,
          graphSeq: 10,
          type: "graph_cancel_requested",
          source: "user",
        },
        "[graph] cancel_requested plan_0123456789ABCDEFGHJKMNPQRS attempt=1 source=user",
      ],
      [
        {
          ...base,
          graphSeq: 11,
          type: "graph_rejected",
          stage: "validation",
          errors: [{ code: "plan_empty", message: "empty" }],
        },
        "[graph] rejected plan_0123456789ABCDEFGHJKMNPQRS attempt=1 stage=validation errors=plan_empty",
      ],
      [
        {
          ...base,
          graphSeq: 12,
          type: "graph_finished",
          status: "completed",
          counts: {
            total: 1,
            nodes: {
              pending: 0,
              ready: 0,
              running: 0,
              completed: 1,
              failed: 0,
              blocked: 0,
              cancelled: 0,
              budget_exceeded: 0,
              interrupted: 0,
            },
            apply: {
              not_applicable: 1,
              pending: 0,
              running: 0,
              applied: 0,
              conflict: 0,
              failed: 0,
              skipped: 0,
            },
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          durationMs: 1_000,
          finishedAt: "2026-12-18T00:00:12.000Z",
        },
        "[graph] finished plan_0123456789ABCDEFGHJKMNPQRS attempt=1 status=completed tokens=15 durationMs=1000",
      ],
    ];

    for (const [event, expected] of cases) {
      expect(renderGraphEventStderrLines(event)).toEqual([expected]);
    }
    expect(
      renderGraphEventStderrLines({
        type: "text_delta",
        text: "hello",
      }),
    ).toEqual([]);
  });

  it("EV-06 renders the final Graph report summary and warnings", () => {
    const report = buildGraphReport({
      planId: PLAN_ID,
      graphAttempt: 2,
      status: "partial",
      usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
      timings: {
        startedAt: "2026-12-18T00:00:01.000Z",
        finishedAt: "2026-12-18T00:00:05.000Z",
        durationMs: 4_000,
      },
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      warnings: ["head's up"],
      nodes: [
        {
          id: "scan",
          type: "explore",
          status: "completed",
          error: null,
          apply: { status: "not_applicable" },
          usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          timings: {
            startedAt: "2026-12-18T00:00:01.000Z",
            finishedAt: "2026-12-18T00:00:05.000Z",
            durationMs: 4_000,
          },
          transcriptPath: null,
        },
      ],
    });
    const result = {
      protocolVersion: 1,
      planId: PLAN_ID,
      status: "completed",
    } as GraphResult;

    expect(renderGraphReportSummaryLines(report)).toEqual([
      "[graph] report plan_0123456789ABCDEFGHJKMNPQRS attempt=2 status=partial tokens=45/500000 durationMs=4000/1800000 nodes=1 completed=1 failed=0 blocked=0 cancelled=0 budget_exceeded=0 interrupted=0 applied=0 skipped=0",
      "[graph] warning head's up",
    ]);
    expect(
      renderGraphEventStderrLines({
        type: "graph_result",
        planId: PLAN_ID,
        result,
        report,
      }),
    ).toEqual(renderGraphReportSummaryLines(report));
  });
});
