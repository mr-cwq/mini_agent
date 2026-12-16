import { describe, expect, it } from "vitest";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import { runGraph } from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
} from "./node-executor.js";
import type { NodeStatus } from "./protocol.js";
import type { GraphRecord } from "./records.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const CASES = 80;
const FIRST_SEED = 0x5eed_0000;
const READ_ONLY_TYPES: readonly SubagentType[] = [
  "explore",
  "reviewer",
  "planner",
];

type Outcome =
  "completed" | "failed" | "missing_result" | "budget_tokens" | "budget_time";

interface GeneratedNode {
  id: string;
  type: SubagentType;
  dependsOn: string[];
  /** Microtask yields before the node returns; shuffles completion order. */
  delay: number;
}

interface GeneratedCase {
  seed: number;
  nodes: GeneratedNode[];
  outcomes: Map<string, Outcome>;
}

/** Mulberry32: small, deterministic, and adequate for property generation. */
function randomSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/**
 * Edges point from an earlier plan position to a later one, so plan order is
 * also a topological order. Outcome and type selection are independent per
 * node, which produces failed roots, failed leaves, implementers anywhere, and
 * mixed read-only/implementer branches.
 */
function generateCase(seed: number): GeneratedCase {
  const random = randomSource(seed);
  const count = 1 + Math.floor(random() * 8);
  const nodes: GeneratedNode[] = [];

  for (let index = 0; index < count; index += 1) {
    const dependsOn: string[] = [];
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (random() < 0.3) {
        dependsOn.push(`n-${earlier}`);
      }
    }
    const readOnly = READ_ONLY_TYPES[Math.floor(random() * 3)] ?? "explore";
    nodes.push({
      id: `n-${index}`,
      type: random() < 0.25 ? "implementer" : readOnly,
      dependsOn,
      delay: Math.floor(random() * 20),
    });
  }

  const outcomes = new Map<string, Outcome>();
  for (const node of nodes) {
    const roll = random();
    outcomes.set(
      node.id,
      roll < 0.6
        ? "completed"
        : roll < 0.72
          ? "failed"
          : roll < 0.82
            ? "missing_result"
            : roll < 0.91
              ? "budget_tokens"
              : "budget_time",
    );
  }

  return { seed, nodes, outcomes };
}

function outcomeStatus(outcome: Outcome): NodeStatus {
  switch (outcome) {
    case "completed":
      return "completed";
    case "budget_tokens":
    case "budget_time":
      return "budget_exceeded";
    default:
      return "failed";
  }
}

function isBlocking(status: NodeStatus): boolean {
  return (
    status === "failed" || status === "blocked" || status === "budget_exceeded"
  );
}

function isImplementer(type: SubagentType): boolean {
  return type === "implementer";
}

