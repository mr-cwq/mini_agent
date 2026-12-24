import type {
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import { GOOGLE_GEMINI_ADAPTER_ID } from "./constants.js";
import { isJsonRecord } from "./json.js";

export const MAX_GOOGLE_GEMINI_CACHED_CONTENT_LENGTH = 256;
export const MAX_GOOGLE_GEMINI_CACHED_CONTENT_ID_LENGTH =
  MAX_GOOGLE_GEMINI_CACHED_CONTENT_LENGTH;
export const GOOGLE_GEMINI_CACHED_CONTENT_PATTERN =
  /^cachedContents\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Returns true for a bounded, safe `cachedContents/{id}` resource name. */
export function isValidGoogleGeminiCachedContentName(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_GOOGLE_GEMINI_CACHED_CONTENT_LENGTH &&
    value.trim() === value &&
    !hasControlCharacters(value) &&
    GOOGLE_GEMINI_CACHED_CONTENT_PATTERN.test(value)
  );
}

/**
 * Validates one `cachedContent` provider option value for Gemini. The error
 * message never echoes the rejected value.
 */
export function validateGoogleGeminiCachedContentOption(
  value: unknown,
): string | undefined {
  if (!isValidGoogleGeminiCachedContentName(value)) {
    return `cachedContent must be a safe cachedContents/{id} resource name of at most ${MAX_GOOGLE_GEMINI_CACHED_CONTENT_LENGTH} characters.`;
  }
  return undefined;
}

/**
 * Validates Gemini context-cache conflicts before I/O. An explicit cached
 * content reference conflicts with `cache.mode: "off"`, and Gemini's contract
 * omits systemInstruction, tools, and toolConfig for cached content requests.
 */
export function validateGoogleGeminiCacheOptions(
  request: ProviderRequest,
  adapterName = GOOGLE_GEMINI_ADAPTER_ID,
): readonly ProviderValidationIssue[] {
  const rawEntry = request.providerOptions?.[adapterName];
  if (!isJsonRecord(rawEntry)) {
    return [];
  }
  const cachedContent = rawEntry.cachedContent;
  if (!isValidGoogleGeminiCachedContentName(cachedContent)) {
    return [];
  }
  const issues: ProviderValidationIssue[] = [];
  if (request.cache?.mode === "off") {
    issues.push({
      path: `providerOptions.${adapterName}.cachedContent`,
      message:
        'cachedContent conflicts with cache.mode "off"; omit the reference or use cache.mode "auto".',
      code: "invalid_cache",
    });
  }
  if (request.system !== undefined && request.system !== "") {
    issues.push({
      path: "system",
      message:
        "cachedContent requests must omit system; Gemini cached content supplies the system instruction.",
      code: "invalid_request",
    });
  }
  const tools = Array.isArray(request.tools) ? request.tools : [];
  if (tools.length > 0) {
    issues.push({
      path: "tools",
      message:
        "cachedContent requests must omit tools; Gemini cached content supplies tool definitions.",
      code: "invalid_request",
    });
  }
  if (request.toolChoice !== undefined) {
    issues.push({
      path: "toolChoice",
      message:
        "cachedContent requests must omit toolChoice; Gemini cached content supplies tool configuration.",
      code: "invalid_request",
    });
  }
  return issues;
}
