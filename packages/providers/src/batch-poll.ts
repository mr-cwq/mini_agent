import {
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  type ProviderBatchJob,
  ProviderError,
  sanitizeProviderErrorText,
} from "@mini-agent/core";
import type { ProviderExecutionRuntime } from "./execution/index.js";

export const DEFAULT_PROVIDER_BATCH_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_PROVIDER_BATCH_MAX_WAIT_MS = 24 * 60 * 60 * 1_000;

export interface ProviderBatchPollOptions {
  /** Wait between non-terminal status polls; defaults to 1000ms. */
  readonly pollIntervalMs?: number;
  /** Optional wall-clock limit using the shared runtime clock. */
  readonly maxWaitMs?: number;
  /** Caller cancellation linked into status calls and poll waits. */
  readonly signal?: AbortSignal;
  /** Optional observer for every polled job (already normalized/bounded). */
  readonly onJob?: (job: ProviderBatchJob) => void;
}

export interface ProviderBatchPollInput extends ProviderBatchPollOptions {
  readonly fetchStatus: (signal?: AbortSignal) => Promise<ProviderBatchJob>;
  readonly runtime: ProviderExecutionRuntime;
  readonly adapter?: string;
  readonly connection?: string;
  readonly model?: string;
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortReason(signal);
  }
}

function waitWithRuntime(
  runtime: ProviderExecutionRuntime,
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const handle = runtime.ports.setTimer(() => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted === true) {
        reject(abortReason(signal));
        return;
      }
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      runtime.ports.clearTimer(handle);
      signal?.removeEventListener("abort", onAbort);
      reject(signal === undefined ? new Error("Aborted") : abortReason(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pollError(
  input: ProviderBatchPollInput,
  category: "batch" | "cancelled" | "timeout",
  message: string,
): ProviderError {
  return new ProviderError(message, {
    category,
    retryable: false,
    ...(input.adapter !== undefined ? { provider: input.adapter } : {}),
    ...(input.connection !== undefined ? { connection: input.connection } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  });
}

function boundedJobError(message: string): string {
  const sanitized = sanitizeProviderErrorText(message);
  if (sanitized.length <= MAX_PROVIDER_ERROR_TEXT_LENGTH) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_PROVIDER_ERROR_TEXT_LENGTH - 1)}…`;
}

/**
 * Polls a normalized batch job until completion using shared runtime timers.
 * Local cancellation propagates the caller abort reason; failed, expired, and
 * provider-cancelled terminal states fail closed with bounded sanitized errors.
 */
export async function pollProviderBatchJob(
  input: ProviderBatchPollInput,
): Promise<ProviderBatchJob> {
  const pollIntervalMs =
    input.pollIntervalMs ?? DEFAULT_PROVIDER_BATCH_POLL_INTERVAL_MS;
  const maxWaitMs = input.maxWaitMs;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0) {
    throw new ProviderError(
      "Batch pollIntervalMs must be a non-negative safe integer.",
      { category: "invalid_request", retryable: false },
    );
  }
  if (
    maxWaitMs !== undefined &&
    (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0)
  ) {
    throw new ProviderError(
      "Batch maxWaitMs must be a non-negative safe integer.",
      { category: "invalid_request", retryable: false },
    );
  }

  const startedAt = input.runtime.ports.now();
  while (true) {
    throwIfAborted(input.signal);
    const job = await input.fetchStatus(input.signal);
    input.onJob?.(job);

    if (job.status === "completed") {
      return job;
    }
    if (job.status === "failed") {
      const detail = formatJobFailure(job);
      throw pollError(input, "batch", `Batch job failed: ${detail}`);
    }
    if (job.status === "expired") {
      throw pollError(input, "batch", "Batch job expired before completion.");
    }
    if (job.status === "cancelled") {
      throw pollError(input, "cancelled", "Batch job was cancelled.");
    }

    if (maxWaitMs !== undefined) {
      const elapsed = input.runtime.ports.now() - startedAt;
      if (elapsed >= maxWaitMs) {
        throw pollError(
          input,
          "timeout",
          `Batch polling exceeded the maximum wait of ${maxWaitMs} ms.`,
        );
      }
    }
    await waitWithRuntime(input.runtime, pollIntervalMs, input.signal);
  }
}

function formatJobFailure(job: ProviderBatchJob): string {
  const code = job.error?.code;
  const message = job.error?.message;
  const parts = [
    code !== undefined && code !== "" ? code : undefined,
    message !== undefined && message !== "" ? message : undefined,
  ].filter((part): part is string => part !== undefined);
  return boundedJobError(parts.length > 0 ? parts.join(": ") : "unknown error");
}
