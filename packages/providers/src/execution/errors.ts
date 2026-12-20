import {
  ProviderError,
  type ProviderErrorCategory,
  type ProviderErrorOptions,
} from "@mini-agent/core";
import type { ProviderAttemptSurface } from "./attempt-engine.js";
import type { ProviderTimeoutsPolicy } from "./policy.js";
import type { ProviderTimeoutKind } from "./runtime.js";

/** Categories that the pipeline may retry before any ProviderEvent is emitted. */
export const RETRYABLE_PROVIDER_ERROR_CATEGORIES: ReadonlySet<ProviderErrorCategory> =
  new Set(["rate_limit", "network", "timeout", "server", "overloaded"]);

export interface ProviderErrorContext {
  adapter: string;
  connection: string;
  model: string;
}

/**
 * True only when the error is retryable by policy: category is in the
 * retryable set AND the adapter marked it retryable. Every other category is
 * never retried, even if an adapter mislabels it.
 */
export function isRetryableProviderError(error: ProviderError): boolean {
  return (
    error.retryable && RETRYABLE_PROVIDER_ERROR_CATEGORIES.has(error.category)
  );
}

/**
 * Enriches a ProviderError with wrapper context without losing its sanitized
 * fields. Existing provider/connection/model metadata is preserved when set;
 * the attempt number is always the actual transport attempt count.
 */
export function enrichProviderError(
  error: ProviderError,
  context: ProviderErrorContext,
  attempt: number,
): ProviderError {
  const options: ProviderErrorOptions = {
    category: error.category,
    retryable: error.retryable,
    provider: error.provider ?? context.adapter,
    connection: error.connection ?? context.connection,
    model: error.model ?? context.model,
    attempt,
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.retryAfterMs !== undefined
      ? { retryAfterMs: error.retryAfterMs }
      : {}),
    ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
    ...(error.detail !== undefined ? { detail: error.detail } : {}),
    ...(error.cause !== undefined ? { cause: error.cause } : {}),
  };
  return new ProviderError(error.message, options);
}

export function createTimeoutProviderError(
  kind: ProviderTimeoutKind,
  timeouts: ProviderTimeoutsPolicy,
  context: ProviderErrorContext,
  attempt: number,
  emitted: boolean,
  surface: ProviderAttemptSurface = "stream",
): ProviderError {
  let timeoutMs: number;
  let message: string;
  switch (kind) {
    case "headers": {
      timeoutMs = timeouts.headersTimeoutMs;
      message = `Provider request timed out waiting for response headers after ${timeoutMs}ms.`;
      break;
    }
    case "idle": {
      timeoutMs = timeouts.idleTimeoutMs;
      message =
        surface === "stream"
          ? `Provider stream timed out after ${timeoutMs}ms without activity.`
          : `Provider operation timed out after ${timeoutMs}ms without activity.`;
      break;
    }
    case "total": {
      timeoutMs = timeouts.totalTimeoutMs;
      message = `Provider request exceeded the total timeout of ${timeoutMs}ms.`;
      break;
    }
  }
  return new ProviderError(message, {
    category: "timeout",
    retryable: !emitted,
    provider: context.adapter,
    connection: context.connection,
    model: context.model,
    attempt,
  });
}

/**
 * Fail-fast non-retryable overloaded error when the per-connection circuit is
 * open or half-open probe capacity is exhausted.
 */
export function createCircuitOpenProviderError(
  state: "open" | "half-open",
  retryAfterMs: number,
  context: ProviderErrorContext,
  attempt: number,
): ProviderError {
  const boundedRetryAfterMs = Math.max(0, retryAfterMs);
  const message =
    state === "open"
      ? `Provider connection circuit is open; retry after ${boundedRetryAfterMs}ms.`
      : "Provider connection is recovering (half-open probe limit reached).";
  return new ProviderError(message, {
    category: "overloaded",
    retryable: false,
    retryAfterMs: boundedRetryAfterMs,
    provider: context.adapter,
    connection: context.connection,
    model: context.model,
    attempt,
  });
}

/**
 * Fail-fast error when a provider asks to wait longer than the retry policy's
 * maximum Retry-After wait. Preserves `retryAfterMs` and the original error as
 * sanitized cause; never retried.
 */
export function createRetryAfterExceededError(
  error: ProviderError,
  maxRetryAfterMs: number,
  context: ProviderErrorContext,
  attempt: number,
): ProviderError {
  const retryAfterMs = error.retryAfterMs ?? 0;
  return new ProviderError(
    `Provider requested a retry wait of ${retryAfterMs}ms, exceeding the maximum retry wait of ${maxRetryAfterMs}ms.`,
    {
      category: "rate_limit",
      retryable: false,
      retryAfterMs,
      provider: error.provider ?? context.adapter,
      connection: error.connection ?? context.connection,
      model: error.model ?? context.model,
      attempt,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
      ...(error.detail !== undefined ? { detail: error.detail } : {}),
      cause: error,
    },
  );
}

/**
 * Normalizes a non-ProviderError thrown by a provider into a non-retryable
 * protocol error. Message and cause are sanitized by the ProviderError
 * constructor; no request/response bodies or headers are added.
 */
export function normalizeUnknownProviderError(
  error: unknown,
  context: ProviderErrorContext,
  attempt: number,
): ProviderError {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return new ProviderError(
    message === "" ? "Provider request failed." : message,
    {
      category: "protocol",
      retryable: false,
      provider: context.adapter,
      connection: context.connection,
      model: context.model,
      attempt,
      ...(error !== undefined ? { cause: error } : {}),
    },
  );
}

/**
 * Returns the caller cancellation error: an Error reason is preserved as-is;
 * non-Error reasons become a fresh DOMException AbortError.
 */
export function callerAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}
