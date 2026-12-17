import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import type { GraphResult } from "./graph-result.js";
import { countGraphStatuses } from "./protocol.js";
import {
  planIdsInRecords,
  reconstructGraph,
  scanDelegationRecords,
} from "./reconstruct.js";
import type { GraphRecord, PlanStartedNode } from "./records.js";

function graphResultOf(
  reconstructed: ReturnType<typeof reconstructGraph>,
): GraphResult {
  const result = reconstructed.result;
  if (!("protocolVersion" in result)) {
    throw new Error("expected a Graph result");
  }
  return result as GraphResult;
}

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 12, 16, 0, 0, seconds)).toISOString();
}

function base(seq: number, attempt = 1) {
  return {
    recordVersion: 1 as const,
    planId: PLAN_ID,
    graphAttempt: attempt,
    graphSeq: seq,
    at: at(seq),
  };
}

const NODES: PlanStartedNode[] = [
  { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
  {
    id: "report",
    type: "reviewer",
    dependsOn: ["scan"],
    prompt: "Report.",
  },
];

function planStarted(
  seq = 1,
  extra: { warnings?: string[] } = {},
): GraphRecord {
  return {
    ...base(seq),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "ask",
    isolationMode: "none",
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes: NODES,
    ...(extra.warnings ? { warnings: extra.warnings } : {}),
  };
}

function nodeStarted(
  seq: number,
  nodeId = "scan",
  attempt = 1,
  graphAttempt = 1,
): GraphRecord {
  return {
    ...base(seq, graphAttempt),
    type: "node_started",
    nodeId,
    attempt,
    subagentType: nodeId === "report" ? "reviewer" : "explore",
    kind: "read-only",
    resumed: attempt > 1,
    startedAt: at(seq),
  };
}

function nodeFinished(
  seq: number,
  nodeId = "scan",
  status:
    | "completed"
    | "failed"
    | "blocked"
    | "cancelled"
    | "budget_exceeded" = "completed",
  overrides: Partial<Extract<GraphRecord, { type: "node_finished" }>> = {},
): GraphRecord {
  return {
    ...base(seq),
    type: "node_finished",
    nodeId,
    attempt: 1,
    status,
    usage: status === "blocked" || status === "cancelled" ? zeroUsage() : USAGE,
    startedAt: status === "blocked" ? null : at(seq - 1),
    finishedAt: at(seq),
    durationMs: 1_000,
    ...(status === "completed"
      ? {
          envelope: {
            status: "completed" as const,
            summary: `done ${nodeId}`,
            findings: [`${nodeId} finding`],
          },
        }
      : {}),
    ...(status === "failed"
      ? { error: { code: "subagent_error", message: `${nodeId} failed` } }
      : {}),
    ...overrides,
  };
}

function zeroUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function graphFinished(
  seq: number,
  status: "completed" | "partial" | "failed" | "cancelled" = "completed",
  overrides: Partial<Extract<GraphRecord, { type: "graph_finished" }>> = {},
): GraphRecord {
  return {
    ...base(seq),
    type: "graph_finished",
    status,
    counts: {
      total: 2,
      nodes: {
        pending: 0,
        ready: 0,
        running: 0,
        completed: 2,
        failed: 0,
        blocked: 0,
        cancelled: 0,
        budget_exceeded: 0,
        interrupted: 0,
      },
      apply: {
        not_applicable: 2,
        pending: 0,
        running: 0,
        applied: 0,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    },
    usage: {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    },
    startedAt: at(1),
    finishedAt: at(seq),
    durationMs: 1_000,
    summary: `Plan ${PLAN_ID}: completed`,
    ...overrides,
  };
}

function toJsonl(records: readonly unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function sessionWithStart(records: readonly unknown[]): string {
  return toJsonl([
    {
      type: "session_start",
      id: "session_1",
      createdAt: at(0),
      workspaceRoot: "/workspace",
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
    },
    ...records,
  ]);
}

describe("scanDelegationRecords", () => {
  it("reads known records tolerantly and ignores unknown types and fields", () => {
    const content = [
      JSON.stringify({
        type: "session_start",
        id: "session_1",
        createdAt: at(0),
      }),
      JSON.stringify({ ...planStarted(1), unknownField: "ignored" }),
      JSON.stringify({ type: "future_event", planId: PLAN_ID }),
      "not json at all",
      JSON.stringify({ ...nodeStarted(2), extra: true }),
      "",
      JSON.stringify({
        type: "message",
        message: { role: "user", parts: [{ type: "text", text: "hi" }] },
      }),
    ].join("\n");

    const scan = scanDelegationRecords(content);

    expect(scan.records).toHaveLength(2);
    expect(scan.records[0]).toMatchObject({
      type: "plan_started",
      graphSeq: 1,
    });
    expect(scan.records[0]).not.toHaveProperty("unknownField");
    expect(scan.records[1]).toMatchObject({
      type: "node_started",
      resumed: false,
    });
    expect(scan.records[1]).not.toHaveProperty("extra");
    expect(scan.warnings).toHaveLength(1);
    expect(scan.warnings[0]).toMatch(/line 4/);
  });

  it("marks plans with a newer recordVersion as unsupported", () => {
    const content = toJsonl([
      {
        ...planStarted(1),
        recordVersion: 2,
        extraPayload: { anything: true },
      },
    ]);

    const scan = scanDelegationRecords(content);

    expect(scan.records).toEqual([
      {
        type: "plan_started",
        recordVersion: 2,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 1,
      },
    ]);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });
    expect(reconstructed).toMatchObject({
      planId: PLAN_ID,
      status: "unsupported",
      resumable: false,
      resumeAction: "continue",
    });
    expect(reconstructed.result).toMatchObject({
      status: "unsupported",
      planId: PLAN_ID,
      recordVersion: 2,
    });
  });

  it("skips a malformed known record with a warning and keeps a tail resumable", () => {
    const content = toJsonl([
      planStarted(),
      nodeStarted(2),
      { ...nodeFinished(3, "scan", "completed"), usage: { bad: true } },
    ]);

    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(scan.records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_started",
    ]);
    expect(scan.warnings.length).toBeGreaterThan(0);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
  });

  it("fails closed when a malformed known record leaves a gap before later records", () => {
    const content = toJsonl([
      planStarted(),
      nodeStarted(2),
      { ...nodeFinished(3, "scan", "completed"), usage: { bad: true } },
      nodeStarted(4, "report"),
    ]);

    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("returns no known records for an old session", () => {
    const content = sessionWithStart([
      {
        type: "message",
        message: { role: "user", parts: [{ type: "text", text: "hello" }] },
      },
    ]);

    const scan = scanDelegationRecords(content);

    expect(scan.records).toEqual([]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructGraph(scan.records, PLAN_ID).status).toBe("none");
    expect(planIdsInRecords(scan.records)).toEqual([]);
  });
});

describe("reconstructGraph", () => {
  it("reconstructs a completed graph and keeps recorded node evidence", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      nodeFinished(3, "scan", "completed", {
        transcriptPath: ".mini-agent/subagents/s/scan/attempt-1.jsonl",
      }),
      nodeStarted(4, "report"),
      nodeFinished(5, "report", "completed"),
      graphFinished(6),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      planId: PLAN_ID,
      status: "completed",
      graphAttempt: 1,
      resumable: false,
      resumeAction: "continue",
    });
    expect(reconstructed.result).toMatchObject({
      protocolVersion: 1,
      planId: PLAN_ID,
      status: "completed",
      counts: { total: 2, nodes: { completed: 2 } },
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    });
    const graph = graphResultOf(reconstructed);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "completed",
      apply: { status: "not_applicable", error: null, conflictRef: null },
      usage: USAGE,
      timings: {
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
      },
      transcriptPath: ".mini-agent/subagents/s/scan/attempt-1.jsonl",
      envelope: {
        status: "completed",
        summary: "done scan",
        findings: ["scan finding"],
      },
      error: null,
    });
    expect(graph.nodes[1]?.id).toBe("report");
    expect(reconstructed.nextGraphSeq).toBe(7);
  });

  it("derives interrupted for started and never-started nodes", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      // "report" depends on "scan" and never started.
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      graphAttempt: 1,
      resumable: true,
      resumeAction: "continue",
    });
    const graph = graphResultOf(reconstructed);
    expect(graph.status).toBe("interrupted");
    expect(graph.counts.nodes.interrupted).toBe(2);
    expect(graph.counts.nodes.pending).toBe(0);
    expect(graph.counts.nodes.ready).toBe(0);
    expect(graph.counts.nodes.running).toBe(0);
    expect(graph.usage).toEqual(zeroUsage());
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "interrupted",
      apply: { status: "not_applicable" },
      timings: { startedAt: at(2), finishedAt: null, durationMs: null },
      error: { code: "interrupted" },
    });
    expect(graph.nodes[1]).toMatchObject({
      id: "report",
      status: "interrupted",
      timings: { startedAt: null, finishedAt: null, durationMs: null },
      error: { code: "interrupted" },
    });
    expect(
      graph.nodes.some(
        (node) =>
          node.status === "pending" ||
          node.status === "ready" ||
          node.status === "running",
      ),
    ).toBe(false);
  });

  it("uses cancel_requested for resumeAction", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      {
        ...base(3),
        type: "cancel_requested",
        source: "parent_run",
      },
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
      resumeAction: "cancel",
    });
  });

  it("reconstructs a rejected plan without a fabricated Graph result", () => {
    const record: GraphRecord = {
      ...base(1),
      type: "plan_rejected",
      stage: "validation",
      errors: [{ code: "plan_empty", message: "A plan must contain a node." }],
    };

    const reconstructed = reconstructGraph([record], PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "rejected",
      graphAttempt: 1,
      resumable: false,
      resumeAction: "continue",
    });
    expect(reconstructed.result).toMatchObject({
      protocolVersion: 1,
      planId: PLAN_ID,
      status: "rejected",
      errors: [{ code: "plan_empty" }],
    });
    expect(reconstructed.result).not.toHaveProperty("nodes");
  });

  it("returns none when no records exist for the plan", () => {
    const reconstructed = reconstructGraph([planStarted()], "plan_missing");

    expect(reconstructed).toMatchObject({
      planId: "plan_missing",
      status: "none",
      resumable: false,
      resumeAction: "continue",
    });
    expect(reconstructed.result).toEqual({
      status: "none",
      planId: "plan_missing",
    });
  });

  it("keeps plan_started warnings in the reconstructed result", () => {
    const records: GraphRecord[] = [
      planStarted(1, { warnings: ["implementer isolation disabled"] }),
      nodeStarted(2),
      nodeFinished(3),
      nodeStarted(4, "report"),
      nodeFinished(5, "report"),
      graphFinished(6),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    const graph = graphResultOf(reconstructed);
    expect(graph.warnings).toEqual(["implementer isolation disabled"]);
    expect(reconstructed.warnings).toEqual(["implementer isolation disabled"]);
  });

  it("keeps tail truncation resumable", () => {
    const complete = sessionWithStart([
      planStarted(),
      nodeStarted(2),
      nodeFinished(3, "scan", "completed"),
    ]);
    const tornFinal = `${complete}{"type":"node_started","recordVersion":1,"planId":"${PLAN_ID}",`;

    const scan = scanDelegationRecords(tornFinal);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
      resumeAction: "continue",
    });
    expect(reconstructed.warnings.join("\n")).toMatch(/malformed/i);
    const graph = graphResultOf(reconstructed);
    expect(graph.status).toBe("interrupted");
    expect(graph.nodes[0]?.status).toBe("completed");
    expect(graph.nodes[1]?.status).toBe("interrupted");
  });

  it("ignores a torn graph_finished line and never reports completed", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      nodeFinished(3),
      nodeStarted(4, "report"),
      nodeFinished(5, "report"),
      graphFinished(6),
    ];
    const completePrefix = sessionWithStart(records.slice(0, -1));
    const finalLine = JSON.stringify(records.at(-1));
    const torn = `${completePrefix}${finalLine.slice(0, Math.floor(finalLine.length / 2))}`;

    const scan = scanDelegationRecords(torn);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(scan.warnings.length).toBeGreaterThan(0);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
      resumeAction: "continue",
    });
    expect(reconstructed.warnings.join("\n")).toMatch(/malformed/i);
    const graph = graphResultOf(reconstructed);
    expect(graph.status).toBe("interrupted");
    expect(graph.nodes.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);
  });

  it("fails closed on a graphSeq gap before the last visible record", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      nodeFinished(4),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("fails closed when plan_started is missing", () => {
    const reconstructed = reconstructGraph([nodeStarted(1)], PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("ignores an equal duplicate but fails closed on a conflicting one", () => {
    const equal = reconstructGraph(
      [planStarted(), nodeStarted(2), nodeStarted(2)],
      PLAN_ID,
    );
    expect(equal).toMatchObject({
      status: "interrupted",
      resumable: true,
    });

    const conflict = reconstructGraph(
      [planStarted(), nodeStarted(2), nodeStarted(2, "report")],
      PLAN_ID,
    );
    expect(conflict).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_conflict",
    });
  });

  it("gives unsupported record schemas precedence over corrupt records", () => {
    const unsupportedContent = toJsonl([
      { ...planStarted(), recordVersion: 2 },
      nodeStarted(2),
      nodeFinished(3),
      graphFinished(4),
    ]);
    const unsupportedScan = scanDelegationRecords(unsupportedContent);
    const unsupported = reconstructGraph(unsupportedScan.records, PLAN_ID, {
      warnings: unsupportedScan.warnings,
    });
    expect(unsupported).toMatchObject({
      status: "unsupported",
      resumable: false,
    });
  });

  it("gives conflicting duplicates precedence over terminal claims", () => {
    const conflicting = reconstructGraph(
      [
        planStarted(),
        nodeStarted(2),
        nodeStarted(2, "report"),
        nodeStarted(3, "report"),
        nodeFinished(4, "scan"),
        nodeFinished(5, "report"),
        graphFinished(6),
      ],
      PLAN_ID,
    );
    expect(conflicting).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_conflict",
    });
  });

  it("fails closed on a graph_finished that contradicts node facts, counts, or usage", () => {
    const baseRecords: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      nodeFinished(3),
      nodeStarted(4, "report"),
      nodeFinished(5, "report"),
    ];
    const wrongStatus = reconstructGraph(
      [...baseRecords, graphFinished(6, "failed")],
      PLAN_ID,
    );
    expect(wrongStatus).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
    // Completed node facts are preserved even when the final is rejected.
    expect(wrongStatus.nodes?.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);

    const finalBaseline = graphFinished(6);
    if (finalBaseline.type !== "graph_finished") {
      throw new Error("expected graph_finished fixture");
    }
    const wrongCounts = reconstructGraph(
      [
        ...baseRecords,
        graphFinished(6, "completed", {
          counts: {
            ...finalBaseline.counts,
            nodes: { ...finalBaseline.counts.nodes, completed: 1 },
          },
        }),
      ],
      PLAN_ID,
    );
    expect(wrongCounts.status).toBe("interrupted");
    expect(wrongCounts.resumable).toBe(false);

    const wrongUsage = reconstructGraph(
      [
        ...baseRecords,
        graphFinished(6, "completed", {
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        }),
      ],
      PLAN_ID,
    );
    expect(wrongUsage).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("fails closed on records after graph_finished and non-live final statuses", () => {
    const afterFinal = reconstructGraph(
      [
        planStarted(),
        nodeStarted(2),
        nodeFinished(3),
        nodeStarted(4, "report"),
        nodeFinished(5, "report"),
        graphFinished(6),
        { ...base(7), type: "cancel_requested", source: "parent_run" },
      ],
      PLAN_ID,
    );
    expect(afterFinal).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const nonLive = reconstructGraph(
      [
        planStarted(),
        nodeStarted(2),
        nodeFinished(3),
        nodeStarted(4, "report"),
        nodeFinished(5, "report"),
        graphFinished(6, "completed", {
          status: "interrupted" as never,
        }),
      ],
      PLAN_ID,
    );
    expect(nonLive).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("fails closed on illegal node ordering and operations", () => {
    const completedWithoutStart = reconstructGraph(
      [planStarted(), nodeFinished(2, "scan", "completed")],
      PLAN_ID,
    );
    expect(completedWithoutStart).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const startedBeforeDependencyCompleted = reconstructGraph(
      [
        planStarted(),
        nodeStarted(2, "scan"),
        nodeFinished(3, "scan", "failed"),
        nodeStarted(4, "report"),
      ],
      PLAN_ID,
    );
    expect(startedBeforeDependencyCompleted).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const retryInSameAttempt = reconstructGraph(
      [
        planStarted(),
        nodeStarted(2, "scan", 1, 1),
        nodeStarted(3, "scan", 2, 1),
      ],
      PLAN_ID,
    );
    expect(retryInSameAttempt).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const wrongResumedFlag = reconstructGraph(
      [planStarted(), nodeStarted(2, "scan", 1, 1)],
      PLAN_ID,
    );
    expect(wrongResumedFlag.status).toBe("interrupted");
    expect(wrongResumedFlag.resumable).toBe(true);
    const illegalFlag = reconstructGraph(
      [
        planStarted(),
        nodeStarted(2, "scan", 1, 1),
        nodeStarted(3, "scan", 2, 2),
        // attempt 2 without graph_resumed is also ordered after attempt 1,
        // but the resumed flag must still reflect attempt > 1.
        nodeFinished(4, "scan", "completed", {
          attempt: 2,
          graphAttempt: 2,
        }),
      ],
      PLAN_ID,
    );
    expect(illegalFlag).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("derives blocked dependents from terminal failures and keeps completed nodes", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan"),
      nodeFinished(3, "scan", "failed"),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(reconstructed.nodes?.map((node) => node.status)).toEqual([
      "failed",
      "blocked",
    ]);
    const graph = graphResultOf(reconstructed);
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "subagent_error", message: "scan failed" },
      usage: USAGE,
    });
    expect(graph.nodes[1]).toMatchObject({
      id: "report",
      status: "blocked",
      blockedBy: ["scan"],
      apply: { status: "not_applicable" },
      error: {
        code: "blocked_by_dependency",
        details: { upstreamIds: ["scan"] },
      },
      usage: zeroUsage(),
      timings: { startedAt: null, finishedAt: null, durationMs: null },
    });
    expect(graph.counts.nodes).toMatchObject({
      failed: 1,
      blocked: 1,
      interrupted: 0,
    });
  });

  it("tracks attempts, cumulative usage, and per-attempt timings across resume", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      nodeStarted(4, "report", 1, 1),
      {
        ...base(5, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      nodeStarted(6, "report", 2, 2),
      nodeFinished(7, "report", "completed", {
        attempt: 2,
        graphAttempt: 2,
        startedAt: at(6),
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "interrupted",
      graphAttempt: 2,
      resumable: true,
      resumeAction: "continue",
      nextGraphSeq: 8,
    });
    const graph = graphResultOf(reconstructed);
    expect(graph.status).toBe("interrupted");
    expect(graph.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
    expect(graph.timings).toMatchObject({
      startedAt: at(5),
      finishedAt: at(7),
      durationMs: 2_000,
    });
    expect(reconstructed.nodes?.map((node) => node.attempt)).toEqual([1, 2]);
    expect(reconstructed.nodes?.[1]).toMatchObject({
      status: "completed",
      started: true,
      timings: { startedAt: at(6), finishedAt: at(7), durationMs: 1_000 },
      envelope: { status: "completed", summary: "done report" },
    });
  });

  it("accepts a valid final on a resumed attempt and rejects inconsistency", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      nodeStarted(4, "report", 1, 1),
      {
        ...base(5, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      nodeStarted(6, "report", 2, 2),
      nodeFinished(7, "report", "completed", {
        attempt: 2,
        graphAttempt: 2,
        startedAt: at(6),
      }),
      graphFinished(8, "completed", {
        graphAttempt: 2,
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        startedAt: at(5),
        finishedAt: at(8),
        durationMs: 3_000,
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "completed",
      graphAttempt: 2,
      resumable: false,
      resumeAction: "continue",
    });
    const graph = graphResultOf(reconstructed);
    expect(graph.status).toBe("completed");
    expect(graph.timings).toMatchObject({
      startedAt: at(5),
      finishedAt: at(8),
      durationMs: 3_000,
    });
  });

  it("ignores a graph_interrupted record without affecting a valid final", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2),
      nodeFinished(3),
      nodeStarted(4, "report"),
      nodeFinished(5, "report"),
      graphFinished(6),
    ];
    const content = toJsonl([
      ...records,
      {
        ...base(7),
        type: "graph_interrupted",
        reason: "process_exit",
        detectedAt: at(7),
        counts: {},
        resumable: true,
        resumeAction: "continue",
      },
    ]);

    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(reconstructed.status).toBe("completed");
    expect(reconstructed.resumable).toBe(false);
  });

  it("ignores apply records in legacy plans without applyMode", () => {
    const tree = "b".repeat(40);
    const postTree = "c".repeat(40);
    const fingerprint = `bl1-${"a".repeat(64)}`;
    const postFingerprint = `bl1-${"d".repeat(64)}`;
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-scan/attempt-1/apply-1/change.patch`;
    const content = toJsonl([
      planStarted(),
      nodeStarted(2),
      nodeFinished(3),
      {
        ...base(4),
        type: "apply_started",
        nodeId: "scan",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_legacy",
        applySequence: 1,
        patchRef,
        preFingerprint: fingerprint,
        approval: { required: false },
      },
      {
        ...base(5),
        type: "apply_finished",
        nodeId: "scan",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_legacy",
        status: "applied",
        applySequence: 1,
        preTree: tree,
        postTree,
        preFingerprint: fingerprint,
        postFingerprint: postFingerprint,
        filesChanged: 1,
        patchRef,
        startedAt: at(4),
        finishedAt: at(5),
        durationMs: 1_000,
        error: null,
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: false,
      },
      nodeStarted(6, "report"),
      nodeFinished(7, "report"),
      graphFinished(8),
    ]);

    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("completed");
    expect(reconstructed.resumable).toBe(false);
    const result = graphResultOf(reconstructed);
    expect(result.nodes.map((node) => node.apply.status)).toEqual([
      "not_applicable",
      "not_applicable",
    ]);
    expect(result.counts.apply.not_applicable).toBe(2);
  });

  it("preserves sequence continuity for unknown record types and detects conflicts", () => {
    const future = { ...base(4), type: "future_record", payload: "x" };
    const content = toJsonl([
      planStarted(),
      nodeStarted(2),
      nodeFinished(3),
      future,
      nodeStarted(5, "report"),
      nodeFinished(6, "report"),
      graphFinished(7),
    ]);

    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("completed");

    const conflictContent = toJsonl([
      planStarted(),
      nodeStarted(2),
      nodeFinished(3),
      future,
      { ...future, payload: "y" },
      nodeStarted(5, "report"),
      nodeFinished(6, "report"),
      graphFinished(7),
    ]);
    const conflictScan = scanDelegationRecords(conflictContent);
    const conflict = reconstructGraph(conflictScan.records, PLAN_ID, {
      warnings: conflictScan.warnings,
    });
    expect(conflict).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_conflict",
    });
  });

  it("derives cancel intent from a durable cancel-resume header and forbids restarts", () => {
    const beforeResume: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      nodeStarted(4, "report", 1, 1),
      {
        ...base(5, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "cancel",
      },
    ];

    const crashed = reconstructGraph(beforeResume, PLAN_ID);
    expect(crashed).toMatchObject({
      status: "interrupted",
      graphAttempt: 2,
      resumable: true,
      resumeAction: "cancel",
    });

    const restarted = reconstructGraph(
      [...beforeResume, nodeStarted(6, "report", 2, 2)],
      PLAN_ID,
    );
    expect(restarted).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("fails closed on a start after cancel_requested", () => {
    const records: GraphRecord[] = [
      planStarted(),
      {
        ...base(2),
        type: "cancel_requested",
        source: "parent_run",
      },
      nodeStarted(3),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("restricts no-start finishes to graph budget and provisioning failures", () => {
    const genericFailure = reconstructGraph(
      [planStarted(), nodeFinished(2, "scan", "failed")],
      PLAN_ID,
    );
    expect(genericFailure).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const provisioning = reconstructGraph(
      [
        planStarted(),
        nodeFinished(2, "scan", "failed", {
          startedAt: null,
          error: { code: "worktree_creation_failed", message: "no worktree" },
        }),
      ],
      PLAN_ID,
    );
    expect(provisioning).toMatchObject({
      status: "interrupted",
      resumable: true,
    });

    const nodeBudget = reconstructGraph(
      [planStarted(), nodeFinished(2, "scan", "budget_exceeded")],
      PLAN_ID,
    );
    expect(nodeBudget).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const graphBudget = reconstructGraph(
      [
        planStarted(),
        nodeFinished(2, "scan", "budget_exceeded", {
          startedAt: null,
          usage: zeroUsage(),
          reason: "graph_tokens",
          error: {
            code: "graph_budget_exceeded",
            message: "Graph budget cannot fund another node.",
          },
        }),
      ],
      PLAN_ID,
    );
    expect(graphBudget).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
  });

  it("fails closed when node_started disagrees with the accepted plan type", () => {
    const badStart: Extract<GraphRecord, { type: "node_started" }> = {
      ...base(2),
      type: "node_started",
      nodeId: "scan",
      attempt: 1,
      subagentType: "reviewer",
      kind: "read-only",
      resumed: false,
      startedAt: at(2),
    };

    const reconstructed = reconstructGraph([planStarted(), badStart], PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("accepts a resumed no-start finish for graph budget exhaustion", () => {
    const counts = countGraphStatuses([
      { status: "completed", applyStatus: "not_applicable" },
      { status: "budget_exceeded", applyStatus: "not_applicable" },
    ]);
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      nodeStarted(4, "report", 1, 1),
      {
        ...base(5, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      nodeFinished(6, "report", "budget_exceeded", {
        attempt: 2,
        graphAttempt: 2,
        startedAt: null,
        durationMs: 0,
        usage: zeroUsage(),
        reason: "graph_tokens",
        error: {
          code: "graph_budget_exceeded",
          message: "Graph budget cannot fund another node.",
        },
      }),
      graphFinished(7, "partial", {
        graphAttempt: 2,
        usage: USAGE,
        counts,
        startedAt: at(5),
        finishedAt: at(7),
        durationMs: 2_000,
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "partial",
      graphAttempt: 2,
      resumable: false,
    });
    expect(reconstructed.nodes?.[1]).toMatchObject({
      id: "report",
      status: "budget_exceeded",
      attempt: 2,
      started: false,
      error: { code: "graph_budget_exceeded" },
    });
  });

  it("rejects a resumed no-start completed finish", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      {
        ...base(3, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      nodeFinished(4, "scan", "completed", {
        attempt: 2,
        graphAttempt: 2,
        startedAt: null,
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("accepts a cancelled final with interrupted nodes after a cancel resume", () => {
    const counts = countGraphStatuses([
      { status: "interrupted", applyStatus: "not_applicable" },
      { status: "cancelled", applyStatus: "not_applicable" },
    ]);
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      {
        ...base(3, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "cancel",
      },
      nodeFinished(4, "report", "cancelled", {
        graphAttempt: 2,
        startedAt: null,
        durationMs: 0,
        usage: zeroUsage(),
        reason: "graph_cancelled",
      }),
      graphFinished(5, "cancelled", {
        graphAttempt: 2,
        counts,
        usage: zeroUsage(),
        startedAt: at(3),
        finishedAt: at(5),
        durationMs: 2_000,
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);

    expect(reconstructed).toMatchObject({
      status: "cancelled",
      graphAttempt: 2,
      resumable: false,
    });
    expect(reconstructed.nodes?.map((node) => node.status)).toEqual([
      "interrupted",
      "cancelled",
    ]);
    expect(reconstructed.nodes?.[1]).toMatchObject({
      attempt: 1,
      started: false,
    });
  });

  it("rejects interrupted nodes in a cancelled final without cancel intent", () => {
    const counts = countGraphStatuses([
      { status: "interrupted", applyStatus: "not_applicable" },
      { status: "cancelled", applyStatus: "not_applicable" },
    ]);
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      {
        ...base(3, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      nodeFinished(4, "report", "cancelled", {
        graphAttempt: 2,
        startedAt: null,
        durationMs: 0,
        usage: zeroUsage(),
        reason: "graph_cancelled",
      }),
      graphFinished(5, "cancelled", {
        graphAttempt: 2,
        counts,
        usage: zeroUsage(),
        startedAt: at(3),
        finishedAt: at(5),
        durationMs: 2_000,
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("accepts a cancelled final on an all-terminal graph with cancel intent", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      nodeStarted(4, "report", 1, 1),
      nodeFinished(5, "report", "completed", { graphAttempt: 1 }),
      {
        ...base(6, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "cancel",
      },
      graphFinished(7, "cancelled", {
        graphAttempt: 2,
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        startedAt: at(6),
        finishedAt: at(7),
        durationMs: 1_000,
      }),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "cancelled",
      graphAttempt: 2,
      resumable: false,
    });
  });

  it("rejects a cancelled final when cancellation never swept a node", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      nodeStarted(4, "report", 1, 1),
      nodeFinished(5, "report", "completed", { graphAttempt: 1 }),
      { ...base(6), type: "cancel_requested", source: "parent_run" },
      graphFinished(7, "cancelled"),
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const natural = reconstructGraph(
      [...records.slice(0, 6), graphFinished(7, "completed")],
      PLAN_ID,
    );
    expect(natural).toMatchObject({
      status: "completed",
      resumable: false,
    });
  });

  it("rejects a continue resume after cancellation intent", () => {
    const records: GraphRecord[] = [
      planStarted(),
      nodeStarted(2, "scan", 1, 1),
      nodeFinished(3, "scan", "completed", { graphAttempt: 1 }),
      { ...base(4), type: "cancel_requested", source: "parent_run" },
      {
        ...base(5, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
    ];

    const reconstructed = reconstructGraph(records, PLAN_ID);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });
});
