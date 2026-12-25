import {
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  ProviderRequestError,
  sanitizeProviderRequestId,
  type Usage,
} from "@mini-agent/core";
import type { ProviderAttemptContext } from "../attempt.js";
import {
  callerAbortError,
  createCircuitOpenProviderError,
  createRetryAfterExceededError,
  createTimeoutProviderError,
  enrichProviderError,
  isRetryableProviderError,
  normalizeUnknownProviderError,
  type ProviderAttemptSurface,
  type ProviderErrorContext,
  RETRYABLE_PROVIDER_ERROR_CATEGORIES,
} from "./errors.js";
import { sanitizeObservationField } from "./observations.js";
import {
  computeProviderRetryDelay,
  type ProviderExecutionPolicy,
} from "./policy.js";
import type {
  ProviderAttemptDecision,
  ProviderAttemptObservation,
  ProviderAttemptOperation,
  ProviderAttemptStreamStats,
  ProviderCircuitLease,
  ProviderCircuitOutcome,
  ProviderExecutionObserver,
  ProviderExecutionRuntime,
  ProviderPermit,
  ProviderTimeoutKind,
  ProviderTimerHandle,
} from "./runtime.js";

/** Inputs for running one provider attempt loop against the shared runtime. */
export interface ProviderAttemptRun<TEvent extends ProviderEvent> {
  adapter: string;
  connection: string;
  model: string;
  runtime: ProviderExecutionRuntime;
  policy: ProviderExecutionPolicy;
  signal?: AbortSignal;
  /** Operation kind recorded on attempt observations, when known. */
  operationKind?: ProviderAttemptOperation;
  /**
   * Optional per-call observation hook invoked alongside the runtime observer.
   * Failures are isolated so diagnostics never affect the provider call.
   */
  observer?: ProviderExecutionObserver;
  /** Skip breaker reads/updates for explicitly out-of-band operations. */
  bypassCircuitBreaker?: boolean;
  /** Wording used in timeout errors; defaults to `"stream"`. */
  surface?: ProviderAttemptSurface;
  executeAttempt: (context: ProviderAttemptContext) => AsyncIterable<TEvent>;
}

/**
 * Shared attempt engine for streaming and non-streaming provider operations.
 * Owns permits, breaker gates, timeouts, retry/backoff, error enrichment,
 * observations, and cancellation. Events yielded by an attempt mark it as
 * having produced semantic output, so later failures are never retried.
 */
