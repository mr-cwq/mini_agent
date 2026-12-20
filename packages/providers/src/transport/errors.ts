import {
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderErrorOptions,
  sanitizeProviderErrorText,
} from "@mini-agent/core";
import { RETRYABLE_PROVIDER_ERROR_CATEGORIES } from "../execution/errors.js";

const REQUEST_ID_HEADERS = [
  "x-request-id",
  "request-id",
  "x-ms-request-id",
  "openai-request-id",
] as const;

const TIMEOUT_MESSAGE_PATTERN = /\b(?:timeout|timed out|time out)\b/i;
const TIMEOUT_CODE_PATTERN = /TIMEOUT|ETIMEDOUT/i;

/** Context attached to every sanitized transport error. */
export interface ProviderTransportErrorMetadata {
  provider?: string;
  connection?: string;
  model?: string;
  attempt?: number;
  requestId?: string;
  knownSecrets?: readonly string[];
}

export function errorMessageForTransport(error: unknown): string {
  if (error instanceof Error) {
    return error.message === "" ? error.name : error.message;
  }
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

export function isTimeoutLikeError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || current === undefined) {
      return false;
    }
    if (typeof current !== "object") {
      return false;
    }
    if (current instanceof Error && current.name === "TimeoutError") {
      return true;
    }
    const record = current as {
      code?: unknown;
      message?: unknown;
      name?: unknown;
      cause?: unknown;
    };
    if (record.name === "TimeoutError") {
      return true;
    }
    if (
      typeof record.code === "string" &&
      TIMEOUT_CODE_PATTERN.test(record.code)
    ) {
      return true;
    }
    if (
      typeof record.message === "string" &&
      TIMEOUT_MESSAGE_PATTERN.test(record.message)
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

export function createFetchError(
  error: unknown,
  sanitizedUrl: string,
  metadata: ProviderTransportErrorMetadata,
): ProviderError {
  const category: ProviderErrorCategory = isTimeoutLikeError(error)
    ? "timeout"
    : "network";
  return new ProviderError(
    `Request to ${sanitizedUrl} failed: ${errorMessageForTransport(error)}`,
    {
      ...toProviderErrorOptions(metadata),
      category,
      retryable: true,
      cause: error,
    },
  );
}

export function createStreamReadError(
  error: unknown,
  metadata: ProviderTransportErrorMetadata,
  label: "stream" | "response" = "stream",
): ProviderError {
  const category: ProviderErrorCategory = isTimeoutLikeError(error)
    ? "timeout"
    : "network";
  return new ProviderError(
    `Provider ${label} failed: ${errorMessageForTransport(error)}`,
    {
      ...toProviderErrorOptions(metadata),
      category,
      retryable: true,
      cause: error,
    },
  );
}

export function createProtocolError(
  message: string,
  metadata: ProviderTransportErrorMetadata,
  extras: { status?: number } = {},
): ProviderError {
  return new ProviderError(message, {
    ...toProviderErrorOptions(metadata),
    category: "protocol",
    retryable: false,
    ...(extras.status !== undefined ? { status: extras.status } : {}),
  });
}

export interface HttpStatusErrorParams {
  status: number;
  category: ProviderErrorCategory;
  metadata: ProviderTransportErrorMetadata;
  retryAfterMs?: number;
}

export function createHttpStatusError(
  params: HttpStatusErrorParams,
): ProviderError {
  const { status, category, metadata, retryAfterMs } = params;
  const requestId = metadata.requestId;
  const messageRequestId =
    requestId === undefined
      ? undefined
      : sanitizeAndBoundRequestId(requestId, metadata.knownSecrets ?? []);
  const message =
    `Provider returned HTTP ${status} (category: ${category}` +
    (messageRequestId === undefined ? "" : `, requestId: ${messageRequestId}`) +
    ").";
  return new ProviderError(message, {
    ...toProviderErrorOptions(metadata),
    category,
    retryable: RETRYABLE_PROVIDER_ERROR_CATEGORIES.has(category),
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

export function extractRequestId(headers: Headers): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name)?.trim();
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
}

export function parseRetryAfterHeader(
  value: string | null,
  now: () => number = Date.now,
): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return undefined;
    }
    const millis = seconds * 1_000;
    if (!Number.isFinite(millis)) {
      return Number.MAX_SAFE_INTEGER;
    }
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(millis));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    return undefined;
  }
  const delta = timestamp - now();
  if (!Number.isFinite(delta)) {
    return undefined;
  }
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(delta)));
}

export function toProviderErrorOptions(
  metadata: ProviderTransportErrorMetadata,
): ProviderErrorOptions {
  return {
    ...(metadata.provider !== undefined ? { provider: metadata.provider } : {}),
    ...(metadata.connection !== undefined
      ? { connection: metadata.connection }
      : {}),
    ...(metadata.model !== undefined ? { model: metadata.model } : {}),
    ...(metadata.attempt !== undefined ? { attempt: metadata.attempt } : {}),
    ...(metadata.requestId !== undefined
      ? { requestId: metadata.requestId }
      : {}),
    ...(metadata.knownSecrets !== undefined
      ? { knownSecrets: metadata.knownSecrets }
      : {}),
  };
}

export function sanitizeAndBoundRequestId(
  requestId: string,
  knownSecrets: readonly string[],
): string | undefined {
  const sanitized = sanitizeProviderErrorText(requestId, { knownSecrets });
  if (sanitized === "") {
    return undefined;
  }
  if (sanitized.length <= MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH) {
    return sanitized;
  }
  let end = MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH - 1;
  const previous = sanitized.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) {
    end -= 1;
  }
  return `${sanitized.slice(0, end)}…`;
}
