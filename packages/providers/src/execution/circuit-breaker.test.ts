import {
  type LLMProvider,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { ManualProviderClock } from "../testing/manual-clock.js";
import { createResilientProvider } from "./provider.js";
import {
  type ProviderAttemptObservation,
  type ProviderCircuitChange,
  ProviderExecutionRuntime,
} from "./runtime.js";

const EMPTY_EVENTS: readonly ProviderEvent[] = [];

function request(
  model = "m",
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model,
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

function textEvent(text: string): ProviderEvent {
  return { type: "text_delta", text };
}

function doneEvent(): ProviderEvent {
  return { type: "done", finishReason: "stop" };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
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

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

interface Collected {
  events: ProviderEvent[];
  error?: unknown;
}

async function collect(
  stream: AsyncIterable<ProviderEvent>,
): Promise<Collected> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of stream) {
      events.push(event);
    }
  } catch (error) {
    return { events, error };
  }
  return { events };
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

interface ScriptedTurn {
  events?: readonly ProviderEvent[];
  error?: unknown;
  gate?: Deferred<void>;
  waitForAbort?: boolean;
}

class ScriptedProvider implements LLMProvider {
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(
    private readonly turns: readonly ScriptedTurn[],
    readonly name = "scripted",
  ) {}

  async *stream(
    providerRequest: ProviderRequest,
  ): AsyncIterable<ProviderEvent> {
    this.requests.push(providerRequest);
    const turn = this.turns[this.index];
    this.index += 1;
    if (turn === undefined) {
      yield* EMPTY_EVENTS;
      throw new Error("scripted turns exhausted");
    }
    if (turn.waitForAbort === true) {
      await waitForAbort(providerRequest.signal);
      yield* EMPTY_EVENTS;
      return;
    }
    if (turn.gate !== undefined) {
      await turn.gate.promise;
    }
    for (const event of turn.events ?? []) {
      yield event;
    }
    if (turn.error !== undefined) {
      throw turn.error;
    }
  }
}

function networkError(message = "network failure"): ProviderError {
  return new ProviderError(message, {
    category: "network",
    retryable: true,
  });
}

describe("ResilientProvider circuit breaker", () => {
  it("opens after consecutive retryable-category failures and closes after a clean probe", async () => {
    const clock = new ManualProviderClock({ now: 100 });
    const { observations, circuits, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      { error: networkError("one") },
      { error: networkError("two") },
      { events: [doneEvent()] },
      { error: networkError("three") },
      { error: networkError("four") },
      { error: networkError("five") },
      { events: [doneEvent()] },
      { error: networkError("after close") },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 3,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    expect((await collect(wrapped.stream(request()))).error).toMatchObject({
      category: "network",
    });
    expect((await collect(wrapped.stream(request()))).error).toMatchObject({
      category: "network",
    });
    expect(runtimeState(wrapped, "conn")).toBe("closed");
    expect(circuits).toEqual([]);

    // A success resets the consecutive failure counter.
    expect((await collect(wrapped.stream(request()))).error).toBeUndefined();
    expect((await collect(wrapped.stream(request()))).error).toMatchObject({
      category: "network",
    });
    expect((await collect(wrapped.stream(request()))).error).toMatchObject({
      category: "network",
    });
    expect(runtimeState(wrapped, "conn")).toBe("closed");
    expect(circuits).toEqual([]);

    const sixth = await collect(wrapped.stream(request()));
    expect(sixth.error).toMatchObject({ category: "network", attempt: 1 });
    expect(runtimeState(wrapped, "conn")).toBe("open");
    expect(circuits).toEqual([
      {
        connection: "conn",
        from: "closed",
        to: "open",
        reason: "failure_threshold",
        atMs: 100,
      },
    ]);
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "fail",
      category: "network",
      breakerState: "open",
    });

    const requestCountWhileOpen = provider.requests.length;
    const fastFail = await collect(wrapped.stream(request()));
    expect(fastFail.events).toEqual([]);
    expect(fastFail.error).toBeInstanceOf(ProviderError);
    expect(fastFail.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      retryAfterMs: 1_000,
      provider: "scripted",
      connection: "conn",
      model: "m",
      attempt: 1,
    });
    expect(provider.requests).toHaveLength(requestCountWhileOpen);
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "breaker_open",
      category: "overloaded",
      retryable: false,
      breakerState: "open",
    });

    clock.advanceBy(400);
    const stillOpen = await collect(wrapped.stream(request()));
    expect(stillOpen.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      retryAfterMs: 600,
    });
    expect(provider.requests).toHaveLength(requestCountWhileOpen);

    clock.advanceBy(600);
    expect(runtimeState(wrapped, "conn")).toBe("half-open");

    const probe = await collect(wrapped.stream(request()));
    expect(probe.error).toBeUndefined();
    expect(probe.events).toEqual([doneEvent()]);
    expect(provider.requests).toHaveLength(requestCountWhileOpen + 1);
    expect(runtimeState(wrapped, "conn")).toBe("closed");
    expect(circuits.slice(1)).toEqual([
      {
        connection: "conn",
        from: "open",
        to: "half-open",
        reason: "cooldown_elapsed",
        atMs: 1_100,
      },
      {
        connection: "conn",
        from: "half-open",
        to: "closed",
        reason: "probe_succeeded",
        atMs: 1_100,
      },
    ]);
    expect(observations.at(-1)).toMatchObject({
      outcome: "success",
      decision: "completed",
      breakerState: "closed",
    });

    // Failure counter was reset on close: one failure does not reopen.
    const afterClose = await collect(wrapped.stream(request()));
    expect(afterClose.error).toMatchObject({ category: "network" });
    expect(runtimeState(wrapped, "conn")).toBe("closed");
    expect(circuits).toHaveLength(3);
  });

  it("reopens on any probe error and resets the cooldown", async () => {
    const clock = new ManualProviderClock();
    const { circuits, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      { error: networkError("open it") },
      {
        error: new ProviderError("bad credential", {
          category: "authentication",
          retryable: false,
        }),
      },
      { events: [doneEvent()] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    expect((await collect(wrapped.stream(request()))).error).toMatchObject({
      category: "network",
    });
    expect(runtimeState(wrapped, "conn")).toBe("open");

    clock.advanceBy(1_000);
    const probe = await collect(wrapped.stream(request()));
    expect(probe.error).toMatchObject({ category: "authentication" });
    expect(runtimeState(wrapped, "conn")).toBe("open");
    expect(circuits).toEqual([
      {
        connection: "conn",
        from: "closed",
        to: "open",
        reason: "failure_threshold",
        atMs: 0,
      },
      {
        connection: "conn",
        from: "open",
        to: "half-open",
        reason: "cooldown_elapsed",
        atMs: 1_000,
      },
      {
        connection: "conn",
        from: "half-open",
        to: "open",
        reason: "probe_failed",
        atMs: 1_000,
      },
    ]);

    const immediate = await collect(wrapped.stream(request()));
    expect(immediate.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      retryAfterMs: 1_000,
    });

    clock.advanceBy(500);
    const halfway = await collect(wrapped.stream(request()));
    expect(halfway.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      retryAfterMs: 500,
    });

    clock.advanceBy(500);
    const recovered = await collect(wrapped.stream(request()));
    expect(recovered.error).toBeUndefined();
    expect(recovered.events).toEqual([doneEvent()]);
    expect(runtimeState(wrapped, "conn")).toBe("closed");
  });

  it("ignores non-retryable errors and caller aborts in the closed failure count", async () => {
    const clock = new ManualProviderClock();
    const provider = new ScriptedProvider([
      { error: networkError("one") },
      { error: networkError("two") },
      {
        error: new ProviderError("invalid request", {
          category: "invalid_request",
          retryable: false,
        }),
      },
      { waitForAbort: true },
      { error: networkError("three") },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 3,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    await collect(wrapped.stream(request()));
    await collect(wrapped.stream(request()));
    expect(runtimeState(wrapped, "conn")).toBe("closed");

    const nonRetryable = await collect(wrapped.stream(request()));
    expect(nonRetryable.error).toMatchObject({ category: "invalid_request" });
    expect(runtimeState(wrapped, "conn")).toBe("closed");

    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const aborted = collect(
      wrapped.stream(request("m", { signal: controller.signal })),
    );
    await flushAsync();
    controller.abort(reason);
    const abortedResult = await aborted;
    expect(abortedResult.error).toBe(reason);
    expect(runtimeState(wrapped, "conn")).toBe("closed");

    const thirdFailure = await collect(wrapped.stream(request()));
    expect(thirdFailure.error).toMatchObject({ category: "network" });
    expect(runtimeState(wrapped, "conn")).toBe("open");
  });

  it("counts retryable-category failures even when output made them non-retryable", async () => {
    const clock = new ManualProviderClock();
    const provider = new ScriptedProvider([
      {
        events: [textEvent("partial")],
        error: new ProviderError("connection dropped mid-stream", {
          category: "network",
          retryable: false,
        }),
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.events).toEqual([textEvent("partial")]);
    expect(result.error).toMatchObject({
      category: "network",
      retryable: false,
      attempt: 1,
    });
    expect(provider.requests).toHaveLength(1);
    expect(runtimeState(wrapped, "conn")).toBe("open");
  });

  it("allows one half-open probe and releases permits on breaker rejection", async () => {
    const clock = new ManualProviderClock();
    const { observations, circuits, observer } = recordingObserver();
    const probeGate = deferred<void>();
    const provider = new ScriptedProvider([
      { error: networkError("open it") },
      { gate: probeGate, events: [doneEvent()] },
      { events: [doneEvent()] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: { maxConcurrent: 2, maxQueued: 4, rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    await collect(wrapped.stream(request("open")));
    expect(runtimeState(wrapped, "conn")).toBe("open");

    clock.advanceBy(1_000);
    const probe = collect(wrapped.stream(request("probe")));
    await flushAsync();
    expect(provider.requests).toHaveLength(2);
    expect(runtimeState(wrapped, "conn")).toBe("half-open");

    const rejectedB = await collect(wrapped.stream(request("B")));
    expect(rejectedB.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      retryAfterMs: 0,
      provider: "scripted",
      connection: "conn",
      model: "B",
    });
    const rejectedObservation = observations.at(-1);
    expect(rejectedObservation).toMatchObject({
      outcome: "error",
      decision: "breaker_open",
      category: "overloaded",
      retryable: false,
      breakerState: "half-open",
    });

    // The rejected request released its permit; another request reaches the
    // breaker immediately instead of queueing behind a leaked permit.
    const rejectedC = collect(wrapped.stream(request("C")));
    await flushAsync();
    expect(provider.requests).toHaveLength(2);
    expect(
      observations.some(
        (entry) => entry.model === "C" && entry.decision === "breaker_open",
      ),
    ).toBe(true);

    probeGate.resolve(undefined);
    const probeResult = await probe;
    expect(probeResult.error).toBeUndefined();
    expect(probeResult.events).toEqual([doneEvent()]);
    const cResult = await rejectedC;
    expect(cResult.error).toMatchObject({
      category: "overloaded",
      retryable: false,
    });
    expect(runtimeState(wrapped, "conn")).toBe("closed");

    const normal = await collect(wrapped.stream(request("D")));
    expect(normal.error).toBeUndefined();
    expect(circuits.map((change) => `${change.from}->${change.to}`)).toEqual([
      "closed->open",
      "open->half-open",
      "half-open->closed",
    ]);
  });

  it("frees the half-open probe slot when a probe is cancelled by the caller", async () => {
    const clock = new ManualProviderClock();
    const { circuits, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      { error: networkError("open it") },
      { waitForAbort: true },
      { events: [doneEvent()] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    await collect(wrapped.stream(request()));
    clock.advanceBy(1_000);

    const controller = new AbortController();
    const reason = new Error("cancel probe");
    const probe = collect(
      wrapped.stream(request("m", { signal: controller.signal })),
    );
    await flushAsync();
    expect(provider.requests).toHaveLength(2);
    expect(runtimeState(wrapped, "conn")).toBe("half-open");

    controller.abort(reason);
    const probeResult = await probe;
    expect(probeResult.events).toEqual([]);
    expect(probeResult.error).toBe(reason);
    expect(runtimeState(wrapped, "conn")).toBe("half-open");
    expect(circuits.map((change) => `${change.from}->${change.to}`)).toEqual([
      "closed->open",
      "open->half-open",
    ]);

    const next = await collect(wrapped.stream(request()));
    expect(next.error).toBeUndefined();
    expect(next.events).toEqual([doneEvent()]);
    expect(provider.requests).toHaveLength(3);
    expect(runtimeState(wrapped, "conn")).toBe("closed");
    expect(circuits.map((change) => `${change.from}->${change.to}`)).toEqual([
      "closed->open",
      "open->half-open",
      "half-open->closed",
    ]);
  });

  it("keeps circuit state isolated per connection on a shared runtime", async () => {
    const clock = new ManualProviderClock();
    const sharedRuntime = new ProviderExecutionRuntime({
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
      ports: clock,
    });
    const failing = new ScriptedProvider([{ error: networkError("open it") }]);
    const healthy = new ScriptedProvider([
      { events: [doneEvent()] },
      { events: [doneEvent()] },
    ]);
    const failingProvider = createResilientProvider(failing, {
      runtime: sharedRuntime,
      connection: "conn-a",
    });
    const healthyProvider = createResilientProvider(healthy, {
      runtime: sharedRuntime,
      connection: "conn-b",
    });

    await collect(failingProvider.stream(request()));
    expect(sharedRuntime.circuitState("conn-a")).toBe("open");
    expect(sharedRuntime.circuitState("conn-b")).toBe("closed");

    const firstHealthy = await collect(healthyProvider.stream(request()));
    expect(firstHealthy.error).toBeUndefined();
    const secondHealthy = await collect(healthyProvider.stream(request()));
    expect(secondHealthy.error).toBeUndefined();
    expect(healthy.requests).toHaveLength(2);

    const stillOpen = await collect(failingProvider.stream(request()));
    expect(stillOpen.error).toMatchObject({
      category: "overloaded",
      retryable: false,
    });
    expect(failing.requests).toHaveLength(1);
  });

  it("fast-fails open requests without retrying even when retry attempts remain", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
      ports: clock,
      observer,
    });
    const openerWrapper = createResilientProvider(
      new ScriptedProvider([{ error: networkError("open it") }]),
      {
        runtime,
        connection: "conn",
        policy: { retry: { maxAttempts: 1 } },
      },
    );
    await collect(openerWrapper.stream(request()));
    expect(runtime.circuitState("conn")).toBe("open");
    observations.length = 0;

    const openProvider = new ScriptedProvider([{ events: [doneEvent()] }]);
    const openWrapper = createResilientProvider(openProvider, {
      runtime,
      connection: "conn",
    });
    const result = await collect(openWrapper.stream(request()));
    expect(result.events).toEqual([]);
    expect(result.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      attempt: 1,
    });
    expect(openProvider.requests).toHaveLength(0);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      decision: "breaker_open",
      outcome: "error",
      category: "overloaded",
      retryable: false,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("keeps caller abort precedence when an observer aborts during a circuit transition", async () => {
    const clock = new ManualProviderClock();
    const controller = new AbortController();
    const reason = new Error("caller aborted during circuit transition");
    let observedChanges = 0;
    const provider = new ScriptedProvider([
      { error: networkError("open it") },
      { events: [doneEvent()] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer: {
        onCircuitChange(change) {
          observedChanges += 1;
          if (change.to === "half-open") {
            controller.abort(reason);
          }
        },
      },
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 100,
          halfOpenMaxProbes: 1,
        },
      },
    });

    await collect(wrapped.stream(request()));
    expect(runtimeState(wrapped, "conn")).toBe("open");
    clock.advanceBy(100);

    const raced = await collect(
      wrapped.stream(request("m", { signal: controller.signal })),
    );
    expect(raced.events).toEqual([]);
    expect(raced.error).toBe(reason);
    expect(provider.requests).toHaveLength(1);
    expect(runtimeState(wrapped, "conn")).toBe("half-open");

    // The aborted probe released its slot; a fresh call can probe and close.
    const recovered = await collect(wrapped.stream(request()));
    expect(recovered.error).toBeUndefined();
    expect(recovered.events).toEqual([doneEvent()]);
    expect(runtimeState(wrapped, "conn")).toBe("closed");
    expect(observedChanges).toBeGreaterThanOrEqual(3);
  });

  it("emits real circuit transitions through the isolated observer path", async () => {
    const clock = new ManualProviderClock();
    const provider = new ScriptedProvider([{ error: networkError("open it") }]);
    let observed = 0;
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer: {
        onCircuitChange() {
          observed += 1;
          throw new Error("observer failure must be isolated");
        },
      },
      policy: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1 },
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 1_000,
          halfOpenMaxProbes: 1,
        },
      },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toMatchObject({ category: "network" });
    expect(observed).toBe(1);
    expect(runtimeState(wrapped, "conn")).toBe("open");
  });
});

function runtimeState(
  wrapped: ReturnType<typeof createResilientProvider>,
  connection: string,
) {
  return wrapped.runtime.circuitState(connection);
}
