import type { Usage, UsageSource } from "./types.js";

export interface UsagePricing {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  currency: string;
}

export interface UsageCost {
  currency: string;
  inputMicros: number;
  outputMicros: number;
  cacheReadMicros: number;
  cacheWriteMicros: number;
  totalMicros: number;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export function addUsage(left: Usage, right: Usage): Usage {
  const result: Usage = {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };

  addOptionalUsageField(result, left, right, "cacheReadInputTokens");
  addOptionalUsageField(result, left, right, "cacheWriteInputTokens");
  addOptionalUsageField(result, left, right, "reasoningTokens");

  const source = combineUsageSource(left.source, right.source);
  if (source !== undefined) {
    result.source = source;
  }

  return result;
}

/**
 * Computes estimated monetary cost in integer micro-units from token usage and
 * per-million pricing. Each token is worth `rate` micros because one currency
 * unit is 1,000,000 micros and the rate is per 1,000,000 tokens. Every
 * component is rounded half-up before totals are summed.
 */
export function computeUsageCost(
  usage: Usage,
  pricing: UsagePricing,
): UsageCost {
  assertUsageForCost(usage);
  assertPricingForCost(pricing);

  const inputMicros = multiplyTokensByRate(
    usage.inputTokens,
    pricing.inputPerMillion,
    "inputMicros",
  );
  const outputMicros = multiplyTokensByRate(
    usage.outputTokens,
    pricing.outputPerMillion,
    "outputMicros",
  );
  const cacheReadMicros = multiplyTokensByRate(
    usage.cacheReadInputTokens ?? 0,
    pricing.cacheReadPerMillion ?? 0,
    "cacheReadMicros",
  );
  const cacheWriteMicros = multiplyTokensByRate(
    usage.cacheWriteInputTokens ?? 0,
    pricing.cacheWritePerMillion ?? 0,
    "cacheWriteMicros",
  );
  const totalMicros = sumSafeMicros(
    [inputMicros, outputMicros, cacheReadMicros, cacheWriteMicros],
    "UsageCost.totalMicros",
  );

  return {
    currency: pricing.currency,
    inputMicros,
    outputMicros,
    cacheReadMicros,
    cacheWriteMicros,
    totalMicros,
  };
}

/**
 * Validates a persisted/external usage cost. Every micro field must be a
 * non-negative safe integer, the total must equal the sum of components
 * without overflowing, and an optional expected currency must match.
 */
export function validateUsageCost(
  cost: unknown,
  expectedCurrency?: string,
): UsageCost {
  if (!isRecord(cost)) {
    throw new TypeError("UsageCost must be an object.");
  }

  const currency = cost.currency;
  if (typeof currency !== "string" || currency.trim() === "") {
    throw new RangeError("UsageCost.currency must be a non-empty string.");
  }
  if (expectedCurrency !== undefined) {
    assertCurrency(expectedCurrency, "Expected currency");
    if (currency !== expectedCurrency) {
      throw new RangeError(
        `UsageCost currency "${currency}" does not match expected currency "${expectedCurrency}".`,
      );
    }
  }

  const inputMicros = requireNonNegativeSafeInteger(
    cost.inputMicros,
    "UsageCost.inputMicros",
  );
  const outputMicros = requireNonNegativeSafeInteger(
    cost.outputMicros,
    "UsageCost.outputMicros",
  );
  const cacheReadMicros = requireNonNegativeSafeInteger(
    cost.cacheReadMicros,
    "UsageCost.cacheReadMicros",
  );
  const cacheWriteMicros = requireNonNegativeSafeInteger(
    cost.cacheWriteMicros,
    "UsageCost.cacheWriteMicros",
  );
  const totalMicros = requireNonNegativeSafeInteger(
    cost.totalMicros,
    "UsageCost.totalMicros",
  );

  const expectedTotal = sumSafeMicros(
    [inputMicros, outputMicros, cacheReadMicros, cacheWriteMicros],
    "UsageCost.totalMicros",
  );
  if (totalMicros !== expectedTotal) {
    throw new RangeError(
      `UsageCost.totalMicros (${totalMicros}) must equal the component sum (${expectedTotal}).`,
    );
  }

  return cost as unknown as UsageCost;
}

function addOptionalUsageField(
  result: Usage,
  left: Usage,
  right: Usage,
  field: "cacheReadInputTokens" | "cacheWriteInputTokens" | "reasoningTokens",
): void {
  const leftValue = left[field];
  const rightValue = right[field];
  if (leftValue === undefined && rightValue === undefined) {
    return;
  }
  result[field] = (leftValue ?? 0) + (rightValue ?? 0);
}

function combineUsageSource(
  left: UsageSource | undefined,
  right: UsageSource | undefined,
): UsageSource | undefined {
  if (left === "estimated" || right === "estimated") {
    return "estimated";
  }
  if (left !== undefined || right !== undefined) {
    return "provider";
  }
  return undefined;
}

function assertUsageForCost(usage: Usage): void {
  if (!isRecord(usage)) {
    throw new TypeError("Usage must be an object.");
  }
  requireNonNegativeSafeInteger(usage.inputTokens, "usage.inputTokens");
  requireNonNegativeSafeInteger(usage.outputTokens, "usage.outputTokens");
  requireNonNegativeSafeInteger(usage.totalTokens, "usage.totalTokens");
  requireOptionalNonNegativeSafeInteger(
    usage.cacheReadInputTokens,
    "usage.cacheReadInputTokens",
  );
  requireOptionalNonNegativeSafeInteger(
    usage.cacheWriteInputTokens,
    "usage.cacheWriteInputTokens",
  );
  requireOptionalNonNegativeSafeInteger(
    usage.reasoningTokens,
    "usage.reasoningTokens",
  );
  if (
    usage.source !== undefined &&
    usage.source !== "provider" &&
    usage.source !== "estimated"
  ) {
    throw new RangeError(
      'usage.source must be "provider" or "estimated" when present.',
    );
  }
}

function assertPricingForCost(pricing: UsagePricing): void {
  if (!isRecord(pricing)) {
    throw new TypeError("Pricing must be an object.");
  }
  assertCurrency(pricing.currency, "pricing.currency");
  requireFiniteNonNegative(pricing.inputPerMillion, "pricing.inputPerMillion");
  requireFiniteNonNegative(
    pricing.outputPerMillion,
    "pricing.outputPerMillion",
  );
  if (pricing.cacheReadPerMillion !== undefined) {
    requireFiniteNonNegative(
      pricing.cacheReadPerMillion,
      "pricing.cacheReadPerMillion",
    );
  }
  if (pricing.cacheWritePerMillion !== undefined) {
    requireFiniteNonNegative(
      pricing.cacheWritePerMillion,
      "pricing.cacheWritePerMillion",
    );
  }
}

function assertCurrency(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RangeError(`${label} must be a non-empty string.`);
  }
}

function requireNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function requireOptionalNonNegativeSafeInteger(
  value: unknown,
  label: string,
): void {
  if (value !== undefined) {
    requireNonNegativeSafeInteger(value, label);
  }
}

function requireFiniteNonNegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number.`);
  }
  return value;
}

function multiplyTokensByRate(
  tokens: number,
  rate: number,
  label: string,
): number {
  if (tokens === 0 || rate === 0) {
    return 0;
  }

  const { digits, exponent } = decimalParts(rate);
  const numerator = BigInt(tokens) * digits;
  let rounded: bigint;
  if (exponent >= 0) {
    rounded = numerator * 10n ** BigInt(exponent);
  } else {
    const denominator = 10n ** BigInt(-exponent);
    // Half-up for non-negative rationals: floor(n / d + 1 / 2).
    rounded = (2n * numerator + denominator) / (2n * denominator);
  }

  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      `${label} exceeds the maximum safe integer micro-unit value.`,
    );
  }
  return Number(rounded);
}

function decimalParts(value: number): { digits: bigint; exponent: number } {
  // Number#toString returns the shortest decimal that round-trips to the same
  // IEEE-754 value, keeping decimal pricing rates exact for micro rounding.
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) {
    throw new RangeError(`Invalid pricing rate: ${String(value)}.`);
  }
  const whole = match[1] ?? "";
  const fraction = match[2] ?? "";
  const scientificExponent = Number(match[3] ?? "0");
  return {
    digits: BigInt(`${whole}${fraction}`),
    exponent: scientificExponent - fraction.length,
  };
}

function sumSafeMicros(values: readonly number[], label: string): number {
  let sum = 0n;
  for (const value of values) {
    sum += BigInt(value);
  }
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      `${label} exceeds the maximum safe integer micro-unit value.`,
    );
  }
  return Number(sum);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
