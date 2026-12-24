import {
  findInvalidJsonValue,
  type JsonObject,
  type ProviderOptions,
  type ProviderOptionsValidationIssue,
} from "@mini-agent/core";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import { isPlainObject } from "./json.js";

export const MAX_OPENAI_RESPONSES_PROMPT_CACHE_KEY_LENGTH = 64;
export const MAX_OPENAI_RESPONSES_VENDOR_FIELD_BYTES = 8 * 1024;
export const MAX_OPENAI_RESPONSES_VENDOR_FIELD_DEPTH = 8;

export const OPENAI_RESPONSES_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
] as const;
export type OpenAIResponsesReasoningEffort =
  (typeof OPENAI_RESPONSES_REASONING_EFFORTS)[number];

export const OPENAI_RESPONSES_REASONING_SUMMARIES = [
  "auto",
  "concise",
  "detailed",
] as const;
export type OpenAIResponsesReasoningSummary =
  (typeof OPENAI_RESPONSES_REASONING_SUMMARIES)[number];

export const OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS = [
  "in_memory",
  "24h",
] as const;
export type OpenAIResponsesPromptCacheRetention =
  (typeof OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS)[number];

/** Top-level Responses fields owned by the adapter mapping. */
export const PROTECTED_OPENAI_RESPONSES_FIELDS: ReadonlySet<string> = new Set([
  "model",
  "input",
  "instructions",
  "stream",
  "store",
  "include",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "temperature",
  "top_p",
  "max_output_tokens",
  "text",
  "reasoning",
  "prompt_cache_key",
  "prompt_cache_retention",
  "previous_response_id",
  "conversation",
  "background",
  "truncation",
  "metadata",
  "user",
  "service_tier",
  "safety_identifier",
]);

const PROVIDER_OPTION_KEYS: ReadonlySet<string> = new Set([
  "reasoning",
  "promptCacheKey",
  "promptCacheRetention",
  "vendorFields",
]);

const REASONING_OPTION_KEYS: ReadonlySet<string> = new Set([
  "effort",
  "summary",
]);

function isReasoningEffort(
  value: unknown,
): value is OpenAIResponsesReasoningEffort {
  return (
    typeof value === "string" &&
    (OPENAI_RESPONSES_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

function isReasoningSummary(
  value: unknown,
): value is OpenAIResponsesReasoningSummary {
  return (
    typeof value === "string" &&
    (OPENAI_RESPONSES_REASONING_SUMMARIES as readonly string[]).includes(value)
  );
}

function isPromptCacheRetention(
  value: unknown,
): value is OpenAIResponsesPromptCacheRetention {
  return (
    typeof value === "string" &&
    (OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS as readonly string[]).includes(
      value,
    )
  );
}

function hasNonPrintableCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

export function isValidOpenAIResponsesPromptCacheKey(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_OPENAI_RESPONSES_PROMPT_CACHE_KEY_LENGTH &&
    value.trim().length > 0 &&
    !hasNonPrintableCharacters(value)
  );
}

export interface ParsedOpenAIResponsesReasoningOption {
  readonly effort?: OpenAIResponsesReasoningEffort;
  readonly summary?: OpenAIResponsesReasoningSummary;
}

/**
 * Parses a fully valid `providerOptions["openai-responses"].reasoning` entry.
 * Returns undefined when any shape rule fails so semantic checks never
 * duplicate shape diagnostics and mappers fail closed.
 */
export function parseValidOpenAIResponsesReasoningOption(
  raw: unknown,
): ParsedOpenAIResponsesReasoningOption | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!REASONING_OPTION_KEYS.has(key)) {
      return undefined;
    }
  }
  let effort: OpenAIResponsesReasoningEffort | undefined;
  if (raw.effort !== undefined) {
    if (!isReasoningEffort(raw.effort)) {
      return undefined;
    }
    effort = raw.effort;
  }
  let summary: OpenAIResponsesReasoningSummary | undefined;
  if (raw.summary !== undefined) {
    if (!isReasoningSummary(raw.summary)) {
      return undefined;
    }
    summary = raw.summary;
  }
  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}

function validateReasoningOption(
  raw: unknown,
  issues: ProviderOptionsValidationIssue[],
): void {
  if (!isPlainObject(raw)) {
    issues.push({
      path: "reasoning",
      message: "reasoning must be a JSON object.",
    });
    return;
  }
  for (const key of Object.keys(raw)) {
    if (!REASONING_OPTION_KEYS.has(key)) {
      issues.push({
        path: `reasoning.${key}`,
        message: `Unknown openai-responses reasoning option "${key}".`,
      });
    }
  }
  if (raw.effort !== undefined && !isReasoningEffort(raw.effort)) {
    issues.push({
      path: "reasoning.effort",
      message: `reasoning.effort must be one of: ${OPENAI_RESPONSES_REASONING_EFFORTS.join(", ")}.`,
    });
  }
  if (raw.summary !== undefined && !isReasoningSummary(raw.summary)) {
    issues.push({
      path: "reasoning.summary",
      message: `reasoning.summary must be one of: ${OPENAI_RESPONSES_REASONING_SUMMARIES.join(", ")}.`,
    });
  }
}

