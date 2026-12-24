import {
  ProviderError,
  type ProviderErrorCategory,
  providerErrorCategoryFromStatus,
} from "@mini-agent/core";
import { RETRYABLE_PROVIDER_ERROR_CATEGORIES } from "../execution/errors.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
  toProviderErrorOptions,
} from "../transport/errors.js";
import type {
  ProviderHttpErrorHint,
  ProviderHttpErrorHintInput,
} from "../transport/index.js";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";

const QUOTA_HINT_PATTERN = /\bquota\b|billing|credit|insufficient[_\s-]?quota/;
const CONTEXT_HINT_PATTERN =
  /context[_\s-]?(?:length|window)|maximum context|too many tokens|too long|token limit|prompt is too long|input is too long|maximum number of tokens/;
const SAFETY_HINT_PATTERN =
  /safety|content[_\s-]?filter|content[_\s-]?policy|blocked due to|prohibited|recitation/;
const AUTH_HINT_PATTERN =
  /invalid[_\s-]?api[_\s-]?key|api[_\s-]?key[_\s-]?invalid|api key not valid|invalid[_\s-]?token|invalid credential|unauthenticated|permission denied/;

const RPC_STATUS_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RETRY_INFO_TYPES = new Set([
  "type.googleapis.com/google.rpc.RetryInfo",
  "google.rpc.RetryInfo",
]);
const MAX_RPC_DETAILS = 32;
const MAX_RPC_MESSAGE_LENGTH = 16_384;
const MAX_RETRY_DELAY_TEXT_LENGTH = 64;

export interface GoogleGeminiRpcErrorInfo {
  readonly code?: number;
  readonly status?: string;
  readonly message?: string;
  readonly retryAfterMs?: number;
}

/**
 * Parses a Google RPC `Duration` JSON string (for example `4s` or `1.5s`)
 * into bounded non-negative milliseconds. Malformed or negative values return
 * undefined; overflowing values saturate at `Number.MAX_SAFE_INTEGER`.
 */
export function parseGoogleGeminiRetryDelay(
  value: unknown,
): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RETRY_DELAY_TEXT_LENGTH) {
    return undefined;
  }
  const match = /^(\d+)(?:\.(\d{1,9}))?s$/.exec(trimmed);
  if (match === null) {
    return undefined;
  }
  const wholeDigits = match[1] ?? "";
  if (wholeDigits.length > 15) {
    return Number.MAX_SAFE_INTEGER;
  }
  const seconds = Number(wholeDigits);
  if (
    !Number.isSafeInteger(seconds) ||
    seconds > Math.floor(Number.MAX_SAFE_INTEGER / 1_000)
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  const fraction = match[2];
  const fractionalMs =
    fraction === undefined ? 0 : Number(fraction.padEnd(3, "0").slice(0, 3));
  const millis = seconds * 1_000 + fractionalMs;
  return Number.isSafeInteger(millis) ? millis : Number.MAX_SAFE_INTEGER;
}

function readRetryAfterMsFromDetails(details: unknown): number | undefined {
  if (!Array.isArray(details)) {
    return undefined;
  }
  for (
    let index = 0;
    index < details.length && index < MAX_RPC_DETAILS;
    index += 1
  ) {
    const detail = details[index];
    if (!isJsonRecord(detail)) {
      continue;
    }
    const type = detail["@type"];
    if (typeof type !== "string" || !RETRY_INFO_TYPES.has(type)) {
      continue;
    }
    const retryAfterMs = parseGoogleGeminiRetryDelay(detail.retryDelay);
    if (retryAfterMs !== undefined) {
      return retryAfterMs;
    }
  }
  return undefined;
}