export async function* runProviderAttempts<TEvent extends ProviderEvent>(
  run: ProviderAttemptRun<TEvent>,
): AsyncGenerator<TEvent> {
  const { runtime, policy } = run;
  const { ports } = runtime;
  const errorContext: ProviderErrorContext = {
    adapter: run.adapter,
    connection: run.connection,
    model: run.model,
  };
  const surface = run.surface ?? "stream";
  const bypassCircuitBreaker = run.bypassCircuitBreaker === true;
  let attempt = 0;
  let activeState: AttemptState | undefined;

  try {
    while (true) {
      if (run.signal?.aborted) {
        throw callerAbortError(run.signal);
      }

      attempt += 1;
      const state: AttemptState = {
        attempt,
        startedAt: ports.now(),
        emitted: false,
        ...(run.operationKind !== undefined
          ? { operationKind: run.operationKind }
          : {}),
        ...(run.operationKind === "stream"
          ? { stats: createStreamStats() }
          : {}),
      };
      activeState = state;

      let permit: ProviderPermit | undefined;
      let circuitLease: ProviderCircuitLease | undefined;
      const releasePermit = (): void => {
        if (permit !== undefined) {
          permit.release();
          permit = undefined;
        }
      };
      const settleCircuit = (outcome: ProviderCircuitOutcome): void => {
        if (circuitLease !== undefined) {
          circuitLease.complete(outcome);
          circuitLease = undefined;
        }
      };
      const finishAttempt = (outcome?: ProviderCircuitOutcome): void => {
        if (outcome !== undefined) {
          settleCircuit(outcome);
        }
        releasePermit();
      };
      const abortIfRequested = (): void => {
        if (!run.signal?.aborted) {
          return;
        }
        finishAttempt("aborted");
        activeState = undefined;
        emitObservation(run, state, {
          outcome: "error",
          decision: "aborted",
          retryable: false,
        });
        throw callerAbortError(run.signal);
      };

      try {
        try {
          permit = await runtime.acquirePermit(
            run.connection,
            policy.limits,
            run.signal,
          );
        } catch (error) {
          activeState = undefined;
          if (run.signal?.aborted) {
            emitObservation(run, state, {
              outcome: "error",
              decision: "aborted",
              retryable: false,
            });
            throw callerAbortError(run.signal);
          }
          const providerError =
            error instanceof ProviderError
              ? enrichProviderError(error, errorContext, state.attempt)
              : normalizeAttemptError(error, errorContext, state.attempt);
          emitProviderErrorObservation(
            run,
            state,
            providerError,
            providerError.category === "overloaded" && !providerError.retryable
              ? "queue_full"
              : "fail",
          );
          throw providerError;
        }

        state.startedAt = ports.now();
        abortIfRequested();

        if (!bypassCircuitBreaker) {
          const gate = runtime.beginCircuitAttempt(
            run.connection,
            policy.circuitBreaker,
          );
          if (gate.allowed) {
            circuitLease = gate.lease;
          }
          abortIfRequested();
          if (!gate.allowed) {
            finishAttempt();
            activeState = undefined;
            const breakerError = createCircuitOpenProviderError(
              gate.state,
              gate.retryAfterMs,
              errorContext,
              state.attempt,
            );
            emitProviderErrorObservation(
              run,
              state,
              breakerError,
              "breaker_open",
            );
            throw breakerError;
          }
        }

        try {
          yield* runAttempt(run, state);
        } catch (error) {
          activeState = undefined;
          abortIfRequested();

          if (error instanceof ProviderRequestError) {
            finishAttempt("non_retryable_failure");
            emitObservation(run, state, {
              outcome: "error",
              decision: "fail",
              retryable: false,
            });
            throw error;
          }

          const providerError =
            state.timeoutKind !== undefined
              ? createTimeoutProviderError(
                  state.timeoutKind,
                  policy.timeouts,
                  errorContext,
                  state.attempt,
                  state.emitted,
                  surface,
                )
              : normalizeAttemptError(error, errorContext, state.attempt);

          finishAttempt(
            RETRYABLE_PROVIDER_ERROR_CATEGORIES.has(providerError.category)
              ? "retryable_failure"
              : "non_retryable_failure",
          );

          const retryAfterMs = providerError.retryAfterMs;
          if (
            !state.emitted &&
            retryAfterMs !== undefined &&
            retryAfterMs > policy.retry.maxRetryAfterMs
          ) {
            const failFast = createRetryAfterExceededError(
              providerError,
              policy.retry.maxRetryAfterMs,
              errorContext,
              state.attempt,
            );
            emitProviderErrorObservation(run, state, failFast, "fail_fast");
            throw failFast;
          }

          const canRetry =
            !state.emitted &&
            state.attempt < policy.retry.maxAttempts &&
            isRetryableProviderError(providerError);

          if (!canRetry) {
            emitProviderErrorObservation(run, state, providerError, "fail");
            throw providerError;
          }

          if (retryAfterMs !== undefined) {
            const waitMs = Math.max(0, retryAfterMs);
            emitProviderErrorObservation(
              run,
              state,
              providerError,
              "retry",
              waitMs,
            );
            await waitForRetry(run, waitMs);
            continue;
          }

          const waitMs = computeProviderRetryDelay(
            policy.retry,
            state.attempt,
            ports.random(),
          );
          emitProviderErrorObservation(
            run,
            state,
            providerError,
            "retry",
            waitMs,
          );
          await waitForRetry(run, waitMs);
          continue;
        }

        activeState = undefined;
        finishAttempt("success");
        emitObservation(run, state, {
          outcome: "success",
          decision: "completed",
        });
        return;
      } finally {
        finishAttempt("aborted");
      }
    }
  } finally {
    if (activeState !== undefined) {
      emitObservation(run, activeState, {
        outcome: "error",
        decision: "aborted",
        retryable: false,
      });
    }
  }
}

