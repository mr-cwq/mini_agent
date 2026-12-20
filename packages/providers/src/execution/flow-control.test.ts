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

class GateProvider implements LLMProvider {
  readonly name = "gated";
  readonly started: string[] = [];
  active = 0;
  maxActive = 0;
  private readonly gates = new Map<string, Deferred<void>>();

  gate(model: string): Deferred<void> {
    let gate = this.gates.get(model);
    if (gate === undefined) {
      gate = deferred<void>();
      this.gates.set(model, gate);
    }
    return gate;
  }

  async *stream(
    providerRequest: ProviderRequest,
  ): AsyncIterable<ProviderEvent> {
    const model = providerRequest.model;
    this.started.push(model);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await this.gate(model).promise;
      yield { type: "text_delta", text: model };
      yield { type: "done", finishReason: "stop" };
    } finally {
      this.active -= 1;
    }
  }
}

class ImmediateProvider implements LLMProvider {
  readonly name = "immediate";
  readonly started: string[] = [];

  async *stream(
    providerRequest: ProviderRequest,
  ): AsyncIterable<ProviderEvent> {
    this.started.push(providerRequest.model);
    yield { type: "text_delta", text: providerRequest.model };
    yield { type: "done", finishReason: "stop" };
  }
}

class RetryRedeemProvider implements LLMProvider {
  readonly name = "retry-redeem";
  readonly started: string[] = [];
  readonly bGate = deferred<void>();
  private aCalls = 0;

