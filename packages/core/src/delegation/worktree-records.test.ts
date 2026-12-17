import { describe, expect, it } from "vitest";
import type { GraphResult } from "./graph-result.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord, PlanStartedNode } from "./records.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};
const WORKTREE = {
  path: `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
  nodeBaselineTree: BASELINE.tree,
  baselineFingerprint: BASELINE.fingerprint,
};
const NODES: PlanStartedNode[] = [
  { id: "impl", type: "implementer", dependsOn: [], prompt: "Do it." },
  {
    id: "review",
    type: "reviewer",
    dependsOn: ["impl"],
    prompt: "Review it.",
  },
];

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

function planStarted(overrides: Record<string, unknown> = {}): GraphRecord {
  return {
    ...base(1),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "ask",
    isolationMode: "worktree",
    baseline: BASELINE,
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes: NODES,
    ...overrides,
  } as GraphRecord;
}

function implStarted(
  seq: number,
  overrides: Record<string, unknown> = {},
): GraphRecord {
  return {
    ...base(seq),
    type: "node_started",
    nodeId: "impl",
    attempt: 1,
    subagentType: "implementer",
    kind: "implementer",
    resumed: false,
    startedAt: at(seq),
    worktree: WORKTREE,
    ...overrides,
  } as GraphRecord;
}

function implFinished(
  seq: number,
  overrides: Record<string, unknown> = {},
): GraphRecord {
  return {
    ...base(seq),
    type: "node_finished",
    nodeId: "impl",
    attempt: 1,
    status: "completed",
    usage: USAGE,
    startedAt: at(seq - 1),
    finishedAt: at(seq),
    durationMs: 1_000,
    transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`,
    worktreePreserved: true,
    envelope: { status: "completed", summary: "Built it." },
    ...overrides,
  } as GraphRecord;
}

function reviewStarted(seq: number): GraphRecord {
  return {
    ...base(seq),
    type: "node_started",
    nodeId: "review",
    attempt: 1,
    subagentType: "reviewer",
    kind: "read-only",
    resumed: false,
    startedAt: at(seq),
  };
}