interface AttemptState {
  readonly attempt: number;
  startedAt: number;
  emitted: boolean;
  timeoutKind?: ProviderTimeoutKind;
  usage?: Usage;
  requestId?: string;
  readonly operationKind?: ProviderAttemptOperation;
  readonly stats?: ProviderAttemptStreamStats;
}

interface ObservationFields {
  outcome: "success" | "error";
  decision: ProviderAttemptDecision;
  category?: ProviderErrorCategory;
  status?: number;
  retryable?: boolean;
  waitMs?: number;
}

function emitObservation<TEvent extends ProviderEvent>(
  run: ProviderAttemptRun<TEvent>,
  state: AttemptState,
  fields: ObservationFields,
): void {
  const observation: ProviderAttemptObservation = {
    connection: sanitizeObservationField(run.connection),
    adapter: sanitizeObservationField(run.adapter),
    model: sanitizeObservationField(run.model),
    attempt: state.attempt,
    outcome: fields.outcome,
    decision: fields.decision,
    latencyMs: Math.max(0, run.runtime.ports.now() - state.startedAt),
  };
  if (run.bypassCircuitBreaker !== true) {
    observation.breakerState = run.runtime.circuitState(run.connection);
  }
  if (state.operationKind !== undefined) {
    observation.operation = state.operationKind;
  }
  emitOptionalObservationFields(observation, state, fields);
  run.runtime.emitAttempt(observation);
  invokeAttemptObserver(run.observer, observation);
}

