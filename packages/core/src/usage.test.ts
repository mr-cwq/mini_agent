import { describe, expect, it } from "vitest";
import type { Usage } from "./types.js";
import {
  addUsage,
  computeUsageCost,
  emptyUsage,
  type UsageCost,
  type UsagePricing,
  validateUsageCost,
} from "./usage.js";

const baseUsage: Usage = {
  inputTokens: 10,
  outputTokens: 20,
  totalTokens: 30,
};

const basePricing: UsagePricing = {
  inputPerMillion: 1,
  outputPerMillion: 2,
  currency: "USD",
};

describe("usage arithmetic", () => {
  it("returns zeroed base counts without optional detail fields", () => {
    expect(emptyUsage()).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
  });

  it("keeps legacy base-only results free of optional fields", () => {
    const result = addUsage(
      { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      { inputTokens: 4, outputTokens: 5, totalTokens: 9 },
    );

    expect(result).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 12,
    });
    expect("source" in result).toBe(false);
    expect("cacheReadInputTokens" in result).toBe(false);
  });

  it("sums detailed token fields and treats missing values as zero", () => {
    const left: Usage = {
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 140,
      cacheReadInputTokens: 60,
      cacheWriteInputTokens: 10,
      reasoningTokens: 15,
      source: "provider",
    };
    const right: Usage = {
      inputTokens: 5,
      outputTokens: 2,
      totalTokens: 7,
      cacheReadInputTokens: 3,
      reasoningTokens: 4,
    };

    expect(addUsage(left, right)).toEqual({
      inputTokens: 105,
      outputTokens: 42,
      totalTokens: 147,
      cacheReadInputTokens: 63,
      cacheWriteInputTokens: 10,
      reasoningTokens: 19,
      source: "provider",
    });

    expect(addUsage(right, left)).toEqual({
      inputTokens: 105,
      outputTokens: 42,
      totalTokens: 147,
      cacheReadInputTokens: 63,
      cacheWriteInputTokens: 10,
      reasoningTokens: 19,
      source: "provider",
    });
  });

  it("keeps explicit zero detail values when an operand supplies them", () => {
    const result = addUsage(
      {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        cacheReadInputTokens: 0,
      },
      { inputTokens: 4, outputTokens: 5, totalTokens: 9 },
    );

    expect(result).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 12,
      cacheReadInputTokens: 0,
    });
  });

  it.each<{
    label: string;
    leftSource?: Usage["source"];
    rightSource?: Usage["source"];
    expected?: Usage["source"];
  }>([
    { label: "both legacy missing source", expected: undefined },
    {
      label: "provider plus legacy",
      leftSource: "provider",
      expected: "provider",
    },
    {
      label: "legacy plus provider",
      rightSource: "provider",
      expected: "provider",
    },
    {
      label: "estimated plus provider",
      leftSource: "estimated",
      rightSource: "provider",
      expected: "estimated",
    },
    {
      label: "provider plus estimated",
      leftSource: "provider",
      rightSource: "estimated",
      expected: "estimated",
    },
    {
      label: "estimated plus legacy",
      leftSource: "estimated",
      expected: "estimated",
    },
    {
      label: "both estimated",
      leftSource: "estimated",
      rightSource: "estimated",
      expected: "estimated",
    },
  ])("propagates source: $label", ({ leftSource, rightSource, expected }) => {
    const left: Usage = {
      ...baseUsage,
      ...(leftSource === undefined ? {} : { source: leftSource }),
    };
    const right: Usage = {
      ...baseUsage,
      ...(rightSource === undefined ? {} : { source: rightSource }),
    };

    const result = addUsage(left, right);

    expect(result.source).toBe(expected);
    expect("source" in result).toBe(expected !== undefined);
  });
});