function reviewFinished(seq: number): GraphRecord {
  return {
    ...base(seq),
    type: "node_finished",
    nodeId: "review",
    attempt: 1,
    status: "completed",
    usage: USAGE,
    startedAt: at(seq - 1),
    finishedAt: at(seq),
    durationMs: 1_000,
    envelope: { status: "completed", summary: "Looks good." },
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
  return result;
}

describe("worktree record contract", () => {
  it("accepts worktree mode and reconstructs preserved and removed evidence", () => {
    const preserved = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3),
      reviewStarted(4),
      reviewFinished(5),
    ]);
    expect(preserved.scan.warnings).toEqual([]);
    expect(preserved.reconstructed.plan).toMatchObject({
      isolationMode: "worktree",
      baseline: BASELINE,
    });
    expect(preserved.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    const preservedResult = graphResultOf(preserved.reconstructed);
    expect(preservedResult.nodes[0]).toMatchObject({
      id: "impl",
      type: "implementer",
      status: "completed",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`,
      worktree: {
        path: WORKTREE.path,
        baselineFingerprint: BASELINE.fingerprint,
        status: "preserved",
      },
    });
    expect(preservedResult.nodes[1]).not.toHaveProperty("worktree");

    const removed = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3, { worktreePreserved: false }),
    ]);
    expect(removed.scan.warnings).toEqual([]);
    expect(graphResultOf(removed.reconstructed).nodes[0]?.worktree).toEqual({
      path: WORKTREE.path,
      baselineFingerprint: BASELINE.fingerprint,
      status: "removed",
    });
  });

  it("records and projects a preserved live transcript path additively", () => {
    const liveTranscriptPath = `${WORKTREE.path}/.mini-agent/subagents/session_1/${PLAN_ID}/impl/attempt-1.jsonl`;
    const { scan, reconstructed } = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3, { liveTranscriptPath }),
    ]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.nodes?.[0]).toMatchObject({
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`,
    });
    expect(graphResultOf(reconstructed).nodes[0]?.worktree).toMatchObject({
      status: "preserved",
    });
    expect(graphResultOf(reconstructed).nodes[0]?.transcriptPath).not.toBe(
      liveTranscriptPath,
    );
  });

  it("derives an interrupted implementer worktree as preserved with a null transcript", () => {
    const { reconstructed } = scanAndReconstruct([
      planStarted(),
      implStarted(2),
    ]);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(reconstructed.nodes?.[0]).toMatchObject({
      id: "impl",
      status: "interrupted",
      transcriptPath: null,
      worktree: {
        path: WORKTREE.path,
        baselineFingerprint: BASELINE.fingerprint,
        status: "preserved",
      },
    });
    expect(graphResultOf(reconstructed).nodes[0]).toMatchObject({
      status: "interrupted",
      transcriptPath: null,
      worktree: {
        path: WORKTREE.path,
        baselineFingerprint: BASELINE.fingerprint,
        status: "preserved",
      },
    });
  });

  it.each([
    ["worktree_creation_failed", "worktree_unavailable"],
    ["execution_root_failed", "execution_root_unavailable"],
  ] as const)(
    "accepts a %s provisioning failure without a start and exposes no worktree facts",
    (code, reason) => {
      const { scan, reconstructed } = scanAndReconstruct([
        planStarted(),
        {
          ...base(2),
          type: "node_finished",
          nodeId: "impl",
          attempt: 1,
          status: "failed",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          startedAt: null,
          finishedAt: at(2),
          durationMs: 0,
          error: {
            code,
            message: "Could not provision the worktree.",
            details: { reason },
          },
        },
      ]);
      expect(scan.warnings).toEqual([]);
      expect(reconstructed).toMatchObject({
        status: "interrupted",
        resumable: true,
      });
      const node = graphResultOf(reconstructed).nodes[0];
      expect(node).toMatchObject({
        id: "impl",
        status: "failed",
        error: { code },
      });
      expect(node).not.toHaveProperty("worktree");
    },
  );

  it("fails closed on missing or malformed baseline and worktree facts", () => {
    const missingBaseline = scanAndReconstruct([
      planStarted({ baseline: undefined }),
      implStarted(2),
    ]);
    expect(missingBaseline.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const malformedBaseline = scanAndReconstruct([
      planStarted({ baseline: { tree: "not-a-tree", fingerprint: "bad" } }),
      implStarted(2),
    ]);
    expect(malformedBaseline.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const missingWorktree = scanAndReconstruct([
      planStarted(),
      implStarted(2, { worktree: undefined }),
    ]);
    expect(missingWorktree.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const malformedWorktree = scanAndReconstruct([
      planStarted(),
      implStarted(2, { worktree: { ...WORKTREE, path: "../escape" } }),
    ]);
    expect(malformedWorktree.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const readOnlyWithWorktree = scanAndReconstruct([
      planStarted(),
      {
        ...reviewStarted(2),
        worktree: WORKTREE,
      },
    ]);
    expect(readOnlyWithWorktree.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const nonWorktreeWithFacts = scanAndReconstruct([
      planStarted({ isolationMode: "none", baseline: undefined }),
      {
        ...reviewStarted(2),
        worktree: WORKTREE,
      },
    ]);
    expect(nonWorktreeWithFacts.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const missingPreserved = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3, { worktreePreserved: undefined }),
    ]);
    expect(missingPreserved.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const preservedWithoutStart = scanAndReconstruct([
      planStarted(),
      {
        ...base(2),
        type: "node_finished",
        nodeId: "impl",
        attempt: 1,
        status: "failed",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        startedAt: null,
        finishedAt: at(2),
        durationMs: 0,
        error: {
          code: "worktree_creation_failed",
          message: "Could not create worktree.",
        },
        worktreePreserved: true,
      },
    ]);

    const wrongIdentity = scanAndReconstruct([
      planStarted(),
      implStarted(2, {
        worktree: {
          ...WORKTREE,
          path: `.mini-agent/worktrees/${PLAN_ID}/node-review/attempt-1`,
        },
      }),
    ]);
    expect(wrongIdentity.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const unsafeLiveTranscript = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3, { liveTranscriptPath: "../escape.jsonl" }),
    ]);
    expect(unsafeLiveTranscript.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const nonStringLiveTranscript = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3, { liveTranscriptPath: 42 }),
    ]);
    expect(nonStringLiveTranscript.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const malformedPreserved = scanAndReconstruct([
      planStarted(),
      implStarted(2),
      implFinished(3, { worktreePreserved: "yes" }),
    ]);
    expect(malformedPreserved.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
    expect(preservedWithoutStart.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });
  });

  it("keeps an old session without delegation records reconstructing none", () => {
    const content = `${[
      {
        type: "session_start",
        id: "session_1",
        createdAt: at(0),
        workspaceRoot: "/workspace",
        model: "test-model",
        profile: "main",
        permissionMode: "ask",
      },
      {
        type: "message",
        message: { role: "user", parts: [{ type: "text", text: "hello" }] },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n")}\n`;

    const scan = scanDelegationRecords(content);
    expect(scan.records).toEqual([]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructGraph(scan.records, PLAN_ID).status).toBe("none");
  });

  it("keeps non-worktree records and sessions compatible", () => {
    const { scan, reconstructed } = scanAndReconstruct([
      {
        ...base(1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "serial-unisolated",
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          { id: "impl", type: "implementer", dependsOn: [], prompt: "Do." },
        ],
      },
      {
        ...base(2),
        type: "node_started",
        nodeId: "impl",
        attempt: 1,
        subagentType: "implementer",
        kind: "implementer",
        resumed: false,
        startedAt: at(2),
      },
      {
        ...base(3),
        type: "node_finished",
        nodeId: "impl",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        envelope: { status: "completed", summary: "Done." },
      },
    ]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.plan?.isolationMode).toBe("serial-unisolated");
    expect(reconstructed.plan?.baseline).toBeUndefined();
    expect(graphResultOf(reconstructed).nodes[0]).not.toHaveProperty(
      "worktree",
    );
  });
});