function invokeAttemptObserver(
  observer: ProviderExecutionObserver | undefined,
  observation: ProviderAttemptObservation,
): void {
  if (observer?.onAttempt === undefined) {
    return;
  }
  try {
    const result = observer.onAttempt(observation);
    if (result !== undefined && typeof result.then === "function") {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Per-call observation is diagnostic only and never breaks provider calls.
  }
}

function emitProviderErrorObservation<TEvent extends ProviderEvent>(
  run: ProviderAttemptRun<TEvent>,
  state: AttemptState,
  error: ProviderError,
  decision: ProviderAttemptDecision,
  waitMs?: number,
): void {
  if (state.requestId === undefined && error.requestId !== undefined) {
    const requestId = sanitizeProviderRequestId(error.requestId);
    if (requestId !== undefined) {
      state.requestId = requestId;
    }
  }
  emitObservation(run, state, {
    outcome: "error",
    category: error.category,
    ...(error.status !== undefined ? { status: error.status } : {}),
    retryable: error.retryable,
    decision,
    ...(waitMs !== undefined ? { waitMs } : {}),
  });
}

function emitOptionalObservationFields(
  observation: ProviderAttemptObservation,
  state: AttemptState,
  fields: ObservationFields,
): void {
  if (fields.category !== undefined) {
    observation.category = fields.category;
  }
  if (fields.status !== undefined) {
    observation.status = fields.status;
  }
  if (fields.retryable !== undefined) {
    observation.retryable = fields.retryable;
  }
  if (fields.waitMs !== undefined) {
    observation.waitMs = fields.waitMs;
  }
  if (state.timeoutKind !== undefined && fields.decision !== "aborted") {
    observation.timeoutKind = state.timeoutKind;
  }
  if (state.requestId !== undefined) {
    observation.requestId = state.requestId;
  }
  if (state.usage !== undefined) {
    observation.usage = { ...state.usage };
  }
  if (state.stats !== undefined) {
    observation.stats = { ...state.stats };
  }
}

async function* runAttempt<TEvent extends ProviderEvent>(
  run: ProviderAttemptRun<TEvent>,
  state: AttemptState,
): AsyncGenerator<TEvent> {
  const { runtime, policy } = run;
  const { ports } = runtime;
  const timeouts = policy.timeouts;
  const attemptController = new AbortController();
  const callerSignal = run.signal;

  let attemptActive = true;
  let responseStarted = false;
  let awaitingProvider = false;
  let idleRemainingMs = timeouts.idleTimeoutMs;
  let idleTimer: ProviderTimerHandle | undefined;
  let headersTimer: ProviderTimerHandle | undefined;
  let totalTimer: ProviderTimerHandle | undefined;
  let iterator: AsyncIterator<TEvent> | undefined;
  let iteratorDone = false;
  let callerListenerAttached = false;

  const clearTimer = (handle: ProviderTimerHandle | undefined): undefined => {
    if (handle !== undefined) {
      ports.clearTimer(handle);
    }
    return undefined;
  };

  const stopIdleTimer = (): void => {
    idleTimer = clearTimer(idleTimer);
  };

  const fireTimeout = (kind: ProviderTimeoutKind): void => {
    if (!attemptActive || state.timeoutKind !== undefined) {
      return;
    }
    if (callerSignal?.aborted) {
      return;
    }
    state.timeoutKind = kind;
    if (!attemptController.signal.aborted) {
      attemptController.abort(
        new DOMException(`Provider ${kind} timeout`, "TimeoutError"),
      );
    }
  };

  const scheduleIdleTimer = (): void => {
    if (
      !attemptActive ||
      !responseStarted ||
      !awaitingProvider ||
      idleTimer !== undefined ||
      state.timeoutKind !== undefined
    ) {
      return;
    }
    idleTimer = ports.setTimer(
      () => {
        idleTimer = undefined;
        fireTimeout("idle");
      },
      Math.max(0, idleRemainingMs),
    );
  };

  const resetIdleTimer = (): void => {
    idleRemainingMs = timeouts.idleTimeoutMs;
    stopIdleTimer();
    scheduleIdleTimer();
  };

  const markResponseStarted = (): void => {
    if (!attemptActive || responseStarted) {
      return;
    }
    responseStarted = true;
    headersTimer = clearTimer(headersTimer);
    idleRemainingMs = timeouts.idleTimeoutMs;
    scheduleIdleTimer();
  };

  const context: ProviderAttemptContext = {
    attempt: state.attempt,
    signal: attemptController.signal,
    reportResponseStart: () => {
      markResponseStarted();
    },
    reportActivity: () => {
      if (attemptActive && state.timeoutKind === undefined) {
        resetIdleTimer();
      }
    },
    reportRequestId: (value) => {
      if (!attemptActive || typeof value !== "string") {
        return;
      }
      const requestId = sanitizeProviderRequestId(value);
      if (requestId !== undefined) {
        state.requestId = requestId;
      }
    },
  };

  const onCallerAbort = (): void => {
    if (callerSignal === undefined || attemptController.signal.aborted) {
      return;
    }
    attemptController.abort(callerAbortError(callerSignal));
  };

  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      throw callerAbortError(callerSignal);
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    callerListenerAttached = true;
  }

  totalTimer = ports.setTimer(() => {
    totalTimer = undefined;
    fireTimeout("total");
  }, timeouts.totalTimeoutMs);
  headersTimer = ports.setTimer(() => {
    headersTimer = undefined;
    fireTimeout("headers");
  }, timeouts.headersTimeoutMs);

  try {
    const iterable = run.executeAttempt(context);
    iterator = iterable[Symbol.asyncIterator]();

    while (true) {
      if (callerSignal?.aborted) {
        throw callerAbortError(callerSignal);
      }
      if (state.timeoutKind !== undefined) {
        throw new AttemptAbortedError();
      }
      if (attemptController.signal.aborted) {
        throw new AttemptAbortedError();
      }

      awaitingProvider = true;
      scheduleIdleTimer();
      let next: IteratorResult<TEvent>;
      try {
        next = await raceWithAttemptAbort(
          iterator.next(),
          attemptController.signal,
        );
      } finally {
        awaitingProvider = false;
        stopIdleTimer();
      }

      if (callerSignal?.aborted) {
        throw callerAbortError(callerSignal);
      }
      if (state.timeoutKind !== undefined || attemptController.signal.aborted) {
        throw new AttemptAbortedError();
      }

      if (next.done === true) {
        iteratorDone = true;
        break;
      }

      const event = next.value;
      if (!responseStarted) {
        markResponseStarted();
      }
      stopIdleTimer();
      idleRemainingMs = timeouts.idleTimeoutMs;
      state.emitted = true;
      if (event.type === "usage") {
        state.usage = { ...event.usage };
      }
      if (state.stats !== undefined) {
        recordStreamEvent(state.stats, event);
      }
      yield event;
    }
  } finally {
    attemptActive = false;
    awaitingProvider = false;
    headersTimer = clearTimer(headersTimer);
    totalTimer = clearTimer(totalTimer);
    stopIdleTimer();

    if (callerListenerAttached && callerSignal !== undefined) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    if (!attemptController.signal.aborted) {
      attemptController.abort(
        new DOMException("Provider attempt ended.", "AbortError"),
      );
    }
    if (!iteratorDone) {
      if (iterator?.return !== undefined) {
        try {
          await Promise.resolve(iterator.return()).catch(() => undefined);
        } catch {
          // Cleanup is best-effort after abort/error/early return.
        }
      }
    }
  }
}

