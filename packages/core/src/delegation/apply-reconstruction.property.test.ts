import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import type { GraphResult } from "./graph-result.js";
import { type ApplyStatus, countGraphStatuses } from "./protocol.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord, PlanStartedNode } from "./records.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
const TREE_A = "b".repeat(40);
const TREE_B = "c".repeat(40);
const FP_A = `bl1-${"a".repeat(64)}`;
const FP_B = `bl1-${"d".repeat(64)}`;
const PATCH_HASH = `sha256-${"e".repeat(64)}`;
const CASES = 32;
const FIRST_SEED = 0x5eed_0114;

type TerminalOutcome =
  | "applied"
  | "conflict"
  | "failed"
  | "empty_patch"
  | "approval_denied"
  | "graph_cancelled";

const TERMINAL_OUTCOMES: readonly TerminalOutcome[] = [
  "applied",
  "conflict",
  "failed",
  "empty_patch",
  "approval_denied",
  "graph_cancelled",
];

function randomSource(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 17, 0, 0, seconds)).toISOString();
}

function applyId(index: number): string {
  return `apply_${String(index).padStart(26, "0")}`;
}

interface BuiltRecords {
  readonly records: GraphRecord[];
  readonly expected: Array<{ status: ApplyStatus; reason?: string }>;
  readonly applyCounts: Record<ApplyStatus, number>;
}

