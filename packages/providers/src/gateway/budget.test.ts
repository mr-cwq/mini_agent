import {
  MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS,
  type Usage,
  type UsageCost,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import type { ProviderPricing } from "../config/schema.js";
import {
  accumulateGatewayCosts,
  computeAttemptCost,
  GatewayCallAccounting,
  mergeGatewayCostGroups,
  projectGatewayCandidateBudget,
  RunBudgetLedger,
  sumAttemptUsage,
} from "./budget.js";
import { createGatewayHarness } from "./test-harness.js";

const usdPricing: ProviderPricing = {
  inputPerMillion: 2,
  outputPerMillion: 4,
  currency: "USD",
};

function usage(totalTokens: number): Usage {
  return {
    inputTokens: totalTokens - 1,
    outputTokens: 1,
    totalTokens,
  };
}

function cost(currency: string, totalMicros: number): UsageCost {
  return {
    currency,
    inputMicros: totalMicros,
    outputMicros: 0,
    cacheReadMicros: 0,
    cacheWriteMicros: 0,
    totalMicros,
  };
}

function harness(extraModel: Record<string, unknown> = {}) {
  return createGatewayHarness({
    providers: { primary: {} },
    models: {
      priced: {
        connection: "primary",
        model: "priced-model",
        maxOutputTokens: 50,
        pricing: usdPricing,
      },
      unpriced: {
        connection: "primary",
        model: "unpriced-model",
        maxOutputTokens: 50,
      },
      eur: {
        connection: "primary",
        model: "eur-model",
        maxOutputTokens: 50,
        pricing: { ...usdPricing, currency: "EUR" },
      },
      ...extraModel,
    },
    roles: { main: { candidates: ["priced"] } },
    defaultBehavior: async function* () {},
  });
}

describe("gateway budget projection", () => {
  it("projects input tokens including tools plus the output reserve", () => {
    const { factory } = harness();
    const candidate = factory.resolveProfile("priced");
    const projection = projectGatewayCandidateBudget(candidate, 100, 50);

    expect(projection.tokens).toBe(150);
    expect(projection.pricing).toEqual(usdPricing);
    expect(projection.projectedCost).toEqual({
      currency: "USD",
      inputMicros: 200,
      outputMicros: 200,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 400,
    });
  });

  it("projects tokens without pricing and never fabricates cost", () => {
    const { factory } = harness();
    const candidate = factory.resolveProfile("unpriced");
    const projection = projectGatewayCandidateBudget(candidate, 10, 5);

    expect(projection.tokens).toBe(15);
    expect(projection.pricing).toBeUndefined();
    expect(projection.projectedCost).toBeUndefined();
  });

  it("saturates token projections at the safe integer maximum", () => {
    const { factory } = harness();
    const candidate = factory.resolveProfile("unpriced");
    const projection = projectGatewayCandidateBudget(
      candidate,
      Number.MAX_SAFE_INTEGER,
      10,
    );
    expect(projection.tokens).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("RunBudgetLedger reservation and settlement", () => {
  it("reserves tokens atomically and settles to reported usage", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100 });
    const reserved = ledger.reserve("main", { tokens: 60 });
    expect(reserved.ok).toBe(true);
    expect(ledger.reservedTokens).toBe(60);
    expect(ledger.remainingTokens).toBe(40);
    if (!reserved.ok) {
      return;
    }

    const second = ledger.reserve("main", { tokens: 50 });
    expect(second).toEqual({ ok: false, reason: "tokens" });

    ledger.settle(reserved.reservation, { usage: usage(42) });
    expect(ledger.consumedTokens).toBe(42);
    expect(ledger.reservedTokens).toBe(0);
    expect(ledger.remainingTokens).toBe(58);
    expect(ledger.settledCandidateCount).toBe(1);
  });

  it("charges component tokens when reported usage has a zero total", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 50 });
    const reserved = ledger.reserve("main", { tokens: 20 });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) {
      return;
    }
    const result = ledger.settle(reserved.reservation, {
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 0 },
    });
    expect(result?.tokens).toBe(15);
    expect(ledger.consumedTokens).toBe(15);
    expect(ledger.reservedTokens).toBe(0);
  });

  it("releases the reservation and charges zero when no usage was reported", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 50 });
    const reserved = ledger.reserve("main", { tokens: 50 });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) {
      return;
    }

    const result = ledger.settle(reserved.reservation);
    expect(result).toEqual({ tokens: 0, costMicros: 0, costs: [] });
    expect(ledger.consumedTokens).toBe(0);
    expect(ledger.reservedTokens).toBe(0);
    expect(ledger.remainingTokens).toBe(50);
  });

  it("charges failed-attempt reported usage and allows settling once", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100 });
    const reserved = ledger.reserve("main", { tokens: 40 });
    if (!reserved.ok) {
      throw new Error("expected reservation");
    }

    expect(ledger.settle(reserved.reservation, { usage: usage(75) })).toEqual({
      tokens: 75,
      costMicros: 0,
      costs: [],
    });
    expect(ledger.consumedTokens).toBe(75);
    expect(ledger.reservedTokens).toBe(0);
    expect(
      ledger.settle(reserved.reservation, { usage: usage(10) }),
    ).toBeUndefined();
    expect(ledger.consumedTokens).toBe(75);
    expect(ledger.settledCandidateCount).toBe(1);
  });

  it("allows the current success to overshoot and then fails closed", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100 });
    const reserved = ledger.reserve("main", { tokens: 80 });
    if (!reserved.ok) {
      throw new Error("expected reservation");
    }

    ledger.settle(reserved.reservation, { usage: usage(120) });
    expect(ledger.consumedTokens).toBe(120);
    expect(ledger.remainingTokens).toBe(-20);

    expect(ledger.reserve("main", { tokens: 1 })).toEqual({
      ok: false,
      reason: "tokens",
    });
    expect(ledger.evaluate({ tokens: 1 })).toEqual({
      ok: false,
      reason: "tokens",
    });
  });

  it("prevents concurrent reservations from overspending", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100 });
    const first = ledger.reserve("first", { tokens: 60 });
    const second = ledger.reserve("second", { tokens: 60 });

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: "tokens" });
    expect(ledger.reservedTokens).toBe(60);
    expect(ledger.remainingTokens).toBe(40);

    if (!first.ok) {
      return;
    }
    ledger.settle(first.reservation);
    expect(ledger.reserve("second", { tokens: 60 }).ok).toBe(true);
  });

  it("accepts token budgets without candidate pricing", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100 });
    expect(ledger.evaluate({ tokens: 100 })).toEqual({ ok: true });
    expect(ledger.evaluate({ tokens: 101 })).toEqual({
      ok: false,
      reason: "tokens",
    });
  });

  it("requires candidate pricing and matching currency for cost budgets", () => {
    const ledger = new RunBudgetLedger({
      maxTokens: 100,
      maxCostMicros: 1_000,
      currency: "USD",
    });
    const { factory } = harness();

    expect(
      ledger.evaluate(
        projectGatewayCandidateBudget(
          factory.resolveProfile("unpriced"),
          10,
          5,
        ),
      ),
    ).toEqual({ ok: false, reason: "missing_pricing" });
    expect(
      ledger.evaluate(
        projectGatewayCandidateBudget(factory.resolveProfile("eur"), 10, 5),
      ),
    ).toEqual({ ok: false, reason: "currency_mismatch" });
    expect(
      ledger.evaluate(
        projectGatewayCandidateBudget(factory.resolveProfile("priced"), 10, 5),
      ),
    ).toEqual({ ok: true });
  });

  it("does not require pricing when only tokens are budgeted", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100, currency: "USD" });
    expect(ledger.evaluate({ tokens: 100 })).toEqual({ ok: true });
    expect(ledger.evaluate({ tokens: 101 })).toEqual({
      ok: false,
      reason: "tokens",
    });
  });

  it("reserves and settles projected cost in the budget currency", () => {
    const ledger = new RunBudgetLedger({
      maxCostMicros: 500,
      currency: "USD",
    });
    const { factory } = harness();
    const projection = projectGatewayCandidateBudget(
      factory.resolveProfile("priced"),
      100,
      50,
    );
    expect(projection.projectedCost?.totalMicros).toBe(400);

    const reserved = ledger.reserve("priced", projection);
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) {
      return;
    }
    expect(ledger.reservedCostMicros).toBe(400);
    expect(ledger.remainingCostMicros).toBe(100);

    const over = ledger.evaluate(
      projectGatewayCandidateBudget(factory.resolveProfile("priced"), 100, 60),
    );
    expect(over).toEqual({ ok: false, reason: "cost" });

    const result = ledger.settle(reserved.reservation, {
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      costs: [
        {
          currency: "USD",
          inputMicros: 40,
          outputMicros: 40,
          cacheReadMicros: 0,
          cacheWriteMicros: 0,
          totalMicros: 80,
        },
      ],
    });
    expect(result?.costMicros).toBe(80);
    expect(ledger.reservedCostMicros).toBe(0);
    expect(ledger.consumedCostMicros).toBe(80);
    expect(ledger.costs).toEqual([
      {
        currency: "USD",
        inputMicros: 40,
        outputMicros: 40,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 80,
      },
    ]);
  });

  it("fails closed after cost overshoot while returning the current settlement", () => {
    const ledger = new RunBudgetLedger({
      maxCostMicros: 100,
      currency: "USD",
    });
    const reserved = ledger.reserve("priced", {
      tokens: 10,
      pricing: usdPricing,
      projectedCost: cost("USD", 100),
    });
    if (!reserved.ok) {
      throw new Error("expected reservation");
    }

    ledger.settle(reserved.reservation, {
      usage: usage(5),
      costs: [cost("USD", 130)],
    });
    expect(ledger.consumedCostMicros).toBe(130);
    expect(ledger.remainingCostMicros).toBe(-30);
    expect(
      ledger.reserve("priced", {
        tokens: 0,
        pricing: usdPricing,
        projectedCost: cost("USD", 0),
      }),
    ).toEqual({
      ok: false,
      reason: "cost",
    });
  });

  it("tracks per-currency cost groups from all settled attempt costs", () => {
    const ledger = new RunBudgetLedger({ maxTokens: 100 });
    const reserved = ledger.reserve("main", { tokens: 10 });
    if (!reserved.ok) {
      throw new Error("expected reservation");
    }
    ledger.settle(reserved.reservation, {
      usage: usage(5),
      costs: [cost("USD", 30), cost("EUR", 20), cost("USD", 5)],
    });
    expect(ledger.costs).toEqual([cost("USD", 35), cost("EUR", 20)]);
    expect(ledger.consumedCostMicros).toBe(0);
  });

  it("rejects invalid budget configuration", () => {
    expect(() => new RunBudgetLedger({})).toThrow(/at least one/);
    expect(() => new RunBudgetLedger({ maxTokens: 0 })).toThrow(/maxTokens/);
    expect(() => new RunBudgetLedger({ maxCostMicros: 100 })).toThrow(
      /currency/,
    );
    expect(
      () => new RunBudgetLedger({ maxCostMicros: -1, currency: "USD" }),
    ).toThrow(/maxCostMicros/);
  });
});

