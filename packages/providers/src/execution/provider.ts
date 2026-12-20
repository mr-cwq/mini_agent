import {
  type CapabilityDescriptor,
  ConfigError,
  type LLMProvider,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
  type Usage,
} from "@mini-agent/core";
import {
  isAttemptAwareProvider,
  type ProviderAttemptContext,
} from "../attempt.js";
import {
  callerAbortError,
  createCircuitOpenProviderError,
  createRetryAfterExceededError,
  createTimeoutProviderError,
  enrichProviderError,
  isRetryableProviderError,
  normalizeUnknownProviderError,
  type ProviderErrorContext,
  RETRYABLE_PROVIDER_ERROR_CATEGORIES,
} from "./errors.js";
import { sanitizeObservationField } from "./observations.js";
import {
  computeProviderRetryDelay,
  type ProviderExecutionPolicy,
  type ProviderExecutionPolicyInput,
} from "./policy.js";
import {
  type ProviderAttemptDecision,
  type ProviderAttemptObservation,
  type ProviderCircuitLease,
  type ProviderCircuitOutcome,
  type ProviderExecutionObserver,
  type ProviderExecutionPorts,
  ProviderExecutionRuntime,
  type ProviderPermit,
  type ProviderTimeoutKind,
  type ProviderTimerHandle,
} from "./runtime.js";

export interface ResilientProviderOptions {
  /** Connection key for state/observations; defaults to the inner provider name. */
  connection?: string;
  /** Policy overrides merged onto the runtime's base policy. */
  policy?: ProviderExecutionPolicyInput;
  /** Shared execution runtime; when omitted a new isolated runtime is created. */
  runtime?: ProviderExecutionRuntime;
  /** Ports used only when `runtime` is omitted. */
  ports?: ProviderExecutionPorts;
  /** Observer used only when `runtime` is omitted. */
  observer?: ProviderExecutionObserver;
}

/**
 * `LLMProvider` decorator applying the shared execution pipeline: linked
 * attempt cancellation, headers/idle/total timeouts, pre-output retry with
 * Retry-After/backoff, error enrichment, cleanup, and isolated observation.
 * `name` and `capabilities` are transparently preserved for adapter identity.
 */
