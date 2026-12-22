import {
  findInvalidJsonValue,
  type JsonObject,
  type ProviderOptions,
  type ProviderOptionsValidationIssue,
} from "@mini-agent/core";
import type {
  OpenAICompatibleDialectDefinition,
  OpenAICompatibleMaxTokensField,
} from "./dialects.js";
import { isJsonRecord } from "./usage.js";

export const MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_BYTES = 8 * 1024;
export const MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_DEPTH = 8;

const REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type OpenAICompatibleReasoningEffort =
  (typeof REASONING_EFFORTS)[number];

const MAX_TOKENS_FIELDS: readonly OpenAICompatibleMaxTokensField[] = [
  "max_completion_tokens",
  "max_tokens",
];

/** Top-level Chat Completions fields owned by the adapter mapping. */
export const PROTECTED_OPENAI_COMPATIBLE_FIELDS: ReadonlySet<string> = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "temperature",
  "top_p",
  "stop",
  "seed",
  "max_tokens",
  "max_completion_tokens",
  "response_format",
  "n",
  "reasoning_effort",
  "prompt_cache_key",
  "prompt_cache_retention",
  "prompt_cache_options",
  "cache_control",
  "input",
  "encoding_format",
  "dimensions",
]);

const PROVIDER_OPTION_KEYS = new Set([
  "streamUsage",
  "reasoningEffort",
  "maxTokensField",
  "vendorFields",
]);

function isReasoningEffort(
  value: unknown,
): value is OpenAICompatibleReasoningEffort {
  return (
    typeof value === "string" &&
    (REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

function isMaxTokensField(
  value: unknown,
): value is OpenAICompatibleMaxTokensField {
  return (
    typeof value === "string" &&
    (MAX_TOKENS_FIELDS as readonly string[]).includes(value)
  );
}

export function validateOpenAICompatibleProviderOptions(
  options: JsonObject,
  dialect?: OpenAICompatibleDialectDefinition,
): readonly ProviderOptionsValidationIssue[] {
  const issues: ProviderOptionsValidationIssue[] = [];
  for (const key of Object.keys(options)) {
    if (!PROVIDER_OPTION_KEYS.has(key)) {
      issues.push({
        path: key,
        message: `Unknown openai-compatible provider option "${key}".`,
      });
    }
  }

  if (
    options.streamUsage !== undefined &&
    typeof options.streamUsage !== "boolean"
  ) {
    issues.push({
      path: "streamUsage",
      message: "streamUsage must be a boolean.",
    });
  }

  if (
    options.reasoningEffort !== undefined &&
    !isReasoningEffort(options.reasoningEffort)
  ) {
    issues.push({
      path: "reasoningEffort",
      message: `reasoningEffort must be one of: ${REASONING_EFFORTS.join(", ")}.`,
    });
  }

  if (
    options.maxTokensField !== undefined &&
    !isMaxTokensField(options.maxTokensField)
  ) {
    issues.push({
      path: "maxTokensField",
      message: `maxTokensField must be one of: ${MAX_TOKENS_FIELDS.join(", ")}.`,
    });
  }

  if (options.vendorFields !== undefined) {
    validateVendorFields(options.vendorFields, issues);
  }

  if (dialect?.validateProviderOptions !== undefined) {
    issues.push(...dialect.validateProviderOptions(options));
  }

  return issues;
}

function validateVendorFields(
  value: unknown,
  issues: ProviderOptionsValidationIssue[],
): void {
  if (!isJsonRecord(value)) {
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
      message: `vendorFields must not exceed ${MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_DEPTH} levels of nesting.`,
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
    MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_BYTES
  ) {
    issues.push({
      path: "vendorFields",
      message: `vendorFields must not exceed ${MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_BYTES} bytes.`,
    });
  }
  for (const key of Object.keys(value)) {
    if (PROTECTED_OPENAI_COMPATIBLE_FIELDS.has(key)) {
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
  if (depth > MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_DEPTH) {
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

export interface ResolvedOpenAICompatibleProviderOptions {
  readonly streamUsage: boolean;
  readonly reasoningEffort?: OpenAICompatibleReasoningEffort;
  readonly maxTokensField: OpenAICompatibleMaxTokensField;
  readonly vendorFields?: JsonObject;
}

export function resolveOpenAICompatibleProviderOptions(
  providerOptions: ProviderOptions | undefined,
  dialect: OpenAICompatibleDialectDefinition,
): ResolvedOpenAICompatibleProviderOptions {
  const raw = providerOptions?.["openai-compatible"];
  const entry = isJsonRecord(raw) ? raw : undefined;
  const streamUsage =
    typeof entry?.streamUsage === "boolean"
      ? entry.streamUsage
      : dialect.defaultStreamUsage;
  const maxTokensField = isMaxTokensField(entry?.maxTokensField)
    ? entry.maxTokensField
    : dialect.defaultMaxTokensField;
  const reasoningEffort = isReasoningEffort(entry?.reasoningEffort)
    ? entry.reasoningEffort
    : undefined;
  const vendorFields =
    entry?.vendorFields !== undefined && isJsonRecord(entry.vendorFields)
      ? (entry.vendorFields as JsonObject)
      : undefined;
  return {
    streamUsage,
    maxTokensField,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(vendorFields !== undefined ? { vendorFields } : {}),
  };
}
