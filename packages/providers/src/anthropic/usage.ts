import type { ProviderError, Usage } from "@mini-agent/core";

export type JsonRecord = Record<string, unknown>;

export type AnthropicUsageFail = (message: string) => ProviderError;

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parsed Anthropic usage fields; omitted fields were not reported yet. */
export interface AnthropicUsageSnapshot {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly thinkingTokens?: number;
}

function readRequiredToken(
  raw: JsonRecord,
  key: string,
  fail: AnthropicUsageFail,
): number | undefined {
  if (!Object.hasOwn(raw, key) || raw[key] === undefined) {
    return undefined;
  }
  const value = raw[key];
  if (!isNonNegativeSafeInteger(value)) {
    throw fail(`Provider response contained an invalid ${key} token count.`);
  }
  return value;
}

function readNullableToken(
  raw: JsonRecord,
  key: string,
  fail: AnthropicUsageFail,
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
  fail: AnthropicUsageFail,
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

/**
 * Parses one Anthropic usage object (from `message_start` or
 * `message_delta`). Optional cache_creation and thinking-token breakdowns are
 * validated without rejecting additive fields.
 */
export function parseAnthropicUsage(
  raw: unknown,
  fail: AnthropicUsageFail,
): AnthropicUsageSnapshot {
  if (!isJsonRecord(raw)) {
    throw fail("Provider response contained an invalid usage field.");
  }

  const inputTokens = readRequiredToken(raw, "input_tokens", fail);
  const outputTokens = readRequiredToken(raw, "output_tokens", fail);
  const cacheCreationInputTokens = readNullableToken(
    raw,
    "cache_creation_input_tokens",
    fail,
  );
  const cacheReadInputTokens = readNullableToken(
    raw,
    "cache_read_input_tokens",
    fail,
  );

  const cacheCreation = readOptionalRecord(raw, "cache_creation", fail);
  let cacheCreationBreakdownTotal: number | undefined;
  if (cacheCreation !== undefined) {
    const ephemeral5m = readNullableToken(
      cacheCreation,
      "ephemeral_5m_input_tokens",
      fail,
    );
    const ephemeral1h = readNullableToken(
      cacheCreation,
      "ephemeral_1h_input_tokens",
      fail,
    );
    if (ephemeral5m !== undefined || ephemeral1h !== undefined) {
      cacheCreationBreakdownTotal = addTokens(
        ephemeral5m ?? 0,
        ephemeral1h ?? 0,
        fail,
      );
    }
  }
  const effectiveCacheCreationInputTokens =
    cacheCreationInputTokens ?? cacheCreationBreakdownTotal;

  const outputDetails = readOptionalRecord(raw, "output_tokens_details", fail);
  const thinkingTokens =
    outputDetails === undefined
      ? undefined
      : readNullableToken(outputDetails, "thinking_tokens", fail);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    effectiveCacheCreationInputTokens === undefined &&
    cacheReadInputTokens === undefined &&
    thinkingTokens === undefined
  ) {
    throw fail("Provider response contained an empty usage object.");
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(effectiveCacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: effectiveCacheCreationInputTokens }
      : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
  };
}

/**
 * Merges cumulative Anthropic usage snapshots. `message_delta.usage` values
 * are cumulative totals per the Anthropic SDK, so later present fields replace
 * earlier ones rather than being added.
 */
export function mergeAnthropicUsage(
  previous: AnthropicUsageSnapshot | undefined,
  next: AnthropicUsageSnapshot,
): AnthropicUsageSnapshot {
  return { ...previous, ...next };
}

function addTokens(
  left: number,
  right: number,
  fail: AnthropicUsageFail,
): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) {
    throw fail("Provider response usage token total exceeds safe bounds.");
  }
  return sum;
}

/**
 * Maps the merged Anthropic snapshot onto core `Usage`.
 *
 * Core convention treats optional cache token fields as breakdowns of the
 * total input tokens (as OpenAI `prompt_tokens` does). Anthropic reports
 * `input_tokens` excluding cache tokens, so normalized `inputTokens` is
 * `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`, and
 * `totalTokens` is `inputTokens + outputTokens`.
 */
export function anthropicUsageToUsage(
  snapshot: AnthropicUsageSnapshot,
  fail: AnthropicUsageFail,
): Usage {
  let inputTokens = snapshot.inputTokens ?? 0;
  if (snapshot.cacheCreationInputTokens !== undefined) {
    inputTokens = addTokens(
      inputTokens,
      snapshot.cacheCreationInputTokens,
      fail,
    );
  }
  if (snapshot.cacheReadInputTokens !== undefined) {
    inputTokens = addTokens(inputTokens, snapshot.cacheReadInputTokens, fail);
  }
  const outputTokens = snapshot.outputTokens ?? 0;
  const totalTokens = addTokens(inputTokens, outputTokens, fail);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(snapshot.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: snapshot.cacheReadInputTokens }
      : {}),
    ...(snapshot.cacheCreationInputTokens !== undefined
      ? { cacheWriteInputTokens: snapshot.cacheCreationInputTokens }
      : {}),
    ...(snapshot.thinkingTokens !== undefined
      ? { reasoningTokens: snapshot.thinkingTokens }
      : {}),
    source: "provider",
  };
}