export class ResilientProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities?: CapabilityDescriptor;
  readonly connection: string;
  readonly runtime: ProviderExecutionRuntime;
  readonly policy: ProviderExecutionPolicy;

  private readonly inner: LLMProvider;

  constructor(inner: LLMProvider, options: ResilientProviderOptions = {}) {
    this.inner = inner;
    this.name = inner.name;
    this.capabilities = inner.capabilities;

    const runtime =
      options.runtime ??
      new ProviderExecutionRuntime({
        ...(options.policy !== undefined ? { policy: options.policy } : {}),
        ...(options.ports !== undefined ? { ports: options.ports } : {}),
        ...(options.observer !== undefined
          ? { observer: options.observer }
          : {}),
      });
    this.runtime = runtime;
    this.policy =
      options.runtime !== undefined
        ? runtime.resolvePolicy(options.policy)
        : runtime.policy;

    const connection = (options.connection ?? inner.name).trim();
    if (connection === "") {
      throw new ConfigError(
        "ResilientProvider requires a non-empty connection name.",
      );
    }
    this.connection = connection;
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const { ports } = this.runtime;
    const { policy } = this;
    const errorContext = {
      adapter: this.name,
      connection: this.connection,
      model: request.model,
    };
    let attempt = 0;
    let activeState: AttemptState | undefined;

    try {
      while (true) {
        if (request.signal?.aborted) {
          throw callerAbortError(request.signal);
        }

        attempt += 1;
        const state: AttemptState = {
          attempt,
          startedAt: ports.now(),
          emitted: false,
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
          if (!request.signal?.aborted) {
            return;
          }
          finishAttempt("aborted");
          activeState = undefined;
          this.emitObservation(request, state, {
            outcome: "error",
            decision: "aborted",
            retryable: false,
          });
          throw callerAbortError(request.signal);
        };

        try {
          try {
            permit = await this.runtime.acquirePermit(
              this.connection,
              policy.limits,
              request.signal,
            );
          } catch (error) {
            activeState = undefined;
            if (request.signal?.aborted) {
              this.emitObservation(request, state, {
                outcome: "error",
                decision: "aborted",
                retryable: false,
              });
              throw callerAbortError(request.signal);
            }
            const providerError =
              error instanceof ProviderError
                ? enrichProviderError(error, errorContext, state.attempt)
                : normalizeAttemptError(error, errorContext, state.attempt);
            this.emitProviderErrorObservation(
              request,
              state,
              providerError,
              providerError.category === "overloaded" &&
                !providerError.retryable
                ? "queue_full"
                : "fail",
            );
            throw providerError;
          }

          state.startedAt = ports.now();
          abortIfRequested();

          const gate = this.runtime.beginCircuitAttempt(
            this.connection,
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
            this.emitProviderErrorObservation(
              request,
              state,
              breakerError,
              "breaker_open",
            );
            throw breakerError;
          }

          try {
            yield* this.runAttempt(request, state);
          } catch (error) {
            activeState = undefined;
            abortIfRequested();

            if (error instanceof ProviderRequestError) {
              finishAttempt("non_retryable_failure");
              this.emitObservation(request, state, {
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
              this.emitProviderErrorObservation(
                request,
                state,
                failFast,
                "fail_fast",
              );
              throw failFast;
            }

            const canRetry =
              !state.emitted &&
              state.attempt < policy.retry.maxAttempts &&
              isRetryableProviderError(providerError);

            if (!canRetry) {
              this.emitProviderErrorObservation(
                request,
                state,
                providerError,
                "fail",
              );
              throw providerError;
            }

            if (retryAfterMs !== undefined) {
              const waitMs = Math.max(0, retryAfterMs);
              this.emitProviderErrorObservation(
                request,
                state,
                providerError,
                "retry",
                waitMs,
              );
              await this.waitForRetry(waitMs, request.signal);
              continue;
            }

            const waitMs = computeProviderRetryDelay(
              policy.retry,
              state.attempt,
              ports.random(),
            );
            this.emitProviderErrorObservation(
              request,
              state,
              providerError,
              "retry",
              waitMs,
            );
            await this.waitForRetry(waitMs, request.signal);
            continue;
          }

          activeState = undefined;
          finishAttempt("success");
          this.emitObservation(request, state, {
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
        this.emitObservation(request, activeState, {
          outcome: "error",
          decision: "aborted",
          retryable: false,
        });
      }
    }
  }

  private emitObservation(
    request: ProviderRequest,
    state: AttemptState,
    fields: ObservationFields,
  ): void {
    const observation: ProviderAttemptObservation = {
      connection: sanitizeObservationField(this.connection),
      adapter: sanitizeObservationField(this.name),
      model: sanitizeObservationField(request.model),
      attempt: state.attempt,
      outcome: fields.outcome,
      decision: fields.decision,
      latencyMs: Math.max(0, this.runtime.ports.now() - state.startedAt),
      breakerState: this.runtime.circuitState(this.connection),
    };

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
    if (state.usage !== undefined) {
      observation.usage = { ...state.usage };
    }
    this.runtime.emitAttempt(observation);
  }

  private emitProviderErrorObservation(
    request: ProviderRequest,
    state: AttemptState,
    error: ProviderError,
    decision: ProviderAttemptDecision,
    waitMs?: number,
  ): void {
    this.emitObservation(request, state, {
      outcome: "error",
      category: error.category,
      ...(error.status !== undefined ? { status: error.status } : {}),
      retryable: error.retryable,
      decision,
      ...(waitMs !== undefined ? { waitMs } : {}),
    });
  }

  private async *runAttempt(
    request: ProviderRequest,
    state: AttemptState,
  ): AsyncGenerator<ProviderEvent> {
    const { ports } = this.runtime;
    const { policy } = this;
    const timeouts = policy.timeouts;
    const attemptController = new AbortController();
    const callerSignal = request.signal;

    let attemptActive = true;
    let responseStarted = false;
    let awaitingProvider = false;
    let idleRemainingMs = timeouts.idleTimeoutMs;
    let idleTimer: ProviderTimerHandle | undefined;
    let headersTimer: ProviderTimerHandle | undefined;
    let totalTimer: ProviderTimerHandle | undefined;
    let iterator: AsyncIterator<ProviderEvent> | undefined;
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
      const attemptRequest: ProviderRequest = {
        ...request,
        signal: attemptController.signal,
      };
      const iterable = isAttemptAwareProvider(this.inner)
        ? this.inner.streamAttempt(attemptRequest, context)
        : this.inner.stream(attemptRequest);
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
        let next: IteratorResult<ProviderEvent>;
        try {
          next = await raceWithAbort(iterator.next(), attemptController.signal);
        } finally {
          awaitingProvider = false;
          stopIdleTimer();
        }

        if (callerSignal?.aborted) {
          throw callerAbortError(callerSignal);
        }
        if (
          state.timeoutKind !== undefined ||
          attemptController.signal.aborted
        ) {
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

  private waitForRetry(
    waitMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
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
          this.runtime.ports.clearTimer(timer);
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

      timer = this.runtime.ports.setTimer(() => {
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
}

/** Creates a resilient provider wrapper around an existing LLMProvider. */
export function createResilientProvider(
  inner: LLMProvider,
  options: ResilientProviderOptions = {},
): ResilientProvider {
  return new ResilientProvider(inner, options);
}

interface AttemptState {
  readonly attempt: number;
  startedAt: number;
  emitted: boolean;
  timeoutKind?: ProviderTimeoutKind;
  usage?: Usage;
}

interface ObservationFields {
  outcome: "success" | "error";
  decision: ProviderAttemptDecision;
  category?: ProviderErrorCategory;
  status?: number;
  retryable?: boolean;
  waitMs?: number;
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

function raceWithAbort<T>(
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
