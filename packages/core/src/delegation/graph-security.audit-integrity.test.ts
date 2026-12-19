import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import { graphNodeMetadata } from "./graph-events.js";
import type { GraphResult } from "./graph-result.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { PlanStartedNode } from "./records.js";
import { buildTranscriptIndexFromReconstructed } from "./transcript-index.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const SAFE_TRANSCRIPT =
  ".mini-agent/delegation/plan_0123456789ABCDEFGHJKMNPQRS/node-scan/attempt-1/transcript.jsonl";

const NODES: readonly PlanStartedNode[] = [
  { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
  {
    id: "report",
    type: "reviewer",
    dependsOn: ["scan"],
    prompt: "Report.",
  },
];

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 19, 0, 0, seconds)).toISOString();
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

function planStarted(
  seq = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...base(seq),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "ask",
    isolationMode: "none",
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes: [NODES[0]],
    ...overrides,
  };
}

function nodeStarted(
  seq: number,
  nodeId = "scan",
  attempt = 1,
  graphAttempt = 1,
): Record<string, unknown> {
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
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...base(seq),
    type: "node_finished",
    nodeId: "scan",
    attempt: 1,
    status: "completed",
    usage: USAGE,
    startedAt: at(seq - 1),
    finishedAt: at(seq),
    durationMs: 1_000,
    envelope: {
      status: "completed",
      summary: "done scan",
      findings: ["scan finding"],
    },
    ...overrides,
  };
}

function graphFinished(
  seq: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...base(seq),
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
    usage: USAGE,
    startedAt: at(1),
    finishedAt: at(seq),
    durationMs: 1_000,
    summary: `Plan ${PLAN_ID}: completed`,
    ...overrides,
  };
}

function scanAndReconstruct(records: readonly unknown[]) {
  const content = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const scan = scanDelegationRecords(content);
  const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
    warnings: scan.warnings,
  });
  return { scan, reconstructed };
}

function graphResultOf(
  reconstructed: ReturnType<typeof reconstructGraph>,
): GraphResult {
  const result = reconstructed.result;
  if (!("protocolVersion" in result) || !("nodes" in result)) {
    throw new Error("expected a Graph result");
  }
  return result as GraphResult;
}