describe("computeUsageCost", () => {
  it("computes micro-unit cost from known per-million rates", () => {
    const usage: Usage = {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
      cacheReadInputTokens: 200_000,
      cacheWriteInputTokens: 100_000,
      reasoningTokens: 250_000,
      source: "provider",
    };
    const pricing: UsagePricing = {
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.5,
      cacheWritePerMillion: 2.5,
      currency: "USD",
    };

    expect(computeUsageCost(usage, pricing)).toEqual({
      currency: "USD",
      inputMicros: 2_000_000,
      outputMicros: 4_000_000,
      cacheReadMicros: 100_000,
      cacheWriteMicros: 250_000,
      totalMicros: 6_350_000,
    });
  });

  it("prices missing cache rates and missing cache token counts as zero", () => {
    const usage: Usage = {
      inputTokens: 1_234,
      outputTokens: 567,
      totalTokens: 1_801,
      cacheReadInputTokens: 100,
      cacheWriteInputTokens: 50,
    };

    expect(
      computeUsageCost(usage, {
        inputPerMillion: 1,
        outputPerMillion: 2,
        currency: "EUR",
      }),
    ).toEqual({
      currency: "EUR",
      inputMicros: 1_234,
      outputMicros: 1_134,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 2_368,
    });

    expect(
      computeUsageCost(
        { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        {
          inputPerMillion: 1,
          outputPerMillion: 1,
          cacheReadPerMillion: 0.5,
          cacheWritePerMillion: 2,
          currency: "USD",
        },
      ),
    ).toEqual({
      currency: "USD",
      inputMicros: 10,
      outputMicros: 10,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 20,
    });
  });

  it.each<[tokens: number, rate: number, expectedMicros: number]>([
    [1, 0.5, 1],
    [1, 2.5, 3],
    [3, 1.5, 5],
    [1, 0.499999, 0],
    [2, 0.249999, 0],
    [2, 0.25, 1],
    [5, 0.1, 1],
    [15, 0.1, 2],
    [1_000, 1.005, 1_005],
    [123_456, 0.27, 33_333],
    [7, 0.0000001, 0],
    [5_000_000, 0.0000001, 1],
    [10_000_000_000, 0.0000001, 1_000],
  ])(
    "rounds %d tokens at %d per million half-up to %d micros",
    (tokens, rate, expectedMicros) => {
      const cost = computeUsageCost(
        { inputTokens: tokens, outputTokens: 0, totalTokens: tokens },
        { inputPerMillion: rate, outputPerMillion: 0, currency: "USD" },
      );

      expect(cost.inputMicros).toBe(expectedMicros);
      expect(cost.totalMicros).toBe(expectedMicros);
    },
  );

  it("rounds each component to micros before summing", () => {
    const cost = computeUsageCost(
      { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      {
        inputPerMillion: 0.6,
        outputPerMillion: 0.6,
        currency: "USD",
      },
    );

    expect(cost.inputMicros).toBe(1);
    expect(cost.outputMicros).toBe(1);
    expect(cost.totalMicros).toBe(2);
  });

  it.each<{
    label: string;
    usage: Usage;
    pricing: UsagePricing;
    message: RegExp;
  }>([
    {
      label: "negative input tokens",
      usage: { ...baseUsage, inputTokens: -1 },
      pricing: basePricing,
      message: /inputTokens/,
    },
    {
      label: "fractional input tokens",
      usage: { ...baseUsage, inputTokens: 1.5 },
      pricing: basePricing,
      message: /inputTokens/,
    },
    {
      label: "non-finite output tokens",
      usage: { ...baseUsage, outputTokens: Number.NaN },
      pricing: basePricing,
      message: /outputTokens/,
    },
    {
      label: "non-finite total tokens",
      usage: { ...baseUsage, totalTokens: Number.POSITIVE_INFINITY },
      pricing: basePricing,
      message: /totalTokens/,
    },
    {
      label: "unsafe cache read tokens",
      usage: {
        ...baseUsage,
        cacheReadInputTokens: 9_007_199_254_740_992,
      },
      pricing: basePricing,
      message: /cacheReadInputTokens/,
    },
    {
      label: "negative cache write tokens",
      usage: { ...baseUsage, cacheWriteInputTokens: -1 },
      pricing: basePricing,
      message: /cacheWriteInputTokens/,
    },
    {
      label: "fractional reasoning tokens",
      usage: { ...baseUsage, reasoningTokens: 0.5 },
      pricing: basePricing,
      message: /reasoningTokens/,
    },
    {
      label: "invalid usage source",
      usage: { ...baseUsage, source: "unknown" as Usage["source"] },
      pricing: basePricing,
      message: /source/,
    },
    {
      label: "negative input rate",
      usage: baseUsage,
      pricing: { ...basePricing, inputPerMillion: -0.01 },
      message: /inputPerMillion/,
    },
    {
      label: "non-finite output rate",
      usage: baseUsage,
      pricing: { ...basePricing, outputPerMillion: Number.NaN },
      message: /outputPerMillion/,
    },
    {
      label: "non-finite cache read rate",
      usage: baseUsage,
      pricing: { ...basePricing, cacheReadPerMillion: Infinity },
      message: /cacheReadPerMillion/,
    },
    {
      label: "negative cache write rate",
      usage: baseUsage,
      pricing: { ...basePricing, cacheWritePerMillion: -1 },
      message: /cacheWritePerMillion/,
    },
    {
      label: "empty currency",
      usage: baseUsage,
      pricing: { ...basePricing, currency: "" },
      message: /currency/,
    },
    {
      label: "whitespace currency",
      usage: baseUsage,
      pricing: { ...basePricing, currency: "   " },
      message: /currency/,
    },
  ])("rejects $label", ({ usage, pricing, message }) => {
    expect(() => computeUsageCost(usage, pricing)).toThrow(message);
  });

  it("accepts a component exactly at the safe-integer bound", () => {
    const maxSafe = 9_007_199_254_740_991;
    const cost = computeUsageCost(
      { inputTokens: maxSafe, outputTokens: 0, totalTokens: maxSafe },
      { inputPerMillion: 1, outputPerMillion: 0, currency: "USD" },
    );

    expect(cost.inputMicros).toBe(9_007_199_254_740_991);
    expect(cost.totalMicros).toBe(9_007_199_254_740_991);
  });

  it("rejects per-component micro-unit overflow", () => {
    const maxSafe = 9_007_199_254_740_991;

    expect(() =>
      computeUsageCost(
        { inputTokens: maxSafe, outputTokens: 0, totalTokens: maxSafe },
        { inputPerMillion: 2, outputPerMillion: 0, currency: "USD" },
      ),
    ).toThrow(/inputMicros/);

    expect(() =>
      computeUsageCost(
        { inputTokens: maxSafe, outputTokens: 0, totalTokens: maxSafe },
        { inputPerMillion: 1.5, outputPerMillion: 0, currency: "USD" },
      ),
    ).toThrow(/inputMicros/);
  });

  it("rejects total micro-unit overflow when components are each safe", () => {
    const maxSafe = 9_007_199_254_740_991;

    expect(() =>
      computeUsageCost(
        {
          inputTokens: maxSafe,
          outputTokens: 1,
          totalTokens: maxSafe,
        },
        { inputPerMillion: 1, outputPerMillion: 1, currency: "USD" },
      ),
    ).toThrow(/totalMicros/);
  });
});

describe("validateUsageCost", () => {
  const validCost: UsageCost = {
    currency: "USD",
    inputMicros: 1_250_000,
    outputMicros: 750_000,
    cacheReadMicros: 12_345,
    cacheWriteMicros: 6_789,
    totalMicros: 2_019_134,
  };

  it("returns a consistent cost and enforces optional currency matching", () => {
    expect(validateUsageCost(validCost)).toEqual(validCost);
    expect(() => validateUsageCost(validCost, "USD")).not.toThrow();
    expect(() => validateUsageCost(validCost, "EUR")).toThrow(/currency/i);
  });

  it.each<{
    label: string;
    cost: unknown;
    message: RegExp;
  }>([
    {
      label: "non-object cost",
      cost: null,
      message: /object/,
    },
    {
      label: "empty currency",
      cost: { ...validCost, currency: "" },
      message: /currency/,
    },
    {
      label: "negative input micros",
      cost: { ...validCost, inputMicros: -1 },
      message: /inputMicros/,
    },
    {
      label: "fractional output micros",
      cost: { ...validCost, outputMicros: 1.5 },
      message: /outputMicros/,
    },
    {
      label: "unsafe cache read micros",
      cost: { ...validCost, cacheReadMicros: 9_007_199_254_740_992 },
      message: /cacheReadMicros/,
    },
    {
      label: "non-finite cache write micros",
      cost: { ...validCost, cacheWriteMicros: Number.NaN },
      message: /cacheWriteMicros/,
    },
    {
      label: "negative total micros",
      cost: { ...validCost, totalMicros: -1 },
      message: /totalMicros/,
    },
    {
      label: "total below component sum",
      cost: { ...validCost, totalMicros: 2_019_133 },
      message: /totalMicros/,
    },
    {
      label: "safe total that overflows component sum",
      cost: {
        ...validCost,
        inputMicros: 9_007_199_254_740_991,
        outputMicros: 1,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 9_007_199_254_740_991,
      },
      message: /totalMicros/,
    },
  ])("rejects $label", ({ cost, message }) => {
    expect(() => validateUsageCost(cost)).toThrow(message);
  });
});
