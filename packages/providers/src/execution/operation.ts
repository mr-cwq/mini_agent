import { ConfigError, ProviderError } from "@mini-agent/core";
import type { ProviderAttemptContext } from "../attempt.js";
import {
  type ProviderAttemptSurface,
  runProviderAttempts,
} from "./attempt-engine.js";
import type { ProviderExecutionPolicyInput } from "./policy.js";
import {
  type ProviderExecutionObserver,
  type ProviderExecutionPorts,
  ProviderExecutionRuntime,
} from "./runtime.js";

/** Callback executed inside one attempt with a linked abort/timeout context. */
export type ProviderOperation<TResult = unknown> = (
  context: ProviderAttemptContext,
) => TResult | Promise<TResult>;

export interface ProviderOperationInput<TResult = unknown> {
  /** Adapter name used for error enrichment and observations. */
  adapter: string;
  /** Connection key for state/observations; defaults to `adapter`. */
  connection?: string;
  /** Optional model label for observations. */
  model?: string;
  /** Caller cancellation linked into every attempt. */
  signal?: AbortSignal;
  /** Non-streaming adapter operation executed under the shared attempt engine. */
  operation: ProviderOperation<TResult>;
  /** Shared execution runtime; when omitted a new isolated runtime is created. */
  runtime?: ProviderExecutionRuntime;
  /** Policy overrides merged onto the runtime's base policy. */
  policy?: ProviderExecutionPolicyInput;
  /** Ports used only when `runtime` is omitted. */
  ports?: ProviderExecutionPorts;
  /** Observer used only when `runtime` is omitted. */
  observer?: ProviderExecutionObserver;
  /** Skip breaker reads and state updates (explicit out-of-band operations). */
  bypassCircuitBreaker?: boolean;
}

/**
 * Runs one non-streaming provider operation through the shared attempt engine:
 * per-connection permits, breaker gates (unless explicitly bypassed),
 * headers/idle/total timeouts, retry with Retry-After/backoff/jitter, error
 * enrichment/redaction, observations, and linked cancellation. Operations have
 * no semantic output events, so retryable failures retry until `maxAttempts`.
 */
export async function executeProviderOperation<TResult>(
  input: ProviderOperationInput<TResult>,
): Promise<TResult> {
  const adapter = input.adapter.trim();
  if (adapter === "") {
    throw new ConfigError(
      "Provider operation requires a non-empty adapter name.",
    );
  }
  const connection = (input.connection ?? adapter).trim();
  if (connection === "") {
    throw new ConfigError(
      "Provider operation requires a non-empty connection name.",
    );
  }

  const runtime =
    input.runtime ??
    new ProviderExecutionRuntime({
      ...(input.policy !== undefined ? { policy: input.policy } : {}),
      ...(input.ports !== undefined ? { ports: input.ports } : {}),
      ...(input.observer !== undefined ? { observer: input.observer } : {}),
    });
  const policy =
    input.runtime !== undefined
      ? runtime.resolvePolicy(input.policy)
      : runtime.policy;

  let result!: TResult;
  let completed = false;
  const bypassCircuitBreaker = input.bypassCircuitBreaker === true;
  const surface: ProviderAttemptSurface = "operation";
  const events = runProviderAttempts<never>({
    adapter,
    connection,
    model: input.model ?? "",
    runtime,
    policy,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(bypassCircuitBreaker ? { bypassCircuitBreaker: true } : {}),
    surface,
    executeAttempt: async function* (context) {
      const value = await raceOperationWithAbort(
        Promise.resolve().then(() => input.operation(context)),
        context.signal,
      );
      result = value;
      completed = true;
    },
  });

  const iterator = events[Symbol.asyncIterator]();
  while ((await iterator.next()).done !== true) {
    // Provider operations yield no events.
  }

  if (!completed) {
    throw new ProviderError("Provider operation ended without a result.", {
      category: "protocol",
      retryable: false,
      provider: adapter,
      connection,
      model: input.model ?? "",
    });
  }
  return result;
}

class OperationAbortedError extends Error {
  constructor() {
    super("Provider operation attempt aborted.");
    this.name = "AbortError";
  }
}

function raceOperationWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new OperationAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new OperationAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}