describe("gateway cost accounting helpers", () => {
  it("computes attempt cost only when usage and candidate pricing exist", () => {
    const { factory } = harness();
    const priced = factory.resolveProfile("priced");
    const unpriced = factory.resolveProfile("unpriced");
    const attemptUsage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    };

    expect(computeAttemptCost(attemptUsage, priced)).toEqual({
      currency: "USD",
      inputMicros: 20,
      outputMicros: 20,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 40,
    });
    expect(computeAttemptCost(attemptUsage, unpriced)).toBeUndefined();
    expect(computeAttemptCost(undefined, priced)).toBeUndefined();
  });

  it("groups costs per currency and bounds the group count", () => {
    const groups = mergeGatewayCostGroups([
      cost("USD", 10),
      cost("EUR", 20),
      cost("USD", 5),
    ]);
    expect(groups).toEqual([cost("USD", 15), cost("EUR", 20)]);

    let bounded: UsageCost[] = [];
    for (
      let index = 0;
      index <= MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS;
      index += 1
    ) {
      bounded = accumulateGatewayCosts(bounded, cost(`C${index}`, 1));
    }
    expect(bounded).toHaveLength(MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS);
    expect(bounded[0]?.currency).toBe("C0");
  });

  it("sums attempt usage and omits attempts without reported usage", () => {
    expect(
      sumAttemptUsage([{}, { usage: usage(3) }, {}, { usage: usage(4) }]),
    ).toEqual({ inputTokens: 5, outputTokens: 2, totalTokens: 7 });
    expect(
      sumAttemptUsage([
        { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 0 } },
        { usage: usage(4) },
      ]),
    ).toEqual({ inputTokens: 13, outputTokens: 6, totalTokens: 19 });
    expect(sumAttemptUsage([{}, {}])).toBeUndefined();
  });

  it("collects per-attempt usage/cost and candidate settlements", () => {
    const { factory } = harness();
    const candidate = factory.resolveProfile("priced");
    const accounting = new GatewayCallAccounting([
      { profile: "other", reason: "health" },
    ]);
    accounting.recordFiltered({ profile: "priced", reason: "budget" });
    expect(accounting.filtered).toEqual([
      { profile: "other", reason: "health" },
      { profile: "priced", reason: "budget" },
    ]);

    const attempt = accounting.recordAttempt(candidate, {
      connection: "primary",
      adapter: "gateway.test",
      model: "priced-model",
      attempt: 1,
      outcome: "error",
      category: "server",
      status: 500,
      retryable: false,
      decision: "fail",
      latencyMs: 12,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    expect(attempt.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    expect(attempt.cost?.totalMicros).toBe(40);
    expect(accounting.costs).toEqual([attempt.cost]);

    const candidateRecord = accounting.recordCandidate({
      profile: "priced",
      outcome: "error",
      attempts: [attempt],
    });
    expect(candidateRecord.usage).toEqual(attempt.usage);
    expect(candidateRecord.costs).toEqual([attempt.cost]);
    expect(accounting.attempts).toHaveLength(1);
    expect(accounting.candidates).toHaveLength(1);
  });
});
