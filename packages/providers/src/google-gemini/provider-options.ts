import {
  findInvalidJsonValue,
  type JsonObject,
  type ProviderOptions,
  type ProviderOptionsValidationIssue,
} from "@mini-agent/core";
import {
  isValidGoogleGeminiCachedContentName,
  validateGoogleGeminiCachedContentOption,
} from "./caching.js";
import { GOOGLE_GEMINI_ADAPTER_ID } from "./constants.js";
import { isJsonRecord, utf8ByteLength } from "./json.js";
import {
  type GoogleGeminiThinkingConfigOption,
  parseGoogleGeminiThinkingConfigOption,
  validateGoogleGeminiThinkingConfigOption,
} from "./thinking.js";

export const MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES = 8 * 1024;
export const MAX_GOOGLE_GEMINI_VENDOR_FIELD_DEPTH = 8;

export const GOOGLE_GEMINI_SAFETY_CATEGORIES = [
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
  "HARM_CATEGORY_CIVIC_INTEGRITY",
] as const;
export type GoogleGeminiSafetyCategory =
  (typeof GOOGLE_GEMINI_SAFETY_CATEGORIES)[number];

export const GOOGLE_GEMINI_SAFETY_THRESHOLDS = [
  "BLOCK_LOW_AND_ABOVE",
  "BLOCK_MEDIUM_AND_ABOVE",
  "BLOCK_ONLY_HIGH",
  "BLOCK_NONE",
  "OFF",
] as const;
export type GoogleGeminiSafetyThreshold =
  (typeof GOOGLE_GEMINI_SAFETY_THRESHOLDS)[number];

export interface GoogleGeminiSafetySetting {
  readonly category: GoogleGeminiSafetyCategory;
  readonly threshold: GoogleGeminiSafetyThreshold;
}

/**
 * Adapter-owned `providerOptions["google-gemini"]` allowlist. The foundation
 * supports safety settings and bounded vendor pass-through fields; later
 * Stage 7 tickets extend this list for thinking/caching options.
 */
export const GOOGLE_GEMINI_PROVIDER_OPTION_KEYS = [
  "safetySettings",
  "vendorFields",
  "thinkingConfig",
  "cachedContent",
] as const;
const PROVIDER_OPTION_KEY_SET: ReadonlySet<string> = new Set(
  GOOGLE_GEMINI_PROVIDER_OPTION_KEYS,
);

/**
 * Top-level fields owned by the Gemini GenerateContent request mapping.
 * Both REST camelCase and proto JSON snake_case spellings are reserved so
 * vendor fields cannot smuggle or override wire fields. `__proto__` is also
 * reserved to keep safe top-level body merges from touching prototypes.
 */
export const PROTECTED_GOOGLE_GEMINI_REQUEST_FIELDS: ReadonlySet<string> =
  new Set([
    "model",
    "contents",
    "systemInstruction",
    "system_instruction",
    "tools",
    "toolConfig",
    "tool_config",
    "toolChoice",
    "tool_choice",
    "responseFormat",
    "response_format",
    "stream",
    "streamOptions",
    "stream_options",
    "store",
    "serviceTier",
    "service_tier",
    "generationConfig",
    "generation_config",
    "safetySettings",
    "safety_settings",
    "cachedContent",
    "cached_content",
    "labels",
    "__proto__",
  ]);
export const PROTECTED_GOOGLE_GEMINI_FIELDS =
  PROTECTED_GOOGLE_GEMINI_REQUEST_FIELDS;

const SAFETY_CATEGORY_SET: ReadonlySet<string> = new Set(
  GOOGLE_GEMINI_SAFETY_CATEGORIES,
);
const SAFETY_THRESHOLD_SET: ReadonlySet<string> = new Set(
  GOOGLE_GEMINI_SAFETY_THRESHOLDS,
);

function isSafetyCategory(value: unknown): value is GoogleGeminiSafetyCategory {
  return typeof value === "string" && SAFETY_CATEGORY_SET.has(value);
}

function isSafetyThreshold(
  value: unknown,
): value is GoogleGeminiSafetyThreshold {
  return typeof value === "string" && SAFETY_THRESHOLD_SET.has(value);
}

