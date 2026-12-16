import type { DelegationKind } from "../delegation-scheduler.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import type { DelegationGate } from "./graph-engine.js";

/**
 * Shared fakes for delegation tests. Not exported from the package index and
 * never imported by production code.
 */

/** The fixed plan id property tests build against. */
export const TEST_PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";

/** The fixed usage every scripted child reports in property tests. */
export const TEST_USAGE: Usage = {
  inputTokens: 2,
  outputTokens: 1,
  totalTokens: 3,
};

export const READ_ONLY_SUBAGENT_TYPES: readonly SubagentType[] = [
  "explore",
  "reviewer",
  "planner",
];

/** Mulberry32: small, deterministic, and adequate for property generation. */
export function randomSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/** Lets every pending microtask, immediate, and macrotask in the engine run. */
export async function settleTasks(rounds = 2): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Grants every lease immediately; for tests that do not exercise capacity. */
export function openGate(): DelegationGate {
  return {
    acquire: async (kind) => ({ kind, release: () => undefined }),
  };
}

/**
 * Counts one lease per admission and one release per lease. Releases are
 * idempotent by contract, so a repeated release is not counted again.
 */
export function countingGate() {
  const acquired: DelegationKind[] = [];
  const released: DelegationKind[] = [];
  let held = 0;
  const gate: DelegationGate = {
    async acquire(kind) {
      acquired.push(kind);
      held += 1;
      let done = false;
      return {
        kind,
        release: () => {
          if (done) {
            return;
          }
          done = true;
          held -= 1;
          released.push(kind);
        },
      };
    },
  };

  return { gate, acquired, released, held: (): number => held };
}
