import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import { runGraph } from "./graph-engine.js";
import {
  buildGraphReport,
  buildGraphReportFromReconstructed,
  GRAPH_REPORT_VERSION,
  type GraphReport,
  type GraphReportInput,
} from "./graph-report.js";
import { createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
} from "./node-executor.js";
import { countGraphStatuses } from "./protocol.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import { openGate } from "./test-support.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE_A: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const USAGE_B: Usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 };

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 18, 0, 0, seconds)).toISOString();
}

function input(overrides: Partial<GraphReportInput> = {}): GraphReportInput {
  return {
    planId: PLAN_ID,
    graphAttempt: 2,
    status: "partial",
    usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
    timings: { startedAt: at(1), finishedAt: at(5), durationMs: 4_000 },
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    warnings: ["kept warning"],
    nodes: [
      {
        id: "scan",
        type: "explore",
        status: "completed",
        error: null,
        apply: { status: "not_applicable" },
        usage: USAGE_A,
        timings: { startedAt: at(1), finishedAt: at(2), durationMs: 1_000 },
        transcriptPath: "transcripts/scan.jsonl",
      },
      {
        id: "build",
        type: "implementer",
        status: "completed",
        error: null,
        apply: {
          status: "applied",
          durationMs: 250,
          filesChanged: 2,
        },
        usage: USAGE_B,
        timings: { startedAt: at(2), finishedAt: at(3), durationMs: 1_000 },
        transcriptPath: "transcripts/build.jsonl",
      },
      {
        id: "review",
        type: "reviewer",
        status: "blocked",
        reason: "upstream_apply_conflict",
        error: {
          code: "blocked_by_dependency",
          message: "Node was blocked by an upstream dependency.",
          details: { upstreamIds: ["build"] },
        },
        apply: { status: "skipped", reason: "node_blocked" },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        timings: { startedAt: null, finishedAt: null, durationMs: null },
        transcriptPath: null,
      },
    ],
    ...overrides,
  };
}

describe("buildGraphReport", () => {
  it("projects the diagnostic report with derived counts and apply facts", () => {
    const report = buildGraphReport(input());

    expect(report.reportVersion).toBe(GRAPH_REPORT_VERSION);
    expect(report).toEqual({
      reportVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 2,
      status: "partial",
      counts: {
        total: 3,
        nodes: {
          pending: 0,
          ready: 0,
          running: 0,
          completed: 2,
          failed: 0,
          blocked: 1,
          cancelled: 0,
          budget_exceeded: 0,
          interrupted: 0,
        },
        apply: {
          not_applicable: 1,
          pending: 0,
          running: 0,
          applied: 1,
          conflict: 0,
          failed: 0,
          skipped: 1,
        },
      },
      usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
      timings: { startedAt: at(1), finishedAt: at(5), durationMs: 4_000 },
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      warnings: ["kept warning"],
      nodes: [
        {
          id: "scan",
          type: "explore",
          status: "completed",
          error: null,
          apply: { status: "not_applicable" },
          usage: USAGE_A,
          timings: { startedAt: at(1), finishedAt: at(2), durationMs: 1_000 },
          transcriptPath: "transcripts/scan.jsonl",
        },
        {
          id: "build",
          type: "implementer",
          status: "completed",
          error: null,
          apply: { status: "applied", durationMs: 250, filesChanged: 2 },
          usage: USAGE_B,
          timings: { startedAt: at(2), finishedAt: at(3), durationMs: 1_000 },
          transcriptPath: "transcripts/build.jsonl",
        },
        {
          id: "review",
          type: "reviewer",
          status: "blocked",
          reason: "upstream_apply_conflict",
          error: {
            code: "blocked_by_dependency",
            message: "Node was blocked by an upstream dependency.",
            details: { upstreamIds: ["build"] },
          },
          apply: { status: "skipped", reason: "node_blocked" },
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          timings: { startedAt: null, finishedAt: null, durationMs: null },
          transcriptPath: null,
        },
      ],
    });
    expect(buildGraphReport(input())).toEqual(report);
  });

  it("derives the apply error code and does not mutate its input", () => {
    const source = input({
      nodes: [
        {
          id: "build",
          type: "implementer",
          status: "completed",
          error: null,
          apply: {
            status: "conflict",
            reason: "merge_conflict",
            error: { code: "apply_conflict", message: "conflict" },
            durationMs: null,
            filesChanged: null,
          },
          usage: USAGE_A,
          timings: {
            startedAt: at(1),
            finishedAt: at(2),
            durationMs: 1_000,
          },
          transcriptPath: null,
        },
      ],
    });
    const snapshot = JSON.stringify(source);

    const report = buildGraphReport(source);

    expect(report.nodes[0]?.apply).toEqual({
      status: "conflict",
      reason: "merge_conflict",
      errorCode: "apply_conflict",
    });
    expect(JSON.stringify(source)).toBe(snapshot);
  });
});

