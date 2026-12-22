import { inspect } from "node:util";
import {
  ProviderError,
  type ProviderEvent,
  ProviderRequestError,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import type { ProviderAttemptContext } from "../attempt.js";
import { ManualProviderClock } from "../testing/manual-clock.js";
import { executeProviderOperation } from "./operation.js";
import {
  type ProviderAttemptObservation,
  type ProviderCircuitChange,
  ProviderExecutionRuntime,
} from "./runtime.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function recordingObserver(): {
  observations: ProviderAttemptObservation[];
  circuits: ProviderCircuitChange[];
  observer: {
    onAttempt(observation: ProviderAttemptObservation): void;
    onCircuitChange(change: ProviderCircuitChange): void;
  };
} {
  const observations: ProviderAttemptObservation[] = [];
  const circuits: ProviderCircuitChange[] = [];
  return {
    observations,
    circuits,
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
      onCircuitChange(change) {
        circuits.push(change);
      },
    },
  };
}

function networkError(message = "network failure"): ProviderError {
  return new ProviderError(message, {
    category: "network",
    retryable: true,
  });
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected promise to reject");
}

describe("executeProviderOperation", () => {
  it("runs a successful operation with attempt context and observations", async () => {
    const clock = new ManualProviderClock();
    const { observations, circuits, observer } = recordingObserver();
    const contexts: ProviderAttemptContext[] = [];
    let signalAbortedDuringOperation = true;

    const result = await executeProviderOperation({
      adapter: "fake-adapter",
      connection: "conn-1",
      model: "model-1",
      ports: clock,
      observer,
      policy: { limits: { rateLimit: null } },
      operation: (context) => {
        contexts.push(context);
        signalAbortedDuringOperation = context.signal.aborted;
        context.reportResponseStart();
        context.reportActivity();
        return { ok: true };
      },
    });

    expect(result).toEqual({ ok: true });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.attempt).toBe(1);
    expect(contexts[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(signalAbortedDuringOperation).toBe(false);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      adapter: "fake-adapter",
      connection: "conn-1",
      model: "model-1",
      attempt: 1,
      outcome: "success",
      decision: "completed",
      breakerState: "closed",
    });
    expect(circuits).toEqual([]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("returns an undefined result and defaults connection to the adapter name", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();

    const result = await executeProviderOperation({
      adapter: "fake-adapter",
      ports: clock,
      observer,
      operation: () => undefined,
    });

    expect(result).toBeUndefined();
    expect(observations[0]).toMatchObject({
      adapter: "fake-adapter",
      connection: "fake-adapter",
      model: "",
      decision: "completed",
    });
  });

  it("labels non-streaming operation attempts and omits stream stats", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();

    const result = await executeProviderOperation({
      adapter: "fake-adapter",
      connection: "conn-1",
      model: "embedding-model",
      operationKind: "embed",
      ports: clock,
      observer,
      operation: () => ({ vectors: [[0.1, 0.2]] }),
    });

    expect(result).toEqual({ vectors: [[0.1, 0.2]] });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      operation: "embed",
      outcome: "success",
      decision: "completed",
    });
    expect(observations[0]?.stats).toBeUndefined();
  });

  it("labels every retry and terminal failure observation with the operation kind", async () => {
    const clock = new ManualProviderClock({ random: 0 });
    const { observations, observer } = recordingObserver();

    const pending = executeProviderOperation({
      adapter: "fake-adapter",
      connection: "conn-1",
      operationKind: "models",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        retry: {
          maxAttempts: 2,
          baseDelayMs: 50,
          maxDelayMs: 200,
          maxRetryAfterMs: 1_000,
        },
      },
      operation: (context) => {
        throw networkError(`temporary-${context.attempt}`);
      },
    });
    pending.catch(() => undefined);
    await flushAsync();
    clock.advanceBy(50);
    await expect(pending).rejects.toMatchObject({
      category: "network",
      attempt: 2,
    });

    expect(observations.map((entry) => entry.operation)).toEqual([
      "models",
      "models",
    ]);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "fail",
    ]);
    expect(observations.every((entry) => entry.stats === undefined)).toBe(true);
  });

  it("supports every non-streaming operation kind label without stats", async () => {
    const kinds = [
      "embed",
      "models",
      "probe",
      "batch_submit",
      "batch_status",
      "batch_list",
      "batch_cancel",
      "batch_file_download",
      "count_tokens",
    ] as const;
    for (const operationKind of kinds) {
      const { observations, observer } = recordingObserver();
      await executeProviderOperation({
        adapter: "fake-adapter",
        operationKind,
        observer,
        operation: () => operationKind,
      });
      expect(observations).toHaveLength(1);
      expect(observations[0]).toMatchObject({ operation: operationKind });
      expect(observations[0]?.stats).toBeUndefined();
    }
  });

  it("rejects unknown or streaming operation kinds before invoking the operation", async () => {
    let invoked = false;
    const operation = (): string => {
      invoked = true;
      return "unreachable";
    };
    await expect(
      executeProviderOperation({
        adapter: "fake-adapter",
        operationKind: "unknown" as never,
        operation,
      }),
    ).rejects.toThrow(/operation kind/i);
    await expect(
      executeProviderOperation({
        adapter: "fake-adapter",
        operationKind: "stream",
        operation,
      }),
    ).rejects.toThrow(/streaming/i);
    expect(invoked).toBe(false);
  });

  it("rejects empty adapter and connection names", async () => {
    await expect(
      executeProviderOperation({
        adapter: "  ",
        operation: () => undefined,
      }),
    ).rejects.toThrow(/adapter/i);
    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "  ",
        operation: () => undefined,
      }),
    ).rejects.toThrow(/connection/i);
  });

  it("retries retryable failures with exponential backoff and attempt metadata", async () => {
    const clock = new ManualProviderClock({ random: 0 });
    const { observations, observer } = recordingObserver();
    const contexts: ProviderAttemptContext[] = [];

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      model: "m",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        retry: {
          maxAttempts: 3,
          baseDelayMs: 50,
          maxDelayMs: 200,
          maxRetryAfterMs: 1_000,
        },
      },
      operation: (context) => {
        contexts.push(context);
        if (context.attempt === 1) {
          throw networkError("temporary-1");
        }
        if (context.attempt === 2) {
          throw new ProviderError("temporary-2", {
            category: "server",
            retryable: true,
            status: 500,
          });
        }
        return "ok";
      },
    });
    pending.catch(() => undefined);
    await flushAsync();
    expect(contexts).toHaveLength(1);

    clock.advanceBy(49);
    await flushAsync();
    expect(contexts).toHaveLength(1);
    clock.advanceBy(1);
    await flushAsync();
    expect(contexts).toHaveLength(2);

    clock.advanceBy(99);
    await flushAsync();
    expect(contexts).toHaveLength(2);
    clock.advanceBy(1);
    await flushAsync();
    expect(contexts).toHaveLength(3);

    await expect(pending).resolves.toBe("ok");
    expect(contexts.map((context) => context.attempt)).toEqual([1, 2, 3]);
    expect(contexts.every((context) => context.signal.aborted)).toBe(true);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "retry",
      "completed",
    ]);
    expect(observations.map((entry) => entry.waitMs)).toEqual([
      50,
      100,
      undefined,
    ]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("waits exactly for Retry-After without jitter", async () => {
    const clock = new ManualProviderClock({ random: 0.9 });
    const { observations, observer } = recordingObserver();
    const attempts: number[] = [];

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      model: "m",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        retry: {
          maxAttempts: 2,
          baseDelayMs: 10,
          maxDelayMs: 100,
          maxRetryAfterMs: 1_000,
        },
      },
      operation: (context) => {
        attempts.push(context.attempt);
        if (context.attempt === 1) {
          throw new ProviderError("rate limited", {
            category: "rate_limit",
            retryable: true,
            status: 429,
            retryAfterMs: 100,
          });
        }
        return "after-retry";
      },
    });
    pending.catch(() => undefined);
    await flushAsync();
    expect(attempts).toEqual([1]);

    clock.advanceBy(99);
    await flushAsync();
    expect(attempts).toEqual([1]);
    clock.advanceBy(1);
    await flushAsync();
    expect(attempts).toEqual([1, 2]);

    await expect(pending).resolves.toBe("after-retry");
    expect(observations[0]).toMatchObject({
      decision: "retry",
      waitMs: 100,
      category: "rate_limit",
      status: 429,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("fails fast when Retry-After exceeds the maximum wait", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    let calls = 0;

    const error = await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        model: "m",
        ports: clock,
        observer,
        policy: {
          limits: { rateLimit: null },
          retry: { maxAttempts: 3, maxRetryAfterMs: 1_000 },
        },
        operation: () => {
          calls += 1;
          throw new ProviderError("rate limited", {
            category: "rate_limit",
            retryable: true,
            status: 429,
            retryAfterMs: 5_000,
            requestId: "req_1",
            detail: "retry later",
          });
        },
      }),
    );

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: false,
      status: 429,
      retryAfterMs: 5_000,
      requestId: "req_1",
      detail: "retry later",
      attempt: 1,
      provider: "fake",
      connection: "conn",
      model: "m",
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      decision: "fail_fast",
      category: "rate_limit",
      retryable: false,
      status: 429,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("does not retry non-retryable categories and enriches final errors", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    let calls = 0;

    const error = await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn-a",
        model: "m-a",
        ports: clock,
        observer,
        policy: {
          limits: { rateLimit: null },
          retry: { maxAttempts: 3, baseDelayMs: 0 },
        },
        operation: () => {
          calls += 1;
          throw new ProviderError("denied", {
            category: "authentication",
            retryable: true,
            status: 401,
          });
        },
      }),
    );

    expect(calls).toBe(1);
    expect(error).toMatchObject({
      category: "authentication",
      retryable: true,
      status: 401,
      attempt: 1,
      provider: "fake",
      connection: "conn-a",
      model: "m-a",
    });
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "authentication",
      retryable: true,
    });
  });

  it("passes ProviderRequestError through without retrying or wrapping", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const preflight = new ProviderRequestError([
      { path: "model", message: "missing", code: "invalid_request" },
    ]);
    let calls = 0;

    const error = await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        ports: clock,
        observer,
        policy: {
          limits: { rateLimit: null },
          retry: { maxAttempts: 3, baseDelayMs: 0 },
        },
        operation: () => {
          calls += 1;
          throw preflight;
        },
      }),
    );

    expect(calls).toBe(1);
    expect(error).toBe(preflight);
    expect(observations[0]).toMatchObject({
      decision: "fail",
      retryable: false,
    });
    expect(observations[0]?.category).toBeUndefined();
  });

  it("normalizes unknown errors to sanitized non-retryable protocol errors", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const secret = "sk-live-secret-123456";
    let calls = 0;

    const error = await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        model: "m",
        ports: clock,
        observer,
        policy: {
          limits: { rateLimit: null },
          retry: { maxAttempts: 3, baseDelayMs: 0 },
        },
        operation: () => {
          calls += 1;
          throw new Error(
            `failed ${secret} at https://user:pass@example.test/v1?api_key=query-secret#frag`,
          );
        },
      }),
    );

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(ProviderError);
    const providerError = error as ProviderError;
    expect(providerError).toMatchObject({
      category: "protocol",
      retryable: false,
      attempt: 1,
      provider: "fake",
      connection: "conn",
      model: "m",
    });
    const inspected = inspect(providerError);
    for (const leaked of [
      secret,
      "pass",
      "query-secret",
      "#frag",
      "api_key=",
    ]) {
      expect(providerError.message).not.toContain(leaked);
      expect(inspected).not.toContain(leaked);
    }
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "protocol",
      retryable: false,
    });
  });

  it("times out headers even when the operation ignores its signal", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    let context: ProviderAttemptContext | undefined;
    let calls = 0;

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      model: "m",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
      operation: (attemptContext) => {
        calls += 1;
        context = attemptContext;
        return new Promise<never>(() => undefined);
      },
    });
    const outcome = rejected(pending);
    await flushAsync();
    expect(calls).toBe(1);
    expect(context?.signal.aborted).toBe(false);

    clock.advanceBy(99);
    await flushAsync();
    expect(context?.signal.aborted).toBe(false);
    clock.advanceBy(1);

    const error = await outcome;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "fake",
      connection: "conn",
      model: "m",
      attempt: 1,
    });
    expect((error as ProviderError).message).toMatch(/headers/i);
    expect(context?.signal.aborted).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(observations[0]).toMatchObject({
      outcome: "error",
      category: "timeout",
      retryable: true,
      decision: "fail",
      timeoutKind: "headers",
    });
  });

  it("times out idle operations after response start without semantic events", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const gate = deferred<never>();
    let context: ProviderAttemptContext | undefined;
    let calls = 0;

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      model: "m",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
      operation: (attemptContext) => {
        calls += 1;
        context = attemptContext;
        context.reportResponseStart();
        return gate.promise;
      },
    });
    const outcome = rejected(pending);
    await flushAsync();
    expect(calls).toBe(1);

    clock.advanceBy(99);
    await flushAsync();
    expect(context?.signal.aborted).toBe(false);
    clock.advanceBy(1);

    const error = await outcome;
    expect(error).toMatchObject({
      category: "timeout",
      retryable: true,
      attempt: 1,
    });
    expect((error as ProviderError).message).toMatch(
      /operation.*without activity/i,
    );
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "timeout",
      timeoutKind: "idle",
      retryable: true,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("resets idle timing on reported activity", async () => {
    const clock = new ManualProviderClock();
    const gate = deferred<string>();
    let context: ProviderAttemptContext | undefined;

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      ports: clock,
      policy: {
        limits: { rateLimit: null },
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
      operation: (attemptContext) => {
        context = attemptContext;
        context.reportResponseStart();
        return gate.promise;
      },
    });
    pending.catch(() => undefined);
    await flushAsync();

    clock.advanceBy(80);
    await flushAsync();
    context?.reportActivity();
    clock.advanceBy(80);
    await flushAsync();
    expect(context?.signal.aborted).toBe(false);

    gate.resolve("done");
    await expect(pending).resolves.toBe("done");
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("times out total operations that keep reporting activity", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const gate = deferred<never>();
    let context: ProviderAttemptContext | undefined;

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      model: "m",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 150,
        },
        retry: { maxAttempts: 1 },
      },
      operation: (attemptContext) => {
        context = attemptContext;
        context.reportResponseStart();
        return gate.promise;
      },
    });
    const outcome = rejected(pending);
    await flushAsync();

    clock.advanceBy(100);
    await flushAsync();
    context?.reportActivity();
    clock.advanceBy(50);

    const error = await outcome;
    expect(error).toMatchObject({
      category: "timeout",
      retryable: true,
      attempt: 1,
    });
    expect((error as ProviderError).message).toMatch(/total timeout/i);
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "timeout",
      timeoutKind: "total",
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("propagates a pre-aborted caller reason without invoking the operation", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    controller.abort(reason);
    let calls = 0;

    const error = await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        ports: clock,
        observer,
        signal: controller.signal,
        operation: () => {
          calls += 1;
          return "never";
        },
      }),
    );

    expect(error).toBe(reason);
    expect(calls).toBe(0);
    expect(observations).toEqual([]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("propagates caller abort during an operation and releases its permit", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const runtime = new ProviderExecutionRuntime({ ports: clock, observer });
    const controller = new AbortController();
    const reason = new Error("stop now");
    let context: ProviderAttemptContext | undefined;
    let calls = 0;

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      runtime,
      signal: controller.signal,
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
      operation: (attemptContext) => {
        calls += 1;
        context = attemptContext;
        return new Promise<never>(() => undefined);
      },
    });
    const outcome = rejected(pending);
    await flushAsync();
    expect(calls).toBe(1);
    expect(context?.signal.aborted).toBe(false);

    controller.abort(reason);
    const error = await outcome;
    expect(error).toBe(reason);
    expect(context?.signal.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });
    expect(clock.pendingTimerCount()).toBe(0);

    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        runtime,
        policy: {
          limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
        },
        operation: () => "released",
      }),
    ).resolves.toBe("released");
  });

  it("enforces FIFO permits and removes aborted queued operations", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const runtime = new ProviderExecutionRuntime({ ports: clock, observer });
    const gate = deferred<string>();
    const controller = new AbortController();
    const reason = new Error("cancel queued");
    let firstCalls = 0;
    let secondCalls = 0;
    let thirdCalls = 0;

    const first = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      runtime,
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 2, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
      operation: () => {
        firstCalls += 1;
        return gate.promise;
      },
    });
    await flushAsync();
    expect(firstCalls).toBe(1);

    const second = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      runtime,
      signal: controller.signal,
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 2, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
      operation: () => {
        secondCalls += 1;
        return "second";
      },
    });
    const secondOutcome = rejected(second);
    await flushAsync();
    expect(secondCalls).toBe(0);

    controller.abort(reason);
    await expect(secondOutcome).resolves.toBe(reason);
    expect(secondCalls).toBe(0);

    const third = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      runtime,
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 2, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
      operation: () => {
        thirdCalls += 1;
        return "third";
      },
    });
    await flushAsync();
    expect(thirdCalls).toBe(0);

    gate.resolve("first");
    await expect(first).resolves.toBe("first");
    await expect(third).resolves.toBe("third");
    expect(secondCalls).toBe(0);
    expect(thirdCalls).toBe(1);
    expect(
      observations.filter((entry) => entry.decision === "aborted"),
    ).toHaveLength(1);
  });

  it("opens and closes the circuit breaker with half-open probes", async () => {
    const clock = new ManualProviderClock();
    const { circuits, observer } = recordingObserver();
    const runtime = new ProviderExecutionRuntime({ ports: clock, observer });
    const policy = {
      limits: { maxConcurrent: 4, maxQueued: 0, rateLimit: null },
      retry: { maxAttempts: 1 },
      circuitBreaker: {
        failureThreshold: 2,
        cooldownMs: 1_000,
        halfOpenMaxProbes: 1,
      },
    };
    let calls = 0;

    const fail = () =>
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        model: "m",
        runtime,
        policy,
        operation: () => {
          calls += 1;
          throw networkError();
        },
      });

    await rejected(fail());
    expect(runtime.circuitState("conn")).toBe("closed");
    await rejected(fail());
    expect(runtime.circuitState("conn")).toBe("open");
    expect(circuits.at(-1)).toMatchObject({ from: "closed", to: "open" });

    const fastFail = await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        model: "m",
        runtime,
        policy,
        operation: () => {
          calls += 1;
          return "unexpected";
        },
      }),
    );
    expect(calls).toBe(2);
    expect(fastFail).toMatchObject({
      category: "overloaded",
      retryable: false,
      attempt: 1,
    });
    expect((fastFail as ProviderError).retryAfterMs).toBeGreaterThan(0);

    clock.advanceBy(1_000);
    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        model: "m",
        runtime,
        policy,
        operation: () => "probe-ok",
      }),
    ).resolves.toBe("probe-ok");
    expect(runtime.circuitState("conn")).toBe("closed");
    expect(circuits.at(-1)).toMatchObject({ to: "closed" });
  });

  it("bypasses breaker reads and updates while keeping permits and observations", async () => {
    const clock = new ManualProviderClock();
    const { observations, circuits, observer } = recordingObserver();
    const runtime = new ProviderExecutionRuntime({ ports: clock, observer });
    const policy = {
      limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
      retry: { maxAttempts: 1 },
      circuitBreaker: {
        failureThreshold: 2,
        cooldownMs: 1_000,
        halfOpenMaxProbes: 1,
      },
    };

    for (let index = 0; index < 2; index += 1) {
      await rejected(
        executeProviderOperation({
          adapter: "fake",
          connection: "conn",
          runtime,
          policy,
          operation: () => {
            throw networkError();
          },
        }),
      );
    }
    expect(runtime.circuitState("conn")).toBe("open");
    const transitionsBefore = circuits.length;
    const observationsBefore = observations.length;

    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        model: "m",
        runtime,
        policy,
        bypassCircuitBreaker: true,
        operation: () => "bypassed",
      }),
    ).resolves.toBe("bypassed");
    expect(runtime.circuitState("conn")).toBe("open");
    expect(circuits).toHaveLength(transitionsBefore);
    const bypassObservation = observations.at(-1);
    expect(bypassObservation).toMatchObject({
      outcome: "success",
      decision: "completed",
      attempt: 1,
    });
    expect(bypassObservation && "breakerState" in bypassObservation).toBe(
      false,
    );

    await rejected(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        runtime,
        policy,
        bypassCircuitBreaker: true,
        operation: () => {
          throw networkError("bypass failure");
        },
      }),
    );
    expect(runtime.circuitState("conn")).toBe("open");
    expect(circuits).toHaveLength(transitionsBefore);
    expect(observations.length).toBe(observationsBefore + 2);

    const fresh = new ProviderExecutionRuntime({ ports: clock });
    for (let index = 0; index < 2; index += 1) {
      await rejected(
        executeProviderOperation({
          adapter: "fake",
          connection: "fresh",
          runtime: fresh,
          policy,
          bypassCircuitBreaker: true,
          operation: () => {
            throw networkError();
          },
        }),
      );
    }
    expect(fresh.circuitState("fresh")).toBe("closed");
  });

  it("releases permits after timeout failures", async () => {
    const clock = new ManualProviderClock();
    const runtime = new ProviderExecutionRuntime({ ports: clock });
    const policy = {
      limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
      timeouts: {
        headersTimeoutMs: 50,
        idleTimeoutMs: 1_000,
        totalTimeoutMs: 1_000,
      },
      retry: { maxAttempts: 1 },
    };

    const pending = executeProviderOperation({
      adapter: "fake",
      connection: "conn",
      runtime,
      policy,
      operation: () => new Promise<never>(() => undefined),
    });
    const outcome = rejected(pending);
    await flushAsync();
    clock.advanceBy(50);
    await expect(outcome).resolves.toMatchObject({ category: "timeout" });

    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        runtime,
        policy: { limits: policy.limits },
        operation: () => "after-timeout",
      }),
    ).resolves.toBe("after-timeout");
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("isolates observer failures and still releases permits on errors", async () => {
    const clock = new ManualProviderClock();
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: {
        onAttempt() {
          throw new Error("sync observer failure");
        },
        onCircuitChange() {
          return Promise.reject(new Error("async observer failure"));
        },
      },
    });
    const policy = {
      limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
      retry: { maxAttempts: 1 },
    };

    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        runtime,
        policy,
        operation: () => "ok",
      }),
    ).resolves.toBe("ok");

    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        runtime,
        policy,
        operation: () => {
          throw networkError();
        },
      }),
    ).rejects.toMatchObject({ category: "network" });

    await expect(
      executeProviderOperation({
        adapter: "fake",
        connection: "conn",
        runtime,
        policy,
        operation: () => "after-error",
      }),
    ).resolves.toBe("after-error");
    expect(clock.pendingTimerCount()).toBe(0);
  });
});

// Keep the unused import check explicit: operation APIs do not yield events.
export type _NoOperationEvents = ProviderEvent;
