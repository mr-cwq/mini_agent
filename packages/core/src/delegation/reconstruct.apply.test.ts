import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import { buildGraphReportFromReconstructed } from "./graph-report.js";
import type { GraphResult } from "./graph-result.js";
import { worktreeRelativePath } from "./isolation-paths.js";
import { countGraphStatuses } from "./protocol.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type {
  GraphRecord,
  NodeWorktreeFacts,
  PlanStartedNode,
} from "./records.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const TREE_A = "b".repeat(40);
const TREE_B = "c".repeat(40);
const FP_A = `bl1-${"a".repeat(64)}`;
const FP_B = `bl1-${"d".repeat(64)}`;
const PATCH_HASH = `sha256-${"e".repeat(64)}`;
const APPLY_ID = "apply_0123456789ABCDEFGHJKMNPQRS";
const APPLY_ID_2 = "apply_0123456789ABCDEFGHJKMNPQRT";
const ROLLBACK_ID = "rollback_0123456789ABCDEFGHJKMNPQRS";
const PATCH_REF = `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/apply-1/change.patch`;
const PATCH_REF_2 = `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/apply-2/change.patch`;

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 17, 0, 0, seconds)).toISOString();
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

function worktreeFacts(
  nodeId: string,
  attempt = 1,
  tree = TREE_A,
  fingerprint = FP_A,
): NodeWorktreeFacts {
  return {
    path: worktreeRelativePath(PLAN_ID, nodeId, attempt),
    nodeBaselineTree: tree,
    baselineFingerprint: fingerprint,
  };
}

const BUILD: PlanStartedNode = {
  id: "build",
  type: "implementer",
  dependsOn: [],
  prompt: "Build.",
};
const BUILD_TWO: PlanStartedNode = {
  id: "build-two",
  type: "implementer",
  dependsOn: ["build"],
  prompt: "Build two.",
};
const REVIEW: PlanStartedNode = {
  id: "review",
  type: "reviewer",
  dependsOn: ["build"],
  prompt: "Review.",
};

function planStarted(
  seq = 1,
  nodes: PlanStartedNode[] = [BUILD, REVIEW],
  extra: Partial<Extract<GraphRecord, { type: "plan_started" }>> = {},
): GraphRecord {
  return {
    ...base(seq),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "ask",
    isolationMode: "worktree",
    applyMode: "pending",
    baseline: { tree: TREE_A, fingerprint: FP_A },
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes,
    ...extra,
  };
}

function nodeStarted(
  seq: number,
  node: PlanStartedNode,
  attempt = 1,
  graphAttempt = 1,
): GraphRecord {
  const implementer = node.type === "implementer";
  return {
    ...base(seq, graphAttempt),
    type: "node_started",
    nodeId: node.id,
    attempt,
    subagentType: node.type,
    kind: implementer ? "implementer" : "read-only",
    resumed: attempt > 1,
    startedAt: at(seq),
    ...(implementer && graphAttempt === 1
      ? { worktree: worktreeFacts(node.id, attempt) }
      : {}),
  };
}

function nodeFinished(
  seq: number,
  node: PlanStartedNode,
  status: "completed" | "failed" | "blocked" = "completed",
  overrides: Record<string, unknown> = {},
): GraphRecord {
  const implementer = node.type === "implementer";
  return {
    ...base(seq),
    type: "node_finished",
    nodeId: node.id,
    attempt: 1,
    status,
    usage: USAGE,
    startedAt: at(seq - 1),
    finishedAt: at(seq),
    durationMs: 1_000,
    ...(status === "completed"
      ? { envelope: { status: "completed", summary: `${node.id} done` } }
      : {}),
    ...(implementer ? { worktreePreserved: true, applyStatus: "pending" } : {}),
    ...overrides,
  } as GraphRecord;
}

function applyStarted(
  seq: number,
  options: {
    nodeId?: string;
    attempt?: number;
    applyAttempt?: number;
    applyId?: string;
    applySequence?: number;
    patchRef?: string;
    preFingerprint?: string;
    safetyCheckpointId?: string;
    graphAttempt?: number;
    extra?: Record<string, unknown>;
  } = {},
): GraphRecord {
  const nodeId = options.nodeId ?? "build";
  const attempt = options.attempt ?? 1;
  const applyAttempt = options.applyAttempt ?? 1;
  return {
    ...base(seq, options.graphAttempt ?? 1),
    type: "apply_started",
    nodeId,
    attempt,
    applyAttempt,
    applyId: options.applyId ?? APPLY_ID,
    applySequence: options.applySequence ?? 1,
    patchRef:
      options.patchRef ??
      `.mini-agent/delegation/${PLAN_ID}/node-${nodeId}/attempt-${attempt}/apply-${applyAttempt}/change.patch`,
    preFingerprint: options.preFingerprint ?? FP_A,
    approval: { required: false },
    ...(options.safetyCheckpointId !== undefined
      ? { safetyCheckpointId: options.safetyCheckpointId }
      : {}),
    ...options.extra,
  } as GraphRecord;
}

