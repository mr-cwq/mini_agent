import { describe, expect, it } from "vitest";
import type { SubagentType } from "../subagent.js";
import { type GraphClock, runGraph } from "./graph-engine.js";
import type { GraphResult } from "./graph-result.js";
import { createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
} from "./node-executor.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord } from "./records.js";
import { resumeGraph } from "./resume.js";
import {
  openGate,
  READ_ONLY_SUBAGENT_TYPES,
  randomSource,
  TEST_PLAN_ID,
  TEST_USAGE,
} from "./test-support.js";

const INTERRUPTION_CASES = 24;
const MUTATION_CASES = 40;
const FIRST_SEED = 0x5eed_0303;
const MUTATION_SEED = 0x0dec_0000;

class StepClock implements GraphClock {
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

type Outcome = "completed" | "failed" | "budget";

interface GeneratedNode {
  id: string;
  type: SubagentType;
  dependsOn: string[];
  outcome: Outcome;
}

function generateNodes(random: () => number): GeneratedNode[] {
  const count = 1 + Math.floor(random() * 5);
  const nodes: GeneratedNode[] = [];
  for (let index = 0; index < count; index += 1) {
    const dependsOn: string[] = [];
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (random() < 0.35) {
        dependsOn.push(`n-${earlier}`);
      }
    }
    const readOnly =
      READ_ONLY_SUBAGENT_TYPES[Math.floor(random() * 3)] ?? "explore";
    const roll = random();
    nodes.push({
      id: `n-${index}`,
      type: random() < 0.2 ? "implementer" : readOnly,
      dependsOn,
      outcome: roll < 0.65 ? "completed" : roll < 0.85 ? "failed" : "budget",
    });
  }
  return nodes;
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
        envelope: { status: "error", error: "boom" },
        usage: TEST_USAGE,
        failure: { code: "subagent_error", message: "boom" },
      };
    case "budget":
      return {
        envelope: {
          status: "budget_exceeded",
          summary: "partial",
          findings: [],
        },
        usage: TEST_USAGE,
        budgetExceededBy: "tokens",
      };
  }
}

async function runFirstAttempt(
  nodes: readonly GeneratedNode[],
  records: GraphRecord[],
): Promise<void> {
  const plan = createAcceptedPlan({
    planId: TEST_PLAN_ID,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type,
      prompt: `Work on ${node.id}.`,
      dependsOn: node.dependsOn,
    })),
  });
  const facts = new Map(nodes.map((node) => [node.id, factsFor(node.outcome)]));
  const executor: NodeExecutor = {
    execute: async (input) => {
      const fact = facts.get(input.nodeId);
      if (!fact) {
        throw new Error(`Unexpected node "${input.nodeId}".`);
      }
      return fact;
    },
  };
  await runGraph({
    plan,
    executor,
    signal: new AbortController().signal,
    permissionMode: "ask",
    isolationMode: "none",
    clock: new StepClock(),
    gate: openGate(),
    recordSink: async (record) => {
      records.push(record);
    },
  });
}

function graphResultOf(reconstructed: ReturnType<typeof reconstructGraph>) {
  const result = reconstructed.result;
  if (!("protocolVersion" in result) || !("nodes" in result)) {
    throw new Error("Expected a Graph result.");
  }
  return result as GraphResult;
}