function validateSafetySettings(
  value: unknown,
  issues: ProviderOptionsValidationIssue[],
): void {
  if (!Array.isArray(value)) {
    issues.push({
      path: "safetySettings",
      message: "safetySettings must be an array of safety settings.",
    });
    return;
  }

  const seenCategories = new Set<string>();
  for (const [index, rawEntry] of value.entries()) {
    const entryPath = `safetySettings.${index}`;
    if (!isJsonRecord(rawEntry)) {
      issues.push({
        path: entryPath,
        message:
          "Each safetySettings entry must be a JSON object with category and threshold.",
      });
      continue;
    }

    for (const key of Object.keys(rawEntry)) {
      if (key !== "category" && key !== "threshold") {
        issues.push({
          path: `${entryPath}.${key}`,
          message: `Unknown safetySettings entry option "${key}".`,
        });
      }
    }

    const categoryPath = `${entryPath}.category`;
    const category = rawEntry.category;
    if (category === undefined) {
      issues.push({
        path: categoryPath,
        message: "safetySettings entries require a category.",
      });
    } else if (!isSafetyCategory(category)) {
      issues.push({
        path: categoryPath,
        message: `safetySettings category must be one of: ${GOOGLE_GEMINI_SAFETY_CATEGORIES.join(", ")}.`,
      });
    } else if (seenCategories.has(category)) {
      issues.push({
        path: categoryPath,
        message: `Duplicate safetySettings category "${category}".`,
      });
    } else {
      seenCategories.add(category);
    }

    const thresholdPath = `${entryPath}.threshold`;
    const threshold = rawEntry.threshold;
    if (threshold === undefined) {
      issues.push({
        path: thresholdPath,
        message: "safetySettings entries require a threshold.",
      });
    } else if (!isSafetyThreshold(threshold)) {
      issues.push({
        path: thresholdPath,
        message: `safetySettings threshold must be one of: ${GOOGLE_GEMINI_SAFETY_THRESHOLDS.join(", ")}.`,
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
  if (ancestors.has(value)) {
    return "cycle";
  }
  if (depth > MAX_GOOGLE_GEMINI_VENDOR_FIELD_DEPTH) {
    return "depth";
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
      message: `vendorFields must not exceed ${MAX_GOOGLE_GEMINI_VENDOR_FIELD_DEPTH} levels of nesting.`,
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
  if (utf8ByteLength(serialized) > MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES) {
    issues.push({
      path: "vendorFields",
      message: `vendorFields must not exceed ${MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES} bytes.`,
    });
  }
  for (const key of Object.keys(value)) {
    if (PROTECTED_GOOGLE_GEMINI_REQUEST_FIELDS.has(key)) {
      issues.push({
        path: `vendorFields.${key}`,
        message: `vendorFields cannot set protocol-owned field "${key}".`,
      });
    }
  }
}

/**
 * Validates adapter-owned `providerOptions["google-gemini"]`. Paths are
 * relative to the adapter entry; core prefixes `providerOptions.google-gemini.`
 * and reports `invalid_provider_options`.
 */
export function validateGoogleGeminiProviderOptions(
  options: JsonObject,
): readonly ProviderOptionsValidationIssue[] {
  const issues: ProviderOptionsValidationIssue[] = [];
  for (const key of Object.keys(options)) {
    if (!PROVIDER_OPTION_KEY_SET.has(key)) {
      issues.push({
        path: key,
        message: `Unknown google-gemini provider option "${key}".`,
      });
    }
  }
  if (options.safetySettings !== undefined) {
    validateSafetySettings(options.safetySettings, issues);
  }
  if (options.vendorFields !== undefined) {
    validateVendorFields(options.vendorFields, issues);
  }
  if (options.thinkingConfig !== undefined) {
    issues.push(
      ...validateGoogleGeminiThinkingConfigOption(options.thinkingConfig),
    );
  }
  if (options.cachedContent !== undefined) {
    const message = validateGoogleGeminiCachedContentOption(
      options.cachedContent,
    );
    if (message !== undefined) {
      issues.push({ path: "cachedContent", message });
    }
  }
  return issues;
}

export interface ResolvedGoogleGeminiProviderOptions {
  readonly safetySettings?: readonly GoogleGeminiSafetySetting[];
  readonly vendorFields?: JsonObject;
  readonly thinkingConfig?: GoogleGeminiThinkingConfigOption;
  readonly cachedContent?: string;
}

/**
 * Resolves fully valid adapter options for request mapping. Invalid entries
 * are omitted (fail closed); preflight reports the path-named diagnostics.
 */
export function resolveGoogleGeminiProviderOptions(
  providerOptions: ProviderOptions | undefined,
  adapterName = GOOGLE_GEMINI_ADAPTER_ID,
): ResolvedGoogleGeminiProviderOptions {
  const raw = providerOptions?.[adapterName];
  const entry = isJsonRecord(raw) ? raw : undefined;

  let safetySettings: readonly GoogleGeminiSafetySetting[] | undefined;
  if (entry?.safetySettings !== undefined) {
    const issues: ProviderOptionsValidationIssue[] = [];
    validateSafetySettings(entry.safetySettings, issues);
    if (issues.length === 0 && Array.isArray(entry.safetySettings)) {
      const parsed: GoogleGeminiSafetySetting[] = [];
      for (const item of entry.safetySettings) {
        if (!isJsonRecord(item)) {
          continue;
        }
        const category = item.category;
        const threshold = item.threshold;
        if (isSafetyCategory(category) && isSafetyThreshold(threshold)) {
          parsed.push({ category, threshold });
        }
      }
      safetySettings = parsed;
    }
  }

  let vendorFields: JsonObject | undefined;
  if (entry?.vendorFields !== undefined) {
    const issues: ProviderOptionsValidationIssue[] = [];
    validateVendorFields(entry.vendorFields, issues);
    if (issues.length === 0 && isJsonRecord(entry.vendorFields)) {
      vendorFields = entry.vendorFields;
    }
  }

  const thinkingConfig =
    entry?.thinkingConfig !== undefined
      ? parseGoogleGeminiThinkingConfigOption(entry.thinkingConfig)
      : undefined;
  const cachedContent = isValidGoogleGeminiCachedContentName(
    entry?.cachedContent,
  )
    ? entry.cachedContent
    : undefined;

  return {
    ...(safetySettings !== undefined ? { safetySettings } : {}),
    ...(vendorFields !== undefined ? { vendorFields } : {}),
    ...(thinkingConfig !== undefined ? { thinkingConfig } : {}),
    ...(cachedContent !== undefined ? { cachedContent } : {}),
  };
}