function applyPrepared(
  seq: number,
  options: {
    nodeId?: string;
    attempt?: number;
    applyAttempt?: number;
    applyId?: string;
    applySequence?: number;
    preFingerprint?: string;
    postFingerprint?: string;
    graphAttempt?: number;
    extra?: Record<string, unknown>;
  } = {},
): GraphRecord {
  const nodeId = options.nodeId ?? "build";
  return {
    ...base(seq, options.graphAttempt ?? 1),
    type: "apply_prepared",
    nodeId,
    attempt: options.attempt ?? 1,
    applyAttempt: options.applyAttempt ?? 1,
    applyId: options.applyId ?? APPLY_ID,
    applySequence: options.applySequence ?? 1,
    preTree: TREE_A,
    preFingerprint: options.preFingerprint ?? FP_A,
    mergedTree: TREE_B,
    postFingerprint: options.postFingerprint ?? FP_B,
    patchHash: PATCH_HASH,
    filesChanged: 1,
    ...options.extra,
  } as GraphRecord;
}

function applyFinished(
  seq: number,
  options: {
    nodeId?: string;
    attempt?: number;
    applyAttempt?: number;
    applyId?: string;
    status?: "applied" | "conflict" | "failed" | "skipped";
    applySequence?: number;
    reason?: string;
    error?: unknown;
    conflictRef?: string | null;
    worktreePreserved?: boolean;
    preFingerprint?: string;
    postFingerprint?: string;
    patchRef?: string;
    graphAttempt?: number;
    extra?: Record<string, unknown>;
  } = {},
): GraphRecord {
  const status = options.status ?? "applied";
  const nodeId = options.nodeId ?? "build";
  const attempt = options.attempt ?? 1;
  const applyAttempt = options.applyAttempt ?? 1;
  const patchRef =
    options.patchRef ??
    `.mini-agent/delegation/${PLAN_ID}/node-${nodeId}/attempt-${attempt}/apply-${applyAttempt}/change.patch`;
  const error =
    options.error !== undefined
      ? options.error
      : status === "conflict" || status === "failed"
        ? { code: "apply_conflict", message: "failed" }
        : status === "skipped" && options.reason === "approval_denied"
          ? { code: "apply_approval_denied", message: "denied" }
          : null;
  return {
    ...base(seq, options.graphAttempt ?? 1),
    type: "apply_finished",
    nodeId,
    attempt,
    applyAttempt,
    applyId: options.applyId ?? APPLY_ID,
    status,
    ...(options.applySequence !== undefined
      ? {
          applySequence: options.applySequence,
          preTree: TREE_A,
          postTree: status === "applied" ? TREE_B : undefined,
          preFingerprint: options.preFingerprint ?? FP_A,
          postFingerprint:
            status === "applied"
              ? (options.postFingerprint ?? FP_B)
              : undefined,
          filesChanged: 1,
          patchRef,
          startedAt: at(seq - 1),
          finishedAt: at(seq),
          durationMs: 1_000,
        }
      : {}),
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    error,
    conflictRef: options.conflictRef !== undefined ? options.conflictRef : null,
    approval: { required: false },
    worktreePreserved: options.worktreePreserved ?? false,
    ...options.extra,
  } as GraphRecord;
}