describe("graph-security.audit-integrity", () => {
  it("rejects forged plan_started records that violate protocol limits", () => {
    const tooManyNodes = Array.from({ length: 9 }, (_, index) => ({
      id: `n-${index}`,
      type: "explore" as const,
      dependsOn: [],
      prompt: "Scan.",
    }));
    const forgedPlans = [
      planStarted(1, {
        nodes: [{ ...NODES[0], id: "../escape" }],
      }),
      planStarted(1, { nodes: tooManyNodes }),
      planStarted(1, {
        nodes: [{ ...NODES[0], prompt: "x".repeat(8_001) }],
      }),
      planStarted(1, {
        nodes: [
          {
            id: "change",
            type: "implementer",
            dependsOn: ["change"],
            prompt: "Change.",
          },
        ],
      }),
      planStarted(1, {
        nodes: [{ ...NODES[0], prompt: "   " }],
      }),
    ];
    for (const plan of forgedPlans) {
      const { reconstructed } = scanAndReconstruct([plan]);
      expect(reconstructed).toMatchObject({
        status: "interrupted",
        resumable: false,
        reason: "record_corrupt",
      });
      expect(graphResultOf(reconstructed).status).not.toBe("completed");
      expect(
        buildTranscriptIndexFromReconstructed(reconstructed),
      ).toBeUndefined();
    }
  });

  it("rejects forged or unsafe transcript pointers in node_finished records", () => {
    const unsafePointers = [
      "../../outside.jsonl",
      "/etc/passwd",
      "C:\\secret\\x.jsonl",
      "a\\b.jsonl",
      "a\u0000b.jsonl",
      `${"a".repeat(1_024)}.jsonl`,
    ];
    for (const transcriptPath of unsafePointers) {
      const { scan, reconstructed } = scanAndReconstruct([
        planStarted(),
        nodeStarted(2),
        nodeFinished(3, { transcriptPath }),
      ]);
      expect(scan.warnings.length).toBeGreaterThan(0);
      expect(
        scan.records.some((record) => record.type === "node_finished"),
      ).toBe(false);
      expect(reconstructed.status).not.toBe("completed");
      expect(JSON.stringify(reconstructed)).not.toContain(
        JSON.stringify(transcriptPath),
      );
      const index = buildTranscriptIndexFromReconstructed(reconstructed);
      for (const entry of index?.entries ?? []) {
        expect(entry.transcriptPath).toBeNull();
        expect(entry.transcriptSource).toBe("none");
      }
    }

    const valid = scanAndReconstruct([
      planStarted(),
      nodeStarted(2),
      nodeFinished(3, { transcriptPath: SAFE_TRANSCRIPT }),
      graphFinished(4),
    ]);
    expect(valid.scan.warnings).toEqual([]);
    expect(valid.reconstructed.status).toBe("completed");
    const result = graphResultOf(valid.reconstructed);
    expect(result.nodes[0]?.transcriptPath).toBe(SAFE_TRANSCRIPT);
    expect(
      buildTranscriptIndexFromReconstructed(valid.reconstructed)?.entries[0]
        ?.transcriptPath,
    ).toBe(SAFE_TRANSCRIPT);
  });

  it("validates graph_resumed nodes metadata against the accepted plan", () => {
    const valid = scanAndReconstruct([
      planStarted(1, { nodes: NODES }),
      nodeStarted(2),
      nodeFinished(3),
      {
        ...base(4, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
        nodes: graphNodeMetadata(NODES),
      },
    ]);
    expect(valid.reconstructed.status).toBe("interrupted");
    expect(valid.reconstructed.resumable).toBe(true);

    const forged = scanAndReconstruct([
      planStarted(1, { nodes: NODES }),
      nodeStarted(2),
      nodeFinished(3),
      {
        ...base(4, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
        nodes: [
          { id: "scan", type: "explore", dependsOn: [] },
          { id: "evil", type: "reviewer", dependsOn: ["scan"] },
        ],
      },
    ]);
    expect(forged.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("fails closed on conflicting duplicates, contradictory finals, and post-final tampering", () => {
    const conflicting = scanAndReconstruct([
      planStarted(1),
      nodeStarted(2),
      nodeFinished(3),
      graphFinished(4),
      { ...nodeStarted(4), attempt: 2 },
    ]);
    expect(conflicting.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_conflict",
    });

    const contradictory = scanAndReconstruct([
      planStarted(1),
      nodeStarted(2),
      nodeFinished(3, { status: "failed" }),
      graphFinished(4),
    ]);
    expect(contradictory.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const afterFinal = scanAndReconstruct([
      planStarted(1),
      nodeStarted(2),
      nodeFinished(3),
      graphFinished(4),
      {
        ...base(5),
        type: "cancel_requested",
        source: "user",
      },
    ]);
    expect(afterFinal.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("keeps legitimate transcript pointers and event identity stable across reconstruction", () => {
    const records = [
      planStarted(1),
      nodeStarted(2),
      nodeFinished(3, { transcriptPath: SAFE_TRANSCRIPT }),
      graphFinished(4),
    ];
    const first = scanAndReconstruct(records);
    const second = scanAndReconstruct(records);
    expect(first.reconstructed).toMatchObject({
      status: "completed",
      planId: PLAN_ID,
      graphAttempt: 1,
    });
    expect(graphResultOf(first.reconstructed)).toEqual(
      graphResultOf(second.reconstructed),
    );
    const index = buildTranscriptIndexFromReconstructed(first.reconstructed);
    expect(index?.entries).toHaveLength(1);
    expect(index?.entries[0]).toMatchObject({
      nodeId: "scan",
      attempt: 1,
      transcriptPath: SAFE_TRANSCRIPT,
      transcriptSource: "archive",
      usage: USAGE,
    });
    expect(first.scan.warnings).toEqual([]);
    expect(first.reconstructed.attempts?.[0]).toMatchObject({
      nodeId: "scan",
      attempt: 1,
      transcriptPath: SAFE_TRANSCRIPT,
    });
  });
});
