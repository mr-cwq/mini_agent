import { ProviderError, type ProviderErrorCategory } from "@mini-agent/core";
import { RETRYABLE_PROVIDER_ERROR_CATEGORIES } from "../execution/errors.js";
import {
  type ProviderTransportErrorMetadata,
  toProviderErrorOptions,
} from "../transport/errors.js";

const QUOTA_HINT_PATTERN = /\bquota\b|billing|credit|insufficient[_\s-]?quota/;
const CONTEXT_HINT_PATTERN =
  /context[_\s-]?length|context[_\s-]?window|maximum context|too many tokens|too long|token limit|prompt is too long|input is too long/;
const SAFE_ERROR_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Classifies an Anthropic SSE `error.type` (plus optional message hints) onto
 * the provider-neutral error taxonomy. Unknown types fail closed as protocol.
 */
export function mapAnthropicErrorCategory(
  errorType: string,
  message = "",
): ProviderErrorCategory {
  const type = errorType.trim().toLowerCase();
  const hint = message.slice(0, 16_384).toLowerCase();

  if (type === "billing_error" || QUOTA_HINT_PATTERN.test(hint)) {
    return "quota";
  }
  switch (type) {
    case "overloaded_error": {
      return "overloaded";
    }
    case "rate_limit_error": {
      return "rate_limit";
    }
    case "authentication_error":
    case "permission_error": {
      return "authentication";
    }
    case "not_found_error": {
      return "invalid_request";
    }
    case "request_too_large": {
      return "context_length";
    }
    case "invalid_request_error": {
      return CONTEXT_HINT_PATTERN.test(hint)
        ? "context_length"
        : "invalid_request";
    }
    case "api_error": {
      return "server";
    }
    case "timeout_error": {
      return "timeout";
    }
    default: {
      return "protocol";
    }
  }
}

/** Builds a sanitized ProviderError for an Anthropic SSE `error` event. */
export function createAnthropicSseError(
  errorType: string,
  upstreamMessage: string,
  metadata: ProviderTransportErrorMetadata,
): ProviderError {
  const category = mapAnthropicErrorCategory(errorType, upstreamMessage);
  const type = errorType.trim().toLowerCase();
  const knownType =
    category !== "protocol" && SAFE_ERROR_TYPE_PATTERN.test(type);
  const message =
    knownType && type !== ""
      ? `Anthropic stream error: ${type}.`
      : "Anthropic stream error.";
  return new ProviderError(message, {
    ...toProviderErrorOptions(metadata),
    category,
    retryable: RETRYABLE_PROVIDER_ERROR_CATEGORIES.has(category),
  });
}
