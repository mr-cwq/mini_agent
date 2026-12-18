import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import { emptyUsage } from "../usage.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import {
  buildTranscriptIndex,
  buildTranscriptIndexFromReconstructed,
  TRANSCRIPT_INDEX_VERSION,
  type TranscriptIndex,
  transcriptIndexArtifactPath,
} from "./transcript-index.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const TREE_A = "b".repeat(40);
const TREE_B = "c".repeat(40);
const FP_A = `bl1-${"a".repeat(64)}`;
const FP_B = `bl1-${"d".repeat(64)}`;
const PATCH_HASH = `sha256-${"e".repeat(64)}`;
const APPLY_ID = "apply_0123456789ABCDEFGHJKMNPQRS";

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 18, 0, 0, seconds)).toISOString();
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

function reconstruct(records: readonly unknown[]) {
  const content = records.map((record) => JSON.stringify(record)).join("\n");
  const scan = scanDelegationRecords(content);
  return reconstructGraph(scan.records, PLAN_ID, { warnings: scan.warnings });
}

describe("buildTranscriptIndex", () => {
  it("TI-01 projects plan-order/attempt-sorted entries with derived transcript sources", () => {
    const archivePath = `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`;
    const livePath = `.mini-agent/worktrees/${PLAN_ID}/node-build/attempt-2/.mini-agent/subagents/session_1/${PLAN_ID}/build/attempt-2.jsonl`;
    const scanPath = `.mini-agent/subagents/session_1/${PLAN_ID}/scan/attempt-1.jsonl`;
    const index = buildTranscriptIndex({
      planId: PLAN_ID,
      graphAttempt: 2,
      graphStatus: "partial",
      planOrder: ["build", "scan"],
      attempts: [
        {
          nodeId: "scan",
          attempt: 2,
          type: "explore",
          status: "cancelled",
          applyStatus: "not_applicable",
          transcriptPath: null,
          startedAt: at(6),
          finishedAt: null,
          durationMs: null,
          usage: emptyUsage(),
        },
        {
          nodeId: "scan",
          attempt: 1,
          type: "explore",
          status: "completed",
          applyStatus: "not_applicable",
          transcriptPath: scanPath,
          startedAt: at(2),
          finishedAt: at(3),
          durationMs: 1_000,
          usage: USAGE,
        },
        {
          nodeId: "build",
          attempt: 2,
          type: "implementer",
          status: "completed",
          applyStatus: "applied",
          transcriptPath: archivePath,
          liveTranscriptPath: livePath,
          startedAt: at(4),
          finishedAt: at(5),
          durationMs: 1_000,
          usage: USAGE,
        },
        {
          nodeId: "build",
          attempt: 1,
          type: "implementer",
          status: "interrupted",
          applyStatus: "skipped",
          transcriptPath: null,
          startedAt: at(1),
          finishedAt: null,
          durationMs: null,
          usage: emptyUsage(),
        },
      ],
    });

    expect(index).toEqual({
      indexVersion: TRANSCRIPT_INDEX_VERSION,
      planId: PLAN_ID,
      graphAttempt: 2,
      graphStatus: "partial",
      entries: [
        {
          nodeId: "build",
          attempt: 1,
          type: "implementer",
          status: "interrupted",
          applyStatus: "skipped",
          transcriptPath: null,
          transcriptSource: "none",
          startedAt: at(1),
          finishedAt: null,
          durationMs: null,
          usage: emptyUsage(),
        },
        {
          nodeId: "build",
          attempt: 2,
          type: "implementer",
          status: "completed",
          applyStatus: "applied",
          transcriptPath: archivePath,
          liveTranscriptPath: livePath,
          transcriptSource: "archive",
          startedAt: at(4),
          finishedAt: at(5),
          durationMs: 1_000,
          usage: USAGE,
        },
        {
          nodeId: "scan",
          attempt: 1,
          type: "explore",
          status: "completed",
          applyStatus: "not_applicable",
          transcriptPath: scanPath,
          transcriptSource: "live",
          startedAt: at(2),
          finishedAt: at(3),
          durationMs: 1_000,
          usage: USAGE,
        },
        {
          nodeId: "scan",
          attempt: 2,
          type: "explore",
          status: "cancelled",
          applyStatus: "not_applicable",
          transcriptPath: null,
          transcriptSource: "none",
          startedAt: at(6),
          finishedAt: null,
          durationMs: null,
          usage: emptyUsage(),
        },
      ],
    });
    expect(JSON.stringify(index)).not.toMatch(
      /"summary"|"findings"|"files_touched"|"error"|"conflictRef"|"prompt"|"messages"|"content"/,
    );
  });
});