function buildCase(
  seed: number,
  interrupted?: { index: number; prepared: boolean },
): BuiltRecords {
  const random = randomSource(seed);
  const nodeCount = interrupted ? 2 : 1 + Math.floor(random() * 3);
  const nodes: PlanStartedNode[] = Array.from(
    { length: nodeCount },
    (_, index) => ({
      id: `node-${index}`,
      type: "implementer",
      dependsOn: [],
      prompt: `Work on node ${index}.`,
    }),
  );
  let seq = 0;
  let applySequence = 0;
  let applyIndex = 0;
  const records: GraphRecord[] = [];
  const envelope = (graphAttempt = 1) => ({
    recordVersion: 1 as const,
    planId: PLAN_ID,
    graphAttempt,
    graphSeq: ++seq,
    at: at(seq),
  });
  records.push({
    ...envelope(),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "auto",
    isolationMode: "worktree",
    applyMode: "pending",
    baseline: { tree: TREE_A, fingerprint: FP_A },
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes,
  });
  const expected: Array<{ status: ApplyStatus; reason?: string }> = [];
  const applyCounts: Record<ApplyStatus, number> = {
    not_applicable: 0,
    pending: 0,
    running: 0,
    applied: 0,
    conflict: 0,
    failed: 0,
    skipped: 0,
  };
  for (const [index, node] of nodes.entries()) {
    records.push({
      ...envelope(),
      type: "node_started",
      nodeId: node.id,
      attempt: 1,
      subagentType: "implementer",
      kind: "implementer",
      resumed: false,
      startedAt: at(seq),
      worktree: {
        path: `.mini-agent/worktrees/${PLAN_ID}/node-${node.id}/attempt-1`,
        nodeBaselineTree: TREE_A,
        baselineFingerprint: FP_A,
      },
    });
    records.push({
      ...envelope(),
      type: "node_finished",
      nodeId: node.id,
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(seq - 1),
      finishedAt: at(seq),
      durationMs: 1_000,
      envelope: { status: "completed", summary: `${node.id} done` },
      applyStatus: "pending",
      worktreePreserved: true,
    });
    const id = applyId(applyIndex);
    applyIndex += 1;
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-${node.id}/attempt-1/apply-1/change.patch`;
    if (interrupted !== undefined && index === interrupted.index) {
      applySequence += 1;
      records.push({
        ...envelope(),
        type: "apply_started",
        nodeId: node.id,
        attempt: 1,
        applyAttempt: 1,
        applyId: id,
        applySequence,
        patchRef,
        preFingerprint: FP_A,
        approval: { required: false },
        safetyCheckpointId: "cp_parent",
      });
      if (interrupted.prepared) {
        records.push({
          ...envelope(),
          type: "apply_prepared",
          nodeId: node.id,
          attempt: 1,
          applyAttempt: 1,
          applyId: id,
          applySequence,
          preTree: TREE_A,
          preFingerprint: FP_A,
          mergedTree: TREE_B,
          postFingerprint: FP_B,
          patchHash: PATCH_HASH,
          filesChanged: 1,
        });
      }
      expected.push({ status: "pending" });
      applyCounts.pending += 1;
      continue;
    }
    const outcome =
      interrupted === undefined
        ? (TERMINAL_OUTCOMES[Math.floor(random() * TERMINAL_OUTCOMES.length)] ??
          "applied")
        : "applied";
    if (outcome === "applied") {
      applySequence += 1;
      records.push({
        ...envelope(),
        type: "apply_started",
        nodeId: node.id,
        attempt: 1,
        applyAttempt: 1,
        applyId: id,
        applySequence,
        patchRef,
        preFingerprint: FP_A,
        approval: { required: false },
        safetyCheckpointId: "cp_parent",
      });
      records.push({
        ...envelope(),
        type: "apply_prepared",
        nodeId: node.id,
        attempt: 1,
        applyAttempt: 1,
        applyId: id,
        applySequence,
        preTree: TREE_A,
        preFingerprint: FP_A,
        mergedTree: TREE_B,
        postFingerprint: FP_B,
        patchHash: PATCH_HASH,
        filesChanged: 1,
      });
      records.push({
        ...envelope(),
        type: "apply_finished",
        nodeId: node.id,
        attempt: 1,
        applyAttempt: 1,
        applyId: id,
        status: "applied",
        applySequence,
        preTree: TREE_A,
        postTree: TREE_B,
        preFingerprint: FP_A,
        postFingerprint: FP_B,
        filesChanged: 1,
        patchRef,
        startedAt: at(seq),
        finishedAt: at(seq),
        durationMs: 100,
        error: null,
        conflictRef: null,
        approval: { required: false },
        checkpointId: "cp_parent",
        worktreePreserved: false,
      });
      expected.push({ status: "applied" });
      applyCounts.applied += 1;
      continue;
    }
    if (outcome === "conflict") {
      const conflictRef = `.mini-agent/delegation/${PLAN_ID}/node-${node.id}/attempt-1/apply-1/conflict.json`;
      records.push({
        ...envelope(),
        type: "apply_finished",
        nodeId: node.id,
        attempt: 1,
        applyAttempt: 1,
        applyId: id,
        status: "conflict",
        reason: "baseline_drift",
        error: { code: "baseline_drift", message: "drift" },
        conflictRef,
        approval: { required: false },
        worktreePreserved: true,
      });
      expected.push({ status: "conflict", reason: "baseline_drift" });
      applyCounts.conflict += 1;
      continue;
    }
    if (outcome === "failed") {
      records.push({
        ...envelope(),
        type: "apply_finished",
        nodeId: node.id,
        attempt: 1,
        applyAttempt: 1,
        applyId: id,
        status: "failed",
        reason: "io_error",
        error: { code: "apply_failed", message: "io" },
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: true,
      });
      expected.push({ status: "failed", reason: "io_error" });
      applyCounts.failed += 1;
      continue;
    }
    const skipReason = outcome;
    records.push({
      ...envelope(),
      type: "apply_finished",
      nodeId: node.id,
      attempt: 1,
      applyAttempt: 1,
      applyId: id,
      status: "skipped",
      reason: skipReason,
      error:
        skipReason === "approval_denied"
          ? { code: "apply_approval_denied", message: "denied" }
          : null,
      conflictRef: null,
      approval: { required: false },
      worktreePreserved: skipReason !== "empty_patch",
    });
    expected.push({ status: "skipped", reason: skipReason });
    applyCounts.skipped += 1;
  }
  if (interrupted === undefined) {
    const success = (status: ApplyStatus, reason?: string) =>
      status === "applied" ||
      (status === "skipped" && reason === "empty_patch");
    const status = expected.every((entry) =>
      success(entry.status, entry.reason),
    )
      ? "completed"
      : "partial";
    const counts = countGraphStatuses(
      expected.map((entry) => ({
        status: "completed" as const,
        applyStatus: entry.status,
      })),
    );
    records.push({
      ...envelope(),
      type: "graph_finished",
      status,
      counts: { ...counts, apply: applyCounts },
      usage: {
        inputTokens: USAGE.inputTokens * nodeCount,
        outputTokens: USAGE.outputTokens * nodeCount,
        totalTokens: USAGE.totalTokens * nodeCount,
      },
      startedAt: at(1),
      finishedAt: at(seq),
      durationMs: 1_000,
      summary: `Plan ${PLAN_ID}: ${status}.`,
    } as GraphRecord);
  }
  return { records, expected, applyCounts };
}

function reconstruct(records: readonly GraphRecord[]) {
  const content = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const scan = scanDelegationRecords(content);
  const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
    warnings: scan.warnings,
  });
  return { scan, reconstructed };
}

describe("apply reconstruction properties", () => {
  it("reconstructs random terminal lifecycles deterministically", () => {
    for (let index = 0; index < CASES; index += 1) {
      const fixture = buildCase(FIRST_SEED + index);
      const first = reconstruct(fixture.records);
      const second = reconstruct(fixture.records);
      expect(first.scan.warnings).toEqual([]);
      expect(second.scan.warnings).toEqual([]);
      expect(first.reconstructed.result).toEqual(second.reconstructed.result);
      expect(first.reconstructed.resumable).toBe(false);
      const result = first.reconstructed.result;
      if (!("protocolVersion" in result)) {
        throw new Error("expected a Graph result");
      }
      const graph = result as GraphResult;
      expect(graph.counts.apply).toEqual(fixture.applyCounts);
      expect(graph.counts.total).toBe(fixture.expected.length);
      expect(
        graph.nodes.map((node) => ({
          status: node.apply.status,
          ...(node.apply.reason !== undefined
            ? { reason: node.apply.reason }
            : {}),
        })),
      ).toEqual(fixture.expected);
      expect(graph.nodes.every((node) => node.status === "completed")).toBe(
        true,
      );
      const succeeded = fixture.expected.every(
        (entry) =>
          entry.status === "applied" ||
          (entry.status === "skipped" && entry.reason === "empty_patch"),
      );
      expect(graph.status).toBe(succeeded ? "completed" : "partial");
    }
  });

  it("projects random unresolved starts as pending with recovery evidence", () => {
    for (let index = 0; index < CASES; index += 1) {
      const prepared = index % 2 === 0;
      const fixture = buildCase(FIRST_SEED + 0x100 + index, {
        index: 0,
        prepared,
      });
      const first = reconstruct(fixture.records);
      const second = reconstruct(fixture.records);
      expect(first.scan.warnings).toEqual([]);
      expect(first.reconstructed.status).toBe("interrupted");
      expect(first.reconstructed.resumable).toBe(true);
      expect(first.reconstructed.result).toEqual(second.reconstructed.result);
      const result = first.reconstructed.result;
      if (!("protocolVersion" in result)) {
        throw new Error("expected a Graph result");
      }
      const graph = result as GraphResult;
      expect(graph.counts.apply).toEqual(fixture.applyCounts);
      expect(graph.nodes[0]?.apply).toMatchObject({
        status: "pending",
        error: null,
        conflictRef: null,
      });
      expect(first.reconstructed.nodes?.[0]?.applyEvidence).toMatchObject({
        state: prepared ? "prepared" : "running",
        applyAttempt: 1,
        applySequence: 1,
        status: "pending",
      });
      expect(first.reconstructed.nodes?.[0]?.worktree?.status).toBe(
        "preserved",
      );
    }
  });
});