/** Derives the only legal terminal statuses from the definition of blocked. */
function expectedStatuses(generated: GeneratedCase): Map<string, NodeStatus> {
  const statuses = new Map<string, NodeStatus>();

  for (const node of generated.nodes) {
    const blocked = node.dependsOn.some((dependencyId) => {
      const status = statuses.get(dependencyId);
      return status !== undefined && isBlocking(status);
    });
    const outcome = generated.outcomes.get(node.id);
    if (outcome === undefined) {
      throw new Error(`No outcome scripted for node "${node.id}".`);
    }
    statuses.set(node.id, blocked ? "blocked" : outcomeStatus(outcome));
  }

  return statuses;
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

function budgetFacts(dimension: "tokens" | "time"): DelegationExecutionFacts {
  return {
    envelope: { status: "budget_exceeded", summary: "partial", findings: [] },
    usage: USAGE,
    budgetExceededBy: dimension,
  };
}

function factsFor(outcome: Outcome): DelegationExecutionFacts {
  switch (outcome) {
    case "completed":
      return {
        envelope: { status: "completed", summary: "done", findings: [] },
        usage: USAGE,
      };
    case "failed":
      return {
        envelope: { status: "error", error: "terminal failure" },
        usage: USAGE,
        failure: { code: "subagent_error", message: "terminal failure" },
      };
    case "missing_result":
      return {
        envelope: { status: "error", error: "missing result" },
        usage: USAGE,
        failure: { code: "missing_subagent_result", message: "missing result" },
      };
    case "budget_tokens":
      return budgetFacts("tokens");
    case "budget_time":
      return budgetFacts("time");
  }
}

class StepClock {
  private millis = Date.parse("2026-12-16T00:00:00.000Z");
  private mono = 0;

  nowIso(): string {
    const iso = new Date(this.millis).toISOString();
    this.millis += 1_000;
    return iso;
  }

  monotonicMs(): number {
    const value = this.mono;
    this.mono += 10;
    return value;
  }
}

interface CaseRun {
  status: string;
  calls: string[];
  statuses: string[];
  statusById: Map<string, string>;
  violations: string[];
  recordLog: string[];
  peakReadOnly: number;
  peakExclusive: number;
  overlaps: number;
  entries: {
    id: string;
    status: string;
    blockedBy?: string[];
    error: {
      code: string;
      details?: Record<string, unknown>;
    } | null;
  }[];
  counts: {
    total: number;
    nodes: Record<string, number>;
  };
}

async function executeCase(generated: GeneratedCase): Promise<CaseRun> {
  const plan: AcceptedPlan = createAcceptedPlan({
    planId: PLAN_ID,
    nodes: generated.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      prompt: `Work on ${node.id}.`,
      dependsOn: node.dependsOn,
    })),
  });
  const nodesById = new Map(
    generated.nodes.map((node) => [node.id, node] as const),
  );
  const indexById = new Map(
    generated.nodes.map((node, index) => [node.id, index] as const),
  );
  const completedSoFar = new Set<string>();
  const applied = new Map<string, string>();
  const started = new Set<string>();
  const calls: string[] = [];
  const violations: string[] = [];
  const recordLog: string[] = [];
  let activeReadOnly = 0;
  let activeExclusive = 0;
  let peakReadOnly = 0;
  let peakExclusive = 0;
  let overlaps = 0;

  const recordSink = async (record: GraphRecord): Promise<void> => {
    recordLog.push(
      record.type === "node_started" || record.type === "node_finished"
        ? `${record.type}:${record.nodeId}:${
            record.type === "node_finished" ? record.status : ""
          }`
        : record.type,
    );
    if (record.type === "node_finished") {
      applied.set(record.nodeId, record.status);
    }
  };

  const fairnessViolations = (input: NodeExecutionInput): void => {
    if (started.has(input.nodeId)) {
      return;
    }
    const index = indexById.get(input.nodeId) ?? 0;
    const exclusive = isImplementer(input.type);

    for (const earlier of generated.nodes.slice(0, index)) {
      if (started.has(earlier.id)) {
        continue;
      }
      // A node with an unsuccessful dependency is blocked, not waiting.
      const ready = earlier.dependsOn.every(
        (dependencyId) => applied.get(dependencyId) === "completed",
      );
      if (!ready) {
        continue;
      }
      const sameClass = isImplementer(earlier.type) === exclusive;
      if (sameClass || exclusive) {
        // No later node starts while an earlier ready node of its class is
        // unstarted; an implementer additionally never overtakes any class.
        violations.push(
          `"${input.nodeId}" started while earlier ready "${earlier.id}" had not (S7)`,
        );
      }
      if (!exclusive && isImplementer(earlier.type)) {
        violations.push(
          `"${input.nodeId}" started while implementer "${earlier.id}" was ready (S8)`,
        );
      }
    }
  };

  const executor: NodeExecutor = {
    async execute(input) {
      const node = nodesById.get(input.nodeId);
      const outcome = generated.outcomes.get(input.nodeId);
      if (!node || outcome === undefined) {
        throw new Error(`Unexpected node "${input.nodeId}".`);
      }

      fairnessViolations(input);
      calls.push(input.nodeId);
      started.add(input.nodeId);

      const exclusive = isImplementer(input.type);
      if (exclusive) {
        if (activeReadOnly + activeExclusive > 0) {
          violations.push(
            `implementer "${input.nodeId}" ran alongside other work (S3)`,
          );
        }
        activeExclusive += 1;
        peakExclusive = Math.max(peakExclusive, activeExclusive);
      } else {
        if (activeExclusive > 0) {
          violations.push(
            `"${input.nodeId}" ran alongside an implementer (S3)`,
          );
        }
        activeReadOnly += 1;
        peakReadOnly = Math.max(peakReadOnly, activeReadOnly);
        if (activeReadOnly > 1) {
          overlaps += 1;
        }
        if (activeReadOnly > 3) {
          violations.push(`${activeReadOnly} read-only nodes ran at once (S2)`);
        }
      }

      for (const dependencyId of node.dependsOn) {
        // Collect rather than throw: an engine that violates gating would
        // otherwise swallow this assertion as an internal_error outcome.
        if (!completedSoFar.has(dependencyId)) {
          violations.push(
            `"${input.nodeId}" started before "${dependencyId}" completed`,
          );
        }
      }

      try {
        // Yield so concurrent admissions interleave deterministically.
        for (let step = 0; step < node.delay; step += 1) {
          await Promise.resolve();
        }
        return factsFor(outcome);
      } finally {
        if (exclusive) {
          activeExclusive -= 1;
        } else {
          activeReadOnly -= 1;
        }
        if (outcome === "completed") {
          completedSoFar.add(input.nodeId);
        }
      }
    },
  };

  const result = await runGraph({
    plan,
    executor,
    signal: new AbortController().signal,
    permissionMode: "ask",
    isolationMode: "none",
    clock: new StepClock(),
    gate: { acquire: async (kind) => ({ kind, release: () => undefined }) },
    recordSink,
  });

  return {
    status: result.status,
    calls,
    statuses: result.nodes.map((node) => node.status),
    statusById: new Map(result.nodes.map((node) => [node.id, node.status])),
    violations,
    recordLog,
    peakReadOnly,
    peakExclusive,
    overlaps,
    entries: result.nodes.map((node) => ({
      id: node.id,
      status: node.status,
      ...(node.blockedBy !== undefined ? { blockedBy: node.blockedBy } : {}),
      error: node.error
        ? {
            code: node.error.code,
            ...(node.error.details !== undefined
              ? { details: node.error.details }
              : {}),
          }
        : null,
    })),
    counts: result.counts,
  };
}