describe("buildTranscriptIndexFromReconstructed", () => {
  it("TI-01 derives historical and effective attempts from durable records", () => {
    const scanPath = `.mini-agent/subagents/session_1/${PLAN_ID}/scan/attempt-2.jsonl`;
    const reportPath = `.mini-agent/subagents/session_1/${PLAN_ID}/report/attempt-1.jsonl`;
    const graph = reconstruct([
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
        ...base(2, 1),
        type: "node_started",
        nodeId: "scan",
        attempt: 1,
        subagentType: "explore",
        kind: "read-only",
        resumed: false,
        startedAt: at(2),
      },
      {
        ...base(3, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      {
        ...base(4, 2),
        type: "node_started",
        nodeId: "scan",
        attempt: 2,
        subagentType: "explore",
        kind: "read-only",
        resumed: true,
        startedAt: at(4),
      },
      {
        ...base(5, 2),
        type: "node_finished",
        nodeId: "scan",
        attempt: 2,
        status: "completed",
        usage: USAGE,
        startedAt: at(4),
        finishedAt: at(5),
        durationMs: 1_000,
        transcriptPath: scanPath,
      },
      {
        ...base(6, 2),
        type: "node_started",
        nodeId: "report",
        attempt: 1,
        subagentType: "reviewer",
        kind: "read-only",
        resumed: false,
        startedAt: at(6),
      },
      {
        ...base(7, 2),
        type: "node_finished",
        nodeId: "report",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        startedAt: at(6),
        finishedAt: at(7),
        durationMs: 1_000,
        transcriptPath: reportPath,
      },
      {
        ...base(8, 2),
        type: "graph_finished",
        status: "completed",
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
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        startedAt: at(1),
        finishedAt: at(8),
        durationMs: 7_000,
        summary: `Plan ${PLAN_ID}: completed`,
      },
    ]);

    expect(graph.status).toBe("completed");
    expect(graph.graphAttempt).toBe(2);
    const index = buildTranscriptIndexFromReconstructed(graph);
    expect(index).toEqual({
      indexVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 2,
      graphStatus: "completed",
      entries: [
        {
          nodeId: "scan",
          attempt: 1,
          type: "explore",
          status: "interrupted",
          applyStatus: "not_applicable",
          transcriptPath: null,
          transcriptSource: "none",
          startedAt: at(2),
          finishedAt: null,
          durationMs: null,
          usage: emptyUsage(),
        },
        {
          nodeId: "scan",
          attempt: 2,
          type: "explore",
          status: "completed",
          applyStatus: "not_applicable",
          transcriptPath: scanPath,
          transcriptSource: "live",
          startedAt: at(4),
          finishedAt: at(5),
          durationMs: 1_000,
          usage: USAGE,
        },
        {
          nodeId: "report",
          attempt: 1,
          type: "reviewer",
          status: "completed",
          applyStatus: "not_applicable",
          transcriptPath: reportPath,
          transcriptSource: "live",
          startedAt: at(6),
          finishedAt: at(7),
          durationMs: 1_000,
          usage: USAGE,
        },
      ],
    } satisfies TranscriptIndex);
  });

  it("TI-01 preserves archived and live transcript pointers for worktree attempts", () => {
    const archivePath = `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`;
    const worktreePath = `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`;
    const livePath = `${worktreePath}/.mini-agent/subagents/session_1/${PLAN_ID}/impl/attempt-1.jsonl`;
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/apply-1/change.patch`;
    const graph = reconstruct([
      {
        ...base(1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "worktree",
        applyMode: "pending",
        baseline: { tree: TREE_A, fingerprint: FP_A },
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          {
            id: "impl",
            type: "implementer",
            dependsOn: [],
            prompt: "Implement.",
          },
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
        worktree: {
          path: worktreePath,
          nodeBaselineTree: TREE_A,
          baselineFingerprint: FP_A,
        },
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
        transcriptPath: archivePath,
        liveTranscriptPath: livePath,
        worktreePreserved: true,
        applyStatus: "pending",
        envelope: { status: "completed", summary: "done" },
      },
      {
        ...base(4),
        type: "apply_started",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID,
        applySequence: 1,
        patchRef,
        preFingerprint: FP_A,
        approval: { required: false },
      },
      {
        ...base(5),
        type: "apply_prepared",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID,
        applySequence: 1,
        preTree: TREE_A,
        preFingerprint: FP_A,
        mergedTree: TREE_B,
        postFingerprint: FP_B,
        patchHash: PATCH_HASH,
        filesChanged: 1,
      },
      {
        ...base(6),
        type: "apply_finished",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID,
        status: "applied",
        applySequence: 1,
        preTree: TREE_A,
        postTree: TREE_B,
        preFingerprint: FP_A,
        postFingerprint: FP_B,
        filesChanged: 1,
        patchRef,
        startedAt: at(5),
        finishedAt: at(6),
        durationMs: 1_000,
        error: null,
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: false,
      },
      {
        ...base(7),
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
            not_applicable: 0,
            pending: 0,
            running: 0,
            applied: 1,
            conflict: 0,
            failed: 0,
            skipped: 0,
          },
        },
        usage: USAGE,
        startedAt: at(1),
        finishedAt: at(7),
        durationMs: 6_000,
        summary: `Plan ${PLAN_ID}: completed`,
      },
    ]);

    const index = buildTranscriptIndexFromReconstructed(graph);
    expect(index?.entries).toEqual([
      {
        nodeId: "impl",
        attempt: 1,
        type: "implementer",
        status: "completed",
        applyStatus: "applied",
        transcriptPath: archivePath,
        liveTranscriptPath: livePath,
        transcriptSource: "archive",
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        usage: USAGE,
      },
    ]);
  });

  it("TI-01 handles interrupted and old sessions null-safely and omits unstarted nodes", () => {
    const graph = reconstruct([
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
        status: "completed",
        usage: USAGE,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
      },
    ]);

    expect(graph.status).toBe("interrupted");
    const index = buildTranscriptIndexFromReconstructed(graph);
    expect(index).toEqual({
      indexVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphStatus: "interrupted",
      entries: [
        {
          nodeId: "scan",
          attempt: 1,
          type: "explore",
          status: "completed",
          applyStatus: "not_applicable",
          transcriptPath: null,
          transcriptSource: "none",
          startedAt: at(2),
          finishedAt: at(3),
          durationMs: 1_000,
          usage: USAGE,
        },
      ],
    });
    expect(index?.entries[0]).not.toHaveProperty("liveTranscriptPath");

    const rejected = reconstruct([
      {
        ...base(1),
        type: "plan_rejected",
        stage: "validation",
        errors: [{ code: "plan_empty", message: "Plan has no nodes." }],
      },
    ]);
    expect(buildTranscriptIndexFromReconstructed(rejected)).toBeUndefined();
  });

  it("TI-01 keeps unstarted implementers refused by the graph budget out of apply records", () => {
    const graph = reconstruct([
      {
        ...base(1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "worktree",
        applyMode: "pending",
        baseline: { tree: TREE_A, fingerprint: FP_A },
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          {
            id: "impl",
            type: "implementer",
            dependsOn: [],
            prompt: "Implement.",
          },
        ],
      },
      {
        ...base(2),
        type: "node_finished",
        nodeId: "impl",
        attempt: 1,
        status: "budget_exceeded",
        usage: emptyUsage(),
        startedAt: null,
        finishedAt: at(2),
        durationMs: 0,
        applyStatus: "not_applicable",
        reason: "graph_tokens",
        error: {
          code: "graph_budget_exceeded",
          message: "Graph budget cannot fund another node.",
        },
      },
      {
        ...base(3),
        type: "graph_finished",
        status: "failed",
        counts: {
          total: 1,
          nodes: {
            pending: 0,
            ready: 0,
            running: 0,
            completed: 0,
            failed: 0,
            blocked: 0,
            cancelled: 0,
            budget_exceeded: 1,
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
        usage: emptyUsage(),
        startedAt: at(1),
        finishedAt: at(3),
        durationMs: 2_000,
        summary: `Plan ${PLAN_ID}: failed`,
      },
    ]);

    expect(graph.status).toBe("failed");
    expect(graph.nodes?.[0]?.apply).toEqual({
      status: "not_applicable",
      error: null,
      conflictRef: null,
    });
    expect(buildTranscriptIndexFromReconstructed(graph)?.entries).toEqual([
      {
        nodeId: "impl",
        attempt: 1,
        type: "implementer",
        status: "budget_exceeded",
        applyStatus: "not_applicable",
        transcriptPath: null,
        transcriptSource: "none",
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        usage: emptyUsage(),
      },
    ]);
  });

  it("TI-01 builds the artifacts path inside the plan delegation directory", () => {
    expect(transcriptIndexArtifactPath(PLAN_ID)).toBe(
      `.mini-agent/delegation/${PLAN_ID}/transcript-index.json`,
    );
    expect(() => transcriptIndexArtifactPath("../escape")).toThrow();
  });
});
