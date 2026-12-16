import { describe, expect, it } from "vitest";
import type { Usage } from "../types.js";
import { runGraph } from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
} from "./node-executor.js";
import type { NodeStatus } from "./protocol.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const CASES = 80;
const FIRST_SEED = 0x5eed_0000;

type Outcome =
  "completed" | "failed" | "missing_result" | "budget_tokens" | "budget_time";

interface GeneratedNode {
  id: string;
  dependsOn: string[];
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
 * also a topological order. Outcome selection is independent per node, which
 * produces failed roots, failed leaves, and failed interior nodes.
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
    nodes.push({ id: `n-${index}`, dependsOn });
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
  gatingViolations: string[];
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
      type: "explore",
      prompt: `Work on ${node.id}.`,
      dependsOn: node.dependsOn,
    })),
  });
  const nodesById = new Map(
    generated.nodes.map((node) => [node.id, node] as const),
  );
  const completedSoFar = new Set<string>();
  const calls: string[] = [];
  const gatingViolations: string[] = [];

  const executor: NodeExecutor = {
    async execute(input) {
      const node = nodesById.get(input.nodeId);
      const outcome = generated.outcomes.get(input.nodeId);
      if (!node || outcome === undefined) {
        throw new Error(`Unexpected node "${input.nodeId}".`);
      }

      calls.push(input.nodeId);
      for (const dependencyId of node.dependsOn) {
        // Collect rather than throw: an engine that violates gating would
        // otherwise swallow this assertion as an internal_error outcome.
        if (!completedSoFar.has(dependencyId)) {
          gatingViolations.push(
            `"${input.nodeId}" started before "${dependencyId}" completed`,
          );
        }
      }
      if (outcome === "completed") {
        completedSoFar.add(input.nodeId);
      }
      return factsFor(outcome);
    },
  };

  const result = await runGraph({
    plan,
    executor,
    signal: new AbortController().signal,
    permissionMode: "ask",
    isolationMode: "none",
    clock: new StepClock(),
  });

  return {
    status: result.status,
    calls,
    statuses: result.nodes.map((node) => node.status),
    statusById: new Map(result.nodes.map((node) => [node.id, node.status])),
    gatingViolations,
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
  it("keeps readiness, blocked propagation, finalization, and determinism", async () => {
    for (let index = 0; index < CASES; index += 1) {
      const seed = FIRST_SEED + index;
      const generated = generateCase(seed);
      const label = `seed=${seed} (case ${index})`;
      const expected = expectedStatuses(generated);

      const first = await executeCase(generated);
      const expectedRuns = new Set(
        generated.nodes
          .filter((node) => expected.get(node.id) !== "blocked")
          .map((node) => node.id),
      );

      // (a) No node started before every dependency completed successfully;
      // the call set also shows blocked nodes never started.
      expect(first.gatingViolations, `${label}: dependency gating`).toEqual([]);
      expect(new Set(first.calls), `${label}: executed nodes`).toEqual(
        expectedRuns,
      );
      expect(first.statusById, `${label}: node statuses`).toEqual(expected);

      // (b) Blocked nodes are exactly the transitive downstream set of the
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

      // (c) Finalization follows the documented precedence and never claims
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

      // (d) The same plan and outcome script reproduce the same classification.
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
    }
  });
});