function readLenientRpcError(
  raw: unknown,
): GoogleGeminiRpcErrorInfo | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  const code =
    isNonNegativeSafeInteger(raw.code) && raw.code >= 100 && raw.code <= 599
      ? raw.code
      : undefined;
  const status =
    typeof raw.status === "string" && RPC_STATUS_PATTERN.test(raw.status)
      ? raw.status
      : undefined;
  const message =
    typeof raw.message === "string"
      ? raw.message.slice(0, MAX_RPC_MESSAGE_LENGTH)
      : undefined;
  const retryAfterMs = readRetryAfterMsFromDetails(raw.details);
  return {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function readStrictRpcError(
  raw: unknown,
  fail: (message: string) => ProviderError,
): GoogleGeminiRpcErrorInfo {
  if (!isJsonRecord(raw)) {
    throw fail("Google Gemini stream error payload must be an object.");
  }
  let code: number | undefined;
  if (Object.hasOwn(raw, "code") && raw.code !== undefined) {
    if (
      !isNonNegativeSafeInteger(raw.code) ||
      raw.code < 100 ||
      raw.code > 599
    ) {
      throw fail("Google Gemini stream error contained an invalid code.");
    }
    code = raw.code;
  }
  let status: string | undefined;
  if (Object.hasOwn(raw, "status") && raw.status !== undefined) {
    if (
      typeof raw.status !== "string" ||
      !RPC_STATUS_PATTERN.test(raw.status)
    ) {
      throw fail("Google Gemini stream error contained an invalid status.");
    }
    status = raw.status;
  }
  let message: string | undefined;
  if (Object.hasOwn(raw, "message") && raw.message !== undefined) {
    if (typeof raw.message !== "string") {
      throw fail("Google Gemini stream error contained an invalid message.");
    }
    message = raw.message.slice(0, MAX_RPC_MESSAGE_LENGTH);
  }
  let retryAfterMs: number | undefined;
  if (Object.hasOwn(raw, "details") && raw.details !== undefined) {
    if (!Array.isArray(raw.details)) {
      throw fail("Google Gemini stream error contained invalid details.");
    }
    retryAfterMs = readRetryAfterMsFromDetails(raw.details);
  }
  return {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/**
 * Classifies a Gemini Google RPC status (plus optional message hints) onto
 * the provider-neutral error taxonomy. HTTP status mapping is the fallback
 * when no recognized RPC status is supplied.
 */
export function mapGoogleGeminiErrorCategory(
  status: number,
  rpcStatus = "",
  message = "",
): ProviderErrorCategory {
  const rpc = rpcStatus.trim().toUpperCase();
  const hint = message.slice(0, MAX_RPC_MESSAGE_LENGTH).toLowerCase();
  const quotaHint = QUOTA_HINT_PATTERN.test(hint);

  switch (rpc) {
    case "UNAUTHENTICATED":
    case "PERMISSION_DENIED": {
      return "authentication";
    }
    case "RESOURCE_EXHAUSTED": {
      return quotaHint ? "quota" : "rate_limit";
    }
    case "INVALID_ARGUMENT": {
      if (AUTH_HINT_PATTERN.test(hint)) {
        return "authentication";
      }
      if (CONTEXT_HINT_PATTERN.test(hint)) {
        return "context_length";
      }
      if (SAFETY_HINT_PATTERN.test(hint)) {
        return "content_filter";
      }
      return "invalid_request";
    }
    case "FAILED_PRECONDITION":
    case "OUT_OF_RANGE":
    case "ALREADY_EXISTS":
    case "NOT_FOUND": {
      return "invalid_request";
    }
    case "UNIMPLEMENTED": {
      return "unsupported_capability";
    }
    case "INTERNAL":
    case "DATA_LOSS":
    case "UNKNOWN":
    case "ABORTED": {
      return "server";
    }
    case "UNAVAILABLE": {
      return "overloaded";
    }
    case "DEADLINE_EXCEEDED": {
      return "timeout";
    }
    case "CANCELLED": {
      return "cancelled";
    }
    default: {
      break;
    }
  }

  if (status === 400 || status === 422) {
    if (AUTH_HINT_PATTERN.test(hint)) {
      return "authentication";
    }
    if (CONTEXT_HINT_PATTERN.test(hint)) {
      return "context_length";
    }
    if (SAFETY_HINT_PATTERN.test(hint)) {
      return "content_filter";
    }
    return "invalid_request";
  }
  return providerErrorCategoryFromStatus(status, message);
}

/**
 * Shared transport error-hint parser for Gemini HTTP error bodies. Receives
 * the already bounded error text and extracts a Google RPC category and
 * bounded RetryInfo delay without exposing body text in resulting errors.
 */
export function parseGoogleGeminiErrorHint(
  input: ProviderHttpErrorHintInput,
): ProviderHttpErrorHint | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.errorText);
  } catch {
    return undefined;
  }
  if (!isJsonRecord(parsed)) {
    return undefined;
  }
  const rpc = readLenientRpcError(parsed.error);
  if (rpc === undefined) {
    return undefined;
  }
  return {
    category: mapGoogleGeminiErrorCategory(
      input.status,
      rpc.status ?? "",
      rpc.message ?? "",
    ),
    ...(rpc.retryAfterMs !== undefined
      ? { retryAfterMs: rpc.retryAfterMs }
      : {}),
  };
}

/** Builds a sanitized ProviderError for a Gemini streaming `error` payload. */
export function createGoogleGeminiStreamError(
  rawError: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderError {
  const fail = (message: string) => createProtocolError(message, metadata);
  const rpc = readStrictRpcError(rawError, fail);
  const category = mapGoogleGeminiErrorCategory(
    rpc.code ?? 0,
    rpc.status ?? "",
    rpc.message ?? "",
  );
  const statusLabel = rpc.status?.toUpperCase();
  const message =
    statusLabel !== undefined
      ? `Google Gemini stream error: ${statusLabel}.`
      : "Google Gemini stream error.";
  return new ProviderError(message, {
    ...toProviderErrorOptions(metadata),
    category,
    retryable: RETRYABLE_PROVIDER_ERROR_CATEGORIES.has(category),
    ...(rpc.code !== undefined ? { status: rpc.code } : {}),
    ...(rpc.retryAfterMs !== undefined
      ? { retryAfterMs: rpc.retryAfterMs }
      : {}),
  });
}
