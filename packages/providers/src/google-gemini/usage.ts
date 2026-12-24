import type { ProviderError, Usage } from "@mini-agent/core";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
} from "./json.js";

export type GoogleGeminiUsageFail = (message: string) => ProviderError;

export interface GoogleGeminiUsageSnapshot {
  readonly promptTokenCount?: number;
  readonly candidatesTokenCount?: number;
  readonly totalTokenCount?: number;
  readonly toolUsePromptTokenCount?: number;
  readonly thoughtsTokenCount?: number;
  readonly cachedContentTokenCount?: number;
}

const TOKEN_FIELDS = [
  "promptTokenCount",
  "candidatesTokenCount",
  "totalTokenCount",
  "toolUsePromptTokenCount",
  "thoughtsTokenCount",
  "cachedContentTokenCount",
] as const satisfies readonly (keyof GoogleGeminiUsageSnapshot)[];

function readOptionalToken(
  raw: JsonRecord,
  key: (typeof TOKEN_FIELDS)[number],
  fail: GoogleGeminiUsageFail,
): number | undefined {
  if (!Object.hasOwn(raw, key) || raw[key] === undefined) {
    return undefined;
  }
  const value = raw[key];
  if (!isNonNegativeSafeInteger(value)) {
    throw fail(
      `Google Gemini response contained an invalid ${key} token count.`,
    );
  }
  return value;
}

/**
 * Parses one cumulative Gemini `usageMetadata` snapshot. Optional fields may
 * be omitted; present fields must be non-negative safe integers. Additive
 * fields (for example token detail arrays) are ignored.
 */
export function parseGoogleGeminiUsage(
  raw: unknown,
  fail: GoogleGeminiUsageFail,
): GoogleGeminiUsageSnapshot {
  if (!isJsonRecord(raw)) {
    throw fail(
      "Google Gemini response contained an invalid usageMetadata field.",
    );
  }
  const promptTokenCount = readOptionalToken(raw, "promptTokenCount", fail);
  const candidatesTokenCount = readOptionalToken(
    raw,
    "candidatesTokenCount",
    fail,
  );
  const totalTokenCount = readOptionalToken(raw, "totalTokenCount", fail);
  const toolUsePromptTokenCount = readOptionalToken(
    raw,
    "toolUsePromptTokenCount",
    fail,
  );
  const thoughtsTokenCount = readOptionalToken(raw, "thoughtsTokenCount", fail);
  const cachedContentTokenCount = readOptionalToken(
    raw,
    "cachedContentTokenCount",
    fail,
  );
  return {
    ...(promptTokenCount !== undefined ? { promptTokenCount } : {}),
    ...(candidatesTokenCount !== undefined ? { candidatesTokenCount } : {}),
    ...(totalTokenCount !== undefined ? { totalTokenCount } : {}),
    ...(toolUsePromptTokenCount !== undefined
      ? { toolUsePromptTokenCount }
      : {}),
    ...(thoughtsTokenCount !== undefined ? { thoughtsTokenCount } : {}),
    ...(cachedContentTokenCount !== undefined
      ? { cachedContentTokenCount }
      : {}),
  };
}

/** Merges cumulative snapshots: later present fields replace earlier values. */
export function mergeGoogleGeminiUsage(
  previous: GoogleGeminiUsageSnapshot | undefined,
  next: GoogleGeminiUsageSnapshot,
): GoogleGeminiUsageSnapshot {
  return { ...previous, ...next };
}

export function hasGoogleGeminiUsage(
  snapshot: GoogleGeminiUsageSnapshot | undefined,
): boolean {
  return (
    snapshot !== undefined &&
    TOKEN_FIELDS.some((field) => snapshot[field] !== undefined)
  );
}

function addTokens(
  left: number,
  right: number,
  fail: GoogleGeminiUsageFail,
): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) {
    throw fail("Google Gemini response usage token total exceeds safe bounds.");
  }
  return sum;
}

/**
 * Maps the latest cumulative snapshot onto core `Usage`.
 *
 * Input tokens include prompt and tool-use prompt counts. Output tokens
 * include candidate and thought counts. Cache hits are a subset of prompt
 * tokens; malformed snapshots fail closed.
 */
export function googleGeminiUsageToUsage(
  snapshot: GoogleGeminiUsageSnapshot,
  fail: GoogleGeminiUsageFail,
): Usage {
  if (snapshot.cachedContentTokenCount !== undefined) {
    if (snapshot.promptTokenCount === undefined) {
      throw fail(
        "Google Gemini response reported cachedContentTokenCount without promptTokenCount.",
      );
    }
    if (snapshot.cachedContentTokenCount > snapshot.promptTokenCount) {
      throw fail(
        "Google Gemini response cachedContentTokenCount exceeded promptTokenCount.",
      );
    }
  }

  const inputTokens = addTokens(
    snapshot.promptTokenCount ?? 0,
    snapshot.toolUsePromptTokenCount ?? 0,
    fail,
  );
  const outputTokens = addTokens(
    snapshot.candidatesTokenCount ?? 0,
    snapshot.thoughtsTokenCount ?? 0,
    fail,
  );
  const totalTokens =
    snapshot.totalTokenCount ?? addTokens(inputTokens, outputTokens, fail);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(snapshot.cachedContentTokenCount !== undefined
      ? { cacheReadInputTokens: snapshot.cachedContentTokenCount }
      : {}),
    ...(snapshot.thoughtsTokenCount !== undefined
      ? { reasoningTokens: snapshot.thoughtsTokenCount }
      : {}),
    source: "provider",
  };
}
