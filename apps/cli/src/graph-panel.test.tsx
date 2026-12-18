import {
  buildGraphReport,
  emptyUsage,
  type GraphResult,
  type GraphResumedEvent,
  type GraphStartedEvent,
  projectGraphResult,
  type ReconstructedGraph,
} from "@mini-agent/core";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import {
  createGraphPanelState,
  formatDurationMs,
  GraphInterruptedBanner,
  GraphPanel,
  type GraphPanelGraphState,
  type GraphPanelNode,
  type GraphPanelState,
  graphPanelElapsedMs,
  reduceGraphPanel,
  renderGraphPanelHeader,
  renderGraphPanelNodeLine,
  seedGraphPanelFromReconstruction,
} from "./graph-panel.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const START = "2026-12-15T10:00:00.000Z";
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

function startedEvent(
  overrides: Partial<GraphStartedEvent> = {},
): GraphStartedEvent {
  return {
    type: "graph_started",
    planId: PLAN_ID,
    graphAttempt: 1,
    graphSeq: 1,
    at: START,
    protocolVersion: 1,
    nodeIds: ["scan", "build"],
    nodeCount: 2,
    nodes: [
      { id: "scan", type: "explore", dependsOn: [] },
      { id: "build", type: "implementer", dependsOn: ["scan"] },
    ],
    budgets: { tokens: 1_000, timeMs: 60_000 },
    permissionMode: "ask",
    ...overrides,
  };
}

function reportFor(
  status: "completed" | "cancelled" = "completed",
): ReturnType<typeof buildGraphReport> {
  return buildGraphReport({
    planId: PLAN_ID,
    graphAttempt: 1,
    status,
    usage: USAGE,
    timings: {
      startedAt: START,
      finishedAt: "2026-12-15T10:00:02.500Z",
      durationMs: 2_500,
    },
    budgets: { tokens: 1_000, timeMs: 60_000 },
    warnings: ["example warning"],
    nodes: [
      {
        id: "scan",
        type: "explore",
        status: "completed",
        apply: { status: "not_applicable" },
        usage: USAGE,
        timings: {
          startedAt: START,
          finishedAt: "2026-12-15T10:00:01.000Z",
          durationMs: 1_000,
        },
        transcriptPath:
          ".mini-agent/subagents/session/plan/node-scan/attempt-1.jsonl",
      },
      {
        id: "build",
        type: "implementer",
        status: "completed",
        apply: {
          status: "applied",
          durationMs: 120,
          filesChanged: 2,
        },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        timings: {
          startedAt: "2026-12-15T10:00:01.000Z",
          finishedAt: "2026-12-15T10:00:02.500Z",
          durationMs: 1_500,
        },
        transcriptPath: null,
      },
    ],
  });
}

function interruptedGraphResult(): GraphResult {
  return projectGraphResult({
    planId: PLAN_ID,
    status: "interrupted",
    usage: USAGE,
    timings: {
      startedAt: START,
      finishedAt: "2026-12-15T10:00:01.000Z",
      durationMs: 1_000,
    },
    nodes: [
      {
        id: "scan",
        type: "explore",
        status: "completed",
        apply: { status: "not_applicable" },
        usage: USAGE,
        timings: {
          startedAt: START,
          finishedAt: "2026-12-15T10:00:01.000Z",
          durationMs: 1_000,
        },
        transcriptPath:
          ".mini-agent/subagents/session/plan/node-scan/attempt-1.jsonl",
        envelope: { status: "completed", summary: "done" },
        error: null,
      },
      {
        id: "build",
        type: "implementer",
        status: "interrupted",
        apply: { status: "not_applicable" },
        usage: emptyUsage(),
        timings: { startedAt: null, finishedAt: null, durationMs: null },
        transcriptPath: null,
        envelope: null,
        error: null,
      },
    ],
  });
}

