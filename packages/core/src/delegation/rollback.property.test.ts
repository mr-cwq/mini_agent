import { describe, expect, it } from "vitest";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord, PlanStartedNode } from "./records.js";
import { RollbackError, rollbackTargets } from "./rollback.js";
import { randomSource, TEST_PLAN_ID, TEST_USAGE } from "./test-support.js";

const PLAN_ID = TEST_PLAN_ID;
const USAGE = TEST_USAGE;
const PATCH_HASH = `sha256-${"a".repeat(64)}`;
const CASES = 32;
const FIRST_SEED = 0x5eed_0115;

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 18, 0, 0, seconds)).toISOString();
}

function applyId(index: number): string {
  return `apply_${String(index + 1).padStart(26, "0")}`;
}

function rollbackId(index: number): string {
  return `rollback_${String(index + 1).padStart(26, "0")}`;
}

function treeId(index: number): string {
  return (index + 1).toString(16).padStart(40, "0");
}

function fingerprint(index: number): string {
  return `bl1-${(index + 1).toString(16).padStart(64, "0")}`;
}

interface AuditEntry {
  readonly nodeId: string;
  readonly applyId: string;
  readonly status: "rolled_back" | "conflict";
}

interface BuiltCase {
  readonly records: GraphRecord[];
  readonly audit: AuditEntry[];
  readonly latestStatus: Map<string, "rolled_back" | "conflict">;
  readonly nodeIds: string[];
}