  async *stream(
    providerRequest: ProviderRequest,
  ): AsyncIterable<ProviderEvent> {
    const model = providerRequest.model;
    this.started.push(model);
    if (model === "A") {
      this.aCalls += 1;
      if (this.aCalls === 1) {
        yield* EMPTY_EVENTS;
        throw new ProviderError("temporary network failure", {
          category: "network",
          retryable: true,
        });
      }
      yield { type: "text_delta", text: "A2" };
      yield { type: "done", finishReason: "stop" };
      return;
    }
    await this.bGate.promise;
    yield { type: "text_delta", text: "B" };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("ResilientProvider per-connection admission", () => {
  it("admits attempts FIFO up to maxConcurrent and releases on completion", async () => {
    const clock = new ManualProviderClock();
    const provider = new GateProvider();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      policy: {
        limits: { maxConcurrent: 1, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
    });

    const first = collect(wrapped.stream(request("A")));
    const second = collect(wrapped.stream(request("B")));
    const third = collect(wrapped.stream(request("C")));
    await flushAsync();

    expect(provider.started).toEqual(["A"]);
    expect(provider.active).toBe(1);

    provider.gate("A").resolve(undefined);
    expect((await first).events).toEqual([
      { type: "text_delta", text: "A" },
      { type: "done", finishReason: "stop" },
    ]);
    await flushAsync();
    expect(provider.started).toEqual(["A", "B"]);

    provider.gate("B").resolve(undefined);
    await second;
    await flushAsync();
    expect(provider.started).toEqual(["A", "B", "C"]);

    provider.gate("C").resolve(undefined);
    await third;
    expect(provider.maxActive).toBe(1);
    expect(provider.active).toBe(0);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("releases permits before retry backoff and re-admits retries FIFO", async () => {
    const clock = new ManualProviderClock();
    const provider = new RetryRedeemProvider();
    const { observations, observer } = recordingObserver();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: { maxConcurrent: 1, rateLimit: null },
        retry: {
          maxAttempts: 2,
          baseDelayMs: 100,
          maxDelayMs: 1_000,
          maxRetryAfterMs: 0,
        },
      },
    });

    const first = collect(wrapped.stream(request("A")));
    const second = collect(wrapped.stream(request("B")));
    await flushAsync();

    // A failed and released its permit before waiting; B took the slot.
    expect(provider.started).toEqual(["A", "B"]);
    expect(observations.map((entry) => entry.decision)).toEqual(["retry"]);
    expect(observations[0]?.waitMs).toBe(100);

    provider.bGate.resolve(undefined);
    expect((await second).events).toContainEqual({
      type: "text_delta",
      text: "B",
    });
    await flushAsync();

    clock.advanceBy(100);
    await flushAsync();
    const firstResult = await first;
    expect(firstResult.error).toBeUndefined();
    expect(firstResult.events).toContainEqual({
      type: "text_delta",
      text: "A2",
    });
    expect(provider.started).toEqual(["A", "B", "A"]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("enforces a sliding-window rate limit per connection", async () => {
    const clock = new ManualProviderClock();
    const provider = new ImmediateProvider();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      policy: {
        limits: {
          maxConcurrent: 8,
          maxQueued: 4,
          rateLimit: { maxRequests: 2, windowMs: 1_000 },
        },
        retry: { maxAttempts: 1 },
      },
    });

    expect((await collect(wrapped.stream(request("1")))).error).toBeUndefined();
    expect((await collect(wrapped.stream(request("2")))).error).toBeUndefined();
    expect(provider.started).toEqual(["1", "2"]);

    const pending = collect(wrapped.stream(request("3")));
    await flushAsync();
    expect(provider.started).toEqual(["1", "2"]);
    expect(clock.pendingTimerCount()).toBe(1);

    clock.advanceBy(999);
    await flushAsync();
    expect(provider.started).toEqual(["1", "2"]);

    clock.advanceBy(1);
    await flushAsync();
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(provider.started).toEqual(["1", "2", "3"]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("allows unlimited requests when rateLimit is null", async () => {
    const clock = new ManualProviderClock();
    const provider = new ImmediateProvider();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
    });

    for (let index = 0; index < 61; index += 1) {
      const result = await collect(wrapped.stream(request(`r${index}`)));
      expect(result.error).toBeUndefined();
    }
    expect(provider.started).toHaveLength(61);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("removes an aborted queued waiter without consuming rate capacity", async () => {
    const clock = new ManualProviderClock();
    const provider = new ImmediateProvider();
    const { observations, observer } = recordingObserver();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: {
          maxConcurrent: 8,
          maxQueued: 4,
          rateLimit: { maxRequests: 1, windowMs: 1_000 },
        },
        retry: { maxAttempts: 1 },
      },
    });

    const first = await collect(wrapped.stream(request("A")));
    expect(first.error).toBeUndefined();

    const controller = new AbortController();
    const reason = new Error("caller cancelled queued request");
    const queuedB = collect(
      wrapped.stream(request("B", { signal: controller.signal })),
    );
    const queuedC = collect(wrapped.stream(request("C")));
    await flushAsync();
    expect(provider.started).toEqual(["A"]);
    expect(clock.pendingTimerCount()).toBe(1);

    clock.advanceBy(500);
    controller.abort(reason);
    const resultB = await queuedB;
    expect(resultB.events).toEqual([]);
    expect(resultB.error).toBe(reason);
    expect(provider.started).toEqual(["A"]);

    const bObservation = observations.find((entry) => entry.model === "B");
    expect(bObservation).toMatchObject({
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });

    // B was aborted at t=500 but consumed no rate slot: C is admitted when
    // A's slot expires at t=1000, not at t=1500.
    clock.advanceBy(500);
    await flushAsync();
    const resultC = await queuedC;
    expect(resultC.error).toBeUndefined();
    expect(provider.started).toEqual(["A", "C"]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("fails fast as non-retryable overloaded when the queue is full", async () => {
    const clock = new ManualProviderClock();
    const provider = new GateProvider();
    const { observations, observer } = recordingObserver();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 1, rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
    });

    const first = collect(wrapped.stream(request("A")));
    const second = collect(wrapped.stream(request("B")));
    await flushAsync();
    expect(provider.started).toEqual(["A"]);

    const rejected = await collect(wrapped.stream(request("C")));
    expect(rejected.events).toEqual([]);
    expect(rejected.error).toBeInstanceOf(ProviderError);
    expect(rejected.error).toMatchObject({
      category: "overloaded",
      retryable: false,
      provider: "gated",
      connection: "conn",
      model: "C",
      attempt: 1,
    });
    expect(provider.started).toEqual(["A"]);

    const cObservation = observations.find((entry) => entry.model === "C");
    expect(cObservation).toMatchObject({
      outcome: "error",
      decision: "queue_full",
      category: "overloaded",
      retryable: false,
      breakerState: "closed",
    });
    expect(
      observations.filter((entry) => entry.decision === "queue_full"),
    ).toHaveLength(1);

    provider.gate("A").resolve(undefined);
    await first;
    await flushAsync();
    expect(provider.started).toEqual(["A", "B"]);
    provider.gate("B").resolve(undefined);
    await second;
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("holds the permit across consumer pauses within one attempt", async () => {
    const clock = new ManualProviderClock();
    class PausingProvider implements LLMProvider {
      readonly name = "pausing";
      readonly started: string[] = [];
      private readonly gates = new Map<string, Deferred<void>>();

      gate(model: string): Deferred<void> {
        let gate = this.gates.get(model);
        if (gate === undefined) {
          gate = deferred<void>();
          this.gates.set(model, gate);
        }
        return gate;
      }

      async *stream(
        providerRequest: ProviderRequest,
      ): AsyncIterable<ProviderEvent> {
        const model = providerRequest.model;
        this.started.push(model);
        yield { type: "text_delta", text: model };
        await this.gate(model).promise;
        yield { type: "done", finishReason: "stop" };
      }
    }

    const provider = new PausingProvider();
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      policy: {
        limits: { maxConcurrent: 1, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
    });

    const firstIterator = wrapped.stream(request("A"))[Symbol.asyncIterator]();
    expect((await firstIterator.next()).value).toEqual({
      type: "text_delta",
      text: "A",
    });

    const second = collect(wrapped.stream(request("B")));
    await flushAsync();
    expect(provider.started).toEqual(["A"]);

    const nextFirst = firstIterator.next();
    await flushAsync();
    expect(provider.started).toEqual(["A"]);

    provider.gate("A").resolve(undefined);
    expect((await nextFirst).value).toEqual({
      type: "done",
      finishReason: "stop",
    });
    expect((await firstIterator.next()).done).toBe(true);
    await flushAsync();

    expect(provider.started).toEqual(["A", "B"]);
    provider.gate("B").resolve(undefined);
    const secondResult = await second;
    expect(secondResult.error).toBeUndefined();
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("isolates admission state per connection", async () => {
    const clock = new ManualProviderClock();
    const sharedRuntime = new ProviderExecutionRuntime({
      policy: {
        limits: { maxConcurrent: 1, maxQueued: 0, rateLimit: null },
        retry: { maxAttempts: 1 },
      },
      ports: clock,
    });
    const firstProvider = new GateProvider();
    const secondProvider = new GateProvider();
    const first = createResilientProvider(firstProvider, {
      runtime: sharedRuntime,
      connection: "conn-a",
    });
    const second = createResilientProvider(secondProvider, {
      runtime: sharedRuntime,
      connection: "conn-b",
    });

    const firstStream = collect(first.stream(request("A")));
    const secondStream = collect(second.stream(request("B")));
    await flushAsync();

    expect(firstProvider.started).toEqual(["A"]);
    expect(secondProvider.started).toEqual(["B"]);

    firstProvider.gate("A").resolve(undefined);
    secondProvider.gate("B").resolve(undefined);
    await Promise.all([firstStream, secondStream]);
    expect(clock.pendingTimerCount()).toBe(0);
  });
});
