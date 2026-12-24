import type {
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import { isPlainObject } from "./json.js";
import {
  isValidOpenAIResponsesPromptCacheKey,
  OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS,
  type ResolvedOpenAIResponsesProviderOptions,
} from "./provider-options.js";

/**
 * Validates cache hint conflicts. Explicit mode is rejected by the core
 * capability check; when cache mode is `"off"`, provider-supplied cache hints
 * conflict because the request opted out of caching.
 */
export function validateOpenAIResponsesCacheOptions(
  request: ProviderRequest,
  adapterName = OPENAI_RESPONSES_ADAPTER_ID,
): readonly ProviderValidationIssue[] {
  if (request.cache?.mode !== "off") {
    return [];
  }
  const rawEntry = request.providerOptions?.[adapterName];
  if (!isPlainObject(rawEntry)) {
    return [];
  }
  const issues: ProviderValidationIssue[] = [];
  if (
    rawEntry.promptCacheKey !== undefined &&
    isValidOpenAIResponsesPromptCacheKey(rawEntry.promptCacheKey)
  ) {
    issues.push({
      path: `providerOptions.${adapterName}.promptCacheKey`,
      message:
        'promptCacheKey conflicts with cache.mode "off"; omit the hint or use cache.mode "auto".',
      code: "invalid_cache",
    });
  }
  if (
    rawEntry.promptCacheRetention !== undefined &&
    typeof rawEntry.promptCacheRetention === "string" &&
    (OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS as readonly string[]).includes(
      rawEntry.promptCacheRetention,
    )
  ) {
    issues.push({
      path: `providerOptions.${adapterName}.promptCacheRetention`,
      message:
        'promptCacheRetention conflicts with cache.mode "off"; omit the hint or use cache.mode "auto".',
      code: "invalid_cache",
    });
  }
  return issues;
}

/**
 * Applies provider-supplied cache hints for automatic/unspecified caching.
 * `"off"` and rejected `"explicit"` modes never emit hints.
 */
export function applyOpenAIResponsesCacheHints(
  request: ProviderRequest,
  options: ResolvedOpenAIResponsesProviderOptions,
  body: Record<string, unknown>,
): void {
  const mode = request.cache?.mode;
  if (mode !== undefined && mode !== "auto") {
    return;
  }
  if (options.promptCacheKey !== undefined) {
    body.prompt_cache_key = options.promptCacheKey;
  }
  if (options.promptCacheRetention !== undefined) {
    body.prompt_cache_retention = options.promptCacheRetention;
  }
}