function interruptedReconstruction(): ReconstructedGraph {
  const result = interruptedGraphResult();
  return {
    planId: PLAN_ID,
    status: "interrupted",
    graphAttempt: 1,
    resumable: true,
    resumeAction: "continue",
    result,
    warnings: [],
    plan: {
      nodes: [
        { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
        {
          id: "build",
          type: "implementer",
          dependsOn: ["scan"],
          prompt: "Build.",
        },
      ],
      budgets: { tokens: 1_000, timeMs: 60_000 },
      permissionMode: "ask",
      isolationMode: "none",
      warnings: [],
    },
    nodes: [
      {
        id: "scan",
        type: "explore",
        status: "completed",
        attempt: 1,
        started: true,
        usage: USAGE,
        timings: {
          startedAt: START,
          finishedAt: "2026-12-15T10:00:01.000Z",
          durationMs: 1_000,
        },
        transcriptPath:
          ".mini-agent/subagents/session/plan/node-scan/attempt-1.jsonl",
        envelope: { status: "completed", summary: "done" },
        error: null,
      },
      {
        id: "build",
        type: "implementer",
        status: "interrupted",
        attempt: 1,
        started: true,
        usage: emptyUsage(),
        timings: { startedAt: null, finishedAt: null, durationMs: null },
        transcriptPath: null,
        envelope: null,
        error: null,
      },
    ],
  };
}

function graphOf(
  state: GraphPanelState,
  planId = PLAN_ID,
): GraphPanelGraphState {
  const graph = state.graphs[planId];
  if (graph === undefined) {
    throw new Error(`Missing graph ${planId}`);
  }
  return graph;
}

function nodeOf(graph: GraphPanelGraphState, index: number): GraphPanelNode {
  const node = graph.nodes[index];
  if (node === undefined) {
    throw new Error(`Missing node ${index}`);
  }
  return node;
}

describe("graph panel reducer", () => {
  it("EV-06 renders plan-order node metadata before nodes start and updates on lifecycle events", () => {
    let state = reduceGraphPanel(createGraphPanelState(), startedEvent());
    const graph = graphOf(state);
    expect(graph.status).toBe("running");
    expect(graph.nodes.map((node) => node.id)).toEqual(["scan", "build"]);
    expect(graph.nodes.map((node) => node.status)).toEqual([
      "pending",
      "pending",
    ]);
    const now = Date.parse(START) + 1_500;
    expect(renderGraphPanelHeader(graph, now)).toContain("elapsed 1.5s");
    expect(renderGraphPanelHeader(graph, now)).toContain("tokens 0/1000");
    expect(renderGraphPanelHeader(graph, now)).toContain("total=2");

    state = reduceGraphPanel(state, {
      type: "node_ready",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 2,
      at: START,
      nodeId: "scan",
      attempt: 1,
      dependencyIds: [],
    });
    state = reduceGraphPanel(state, {
      type: "node_started",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 3,
      at: START,
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
      kind: "read-only",
      resumed: false,
    });
    expect(state.graphs[PLAN_ID]?.nodes[0]?.status).toBe("running");

    const transcript =
      ".mini-agent/subagents/session/plan/node-scan/attempt-1/very-long-transcript-name.jsonl";
    state = reduceGraphPanel(state, {
      type: "node_finished",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 4,
      at: "2026-12-15T10:00:01.000Z",
      nodeId: "scan",
      attempt: 1,
      status: "failed",
      usage: USAGE,
      durationMs: 1_234,
      finishedAt: "2026-12-15T10:00:01.000Z",
      startedAt: START,
      reason: "upstream_failed",
      error: { code: "subagent_error", message: "failed" },
      transcriptPath: transcript,
    });
    state = reduceGraphPanel(state, {
      type: "node_ready",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 5,
      at: START,
      nodeId: "build",
      attempt: 1,
      dependencyIds: ["scan"],
    });
    state = reduceGraphPanel(state, {
      type: "apply_finished",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 6,
      at: START,
      nodeId: "build",
      attempt: 1,
      applyAttempt: 1,
      applyId: "apply_1",
      status: "conflict",
      durationMs: 88,
      filesChanged: 3,
      reason: "post_check_failed",
      error: { code: "apply_conflict", message: "conflict" },
      approval: { required: false },
      worktreePreserved: true,
    });

    const updated = graphOf(state);
    expect(updated.usage.totalTokens).toBe(15);
    expect(updated.nodes[0]).toMatchObject({
      status: "failed",
      durationMs: 1_234,
      reason: "upstream_failed",
      errorCode: "subagent_error",
      transcriptPath: transcript,
    });
    expect(updated.nodes[1]).toMatchObject({
      status: "ready",
      applyStatus: "conflict",
      applyErrorCode: "apply_conflict",
      applyDurationMs: 88,
      applyFilesChanged: 3,
    });
    const scanLine = renderGraphPanelNodeLine(nodeOf(updated, 0));
    expect(scanLine).not.toContain("↳");
    expect(scanLine).toContain("• scan explore");
    expect(scanLine).toContain("status=failed");
    expect(scanLine).toContain("duration=1.2s");
    expect(scanLine).toContain("tokens=15");
    expect(scanLine).toContain("reason=upstream_failed");
    expect(scanLine).toContain("error=subagent_error");
    expect(scanLine).toMatch(/transcript=….*jsonl$/);
    expect(Array.from(scanLine).length).toBeLessThan(300);
    const buildLine = renderGraphPanelNodeLine(nodeOf(updated, 1));
    expect(buildLine).toContain("↳ build implementer");
    expect(buildLine).toContain("apply=conflict");
    expect(buildLine).toContain("applyReason=post_check_failed");
    expect(buildLine).toContain("applyError=apply_conflict");
    expect(buildLine).toContain("applyDuration=88ms");
    expect(buildLine).toContain("applyFiles=3");
  });

  it("EV-06 computes live elapsed from event timestamps and freezes on graph_result", () => {
    let state = reduceGraphPanel(createGraphPanelState(), startedEvent());
    const graph = graphOf(state);
    expect(graphPanelElapsedMs(graph, Date.parse(START) + 2_000)).toBe(2_000);

    state = reduceGraphPanel(state, {
      type: "graph_finished",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 2,
      at: "2026-12-15T10:00:02.500Z",
      status: "completed",
      counts: reportFor().counts,
      usage: USAGE,
      durationMs: 2_500,
      finishedAt: "2026-12-15T10:00:02.500Z",
    });
    expect(graphPanelElapsedMs(graphOf(state), 999_999)).toBe(2_500);

    const report = reportFor();
    state = reduceGraphPanel(state, {
      type: "graph_result",
      planId: PLAN_ID,
      result: interruptedGraphResult(),
      report,
    });
    const frozen = graphOf(state);
    expect(frozen.frozen).toBe(true);
    expect(frozen.report).toBe(report);
    expect(renderGraphPanelHeader(frozen, 999_999)).toContain("elapsed 2.5s");
    expect(renderGraphPanelHeader(frozen, 999_999)).toContain("tokens 15/1000");

    const after = reduceGraphPanel(state, {
      type: "node_started",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 3,
      at: START,
      nodeId: "scan",
      attempt: 2,
      subagentType: "explore",
      kind: "read-only",
      resumed: true,
    });
    expect(after).toBe(state);

    const frame = render(
      <GraphPanel state={state} nowMs={Date.parse(START) + 9_000} />,
    ).lastFrame();
    expect(frame).toContain(
      "Graph plan_012 · attempt 1 · completed · elapsed 2.5s",
    );
    expect(frame).toContain("[graph] report");
    expect(frame).toContain("example warning");
  });

  it("EV-06 seeds an interrupted reconstruction and continues the attempt on graph_resumed", () => {
    let state = seedGraphPanelFromReconstruction(
      createGraphPanelState(),
      interruptedReconstruction(),
    );
    const seeded = graphOf(state);
    expect(seeded.status).toBe("interrupted");
    expect(seeded.nodes.map((node) => node.status)).toEqual([
      "completed",
      "interrupted",
    ]);
    expect(seeded.budgets).toEqual({ tokens: 1_000, timeMs: 60_000 });
    expect(seeded.nodes[0]?.transcriptPath).toContain("attempt-1.jsonl");

    const resumed: GraphResumedEvent = {
      type: "graph_resumed",
      planId: PLAN_ID,
      graphAttempt: 2,
      graphSeq: 9,
      at: "2026-12-15T10:05:00.000Z",
      priorGraphAttempt: 1,
      resumeAction: "continue",
      nodeIds: ["scan", "build"],
      nodeCount: 2,
      nodes: [
        { id: "scan", type: "explore", dependsOn: [] },
        { id: "build", type: "implementer", dependsOn: ["scan"] },
      ],
    };
    state = reduceGraphPanel(state, resumed);
    const graph = graphOf(state);
    expect(graph.status).toBe("running");
    expect(graph.graphAttempt).toBe(2);
    expect(graph.startedAt).toBe(resumed.at);
    expect(graph.budgets).toEqual({ tokens: 1_000, timeMs: 60_000 });
    expect(graph.nodes.map((node) => node.status)).toEqual([
      "completed",
      "interrupted",
    ]);
    expect(graph.usage.totalTokens).toBe(15);
    expect(graphPanelElapsedMs(graph, Date.parse(resumed.at) + 750)).toBe(750);

    state = reduceGraphPanel(state, {
      type: "node_ready",
      planId: PLAN_ID,
      graphAttempt: 2,
      graphSeq: 10,
      at: resumed.at,
      nodeId: "build",
      attempt: 2,
      dependencyIds: ["scan"],
    });
    expect(state.graphs[PLAN_ID]?.nodes[1]?.status).toBe("ready");
  });

  it("EV-06 shows an interrupted banner with the resume hint", () => {
    const frame = render(
      <GraphInterruptedBanner
        graphs={[
          { planId: PLAN_ID, resumable: true, resumeAction: "continue" },
          { planId: "plan_cancelled", resumable: true, resumeAction: "cancel" },
        ]}
      />,
    ).lastFrame();
    expect(frame).toContain(`/graph resume ${PLAN_ID}`);
    expect(frame).toContain("/graph resume plan_cancelled --cancel");
    const nonResumable = render(
      <GraphInterruptedBanner
        graphs={[
          { planId: PLAN_ID, resumable: false, resumeAction: "continue" },
        ]}
      />,
    ).lastFrame();
    expect(nonResumable ?? "").toContain("interrupted — not resumable");
    expect(nonResumable ?? "").not.toContain("/graph resume");
  });

  it("EV-06 handles rejection and cancellation events", () => {
    let state = reduceGraphPanel(createGraphPanelState(), startedEvent());
    state = reduceGraphPanel(state, {
      type: "graph_cancel_requested",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 2,
      at: START,
      source: "user",
    });
    expect(graphOf(state).status).toBe("cancelling");
    expect(renderGraphPanelHeader(graphOf(state), Date.parse(START))).toContain(
      "cancelling",
    );

    state = reduceGraphPanel(state, {
      type: "graph_rejected",
      planId: "plan_rejected",
      graphAttempt: 1,
      graphSeq: 1,
      at: START,
      stage: "validation",
      errors: [{ code: "plan_empty", message: "Plan has no nodes." }],
    });
    const rejected = graphOf(state, "plan_rejected");
    expect(rejected.status).toBe("rejected");
    expect(rejected.frozen).toBe(true);
    expect(rejected.rejected?.errors[0]?.code).toBe("plan_empty");
    const frame = render(
      <GraphPanel state={state} nowMs={Date.parse(START)} />,
    ).lastFrame();
    expect(frame).toContain("Rejected (validation)");
    expect(frame).toContain("plan_empty: Plan has no nodes.");
  });

  it("EV-06 formats durations compactly", () => {
    expect(formatDurationMs(undefined)).toBe("-");
    expect(formatDurationMs(250)).toBe("250ms");
    expect(formatDurationMs(1_500)).toBe("1.5s");
  });
});
