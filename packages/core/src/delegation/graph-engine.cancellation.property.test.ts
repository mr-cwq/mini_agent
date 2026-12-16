import { describe, expect, it } from "vitest";
import type { SubagentType } from "../subagent.js";
import { runGraph } from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
} from "./node-executor.js";
import type { NodeStatus } from "./protocol.js";
import type { GraphRecord } from "./records.js";
import {
  countingGate,
  READ_ONLY_SUBAGENT_TYPES,
  randomSource,
  settleTasks,
  TEST_PLAN_ID,
  TEST_USAGE,
} from "./test-support.js";

const CASES = 40;
const FIRST_SEED = 0xca11_ce11;

type Outcome = "completed" | "failed" | "budget_tokens" | "budget_time";

interface GeneratedNode {
  id: string;
  type: SubagentType;
  dependsOn: string[];
  outcome: Outcome;
}

function generateNodes(random: () => number): GeneratedNode[] {
  const count = 1 + Math.floor(random() * 7);
  const nodes: GeneratedNode[] = [];
  for (let index = 0; index < count; index += 1) {
    const dependsOn: string[] = [];
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (random() < 0.3) {
        dependsOn.push(`n-${earlier}`);
      }
    }
    const readOnly =
      READ_ONLY_SUBAGENT_TYPES[Math.floor(random() * 3)] ?? "explore";
    const roll = random();
    nodes.push({
      id: `n-${index}`,
      type: random() < 0.25 ? "implementer" : readOnly,
      dependsOn,
      outcome:
        roll < 0.6
          ? "completed"
          : roll < 0.8
            ? "failed"
            : roll < 0.9
              ? "budget_tokens"
              : "budget_time",
    });
  }
  return nodes;
}

function planOf(nodes: readonly GeneratedNode[]): AcceptedPlan {
  return createAcceptedPlan({
    planId: TEST_PLAN_ID,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type,
      prompt: `Work on ${node.id}.`,
      dependsOn: node.dependsOn,
    })),
  });
}

function factsFor(outcome: Outcome): DelegationExecutionFacts {
  switch (outcome) {
    case "completed":
      return {
        envelope: { status: "completed", summary: "done", findings: [] },
        usage: TEST_USAGE,
      };
    case "failed":
      return {
        envelope: { status: "error", error: "terminal failure" },
        usage: TEST_USAGE,
        failure: { code: "subagent_error", message: "terminal failure" },
      };
    case "budget_tokens":
    case "budget_time":
      return {
        envelope: {
          status: "budget_exceeded",
          summary: `partial ${outcome}`,
          findings: [],
        },
        usage: TEST_USAGE,
        budgetExceededBy: outcome === "budget_tokens" ? "tokens" : "time",
      };
  }
}

function outcomeStatus(outcome: Outcome): NodeStatus {
  switch (outcome) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "budget_exceeded";
  }
}

function transitiveDependents(
  nodes: readonly GeneratedNode[],
  roots: readonly string[],
): Set<string> {
  const dependents = new Set<string>();
  const queue = [...roots];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    for (const node of nodes) {
      if (node.dependsOn.includes(current) && !dependents.has(node.id)) {
        dependents.add(node.id);
        queue.push(node.id);
      }
    }
  }

  return dependents;
}

interface CaseRun {
  status: string;
  statuses: NodeStatus[];
  expectedStatuses: NodeStatus[];
  started: string[];
  startedAfterAbort: string[];
  acquired: number;
  held: number;
  /** Still-running non-completed settlements that cancellation relabeled. */
  relabelled: number;
  records: string[];
  usages: number[];
}

/**
 * Children resolve with seeded outcomes when the test settles them. The test
 * settles some nodes, then aborts, then drains the rest: nodes settled before
 * the abort are committed, while work still running is cancelled.
 */