function applyRecovered(
  seq: number,
  options: {
    nodeId?: string;
    attempt?: number;
    applyAttempt?: number;
    applyId?: string;
    status?: "applied" | "conflict" | "failed" | "pending";
    reason?: string;
    applySequence?: number;
    error?: unknown;
    conflictRef?: string | null;
    worktreePreserved?: boolean;
    graphAttempt?: number;
  } = {},
): GraphRecord {
  const status = options.status ?? "applied";
  const nodeId = options.nodeId ?? "build";
  const applyAttempt = options.applyAttempt ?? 1;
  return {
    ...base(seq, options.graphAttempt ?? 1),
    type: "apply_recovered",
    nodeId,
    attempt: options.attempt ?? 1,
    applyAttempt,
    applyId: options.applyId ?? APPLY_ID,
    ...(options.applySequence !== undefined
      ? { applySequence: options.applySequence }
      : {}),
    status,
    reason: options.reason ?? "post_fingerprint",
    preTree: TREE_A,
    postTree: TREE_B,
    preFingerprint: FP_A,
    postFingerprint: FP_B,
    filesChanged: 1,
    patchRef: `.mini-agent/delegation/${PLAN_ID}/node-${nodeId}/attempt-1/apply-${applyAttempt}/change.patch`,
    ...(status === "applied" || status === "pending"
      ? { error: null, conflictRef: null }
      : options.error !== undefined
        ? { error: options.error }
        : {
            error: {
              code: "apply_conflict",
              message: "interrupted",
              details: { cause: "apply_interrupted" },
            },
          }),
    ...(options.conflictRef !== undefined
      ? { conflictRef: options.conflictRef }
      : {}),
    worktreePreserved: options.worktreePreserved ?? true,
  } as GraphRecord;
}

function graphFinished(
  seq: number,
  status: "completed" | "partial" | "failed" | "cancelled",
  applyCounts: Partial<
    Record<
      | "not_applicable"
      | "pending"
      | "running"
      | "applied"
      | "conflict"
      | "failed"
      | "skipped",
      number
    >
  >,
  nodeStatuses: Array<"completed" | "failed" | "blocked" | "cancelled">,
  graphAttempt = 1,
): GraphRecord {
  const counts = countGraphStatuses(
    nodeStatuses.map((nodeStatus, index) => ({
      status: nodeStatus,
      applyStatus:
        index < 2 || nodeStatus === "completed" ? "applied" : "not_applicable",
    })),
  );
  const apply = {
    not_applicable: 0,
    pending: 0,
    running: 0,
    applied: 0,
    conflict: 0,
    failed: 0,
    skipped: 0,
    ...applyCounts,
  };
  const usageFactor = nodeStatuses.filter(
    (nodeStatus) => nodeStatus !== "blocked",
  ).length;
  return {
    ...base(seq, graphAttempt),
    type: "graph_finished",
    status,
    counts: { ...counts, apply },
    usage: {
      inputTokens: USAGE.inputTokens * usageFactor,
      outputTokens: USAGE.outputTokens * usageFactor,
      totalTokens: USAGE.totalTokens * usageFactor,
    },
    startedAt: at(1),
    finishedAt: at(seq),
    durationMs: 1_000,
    summary: `Plan ${PLAN_ID}: ${status}.`,
  } as GraphRecord;
}

function reconstruct(records: readonly unknown[]) {
  const content = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const scan = scanDelegationRecords(content);
  const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
    warnings: scan.warnings,
  });
  return { scan, reconstructed };
}

function graphResult(
  reconstructed: ReturnType<typeof reconstruct>["reconstructed"],
) {
  const result = reconstructed.result;
  if (!("protocolVersion" in result)) {
    throw new Error("expected a Graph result");
  }
  return result as GraphResult;
}

