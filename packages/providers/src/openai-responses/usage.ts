import type { ProviderError, Usage } from "@mini-agent/core";

export type JsonRecord = Record<string, unknown>;
export type OpenAIResponsesUsageFail = (message: string) => ProviderError;

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readRequiredToken(
  raw: JsonRecord,
  key: string,
  fail: OpenAIResponsesUsageFail,
): number {
  const value = raw[key];
  if (!isNonNegativeSafeInteger(value)) {
    throw fail(`Provider response contained an invalid ${key} token count.`);
  }
  return value;
}

function readOptionalToken(
  raw: JsonRecord,
  key: string,
  fail: OpenAIResponsesUsageFail,
): number | undefined {
  if (!Object.hasOwn(raw, key) || raw[key] === undefined || raw[key] === null) {
    return undefined;
  }
  const value = raw[key];
  if (!isNonNegativeSafeInteger(value)) {
    throw fail(`Provider response contained an invalid ${key} token count.`);
  }
  return value;
}

function readOptionalRecord(
  raw: JsonRecord,
  key: string,
  fail: OpenAIResponsesUsageFail,
): JsonRecord | undefined {
  if (!Object.hasOwn(raw, key) || raw[key] === undefined || raw[key] === null) {
    return undefined;
  }
  const value = raw[key];
  if (!isJsonRecord(value)) {
    throw fail(`Provider response contained an invalid ${key} field.`);
  }
  return value;
}

function addTokens(
  left: number,
  right: number,
  fail: OpenAIResponsesUsageFail,
): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) {
    throw fail("Provider response usage token total exceeds safe bounds.");
  }
  return sum;
}

/**
 * Normalizes a Responses API usage object. Cached and reasoning token counts
 * are detail breakdowns of their parent totals and must not exceed them.
 */
export function normalizeOpenAIResponsesUsage(
  raw: unknown,
  fail: OpenAIResponsesUsageFail,
): Usage {
  if (!isJsonRecord(raw)) {
    throw fail("Provider response contained an invalid usage field.");
  }

  const inputTokens = readRequiredToken(raw, "input_tokens", fail);
  const outputTokens = readRequiredToken(raw, "output_tokens", fail);
  const reportedTotalTokens = readOptionalToken(raw, "total_tokens", fail);

  const inputDetails = readOptionalRecord(raw, "input_tokens_details", fail);
  const outputDetails = readOptionalRecord(raw, "output_tokens_details", fail);
  const cachedTokens =
    inputDetails === undefined
      ? undefined
      : readOptionalToken(inputDetails, "cached_tokens", fail);
  const reasoningTokens =
    outputDetails === undefined
      ? undefined
      : readOptionalToken(outputDetails, "reasoning_tokens", fail);

  if (cachedTokens !== undefined && cachedTokens > inputTokens) {
    throw fail("Provider response cached token count exceeded input tokens.");
  }
  if (reasoningTokens !== undefined && reasoningTokens > outputTokens) {
    throw fail(
      "Provider response reasoning token count exceeded output tokens.",
    );
  }

  const totalTokens =
    reportedTotalTokens ?? addTokens(inputTokens, outputTokens, fail);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedTokens !== undefined
      ? { cacheReadInputTokens: cachedTokens }
      : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    source: "provider",
  };
}