const MAX_OBSERVATION_COUNT = Number.MAX_SAFE_INTEGER;

function createStreamStats(): ProviderAttemptStreamStats {
  return {
    chunks: 0,
    textDeltas: 0,
    reasoningDeltas: 0,
    toolCalls: 0,
    citations: 0,
    events: 0,
  };
}

function saturatingAdd(value: number, amount = 1): number {
  if (amount <= 0) {
    return value;
  }
  return amount >= MAX_OBSERVATION_COUNT - value
    ? MAX_OBSERVATION_COUNT
    : value + amount;
}

function recordStreamEvent(
  stats: ProviderAttemptStreamStats,
  event: ProviderEvent,
): void {
  stats.events = saturatingAdd(stats.events);
  switch (event.type) {
    case "text_delta": {
      stats.chunks = saturatingAdd(stats.chunks);
      stats.textDeltas = saturatingAdd(stats.textDeltas);
      break;
    }
    case "reasoning_delta": {
      stats.chunks = saturatingAdd(stats.chunks);
      stats.reasoningDeltas = saturatingAdd(stats.reasoningDeltas);
      break;
    }
    case "tool_call_delta": {
      stats.chunks = saturatingAdd(stats.chunks);
      break;
    }
    case "tool_call_end": {
      stats.toolCalls = saturatingAdd(stats.toolCalls);
      break;
    }
    case "citations": {
      if (Array.isArray(event.citations)) {
        stats.citations = saturatingAdd(
          stats.citations,
          event.citations.length,
        );
      }
      break;
    }
    default: {
      break;
    }
  }
}

function waitForRetry<TEvent extends ProviderEvent>(
  run: ProviderAttemptRun<TEvent>,
  waitMs: number,
): Promise<void> {
  const signal = run.signal;
  if (signal?.aborted) {
    return Promise.reject(callerAbortError(signal));
  }
  if (waitMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ProviderTimerHandle | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        run.runtime.ports.clearTimer(timer);
        timer = undefined;
      }
      if (signal !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(callerAbortError(signal as AbortSignal));
    };

    timer = run.runtime.ports.setTimer(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    }, waitMs);

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

class AttemptAbortedError extends Error {
  constructor() {
    super("Provider attempt aborted.");
    this.name = "AbortError";
  }
}

function normalizeAttemptError(
  error: unknown,
  context: ProviderErrorContext,
  attempt: number,
): ProviderError {
  if (error instanceof ProviderError) {
    return enrichProviderError(error, context, attempt);
  }
  return normalizeUnknownProviderError(error, context, attempt);
}

export function raceWithAttemptAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new AttemptAbortedError());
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
      reject(new AttemptAbortedError());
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