function buildCase(seed: number): BuiltCase {
  const random = randomSource(seed);
  const nodeCount = 1 + Math.floor(random() * 5);
  const nodeIds = Array.from(
    { length: nodeCount },
    (_, index) => `node-${index}`,
  );
  const nodes: PlanStartedNode[] = nodeIds.map((id) => ({
    id,
    type: "implementer",
    dependsOn: [],
    prompt: `Work on ${id}.`,
  }));
  let seq = 0;
  const records: GraphRecord[] = [];
  const envelope = () => ({
    recordVersion: 1 as const,
    planId: PLAN_ID,
    graphAttempt: 1,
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
    baseline: { tree: treeId(0), fingerprint: fingerprint(0) },
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes,
  });
  for (const [index, nodeId] of nodeIds.entries()) {
    const id = applyId(index);
    const sequence = index + 1;
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-${nodeId}/attempt-1/apply-1/change.patch`;
    const startedAt = at(seq);
    records.push({
      ...envelope(),
      type: "node_started",
      nodeId,
      attempt: 1,
      subagentType: "implementer",
      kind: "implementer",
      resumed: false,
      startedAt,
      worktree: {
        path: `.mini-agent/worktrees/${PLAN_ID}/node-${nodeId}/attempt-1`,
        nodeBaselineTree: treeId(index),
        baselineFingerprint: fingerprint(index),
      },
    });
    records.push({
      ...envelope(),
      type: "node_finished",
      nodeId,
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(seq - 1),
      finishedAt: at(seq),
      durationMs: 1_000,
      applyStatus: "pending",
      worktreePreserved: true,
    });
    records.push({
      ...envelope(),
      type: "apply_started",
      nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: id,
      applySequence: sequence,
      patchRef,
      preFingerprint: fingerprint(index),
      approval: { required: false },
    });
    records.push({
      ...envelope(),
      type: "apply_prepared",
      nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: id,
      applySequence: sequence,
      preTree: treeId(index),
      preFingerprint: fingerprint(index),
      mergedTree: treeId(index + 1),
      postFingerprint: fingerprint(index + 1),
      patchHash: PATCH_HASH,
      filesChanged: 1,
    });
    records.push({
      ...envelope(),
      type: "apply_finished",
      nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: id,
      status: "applied",
      applySequence: sequence,
      preTree: treeId(index),
      postTree: treeId(index + 1),
      preFingerprint: fingerprint(index),
      postFingerprint: fingerprint(index + 1),
      filesChanged: 1,
      patchRef,
      startedAt: at(seq),
      finishedAt: at(seq),
      durationMs: 100,
      error: null,
      conflictRef: null,
      approval: { required: false },
      worktreePreserved: true,
    });
  }
  records.push({
    ...envelope(),
    type: "graph_finished",
    status: "completed",
    counts: {
      total: nodeCount,
      nodes: {
        pending: 0,
        ready: 0,
        running: 0,
        completed: nodeCount,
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
        applied: nodeCount,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    },
    usage: {
      inputTokens: USAGE.inputTokens * nodeCount,
      outputTokens: USAGE.outputTokens * nodeCount,
      totalTokens: USAGE.totalTokens * nodeCount,
    },
    startedAt: at(1),
    finishedAt: at(seq),
    durationMs: 1_000,
    summary: `Plan ${PLAN_ID}: completed`,
  });

  const audit: AuditEntry[] = [];
  const latestStatus = new Map<string, "rolled_back" | "conflict">();
  let rollbackIndex = 0;
  for (const [index, nodeId] of nodeIds.entries()) {
    const auditCount = Math.floor(random() * 3);
    for (let round = 0; round < auditCount; round += 1) {
      const status: "rolled_back" | "conflict" =
        random() < 0.6 ? "rolled_back" : "conflict";
      const id = applyId(index);
      const started = at(seq);
      const finished = at(seq);
      records.push({
        ...envelope(),
        type: "apply_rollback_finished",
        nodeId,
        applyId: id,
        rollbackId: rollbackId(rollbackIndex),
        status,
        applySequenceRange: [1, nodeCount],
        startedAt: started,
        finishedAt: finished,
        reason: status === "rolled_back" ? "rolled_back" : "rollback_conflict",
        ...(status === "conflict"
          ? {
              conflictRef: `.mini-agent/delegation/${PLAN_ID}/rollback/${rollbackId(rollbackIndex)}/conflict.json`,
            }
          : {}),
        preTree: treeId(index),
        postTree: treeId(index + 1),
        preFingerprint: fingerprint(index),
        postFingerprint: fingerprint(index + 1),
      });
      rollbackIndex += 1;
      audit.push({ nodeId, applyId: id, status });
      latestStatus.set(id, status);
    }
  }
  return { records, audit, latestStatus, nodeIds };
}

function reconstruct(records: readonly GraphRecord[]) {
  const jsonl = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const scan = scanDelegationRecords(jsonl);
  return {
    scan,
    reconstructed: reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    }),
  };
}

describe("rollback target and audit properties", () => {
  it("selects deterministic ordered suffixes from random applied and audited graphs", () => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + CASES; seed += 1) {
      const fixture = buildCase(seed);
      const first = reconstruct(fixture.records);
      const second = reconstruct(fixture.records);
      expect(first.scan.warnings).toEqual([]);
      expect(second.scan.warnings).toEqual([]);
      expect(first.reconstructed.status).toBe("completed");
      expect(first.reconstructed.resumable).toBe(false);
      expect(first.reconstructed.rollbacks ?? []).toEqual(
        second.reconstructed.rollbacks ?? [],
      );

      // Post-terminal rollback audit never changes graph or apply state.
      expect(first.reconstructed.rollbacks ?? []).toHaveLength(
        fixture.audit.length,
      );
      expect(
        (first.reconstructed.rollbacks ?? []).map((rollback) => ({
          nodeId: rollback.nodeId,
          applyId: rollback.applyId,
          status: rollback.status,
        })),
      ).toEqual(fixture.audit);
      for (const node of first.reconstructed.nodes ?? []) {
        expect(node.status).toBe("completed");
        expect(node.apply?.status).toBe("applied");
      }
      const graph = first.reconstructed.result;
      if (!("counts" in graph)) {
        throw new Error("Expected a reconstructed Graph result.");
      }
      expect(graph.counts.apply.applied).toBe(fixture.nodeIds.length);
      expect(graph.counts.nodes.completed).toBe(fixture.nodeIds.length);

      // Default rollback targets are active applied nodes in ascending order;
      // a latest conflict audit keeps a node active, while rolled_back removes it.
      const expectedActive = fixture.nodeIds
        .map((nodeId, index) => ({
          nodeId,
          applyId: applyId(index),
          applySequence: index + 1,
        }))
        .filter(
          (target) =>
            fixture.latestStatus.get(target.applyId) !== "rolled_back",
        );
      const targets = rollbackTargets(first.reconstructed);
      expect(
        targets.map((target) => ({
          nodeId: target.nodeId,
          applyId: target.applyId,
          applySequence: target.applySequence,
        })),
      ).toEqual(expectedActive);
      expect(targets.map((target) => target.applySequence)).toEqual(
        [...targets.map((target) => target.applySequence)].sort(
          (left, right) => left - right,
        ),
      );

      // --from yields the active suffix from that node; a rolled-back or
      // non-active node has nothing to roll back.
      for (const [index, nodeId] of fixture.nodeIds.entries()) {
        const active = expectedActive.some(
          (target) => target.nodeId === nodeId,
        );
        if (active) {
          const suffix = rollbackTargets(first.reconstructed, nodeId);
          expect(suffix.map((target) => target.nodeId)).toEqual(
            expectedActive
              .filter((target) => target.applySequence >= index + 1)
              .map((target) => target.nodeId),
          );
        } else {
          expect(() => rollbackTargets(first.reconstructed, nodeId)).toThrow(
            RollbackError,
          );
        }
      }
    }
  });

  it("uses the latest audit fact when overrides conflict or roll back every node", () => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + 8; seed += 1) {
      const fixture = buildCase(seed);
      const { reconstructed } = reconstruct(fixture.records);
      const audit = (
        status: "rolled_back" | "conflict",
      ): Array<{
        nodeId: string;
        applyId: string;
        rollbackId: string;
        status: "rolled_back" | "conflict";
        applySequenceRange: [number, number];
        startedAt: string;
        finishedAt: string;
        reason: string;
      }> =>
        fixture.nodeIds.map((nodeId, index) => ({
          nodeId,
          applyId: applyId(index),
          rollbackId: rollbackId(index),
          status,
          applySequenceRange: [1, fixture.nodeIds.length],
          startedAt: at(1),
          finishedAt: at(1),
          reason:
            status === "rolled_back" ? "rolled_back" : "rollback_conflict",
        }));

      expect(
        rollbackTargets(reconstructed, undefined, audit("conflict")).map(
          (target) => target.nodeId,
        ),
      ).toEqual(fixture.nodeIds);
      expect(
        rollbackTargets(reconstructed, undefined, audit("rolled_back")),
      ).toEqual([]);
      expect(rollbackTargets(reconstructed, undefined, [])).toHaveLength(
        fixture.nodeIds.length,
      );
    }
  });
});