function validateVendorFields(
  value: unknown,
  issues: ProviderOptionsValidationIssue[],
): void {
  if (!isPlainObject(value)) {
    issues.push({
      path: "vendorFields",
      message:
        "vendorFields must be a JSON object of top-level request fields.",
    });
    return;
  }
  const nesting = vendorFieldNesting(value, 1, new Set());
  if (nesting === "cycle") {
    issues.push({
      path: "vendorFields",
      message: "vendorFields must not contain cyclic references.",
    });
    return;
  }
  if (nesting === "depth") {
    issues.push({
      path: "vendorFields",
      message: `vendorFields must not exceed ${MAX_OPENAI_RESPONSES_VENDOR_FIELD_DEPTH} levels of nesting.`,
    });
    return;
  }
  const jsonError = findInvalidJsonValue(value);
  if (jsonError !== undefined) {
    issues.push({
      path: "vendorFields",
      message: `vendorFields must be valid JSON: ${jsonError}.`,
    });
    return;
  }
  let serialized: string;
  try {
    const candidate = JSON.stringify(value);
    serialized = candidate ?? "";
  } catch {
    issues.push({
      path: "vendorFields",
      message: "vendorFields must be JSON-serializable.",
    });
    return;
  }
  if (
    Buffer.byteLength(serialized, "utf8") >
    MAX_OPENAI_RESPONSES_VENDOR_FIELD_BYTES
  ) {
    issues.push({
      path: "vendorFields",
      message: `vendorFields must not exceed ${MAX_OPENAI_RESPONSES_VENDOR_FIELD_BYTES} bytes.`,
    });
  }
  for (const key of Object.keys(value)) {
    if (PROTECTED_OPENAI_RESPONSES_FIELDS.has(key)) {
      issues.push({
        path: `vendorFields.${key}`,
        message: `vendorFields cannot set protocol-owned field "${key}".`,
      });
    }
  }
}

function vendorFieldNesting(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): "depth" | "cycle" | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  if (depth > MAX_OPENAI_RESPONSES_VENDOR_FIELD_DEPTH) {
    return "depth";
  }
  if (ancestors.has(value)) {
    return "cycle";
  }
  ancestors.add(value);
  const entries = Array.isArray(value)
    ? value
    : Object.values(value as Record<string, unknown>);
  for (const entry of entries) {
    const result = vendorFieldNesting(entry, depth + 1, ancestors);
    if (result !== undefined) {
      ancestors.delete(value);
      return result;
    }
  }
  ancestors.delete(value);
  return undefined;
}

/**
 * Validates adapter-owned `providerOptions["openai-responses"]`. Paths are
 * relative to the adapter entry; core prefixes `providerOptions.openai-responses.`
 * and reports `invalid_provider_options`.
 */
export function validateOpenAIResponsesProviderOptions(
  options: JsonObject,
): readonly ProviderOptionsValidationIssue[] {
  const issues: ProviderOptionsValidationIssue[] = [];
  for (const key of Object.keys(options)) {
    if (!PROVIDER_OPTION_KEYS.has(key)) {
      issues.push({
        path: key,
        message: `Unknown openai-responses provider option "${key}".`,
      });
    }
  }
  if (options.reasoning !== undefined) {
    validateReasoningOption(options.reasoning, issues);
  }
  if (
    options.promptCacheKey !== undefined &&
    !isValidOpenAIResponsesPromptCacheKey(options.promptCacheKey)
  ) {
    issues.push({
      path: "promptCacheKey",
      message: `promptCacheKey must be 1-${MAX_OPENAI_RESPONSES_PROMPT_CACHE_KEY_LENGTH} printable characters and must not be blank.`,
    });
  }
  if (
    options.promptCacheRetention !== undefined &&
    !isPromptCacheRetention(options.promptCacheRetention)
  ) {
    issues.push({
      path: "promptCacheRetention",
      message: `promptCacheRetention must be one of: ${OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS.join(", ")}.`,
    });
  }
  if (options.vendorFields !== undefined) {
    validateVendorFields(options.vendorFields, issues);
  }
  return issues;
}

export interface ResolvedOpenAIResponsesProviderOptions {
  readonly promptCacheKey?: string;
  readonly promptCacheRetention?: OpenAIResponsesPromptCacheRetention;
  readonly vendorFields?: JsonObject;
}

/**
 * Resolves fully valid adapter options for request mapping. Invalid values are
 * omitted (fail closed); preflight reports the path-named diagnostics.
 */
export function resolveOpenAIResponsesProviderOptions(
  providerOptions: ProviderOptions | undefined,
  adapterName = OPENAI_RESPONSES_ADAPTER_ID,
): ResolvedOpenAIResponsesProviderOptions {
  const raw = providerOptions?.[adapterName];
  const entry = isPlainObject(raw) ? raw : undefined;
  const promptCacheKey = isValidOpenAIResponsesPromptCacheKey(
    entry?.promptCacheKey,
  )
    ? entry.promptCacheKey
    : undefined;
  const promptCacheRetention = isPromptCacheRetention(
    entry?.promptCacheRetention,
  )
    ? entry.promptCacheRetention
    : undefined;
  let vendorFields: JsonObject | undefined;
  if (entry?.vendorFields !== undefined) {
    const issues: ProviderOptionsValidationIssue[] = [];
    validateVendorFields(entry.vendorFields, issues);
    if (issues.length === 0 && isPlainObject(entry.vendorFields)) {
      vendorFields = entry.vendorFields;
    }
  }
  return {
    ...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
    ...(promptCacheRetention !== undefined ? { promptCacheRetention } : {}),
    ...(vendorFields !== undefined ? { vendorFields } : {}),
  };
}