describe("Stage 5 apply reconstruction", () => {
  it("reconstructs a completed worktree plan from apply records and additive fields", () => {
    const { scan, reconstructed } = reconstruct([
      planStarted(1, [BUILD, REVIEW], { taskCallId: "call_plan" }),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4, {
        safetyCheckpointId: "cp_parent",
        extra: { futureField: "ignored" },
      }),
      applyPrepared(5, { extra: { futureField: "ignored" } }),
      applyFinished(6, {
        applySequence: 1,
        worktreePreserved: false,
        extra: { futureField: "ignored" },
      }),
      nodeStarted(7, REVIEW),
      nodeFinished(8, REVIEW),
      graphFinished(9, "completed", { applied: 1, not_applicable: 1 }, [
        "completed",
        "completed",
      ]),
    ]);

    expect(scan.warnings).toEqual([]);
    expect(reconstructed).toMatchObject({
      status: "completed",
      resumable: false,
      applySequence: 1,
      safetyCheckpointId: "cp_parent",
    });
    const result = graphResult(reconstructed);
    expect(result.counts.apply).toMatchObject({
      applied: 1,
      not_applicable: 1,
    });
    expect(result.nodes[0]).toMatchObject({
      id: "build",
      status: "completed",
      apply: { status: "applied", error: null, conflictRef: null },
      worktree: { status: "removed" },
    });
    expect(result.nodes[0]?.apply).not.toHaveProperty("reason");
    expect(result.nodes[1]).toMatchObject({
      id: "review",
      apply: { status: "not_applicable" },
    });
  });

  it("derives Graph report apply duration and filesChanged from apply records", () => {
    const { reconstructed } = reconstruct([
      planStarted(1, [BUILD, REVIEW]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4),
      applyPrepared(5),
      applyFinished(6, {
        applySequence: 1,
        worktreePreserved: false,
        extra: { warnings: ["apply warning"] },
      }),
      nodeStarted(7, REVIEW),
      nodeFinished(8, REVIEW),
      graphFinished(9, "completed", { applied: 1, not_applicable: 1 }, [
        "completed",
        "completed",
      ]),
    ]);

    const report = buildGraphReportFromReconstructed(reconstructed);

    expect(report).toMatchObject({
      reportVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      status: "completed",
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      counts: { total: 2, apply: { applied: 1, not_applicable: 1 } },
      warnings: ["apply warning"],
    });
    expect(report?.nodes[0]).toMatchObject({
      id: "build",
      type: "implementer",
      status: "completed",
      apply: {
        status: "applied",
        durationMs: 1_000,
        filesChanged: 1,
      },
      usage: USAGE,
      timings: expect.objectContaining({ durationMs: 1_000 }),
    });
    expect(report?.nodes[0]?.apply).not.toHaveProperty("reason");
    expect(report?.nodes[0]?.apply).not.toHaveProperty("errorCode");
    expect(report?.nodes[1]?.apply).toEqual({ status: "not_applicable" });
  });

  it("accepts pre-start terminal apply outcomes without apply_started or sequence", () => {
    const nodes = [
      BUILD,
      { ...BUILD_TWO },
      { ...REVIEW, dependsOn: ["build-two"] },
    ];
    const { scan, reconstructed } = reconstruct([
      planStarted(1, nodes, { taskCallId: "call_plan" }),
      nodeStarted(2, nodes[0] as PlanStartedNode),
      nodeFinished(3, nodes[0] as PlanStartedNode),
      applyFinished(4, {
        applyId: APPLY_ID,
        status: "skipped",
        reason: "empty_patch",
        worktreePreserved: false,
      }),
      nodeStarted(5, nodes[1] as PlanStartedNode),
      nodeFinished(6, nodes[1] as PlanStartedNode),
      applyFinished(7, {
        nodeId: "build-two",
        applyId: APPLY_ID_2,
        status: "skipped",
        reason: "approval_denied",
        worktreePreserved: true,
      }),
      nodeFinished(8, nodes[2] as PlanStartedNode, "blocked", {
        attempt: 1,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        startedAt: null,
        durationMs: 0,
        blockedBy: ["build-two"],
        reason: "upstream_apply_skipped",
      }),
      graphFinished(9, "partial", { skipped: 2, not_applicable: 1 }, [
        "completed",
        "completed",
        "blocked",
      ]),
    ]);

    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("partial");
    const result = graphResult(reconstructed);
    expect(result.nodes[0]?.apply).toMatchObject({
      status: "skipped",
      reason: "empty_patch",
      error: null,
    });
    expect(result.nodes[1]?.apply).toMatchObject({
      status: "skipped",
      reason: "approval_denied",
      error: { code: "apply_approval_denied" },
    });
    expect(result.nodes[2]?.status).toBe("blocked");
  });

  it("projects unresolved running and prepared applies as pending with recovery evidence", () => {
    for (const includePrepared of [false, true]) {
      const records: GraphRecord[] = [
        planStarted(1, [BUILD]),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4, { safetyCheckpointId: "cp_parent" }),
      ];
      if (includePrepared) {
        records.push(applyPrepared(5));
      }
      const { scan, reconstructed } = reconstruct(records);

      expect(scan.warnings).toEqual([]);
      expect(reconstructed).toMatchObject({
        status: "interrupted",
        resumable: true,
      });
      const result = graphResult(reconstructed);
      expect(result.nodes[0]).toMatchObject({
        status: "completed",
        apply: { status: "pending", error: null, conflictRef: null },
        worktree: { status: "preserved" },
      });
      expect(result.nodes[0]?.apply).not.toHaveProperty("reason");
      const node = reconstructed.nodes?.[0];
      expect(node?.applyEvidence).toMatchObject({
        applyAttempt: 1,
        applyId: APPLY_ID,
        applySequence: 1,
        status: "pending",
        state: includePrepared ? "prepared" : "running",
        preFingerprint: FP_A,
        safetyCheckpointId: "cp_parent",
        worktreePreserved: true,
      });
      if (includePrepared) {
        expect(node?.applyEvidence).toMatchObject({
          preTree: TREE_A,
          postTree: TREE_B,
          postFingerprint: FP_B,
          patchHash: PATCH_HASH,
          filesChanged: 1,
          patchRef: PATCH_REF,
        });
      }
      expect(node?.worktreeFacts).toEqual(worktreeFacts("build"));
    }
  });

  it("keeps a completed implementer without apply records pending for resume", () => {
    const { reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
    ]);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(reconstructed.nodes?.[0]?.apply?.status).toBe("pending");
    expect(reconstructed.nodes?.[0]?.applyEvidence).toMatchObject({
      applyAttempt: 1,
      status: "pending",
      state: "pending",
    });
  });

  it("derives skipped apply outcomes for non-completed implementer attempts", () => {
    const { reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD, "failed", {
        error: { code: "subagent_error", message: "boom" },
      }),
    ]);
    const result = graphResult(reconstructed);
    expect(result.nodes[0]?.apply).toMatchObject({
      status: "skipped",
      reason: "node_failed",
      error: null,
    });

    const interrupted = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
    ]);
    expect(
      graphResult(interrupted.reconstructed).nodes[0]?.apply,
    ).toMatchObject({ status: "skipped", reason: "node_interrupted" });
  });

  it("accepts terminal apply_recovered without apply_finished", () => {
    const { scan, reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4, { safetyCheckpointId: "cp_parent" }),
      applyPrepared(5),
      applyRecovered(6, {
        status: "applied",
        reason: "post_fingerprint",
        applySequence: 1,
        worktreePreserved: false,
      }),
      graphFinished(7, "completed", { applied: 1 }, ["completed"]),
    ]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("completed");
    const result = graphResult(reconstructed);
    expect(result.nodes[0]).toMatchObject({
      apply: { status: "applied", error: null, conflictRef: null },
      worktree: { status: "removed" },
    });
  });

  it("treats pending apply_recovered as a retry attempt and tracks monotonic sequences", () => {
    const { scan, reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4),
      applyPrepared(5),
      {
        ...base(6, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      applyRecovered(7, {
        status: "pending",
        reason: "pre_fingerprint",
        applySequence: 1,
        graphAttempt: 2,
      }),
      applyStarted(8, {
        applyAttempt: 2,
        applySequence: 2,
        applyId: APPLY_ID_2,
        graphAttempt: 2,
        patchRef: PATCH_REF_2,
      }),
      applyPrepared(9, {
        applyAttempt: 2,
        applySequence: 2,
        applyId: APPLY_ID_2,
        graphAttempt: 2,
      }),
      applyFinished(10, {
        applyAttempt: 2,
        applySequence: 2,
        applyId: APPLY_ID_2,
        graphAttempt: 2,
        patchRef: PATCH_REF_2,
      }),
      graphFinished(11, "completed", { applied: 1 }, ["completed"], 2),
    ]);

    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("completed");
    expect(reconstructed.applySequence).toBe(2);
    expect(graphResult(reconstructed).nodes[0]).toMatchObject({
      apply: { status: "applied" },
      worktree: { status: "removed" },
    });
  });

  it("marks a pending-retry interrupted attempt as pending with retry evidence", () => {
    const { reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4),
      applyPrepared(5),
      applyRecovered(6, {
        status: "pending",
        reason: "pre_fingerprint",
        applySequence: 1,
      }),
    ]);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
      applySequence: 1,
    });
    expect(graphResult(reconstructed).nodes[0]?.apply).toMatchObject({
      status: "pending",
    });
    expect(reconstructed.nodes?.[0]?.applyEvidence).toMatchObject({
      state: "pending_retry",
      pendingRecoveryReason: "pre_fingerprint",
      applyAttempt: 1,
      applySequence: 1,
    });
  });

  it("allows post-terminal apply_rollback_finished audit records without changing state", () => {
    const { scan, reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4),
      applyPrepared(5),
      applyFinished(6, { applySequence: 1 }),
      graphFinished(7, "completed", { applied: 1 }, ["completed"]),
      {
        ...base(8),
        type: "apply_rollback_finished",
        nodeId: "build",
        applyId: APPLY_ID,
        rollbackId: ROLLBACK_ID,
        status: "rolled_back",
        applySequenceRange: [1, 1],
        startedAt: at(8),
        finishedAt: at(9),
        reason: "rolled back",
      },
    ]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("completed");
    const result = graphResult(reconstructed);
    expect(result.nodes[0]?.apply.status).toBe("applied");
    expect(result.status).toBe("completed");
    expect(reconstructed.nextGraphSeq).toBe(9);
  });

  it("reconstructs legacy Stage 4 sessions without applyMode as not_applicable", () => {
    const legacyPlan = {
      ...planStarted(1, [BUILD], {
        applyMode: undefined,
        baseline: { tree: TREE_A, fingerprint: FP_A },
      }),
    };
    delete (legacyPlan as { applyMode?: unknown }).applyMode;
    const { scan, reconstructed } = reconstruct([
      legacyPlan,
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      graphFinished(4, "completed", { not_applicable: 1 }, ["completed"]),
    ]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("completed");
    expect(reconstructed.applySequence).toBeUndefined();
    const result = graphResult(reconstructed);
    expect(result.nodes[0]?.apply.status).toBe("not_applicable");
    expect(result.counts.apply.not_applicable).toBe(1);
  });

  it("accepts a conflict outcome with a conflict artifact pointer", () => {
    const conflictRef = `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/apply-1/conflict.json`;
    const { scan, reconstructed } = reconstruct([
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4),
      applyPrepared(5),
      applyFinished(6, {
        applySequence: 1,
        status: "conflict",
        reason: "merge_conflict",
        error: { code: "apply_conflict", message: "conflict" },
        conflictRef,
        worktreePreserved: true,
      }),
      graphFinished(7, "partial", { conflict: 1 }, ["completed"]),
    ]);
    expect(scan.warnings).toEqual([]);
    expect(reconstructed.status).toBe("partial");
    expect(graphResult(reconstructed).nodes[0]?.apply).toMatchObject({
      status: "conflict",
      reason: "merge_conflict",
      conflictRef,
      error: { code: "apply_conflict" },
    });
  });

  it("rejects terminal recovery after pending recovery and accepts a retried attempt outcome", () => {
    const pendingRecords = [
      planStarted(1, [BUILD]),
      nodeStarted(2, BUILD),
      nodeFinished(3, BUILD),
      applyStarted(4),
      applyPrepared(5),
      {
        ...base(6, 2),
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      applyRecovered(7, {
        status: "pending",
        reason: "pre_fingerprint",
        applySequence: 1,
        graphAttempt: 2,
      }),
    ];
    const rejected = reconstruct([
      ...pendingRecords,
      applyRecovered(8, {
        status: "applied",
        reason: "post_fingerprint",
        applySequence: 1,
        graphAttempt: 2,
      }),
    ]);
    expect(rejected.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: false,
      reason: "record_corrupt",
    });

    const accepted = reconstruct([
      ...pendingRecords,
      {
        ...base(8, 2),
        type: "apply_recovered",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 2,
        applyId: APPLY_ID_2,
        status: "conflict",
        reason: "apply_interrupted",
        error: {
          code: "apply_conflict",
          message: "interrupted",
          details: { cause: "apply_interrupted" },
        },
        conflictRef: null,
        worktreePreserved: true,
      },
    ]);
    expect(accepted.reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(graphResult(accepted.reconstructed).nodes[0]?.apply).toMatchObject({
      status: "conflict",
      reason: "apply_interrupted",
    });
  });

  it("reconstructs every terminal apply combination deterministically", () => {
    const outcomes = [
      "applied",
      "conflict",
      "failed",
      "empty_patch",
      "approval_denied",
      "graph_cancelled",
    ] as const;
    const nodes = [BUILD, { ...BUILD_TWO, dependsOn: [] as string[] }];
    for (let seed = 0; seed < 12; seed += 1) {
      const first = outcomes[
        seed % outcomes.length
      ] as (typeof outcomes)[number];
      const second = outcomes[
        (seed * 5 + 3) % outcomes.length
      ] as (typeof outcomes)[number];
      const records: GraphRecord[] = [
        planStarted(1, nodes),
        nodeStarted(2, nodes[0] as PlanStartedNode),
        nodeFinished(3, nodes[0] as PlanStartedNode),
      ];
      let seq = 4;
      let applySequence = 0;
      const expected: Array<{ status: string; reason?: string }> = [];
      const applyCounts = {
        not_applicable: 0,
        pending: 0,
        running: 0,
        applied: 0,
        conflict: 0,
        failed: 0,
        skipped: 0,
      };
      const appendOutcome = (
        nodeId: string,
        outcome: (typeof outcomes)[number],
        applyId: string,
      ) => {
        if (outcome === "applied") {
          applySequence += 1;
          records.push(
            applyStarted(seq, {
              nodeId,
              applyId,
              applySequence,
              safetyCheckpointId: `cp_${seed}`,
            }),
          );
          seq += 1;
          records.push(applyPrepared(seq, { nodeId, applyId, applySequence }));
          seq += 1;
          records.push(
            applyFinished(seq, {
              nodeId,
              applyId,
              applySequence,
              status: "applied",
              worktreePreserved: false,
            }),
          );
          seq += 1;
          applyCounts.applied += 1;
          expected.push({ status: "applied" });
          return;
        }
        if (outcome === "conflict") {
          records.push(
            applyFinished(seq, {
              nodeId,
              applyId,
              status: "conflict",
              reason: "baseline_drift",
              error: { code: "baseline_drift", message: "drift" },
            }),
          );
          seq += 1;
          applyCounts.conflict += 1;
          expected.push({ status: "conflict", reason: "baseline_drift" });
          return;
        }
        if (outcome === "failed") {
          records.push(
            applyFinished(seq, {
              nodeId,
              applyId,
              status: "failed",
              reason: "io_error",
              error: { code: "apply_failed", message: "io" },
            }),
          );
          seq += 1;
          applyCounts.failed += 1;
          expected.push({ status: "failed", reason: "io_error" });
          return;
        }
        records.push(
          applyFinished(seq, {
            nodeId,
            applyId,
            status: "skipped",
            reason: outcome,
          }),
        );
        seq += 1;
        applyCounts.skipped += 1;
        expected.push({ status: "skipped", reason: outcome });
      };
      appendOutcome("build", first, APPLY_ID);
      records.push(nodeStarted(seq, nodes[1] as PlanStartedNode));
      seq += 1;
      records.push(nodeFinished(seq, nodes[1] as PlanStartedNode));
      seq += 1;
      appendOutcome("build-two", second, APPLY_ID_2);
      const success = (outcome: string) =>
        outcome === "applied" || outcome === "empty_patch";
      const status =
        success(first) && success(second) ? "completed" : "partial";
      // Rebuild with contiguous sequence numbers via scan repair is not needed:
      // records are appended in order, so re-stamp graphSeq sequentially.
      records.forEach((record, index) => {
        (record as { graphSeq: number }).graphSeq = index + 1;
      });
      const finalSeq = records.length + 1;
      const counts = countGraphStatuses([
        {
          status: "completed",
          applyStatus:
            expected[0]?.status === "applied"
              ? "applied"
              : expected[0]?.status === "conflict"
                ? "conflict"
                : expected[0]?.status === "failed"
                  ? "failed"
                  : "skipped",
        },
        {
          status: "completed",
          applyStatus:
            expected[1]?.status === "applied"
              ? "applied"
              : expected[1]?.status === "conflict"
                ? "conflict"
                : expected[1]?.status === "failed"
                  ? "failed"
                  : "skipped",
        },
      ]);
      records.push({
        ...base(finalSeq),
        type: "graph_finished",
        status,
        counts: { ...counts, apply: applyCounts },
        usage: {
          inputTokens: USAGE.inputTokens * 2,
          outputTokens: USAGE.outputTokens * 2,
          totalTokens: USAGE.totalTokens * 2,
        },
        startedAt: at(1),
        finishedAt: at(finalSeq),
        durationMs: 1_000,
        summary: `Plan ${PLAN_ID}: ${status}.`,
      } as GraphRecord);
      const firstRun = reconstruct(records);
      const secondRun = reconstruct(records);
      expect(firstRun.scan.warnings).toEqual([]);
      expect(firstRun.reconstructed.status).toBe(status);
      expect(firstRun.reconstructed.result).toEqual(
        secondRun.reconstructed.result,
      );
      const result = graphResult(firstRun.reconstructed);
      expect(result.nodes.map((node) => node.apply.status)).toEqual(
        expected.map((entry) => entry.status),
      );
      expect(result.counts.apply).toMatchObject(applyCounts);
      expect(result.nodes.map((node) => node.apply.reason ?? null)).toEqual(
        expected.map((entry) => entry.reason ?? null),
      );
    }
  });

  describe("strict apply validation", () => {
    const baseNodes = [BUILD];

    function expectCorrupt(
      records: unknown[],
      reason: "record_corrupt" | "record_conflict" = "record_corrupt",
    ) {
      const { reconstructed } = reconstruct(records);
      expect(reconstructed).toMatchObject({
        status: "interrupted",
        resumable: false,
        reason,
      });
    }

    it("rejects apply_started before node completion or for a non-implementer", () => {
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        applyStarted(3),
      ]);
      expectCorrupt([
        planStarted(1, [REVIEW]),
        nodeStarted(2, REVIEW),
        nodeFinished(3, REVIEW),
        applyStarted(4, { nodeId: "review" }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4, { nodeId: "other" }),
      ]);
    });

    it("rejects apply_prepared without apply_started and applied without prepared", () => {
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyPrepared(4),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        applyFinished(5, { applySequence: 1 }),
      ]);
    });

    it("rejects duplicate terminals, illegal retries, and apply identity reuse", () => {
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        applyPrepared(5),
        applyFinished(6, { applySequence: 1 }),
        applyFinished(7, {
          applySequence: 1,
          status: "conflict",
          error: { code: "apply_conflict", message: "x" },
          conflictRef: null,
        }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4, { applyAttempt: 2, applySequence: 1 }),
      ]);
      expectCorrupt([
        planStarted(1, [BUILD, { ...BUILD_TWO, dependsOn: [] }]),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        nodeStarted(4, { ...BUILD_TWO, dependsOn: [] }),
        nodeFinished(5, { ...BUILD_TWO, dependsOn: [] }),
        applyStarted(6),
        applyStarted(7, {
          nodeId: "build-two",
          patchRef: `.mini-agent/delegation/${PLAN_ID}/node-build-two/attempt-1/apply-1/change.patch`,
        }),
      ]);
    });

    it("rejects non-monotonic, reused, or pre-start sequences", () => {
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4, { applySequence: 2 }),
      ]);
      expectCorrupt([
        planStarted(1, [BUILD, { ...BUILD_TWO, dependsOn: [] }]),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        nodeStarted(5, { ...BUILD_TWO, dependsOn: [] }),
        nodeFinished(6, { ...BUILD_TWO, dependsOn: [] }),
        applyStarted(7, {
          nodeId: "build-two",
          applyId: APPLY_ID_2,
          applySequence: 1,
          patchRef: `.mini-agent/delegation/${PLAN_ID}/node-build-two/attempt-1/apply-1/change.patch`,
        }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyFinished(4, {
          applyId: APPLY_ID,
          status: "skipped",
          reason: "empty_patch",
          extra: { applySequence: 1 },
        }),
      ]);
    });

    it("rejects malformed terminal apply semantics", () => {
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyFinished(4, {
          applyId: APPLY_ID,
          status: "conflict",
          error: null,
          extra: { reason: "baseline_drift" },
        }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyFinished(4, {
          applyId: APPLY_ID,
          status: "skipped",
          reason: "approval_denied",
          error: null,
        }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyFinished(4, {
          applyId: APPLY_ID,
          status: "skipped",
          reason: "not_a_reason",
        }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        applyPrepared(5),
        applyFinished(6, {
          applySequence: 1,
          status: "applied",
          extra: { postFingerprint: FP_A },
        }),
      ]);
    });

    it("rejects invalid recovery and rollback records", () => {
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyRecovered(4),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        applyPrepared(5),
        applyRecovered(6, { status: "applied", worktreePreserved: false }),
        applyRecovered(7, { status: "applied", worktreePreserved: false }),
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        applyPrepared(5),
        {
          ...base(6),
          type: "apply_rollback_finished",
          nodeId: "build",
          applyId: APPLY_ID,
          rollbackId: ROLLBACK_ID,
          status: "rolled_back",
          applySequenceRange: [1, 1],
          startedAt: at(6),
          finishedAt: at(7),
          reason: "rolled back",
        },
      ]);
      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        applyPrepared(5),
        applyFinished(6, { applySequence: 1 }),
        graphFinished(7, "completed", { applied: 1 }, ["completed"]),
        {
          ...base(8),
          type: "apply_rollback_finished",
          nodeId: "build",
          applyId: APPLY_ID_2,
          rollbackId: ROLLBACK_ID,
          status: "rolled_back",
          applySequenceRange: [1, 1],
          startedAt: at(8),
          finishedAt: at(9),
          reason: "rolled back",
        },
      ]);
    });

    it("fails closed on malformed and missing apply facts", () => {
      const malformed = [
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        applyStarted(4),
        { ...applyFinished(5, { applySequence: 1 }), error: "not-an-error" },
      ];
      const scan = scanDelegationRecords(
        `${malformed.map((record) => JSON.stringify(record)).join("\n")}\n`,
      );
      expect(scan.warnings.length).toBe(1);
      const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
        warnings: scan.warnings,
      });
      expect(reconstructed).toMatchObject({
        status: "interrupted",
        resumable: false,
        reason: "record_corrupt",
      });

      expectCorrupt([
        planStarted(1, baseNodes),
        nodeStarted(2, BUILD),
        nodeFinished(3, BUILD),
        graphFinished(4, "partial", { pending: 1 }, ["completed"]),
      ]);
    });
  });
});
