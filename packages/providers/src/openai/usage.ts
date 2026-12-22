import type { ProviderError, Usage } from "@mini-agent/core";

export type OpenAICompatibleFail = (message: string) => ProviderError;

export type JsonRecord = Record<string, unknown>;

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readOptionalDetailRecord(
  value: unknown,
  fail: OpenAICompatibleFail,
  label: string,
): JsonRecord | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isJsonRecord(value)) {
    throw fail(`Provider response contained an invalid ${label} field.`);
  }
  return value;
}

function readOptionalTokenDetail(
  value: unknown,
  fail: OpenAICompatibleFail,
  label: string,
): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isNonNegativeSafeInteger(value)) {
    throw fail(`Provider response contained an invalid ${label} token count.`);
  }
  return value;
}

function readRequiredToken(
  value: unknown,
  fail: OpenAICompatibleFail,
  label: string,
): number {
  if (!isNonNegativeSafeInteger(value)) {
    throw fail(`Provider response contained an invalid ${label} token count.`);
  }
  return value;
}

/** Normalizes Chat Completions prompt/completion/cache/reasoning usage. */
export function normalizeChatUsage(
  raw: JsonRecord,
  fail: OpenAICompatibleFail,
): Usage {
  const inputTokens = readRequiredToken(
    raw.prompt_tokens,
    fail,
    "prompt_tokens",
  );
  const outputTokens = readRequiredToken(
    raw.completion_tokens,
    fail,
    "completion_tokens",
  );
  let totalTokens = inputTokens + outputTokens;
  if (raw.total_tokens !== undefined && raw.total_tokens !== null) {
    totalTokens = readRequiredToken(raw.total_tokens, fail, "total_tokens");
  }

  const promptDetails = readOptionalDetailRecord(
    raw.prompt_tokens_details,
    fail,
    "prompt_tokens_details",
  );
  const completionDetails = readOptionalDetailRecord(
    raw.completion_tokens_details,
    fail,
    "completion_tokens_details",
  );

  const cacheReadInputTokens = readOptionalTokenDetail(
    promptDetails?.cached_tokens,
    fail,
    "cached_tokens",
  );
  const cacheWriteInputTokens = readOptionalTokenDetail(
    promptDetails?.cache_write_tokens,
    fail,
    "cache_write_tokens",
  );
  const reasoningTokens = readOptionalTokenDetail(
    completionDetails?.reasoning_tokens,
    fail,
    "reasoning_tokens",
  );

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    source: "provider",
  };
}

export function usageEquals(left: Usage, right: Usage): boolean {
  return (
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.totalTokens === right.totalTokens &&
    left.cacheReadInputTokens === right.cacheReadInputTokens &&
    left.cacheWriteInputTokens === right.cacheWriteInputTokens &&
    left.reasoningTokens === right.reasoningTokens &&
    left.source === right.source
  );
}