async function executeCase(seed: number): Promise<CaseRun> {
  const random = randomSource(seed);
  const nodes = generateNodes(random);
  const outcomeById = new Map(nodes.map((node) => [node.id, node.outcome]));
  const started: string[] = [];
  const startedAfterAbort: string[] = [];
  const settledBeforeAbort = new Map<string, Outcome>();
  const pending = new Map<string, () => void>();
  let aborted = false;

  const executor: NodeExecutor = {
    execute(input) {
      if (aborted) {
        startedAfterAbort.push(input.nodeId);
      }
      started.push(input.nodeId);
      const outcome = outcomeById.get(input.nodeId);
      if (outcome === undefined) {
        throw new Error(`Unexpected node "${input.nodeId}".`);
      }
      return new Promise<DelegationExecutionFacts>((resolve) => {
        pending.set(input.nodeId, () => {
          pending.delete(input.nodeId);
          resolve(factsFor(outcome));
        });
      });
    },
  };

  const counting = countingGate();
  const records: string[] = [];
  const recordSink = async (record: GraphRecord): Promise<void> => {
    records.push(
      record.type === "node_started" || record.type === "node_finished"
        ? `${record.type}:${record.nodeId}:${
            record.type === "node_finished" ? record.status : ""
          }`
        : record.type,
    );
  };

  const controller = new AbortController();
  const resultPromise = runGraph({
    plan: planOf(nodes),
    executor,
    signal: controller.signal,
    permissionMode: "ask",
    isolationMode: "none",
    gate: counting.gate,
    recordSink,
  });

  await settleTasks();
  const initiallyStarted = [...started];
  const settleCount = Math.floor(random() * (initiallyStarted.length + 1));
  for (let index = 0; index < settleCount; index += 1) {
    const candidates = [...pending.keys()];
    if (candidates.length === 0) {
      break;
    }
    const nodeId =
      candidates[Math.floor(random() * candidates.length)] ?? candidates[0];
    if (nodeId === undefined) {
      break;
    }
    const outcome = outcomeById.get(nodeId);
    if (outcome === undefined) {
      break;
    }
    pending.get(nodeId)?.();
    settledBeforeAbort.set(nodeId, outcome);
    await settleTasks();
  }

  // The abort takes effect between engine turns; nothing may start afterwards.
  aborted = true;
  controller.abort();
  for (const nodeId of [...pending.keys()]) {
    pending.get(nodeId)?.();
  }
  if (pending.size > 0) {
    throw new Error("A pending settlement did not settle.");
  }

  const result = await resultPromise;

  const startedSet = new Set(started);
  const failedBeforeAbort = [...settledBeforeAbort]
    .filter(([, outcome]) => outcome !== "completed")
    .map(([nodeId]) => nodeId);
  const blockedByPreAbortFailure = transitiveDependents(
    nodes,
    failedBeforeAbort,
  );
  const expectedStatuses = nodes.map((node): NodeStatus => {
    const settledOutcome = settledBeforeAbort.get(node.id);
    if (settledOutcome !== undefined) {
      return outcomeStatus(settledOutcome);
    }
    if (startedSet.has(node.id)) {
      return node.outcome === "completed" ? "completed" : "cancelled";
    }
    return blockedByPreAbortFailure.has(node.id) ? "blocked" : "cancelled";
  });

  const relabelled = nodes.filter((node, index) => {
    return (
      startedSet.has(node.id) &&
      !settledBeforeAbort.has(node.id) &&
      node.outcome !== "completed" &&
      expectedStatuses[index] === "cancelled"
    );
  }).length;

  return {
    status: result.status,
    statuses: result.nodes.map((node) => node.status),
    expectedStatuses,
    started,
    startedAfterAbort,
    acquired: counting.acquired.length,
    held: counting.held(),
    relabelled,
    records,
    usages: result.nodes.map((node) => node.usage.totalTokens),
  };
}

describe("cancellation over random graphs", () => {
  // 40 seeds × 2 runs with one settle round per node; bounded for Windows CI.
  it("starts nothing after the abort, preserves completed work, and cancels the rest", async () => {
    let cancelledCases = 0;
    let relabelledNodes = 0;

    for (let index = 0; index < CASES; index += 1) {
      const seed = FIRST_SEED + index;
      const label = `seed=${seed} (case ${index})`;
      const first = await executeCase(seed);
      const startedSet = new Set(first.started);
      if (first.status === "cancelled") {
        cancelledCases += 1;
      }
      relabelledNodes += first.relabelled;

      // (a) No child entered execution after the abort took effect.
      expect(first.startedAfterAbort, `${label}: post-abort starts`).toEqual(
        [],
      );

      // (b) Committed work keeps its outcome, still-running work is relabeled
      // cancelled unless it completed, and unstarted work is cancelled or
      // blocked by a failure committed before the abort.
      expect(first.statuses, `${label}: node statuses`).toEqual(
        first.expectedStatuses,
      );

      const completed = first.statuses.filter(
        (status) => status === "completed",
      ).length;
      const expectedGraphStatus = first.statuses.includes("cancelled")
        ? "cancelled"
        : completed === first.statuses.length
          ? "completed"
          : completed === 0
            ? "failed"
            : "partial";
      expect(first.status, `${label}: graph status`).toBe(expectedGraphStatus);

      for (const [position] of first.statuses.entries()) {
        const nodeId = `n-${position}`;
        expect(first.usages[position], `${label}: usage of ${nodeId}`).toBe(
          startedSet.has(nodeId) ? TEST_USAGE.totalTokens : 0,
        );
      }

      // (c) Every capacity lease is acquired once per started node and
      // released exactly once; the gate is empty when the graph returns.
      expect(first.acquired, `${label}: leases acquired`).toBe(startedSet.size);
      expect(first.held, `${label}: leases still held`).toBe(0);

      // (d) Identical seeds reproduce statuses, start order, and records.
      const second = await executeCase(seed);
      expect(second.statuses, `${label}: deterministic statuses`).toEqual(
        first.statuses,
      );
      expect(second.started, `${label}: deterministic start order`).toEqual(
        first.started,
      );
      expect(second.records, `${label}: deterministic records`).toEqual(
        first.records,
      );
    }

    // The set is only meaningful if the abort cancelled work and relabeled at
    // least one non-completed in-flight settlement.
    expect(cancelledCases).toBeGreaterThan(0);
    expect(relabelledNodes).toBeGreaterThan(0);
  }, 30_000);
});