describe("resume property invariants", () => {
  it("reconstructs interruption prefixes deterministically and never re-runs terminal nodes", async () => {
    for (let index = 0; index < INTERRUPTION_CASES; index += 1) {
      const seed = FIRST_SEED + index;
      const random = randomSource(seed);
      const nodes = generateNodes(random);
      const complete: GraphRecord[] = [];
      await runFirstAttempt(nodes, complete);

      // Every prefix after plan_started and before graph_finished models a
      // crash point; an occasional torn next line models a half-written tail.
      const cutoff = 1 + Math.floor(random() * (complete.length - 1));
      const kept = complete.slice(0, cutoff);
      let content = `${kept.map((record) => JSON.stringify(record)).join("\n")}\n`;
      const torn = random() < 0.25;
      if (torn) {
        const nextLine = JSON.stringify(complete[cutoff]);
        content += nextLine.slice(
          0,
          Math.max(1, Math.floor(nextLine.length / 2)),
        );
      }

      const scan = scanDelegationRecords(content);
      expect(scan.records.length, `seed ${seed} prefix records`).toBe(cutoff);
      expect(scan.warnings.length > 0, `seed ${seed} torn warning`).toBe(torn);

      const reconstructed = reconstructGraph(scan.records, TEST_PLAN_ID, {
        warnings: scan.warnings,
      });
      expect(reconstructed.status, `seed ${seed} status`).toBe("interrupted");
      expect(reconstructed.resumable, `seed ${seed} resumable`).toBe(true);
      expect(graphResultOf(reconstructed).status).toBe("interrupted");
      expect(
        reconstructGraph(scan.records, TEST_PLAN_ID, {
          warnings: scan.warnings,
        }),
        `seed ${seed} deterministic reconstruction`,
      ).toEqual(reconstructed);

      const reconstructedNodes = reconstructed.nodes ?? [];
      const terminal = reconstructedNodes.filter(
        (node) => node.status !== "interrupted",
      );
      const terminalById = new Map(
        terminal.map((node) => [node.id, node] as const),
      );
      const expectedRunnable = reconstructedNodes
        .filter((node) => node.status === "interrupted")
        .map((node) => node.id)
        .sort();
      const nodeById = new Map(
        reconstructedNodes.map((node) => [node.id, node] as const),
      );

      const calls: Array<Pick<NodeExecutionInput, "nodeId" | "attempt">> = [];
      const executor: NodeExecutor = {
        execute: async (input) => {
          calls.push({ nodeId: input.nodeId, attempt: input.attempt });
          return factsFor("completed");
        },
      };
      const appended: GraphRecord[] = [];
      const result = await resumeGraph({
        reconstruction: reconstructed,
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        clock: new StepClock(),
        recordSink: async (record) => {
          appended.push(record);
        },
      });

      const callIds = calls.map((call) => call.nodeId).sort();
      expect(callIds, `seed ${seed} runnable nodes`).toEqual(expectedRunnable);
      expect(new Set(callIds).size, `seed ${seed} single attempt`).toBe(
        callIds.length,
      );
      for (const call of calls) {
        expect(
          terminalById.has(call.nodeId),
          `seed ${seed} terminal node executed: ${call.nodeId}`,
        ).toBe(false);
        const node = nodeById.get(call.nodeId);
        const expectedAttempt =
          node?.attempt === null || node === undefined ? 1 : node.attempt + 1;
        expect(call.attempt, `seed ${seed} attempt for ${call.nodeId}`).toBe(
          expectedAttempt,
        );
      }

      const resultById = new Map(
        result.nodes.map((node) => [node.id, node] as const),
      );
      for (const node of terminal) {
        const entry = resultById.get(node.id);
        expect(entry?.status, `seed ${seed} preserve ${node.id} status`).toBe(
          node.status,
        );
        expect(entry?.usage, `seed ${seed} preserve ${node.id} usage`).toEqual(
          node.usage,
        );
        expect(
          entry?.timings,
          `seed ${seed} preserve ${node.id} timings`,
        ).toEqual(node.timings);
        expect(
          entry?.transcriptPath,
          `seed ${seed} preserve ${node.id} transcript`,
        ).toBe(node.transcriptPath);
        expect(
          entry?.envelope,
          `seed ${seed} preserve ${node.id} envelope`,
        ).toEqual(node.envelope);
        expect(entry?.error, `seed ${seed} preserve ${node.id} error`).toEqual(
          node.error,
        );
        if (node.blockedBy !== undefined) {
          expect(
            entry?.blockedBy,
            `seed ${seed} preserve ${node.id} blockedBy`,
          ).toEqual(node.blockedBy);
        }
      }

      const nextSeq = reconstructed.nextGraphSeq ?? 0;
      const nextAttempt = reconstructed.graphAttempt + 1;
      expect(appended[0], `seed ${seed} resume header`).toMatchObject({
        type: "graph_resumed",
        graphSeq: nextSeq,
        graphAttempt: nextAttempt,
        priorGraphAttempt: reconstructed.graphAttempt,
        resumeAction: "continue",
      });
      appended.forEach((record, position) => {
        expect(record.graphSeq, `seed ${seed} seq ${position}`).toBe(
          nextSeq + position,
        );
        expect(record.graphAttempt, `seed ${seed} attempt ${position}`).toBe(
          nextAttempt,
        );
      });
      expect(appended.at(-1)?.type, `seed ${seed} final record`).toBe(
        "graph_finished",
      );
      const startedIds = appended.flatMap((record) =>
        record.type === "node_started" ? [record.nodeId] : [],
      );
      expect(startedIds.sort(), `seed ${seed} started records`).toEqual(
        callIds,
      );

      const priorUsage = graphResultOf(reconstructed).usage;
      expect(result.usage.totalTokens, `seed ${seed} cumulative tokens`).toBe(
        priorUsage.totalTokens + calls.length * TEST_USAGE.totalTokens,
      );

      const final = reconstructGraph(
        [...scan.records, ...appended],
        TEST_PLAN_ID,
      );
      expect(final.status, `seed ${seed} final status`).toBe(result.status);
      expect(final.resumable, `seed ${seed} final resumable`).toBe(false);
      expect(final.graphAttempt, `seed ${seed} final attempt`).toBe(
        nextAttempt,
      );
    }
  });

  it("reconstructs random record mutations deterministically without throwing", async () => {
    const base: GraphRecord[] = [];
    await runFirstAttempt(
      [
        { id: "n-0", type: "explore", dependsOn: [], outcome: "completed" },
        {
          id: "n-1",
          type: "reviewer",
          dependsOn: ["n-0"],
          outcome: "completed",
        },
      ],
      base,
    );

    for (let index = 0; index < MUTATION_CASES; index += 1) {
      const seed = MUTATION_SEED + index;
      const random = randomSource(seed);
      const records = structuredClone(base);
      const mutations = 1 + Math.floor(random() * 2);
      for (let step = 0; step < mutations; step += 1) {
        const atIndex = Math.floor(random() * records.length);
        const target = records[atIndex];
        if (target === undefined) {
          continue;
        }
        switch (Math.floor(random() * 7)) {
          case 0:
            records.splice(atIndex, 0, structuredClone(target));
            break;
          case 1: {
            const duplicate = structuredClone(target);
            duplicate.at = new Date(
              Date.parse(duplicate.at) + 1_000,
            ).toISOString();
            records.splice(atIndex, 0, duplicate);
            break;
          }
          case 2:
            records.splice(atIndex, 1);
            break;
          case 3: {
            const otherIndex = Math.floor(random() * records.length);
            const other = records[otherIndex];
            if (other !== undefined) {
              records[atIndex] = other;
              records[otherIndex] = target;
            }
            break;
          }
          case 4:
            records[atIndex] = {
              ...target,
              recordVersion: 2,
            } as unknown as GraphRecord;
            break;
          case 5: {
            const maxSeq = Math.max(
              ...records.map((record) => record.graphSeq),
            );
            records.push({
              recordVersion: 1,
              planId: TEST_PLAN_ID,
              graphAttempt: 1,
              graphSeq: maxSeq + 1,
              at: "2026-12-17T00:00:00.000Z",
              type: "future_record",
            } as unknown as GraphRecord);
            break;
          }
          default:
            records.reverse();
            break;
        }
      }

      const lines = records.map((record) => JSON.stringify(record));
      if (random() < 0.2) {
        lines.splice(Math.floor(random() * (lines.length + 1)), 0, "{not json");
      }
      const scan = scanDelegationRecords(`${lines.join("\n")}\n`);
      const first = reconstructGraph(scan.records, TEST_PLAN_ID, {
        warnings: scan.warnings,
      });
      const second = reconstructGraph(scan.records, TEST_PLAN_ID, {
        warnings: scan.warnings,
      });
      expect(second, `seed ${seed} determinism`).toEqual(first);
      expect(
        [
          "completed",
          "partial",
          "failed",
          "cancelled",
          "interrupted",
          "rejected",
          "unsupported",
          "none",
        ],
        `seed ${seed} status`,
      ).toContain(first.status);
      if (first.status === "interrupted" && !first.resumable) {
        expect(first.reason, `seed ${seed} corrupt reason`).toBeDefined();
      }
    }
  });
});
