import { describe, expect, it } from "vitest";
import {
  checkAdmission,
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
  graphBudgetReason,
  TokenLedger,
} from "./budget.js";

describe("graph budget defaults", () => {
  it("matches the documented limits", () => {
    expect(DEFAULT_GRAPH_MAX_TOKENS).toBe(500_000);
    expect(DEFAULT_GRAPH_TIMEOUT_MS).toBe(1_800_000);
  });

  it("maps a dimension to its state-machine reason", () => {
    expect(graphBudgetReason("tokens")).toBe("graph_tokens");
    expect(graphBudgetReason("time")).toBe("graph_time");
  });
});

describe("TokenLedger", () => {
  it("reserves the full node allowance and exposes what remains", () => {
    const ledger = new TokenLedger(500);

    expect(ledger.available).toBe(500);
    expect(ledger.canReserve(200)).toBe(true);
    ledger.reserve(200);

    expect(ledger.reserved).toBe(200);
    expect(ledger.consumed).toBe(0);
    expect(ledger.available).toBe(300);
  });

  it("releases the reservation and charges observed usage at termination", () => {
    const ledger = new TokenLedger(500);
    ledger.reserve(200);

    ledger.settle(200, 75);

    expect(ledger.reserved).toBe(0);
    expect(ledger.consumed).toBe(75);
    expect(ledger.available).toBe(425);
  });

  it("releases an unused reservation when a node consumed nothing", () => {
    const ledger = new TokenLedger(500);
    ledger.reserve(200);

    ledger.settle(200, 0);

    expect(ledger.reserved).toBe(0);
    expect(ledger.consumed).toBe(0);
    expect(ledger.available).toBe(500);
  });

  it("does not clamp overshoot below zero", () => {
    const ledger = new TokenLedger(100);
    ledger.reserve(100);
    ledger.settle(100, 140);

    expect(ledger.consumed).toBe(140);
    expect(ledger.available).toBe(-40);
    expect(ledger.canReserve(1)).toBe(false);
  });

  it("only reserves when the full allowance fits", () => {
    const ledger = new TokenLedger(100);

    expect(ledger.canReserve(101)).toBe(false);
    expect(ledger.canReserve(100)).toBe(true);
    ledger.reserve(100);
    expect(ledger.canReserve(1)).toBe(false);
  });

  it("refuses to release more than is reserved", () => {
    const ledger = new TokenLedger(500);
    ledger.reserve(100);

    expect(() => ledger.release(200)).toThrow(RangeError);
    expect(ledger.reserved).toBe(100);
  });

  it("does not mutate when settle is given bad observed usage", () => {
    const ledger = new TokenLedger(500);
    ledger.reserve(100);

    expect(() => ledger.settle(100, -1)).toThrow();
    expect(ledger.reserved).toBe(100);
    expect(ledger.consumed).toBe(0);
  });

  it("rejects malformed limits and amounts", () => {
    expect(() => new TokenLedger(0)).toThrow();
    expect(() => new TokenLedger(-1)).toThrow();
    expect(() => new TokenLedger(1.5)).toThrow();

    const ledger = new TokenLedger(100);
    expect(() => ledger.reserve(-1)).toThrow();
    expect(() => ledger.reserve(1.5)).toThrow();
    expect(() => ledger.settle(10, -1)).toThrow();
  });
});

describe("checkAdmission", () => {
  const deadlineMs = 1_000_000;

  it("admits when tokens and time both fit", () => {
    expect(
      checkAdmission({
        ledger: new TokenLedger(500),
        nodeTokens: 100,
        nodeTimeoutMs: 10_000,
        nowMs: 500_000,
        deadlineMs,
      }),
    ).toBeNull();
  });

  it("admits a node whose full timeout ends exactly at the deadline", () => {
    expect(
      checkAdmission({
        ledger: new TokenLedger(500),
        nodeTokens: 100,
        nodeTimeoutMs: 10_000,
        nowMs: deadlineMs - 10_000,
        deadlineMs,
      }),
    ).toBeNull();
  });

  it("refuses tokens when the graph cannot fund the full allowance", () => {
    const ledger = new TokenLedger(100);
    ledger.settle(0, 40);

    expect(
      checkAdmission({
        ledger,
        nodeTokens: 100,
        nodeTimeoutMs: 10_000,
        nowMs: 0,
        deadlineMs,
      }),
    ).toBe("tokens");
  });

  it("refuses time when the full timeout no longer fits before the deadline", () => {
    expect(
      checkAdmission({
        ledger: new TokenLedger(500),
        nodeTokens: 100,
        nodeTimeoutMs: 10_000,
        nowMs: deadlineMs - 9_999,
        deadlineMs,
      }),
    ).toBe("time");
  });
});

describe("TokenLedger properties", () => {
  /** Deterministic PRNG; the sequence is fixed across runs. */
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

  it("keeps available = limit - consumed - reserved without clamping", () => {
    const random = randomSource(0xb0d6e7);
    const limit = 10_000;
    const ledger = new TokenLedger(limit);
    let consumed = 0;
    let reserved = 0;
    const outstanding: number[] = [];

    for (let step = 0; step < 300; step += 1) {
      const roll = random();
      if (roll < 0.45 || outstanding.length === 0) {
        const allowance = Math.floor(random() * 1_000) + 1;
        // Admission only decides; reserving is the engine's follow-up.
        expect(ledger.canReserve(allowance)).toBe(
          ledger.limit - consumed - reserved >= allowance,
        );
        if (ledger.canReserve(allowance)) {
          ledger.reserve(allowance);
          reserved += allowance;
          outstanding.push(allowance);
        }
      } else {
        const index = Math.floor(random() * outstanding.length);
        const allowance = outstanding[index];
        if (allowance === undefined) {
          throw new Error("expected an outstanding reservation");
        }
        outstanding.splice(index, 1);
        // Observed usage may overshoot the reservation or be zero.
        const observed = Math.floor(random() * allowance * 2);
        ledger.settle(allowance, observed);
        reserved -= allowance;
        consumed += observed;
      }

      expect(ledger.consumed).toBe(consumed);
      expect(ledger.reserved).toBe(reserved);
      expect(ledger.available).toBe(limit - consumed - reserved);
    }
  });
});