describe("buildGraphReportFromReconstructed", () => {
  function base(seq: number) {
    return {
      recordVersion: 1 as const,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: seq,
      at: at(seq),
    };
  }

  it("builds the report from durable facts with reasons, errors, timings, and apply state", () => {
    const records = [
      {
        ...base(1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "none",
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
          {
            id: "report",
            type: "reviewer",
            dependsOn: ["scan"],
            prompt: "Report.",
          },
        ],
      },
      {
        ...base(2),
        type: "node_started",
        nodeId: "scan",
        attempt: 1,
        subagentType: "explore",
        kind: "read-only",
        resumed: false,
        startedAt: at(2),
      },
      {
        ...base(3),
        type: "node_finished",
        nodeId: "scan",
        attempt: 1,
        status: "failed",
        usage: USAGE_A,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        transcriptPath: "transcripts/scan.jsonl",
        reason: "tool_error",
        error: { code: "subagent_error", message: "boom" },
        applyStatus: "not_applicable",
      },
      {
        ...base(4),
        type: "node_finished",
        nodeId: "report",
        attempt: 1,
        status: "blocked",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        startedAt: null,
        finishedAt: at(4),
        durationMs: 0,
        blockedBy: ["scan"],
        reason: "upstream_failed",
        applyStatus: "not_applicable",
      },
      {
        ...base(5),
        type: "graph_finished",
        status: "failed",
        counts: countGraphStatuses([
          { status: "failed", applyStatus: "not_applicable" },
          { status: "blocked", applyStatus: "not_applicable" },
        ]),
        usage: USAGE_A,
        startedAt: at(1),
        finishedAt: at(5),
        durationMs: 4_000,
        summary: "Plan failed.",
      },
    ];
    const scan = scanDelegationRecords(
      records.map((record) => JSON.stringify(record)).join("\n"),
    );
    const reconstructed = reconstructGraph(scan.records, PLAN_ID);
    expect(reconstructed.status).toBe("failed");

    const report = buildGraphReportFromReconstructed(reconstructed);

    expect(report).toMatchObject({
      reportVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      status: "failed",
      usage: USAGE_A,
      timings: { startedAt: at(1), finishedAt: at(5), durationMs: 4_000 },
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      warnings: [],
    });
    expect(report?.nodes).toEqual([
      {
        id: "scan",
        type: "explore",
        status: "failed",
        reason: "tool_error",
        error: { code: "subagent_error", message: "boom" },
        apply: { status: "not_applicable" },
        usage: USAGE_A,
        timings: { startedAt: at(2), finishedAt: at(3), durationMs: 1_000 },
        transcriptPath: "transcripts/scan.jsonl",
      },
      {
        id: "report",
        type: "reviewer",
        status: "blocked",
        reason: "upstream_failed",
        error: {
          code: "blocked_by_dependency",
          message: "Node was blocked by an upstream dependency.",
          details: { upstreamIds: ["scan"] },
        },
        apply: { status: "not_applicable" },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        timings: { startedAt: null, finishedAt: null, durationMs: null },
        transcriptPath: null,
      },
    ]);
  });

  it("returns undefined for rejected or record-less plans", () => {
    const rejected = scanDelegationRecords(
      JSON.stringify({
        ...base(1),
        type: "plan_rejected",
        stage: "validation",
        errors: [{ code: "plan_empty", message: "empty" }],
      }),
    );
    const rejectedGraph = reconstructGraph(rejected.records, PLAN_ID);
    expect(buildGraphReportFromReconstructed(rejectedGraph)).toBeUndefined();

    const noneGraph = reconstructGraph([], PLAN_ID);
    expect(buildGraphReportFromReconstructed(noneGraph)).toBeUndefined();
  });
});
describe("runGraph live Graph report", () => {
  it("captures node reasons, errors, and usage from live execution", async () => {
    const plan = createAcceptedPlan({
      planId: PLAN_ID,
      nodes: [
        { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
        {
          id: "report",
          type: "reviewer",
          dependsOn: ["scan"],
          prompt: "Report.",
        },
      ],
    });
    const executor: NodeExecutor = {
      async execute(): Promise<DelegationExecutionFacts> {
        return {
          envelope: { status: "error", error: "boom" },
          usage: USAGE_A,
          failure: { code: "subagent_error", message: "boom" },
        };
      },
    };
    const reports: GraphReport[] = [];

    const result = await runGraph({
      plan,
      executor,
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      gate: openGate(),
      graphBudget: { maxTokens: 500_000, timeMs: 1_800_000 },
      onGraphReport: (report) => reports.push(report),
    });

    expect(result.status).toBe("failed");
    expect(reports).toHaveLength(1);
    const report = reports[0];
    expect(report).toMatchObject({
      reportVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      status: "failed",
      counts: result.counts,
      usage: result.usage,
      timings: result.timings,
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      warnings: [],
    });
    expect(report?.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "subagent_error", message: "boom" },
      apply: { status: "not_applicable" },
      usage: USAGE_A,
    });
    expect(report?.nodes[1]).toMatchObject({
      id: "report",
      status: "blocked",
      reason: "upstream_failed",
      error: {
        code: "blocked_by_dependency",
        details: { upstreamIds: ["scan"] },
      },
      apply: { status: "not_applicable" },
    });
  });
});
