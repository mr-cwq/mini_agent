import { ProviderError, type ProviderErrorCategory } from "@mini-agent/core";
import { RETRYABLE_PROVIDER_ERROR_CATEGORIES } from "../execution/errors.js";
import {
  type ProviderTransportErrorMetadata,
  toProviderErrorOptions,
} from "../transport/errors.js";
import { isJsonRecord } from "./usage.js";

const QUOTA_HINT_PATTERN = /\bquota\b|billing|credit|insufficient[_\s-]?quota/;
const CONTEXT_HINT_PATTERN =
  /context[_\s-]?length|context[_\s-]?window|maximum context|too many tokens|too long|token limit|prompt is too long|input is too long/;
const CONTENT_FILTER_HINT_PATTERN =
  /content[_\s-]?filter|content[_\s-]?policy|content management policy|safety|moderation/;
const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

function categoryForIdentifier(
  identifier: string,
): ProviderErrorCategory | undefined {
  switch (identifier) {
    case "authentication_error":
    case "invalid_api_key":
    case "unauthorized":
    case "permission_error":
    case "insufficient_permissions":
    case "invalid_organization": {
      return "authentication";
    }
    case "rate_limit_error":
    case "rate_limit_exceeded":
    case "too_many_requests": {
      return "rate_limit";
    }
    case "insufficient_quota":
    case "quota_exceeded":
    case "billing_error":
    case "billing_hard_limit_reached": {
      return "quota";
    }
    case "context_length_exceeded":
    case "request_too_large": {
      return "context_length";
    }
    case "content_filter":
    case "content_policy_violation":
    case "moderation_error": {
      return "content_filter";
    }
    case "invalid_request_error":
    case "invalid_request":
    case "bad_request":
    case "invalid_parameter":
    case "not_found_error":
    case "model_not_found": {
      return "invalid_request";
    }
    case "server_error":
    case "api_error":
    case "internal_error": {
      return "server";
    }
    case "overloaded_error":
    case "overloaded":
    case "engine_overloaded": {
      return "overloaded";
    }
    case "timeout_error":
    case "request_timeout": {
      return "timeout";
    }
    case "cancelled":
    case "canceled":
    case "cancelled_error": {
      return "cancelled";
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Classifies a Responses API error code/type (plus optional message hints)
 * onto the provider-neutral taxonomy. Unknown identifiers fail closed as
 * protocol errors.
 */
export function mapOpenAIResponsesErrorCategory(
  code: string,
  type: string,
  message = "",
): ProviderErrorCategory {
  const normalizedCode = code.trim().toLowerCase();
  const normalizedType = type.trim().toLowerCase();
  const hint = message.slice(0, 16_384).toLowerCase();

  if (QUOTA_HINT_PATTERN.test(hint)) {
    return "quota";
  }

  for (const identifier of [normalizedCode, normalizedType]) {
    if (identifier === "") {
      continue;
    }
    const category = categoryForIdentifier(identifier);
    if (category === undefined) {
      continue;
    }
    if (category === "invalid_request" && CONTEXT_HINT_PATTERN.test(hint)) {
      return "context_length";
    }
    if (
      category === "invalid_request" &&
      CONTENT_FILTER_HINT_PATTERN.test(hint)
    ) {
      return "content_filter";
    }
    return category;
  }

  return "protocol";
}

interface ExtractedErrorFields {
  readonly code: string;
  readonly type: string;
  readonly message: string;
}

function extractErrorFields(rawError: unknown): ExtractedErrorFields {
  if (!isJsonRecord(rawError)) {
    return { code: "", type: "", message: "" };
  }
  const nested = isJsonRecord(rawError.error) ? rawError.error : rawError;
  return {
    code: typeof nested.code === "string" ? nested.code : "",
    type: typeof nested.type === "string" ? nested.type : "",
    message: typeof nested.message === "string" ? nested.message : "",
  };
}

/**
 * Builds a sanitized ProviderError for a Responses SSE `error` or `failed`
 * response error payload. Upstream messages and bodies are never echoed.
 */
export function createOpenAIResponsesStreamError(
  rawError: unknown,
  metadata: ProviderTransportErrorMetadata,
  fallbackMessage = "OpenAI Responses stream error.",
): ProviderError {
  const extracted = extractErrorFields(rawError);
  const category = mapOpenAIResponsesErrorCategory(
    extracted.code,
    extracted.type,
    extracted.message,
  );
  const code = extracted.code.trim().toLowerCase();
  const type = extracted.type.trim().toLowerCase();
  const label = [code, type].find(
    (candidate) =>
      candidate !== "" &&
      category !== "protocol" &&
      SAFE_ERROR_CODE_PATTERN.test(candidate),
  );
  const message =
    category === "protocol"
      ? fallbackMessage
      : label === undefined
        ? "OpenAI Responses stream error."
        : `OpenAI Responses stream error: ${label}.`;
  return new ProviderError(message, {
    ...toProviderErrorOptions(metadata),
    category,
    retryable: RETRYABLE_PROVIDER_ERROR_CATEGORIES.has(category),
  });
}