describe("runGraph over random DAGs", () => {
  // 80 seeds × 2 runs; Windows CI is slower than the 5 s default allows.
  it("keeps readiness, capacity, fairness, finalization, and determinism", async () => {
    let observedOverlaps = 0;

    for (let index = 0; index < CASES; index += 1) {
      const seed = FIRST_SEED + index;
      const generated = generateCase(seed);
      const label = `seed=${seed} (case ${index})`;
      const expected = expectedStatuses(generated);

      const first = await executeCase(generated);
      observedOverlaps += first.overlaps;
      const expectedRuns = new Set(
        generated.nodes
          .filter((node) => expected.get(node.id) !== "blocked")
          .map((node) => node.id),
      );

      // (a) Concurrency invariants: at most three read-only nodes, an
      // implementer alone, and no admission that overtakes or starves ready
      // work of the same class.
      expect(first.violations, `${label}: scheduler invariants`).toEqual([]);
      expect(
        first.peakReadOnly,
        `${label}: read-only peak`,
      ).toBeLessThanOrEqual(3);
      expect(
        first.peakExclusive,
        `${label}: implementer peak`,
      ).toBeLessThanOrEqual(1);

      // (b) No node started before every dependency completed successfully;
      // the call set also shows blocked nodes never started.
      expect(new Set(first.calls), `${label}: executed nodes`).toEqual(
        expectedRuns,
      );
      expect(first.statusById, `${label}: node statuses`).toEqual(expected);

      // (c) Blocked nodes are exactly the transitive downstream set of the
      // nodes that ended failed or budget-exceeded.
      const sourceBlockers = generated.nodes
        .filter((node) => {
          const status = expected.get(node.id);
          return (
            status !== undefined &&
            status !== "completed" &&
            status !== "blocked"
          );
        })
        .map((node) => node.id);
      const expectedBlocked = transitiveDependents(
        generated.nodes,
        sourceBlockers,
      );
      const actualBlocked = new Set(
        first.entries
          .filter((entry) => entry.status === "blocked")
          .map((entry) => entry.id),
      );
      expect(actualBlocked, `${label}: blocked propagation`).toEqual(
        expectedBlocked,
      );

      for (const entry of first.entries) {
        if (entry.status !== "blocked") {
          continue;
        }
        expect(
          entry.blockedBy?.length ?? 0,
          `${label}: "${entry.id}" reports blockedBy`,
        ).toBeGreaterThan(0);
        expect(
          entry.error?.code,
          `${label}: "${entry.id}" blocked error code`,
        ).toBe("blocked_by_dependency");
        expect(
          entry.error?.details?.upstreamIds,
          `${label}: "${entry.id}" upstream ids`,
        ).toEqual(entry.blockedBy);
      }

      // (d) Finalization follows the documented precedence and never claims
      // more success than the node outcomes support.
      const completed = [...expected.values()].filter(
        (status) => status === "completed",
      ).length;
      const expectedGraphStatus =
        completed === generated.nodes.length
          ? "completed"
          : completed === 0
            ? "failed"
            : "partial";
      expect(first.status, `${label}: graph status`).toBe(expectedGraphStatus);

      if (first.status === "completed") {
        expect(first.counts.nodes.completed, label).toBe(first.counts.total);
      } else if (first.status === "failed") {
        expect(first.counts.nodes.completed, label).toBe(0);
      } else {
        expect(first.counts.nodes.completed, label).toBeGreaterThan(0);
        expect(first.counts.nodes.completed, label).toBeLessThan(
          first.counts.total,
        );
      }

      // (e) The same plan and outcome script reproduce the same classification
      // and the same record order.
      const second = await executeCase(generated);
      expect(second.statuses, `${label}: deterministic node statuses`).toEqual(
        first.statuses,
      );
      expect(second.status, `${label}: deterministic graph status`).toBe(
        first.status,
      );
      expect(second.counts, `${label}: deterministic counts`).toEqual(
        first.counts,
      );
      expect(second.recordLog, `${label}: deterministic records`).toEqual(
        first.recordLog,
      );
    }

    // The property set is only meaningful if concurrency actually happened.
    expect(observedOverlaps).toBeGreaterThan(0);
  }, 30_000);
});
