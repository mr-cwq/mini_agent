import { inspect } from "node:util";
import {
  type CapabilityDescriptor,
  ConfigError,
  type LLMProvider,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
  type Usage,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import type {
  AttemptAwareLLMProvider,
  ProviderAttemptContext,
} from "../attempt.js";
import { ManualProviderClock } from "../testing/manual-clock.js";
import { createResilientProvider, ResilientProvider } from "./provider.js";
import {
  type ProviderAttemptObservation,
  type ProviderCircuitChange,
  ProviderExecutionRuntime,
} from "./runtime.js";

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

interface ScriptedTurn {
  events?: readonly ProviderEvent[];
  error?: unknown;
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
      throw new Error("scripted provider exhausted");
    }
    for (const event of turn.events ?? []) {
      yield event;
    }
    if (turn.error !== undefined) {
      throw turn.error;
    }
  }
}

type AttemptTurn = (
  context: ProviderAttemptContext,
  providerRequest: ProviderRequest,
) => AsyncIterable<ProviderEvent>;

class AttemptAwareScriptedProvider implements AttemptAwareLLMProvider {
  readonly requests: ProviderRequest[] = [];
  readonly contexts: ProviderAttemptContext[] = [];
  private index = 0;

  constructor(
    private readonly turns: readonly AttemptTurn[],
    readonly name = "attempt-aware",
    readonly capabilities?: CapabilityDescriptor,
  ) {}

  async *stream(): AsyncIterable<ProviderEvent> {
    yield* EMPTY_EVENTS;
    throw new Error("attempt-aware wrapper must call streamAttempt");
  }

  streamAttempt(
    providerRequest: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncIterable<ProviderEvent> {
    this.requests.push(providerRequest);
    this.contexts.push(context);
    const turn = this.turns[this.index];
    this.index += 1;
    if (turn === undefined) {
      return failingIterable(new Error("attempt-aware script exhausted"));
    }
    return turn(context, providerRequest);
  }
}

async function* failingIterable(error: unknown): AsyncGenerator<ProviderEvent> {
  yield* EMPTY_EVENTS;
  throw error;
}

const EMPTY_EVENTS: readonly ProviderEvent[] = [];

async function* waitForAbortOnly(
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  await waitForAbort(signal);
  yield* EMPTY_EVENTS;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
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

function textEvent(text: string): ProviderEvent {
  return { type: "text_delta", text };
}

function doneEvent(): ProviderEvent {
  return { type: "done", finishReason: "stop" };
}

const usage: Usage = {
  inputTokens: 3,
  outputTokens: 2,
  totalTokens: 5,
  cacheReadInputTokens: 1,
  reasoningTokens: 1,
  source: "provider",
};

const postEmitEvents: ProviderEvent[] = [
  { type: "text_delta", text: "partial" },
  { type: "reasoning_delta", text: "thinking" },
  { type: "reasoning_end" },
  { type: "citations", citations: [{ title: "source" }] },
  {
    type: "tool_call_delta",
    index: 0,
    id: "call_1",
    name: "echo",
    argumentsDelta: "{}",
  },
  {
    type: "tool_call_end",
    index: 0,
    id: "call_1",
    name: "echo",
    arguments: "{}",
  },
  { type: "usage", usage },
];

describe("ResilientProvider identity and runtime wiring", () => {
  it("preserves the inner name and capabilities and resolves connection", async () => {
    const capability = {} as CapabilityDescriptor;
    const inner = new ScriptedProvider(
      [{ events: [textEvent("ok")] }],
      "inner",
    );
    const withCapabilities = Object.assign(inner, { capabilities: capability });

    const wrapped = createResilientProvider(withCapabilities);
    expect(wrapped).toBeInstanceOf(ResilientProvider);
    expect(wrapped.name).toBe("inner");
    expect(wrapped.capabilities).toBe(capability);
    expect(wrapped.connection).toBe("inner");

    const overridden = createResilientProvider(withCapabilities, {
      connection: "  main-connection  ",
    });
    expect(overridden.connection).toBe("main-connection");

    const result = await collect(overridden.stream(request()));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([textEvent("ok")]);
  });

  it("rejects an empty connection name", () => {
    const inner = new ScriptedProvider([], "   ");
    expect(() => createResilientProvider(inner)).toThrow(ConfigError);
    expect(() =>
      createResilientProvider(new ScriptedProvider([]), {
        connection: "   ",
      }),
    ).toThrow(/connection/i);
  });

  it("shares runtime ports, observer, and merges provider policy overrides", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      policy: { retry: { maxAttempts: 2, baseDelayMs: 100 } },
      ports: clock,
      observer,
    });
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("retry me", {
          category: "network",
          retryable: true,
        }),
      },
      { events: [textEvent("ok")] },
    ]);
    const wrapped = new ResilientProvider(provider, {
      runtime,
      connection: "conn",
      policy: { retry: { baseDelayMs: 0 } },
    });

    expect(wrapped.policy.retry).toEqual({
      maxAttempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 10_000,
      maxRetryAfterMs: 30_000,
    });
    expect(
      runtime.resolvePolicy({ timeouts: { headersTimeoutMs: 5 } }).timeouts,
    ).toMatchObject({ headersTimeoutMs: 5, idleTimeoutMs: 60_000 });
    expect(runtime.circuitState("conn")).toBe("closed");

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([textEvent("ok")]);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("isolates observer failures and circuit-change observer failures", async () => {
    const clock = new ManualProviderClock();
    const observed: ProviderAttemptObservation[] = [];
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: {
        onAttempt(observation) {
          observed.push(observation);
          throw new Error("sync observer failure");
        },
        onCircuitChange() {
          return Promise.reject(new Error("async observer failure"));
        },
      },
    });
    const wrapped = new ResilientProvider(
      new ScriptedProvider([{ events: [textEvent("ok")] }]),
      { runtime },
    );

    expect(() =>
      runtime.emitCircuitChange({
        connection: "scripted",
        from: "closed",
        to: "open",
        reason: "test",
        atMs: 0,
      }),
    ).not.toThrow();
    const result = await collect(wrapped.stream(request()));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([textEvent("ok")]);
    expect(observed[0]).toMatchObject({
      operation: "stream",
      stats: {
        chunks: 1,
        textDeltas: 1,
        reasoningDeltas: 0,
        toolCalls: 0,
        citations: 0,
        events: 1,
      },
    });
  });
});

describe("ResilientProvider attempt-aware timeouts", () => {
  it("times out waiting for response headers at the exact boundary", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new AttemptAwareScriptedProvider([
      (context) => waitForAbortOnly(context.signal),
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(clock.pendingTimerCount()).toBe(2);
    expect(provider.contexts[0]?.signal.aborted).toBe(false);
    expect(provider.contexts[0]?.attempt).toBe(1);

    clock.advanceBy(99);
    await flushAsync();
    expect(provider.contexts[0]?.signal.aborted).toBe(false);

    clock.advanceBy(1);
    await expect(pending).rejects.toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "attempt-aware",
      connection: "conn",
      model: "test-model",
      attempt: 1,
    });
    expect(provider.contexts[0]?.signal.aborted).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "timeout",
      retryable: true,
      decision: "fail",
      timeoutKind: "headers",
      breakerState: "closed",
    });
  });

  it("retries headers timeouts before any event and increments attempt context", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new AttemptAwareScriptedProvider([
      (context) => waitForAbortOnly(context.signal),
      async function* (context) {
        context.reportResponseStart();
        yield textEvent("after retry");
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 1_000,
        },
        retry: {
          maxAttempts: 2,
          baseDelayMs: 50,
          maxDelayMs: 100,
          maxRetryAfterMs: 0,
        },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);

    clock.advanceBy(100);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);
    expect(clock.pendingTimerCount()).toBe(1);

    clock.advanceBy(49);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);

    clock.advanceBy(1);
    await flushAsync();
    expect(provider.requests).toHaveLength(2);
    expect(provider.contexts.map((context) => context.attempt)).toEqual([1, 2]);

    const event = await pending;
    expect(event.value).toEqual(textEvent("after retry"));
    const end = await iterator.next();
    expect(end.done).toBe(true);

    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "timeout",
      retryable: true,
      decision: "retry",
      waitMs: 50,
      timeoutKind: "headers",
    });
    expect(observations[1]).toMatchObject({
      attempt: 2,
      outcome: "success",
      decision: "completed",
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("times out idle streams after an event as non-retryable", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new AttemptAwareScriptedProvider([
      async function* (context) {
        context.reportResponseStart();
        yield textEvent("first");
        await waitForAbort(context.signal);
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual(textEvent("first"));

    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    clock.advanceBy(99);
    await flushAsync();
    expect(clock.pendingTimerCount()).toBe(2);

    clock.advanceBy(1);
    await expect(pending).rejects.toMatchObject({
      category: "timeout",
      retryable: false,
      attempt: 1,
    });
    expect(provider.requests).toHaveLength(1);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "fail",
      category: "timeout",
      retryable: false,
      timeoutKind: "idle",
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("pauses idle timing while the caller processes between pulls", async () => {
    const clock = new ManualProviderClock();
    const provider = new AttemptAwareScriptedProvider([
      async function* (context) {
        context.reportResponseStart();
        yield textEvent("first");
        yield textEvent("second");
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      policy: {
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(textEvent("first"));
    clock.advanceBy(500);
    await flushAsync();
    const second = await iterator.next();
    expect(second.value).toEqual(textEvent("second"));
    expect((await iterator.next()).done).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("resets idle timing on reported stream activity", async () => {
    const clock = new ManualProviderClock();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new AttemptAwareScriptedProvider([
      async function* (context) {
        context.reportResponseStart();
        await gate;
        yield textEvent("late");
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      policy: {
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 10_000,
        },
        retry: { maxAttempts: 1 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    clock.advanceBy(90);
    provider.contexts[0]?.reportActivity();
    clock.advanceBy(90);
    await flushAsync();
    expect(settled).toBe(false);

    release?.();
    await flushAsync();
    expect((await pending).value).toEqual(textEvent("late"));
    expect((await iterator.next()).done).toBe(true);
  });

  it("enforces total wall-clock timeout including consumer pause", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new AttemptAwareScriptedProvider([
      async function* (context) {
        context.reportResponseStart();
        yield textEvent("first");
        await waitForAbort(context.signal);
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      observer,
      policy: {
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 100,
        },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(textEvent("first"));
    clock.advanceBy(100);
    await flushAsync();
    await expect(iterator.next()).rejects.toMatchObject({
      category: "timeout",
      retryable: false,
      attempt: 1,
    });
    expect(provider.requests).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      decision: "fail",
      timeoutKind: "total",
      retryable: false,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("falls back to event-level timing for generic LLMProvider adapters", async () => {
    const clock = new ManualProviderClock();
    const signals: AbortSignal[] = [];
    const generic: LLMProvider = {
      name: "generic",
      async *stream(providerRequest: ProviderRequest) {
        if (providerRequest.signal) {
          signals.push(providerRequest.signal);
        }
        await waitForAbort(providerRequest.signal as AbortSignal);
        yield* EMPTY_EVENTS;
      },
    };
    const wrapped = createResilientProvider(generic, {
      ports: clock,
      policy: {
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(clock.pendingTimerCount()).toBe(2);
    clock.advanceBy(100);
    await expect(pending).rejects.toMatchObject({
      category: "timeout",
      retryable: true,
      attempt: 1,
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("uses generic event gaps for idle timeout after the first event", async () => {
    const clock = new ManualProviderClock();
    const generic: LLMProvider = {
      name: "generic",
      async *stream(providerRequest: ProviderRequest) {
        yield textEvent("first");
        await waitForAbort(providerRequest.signal as AbortSignal);
        yield* EMPTY_EVENTS;
      },
    };
    const wrapped = createResilientProvider(generic, {
      ports: clock,
      policy: {
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(textEvent("first"));
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    clock.advanceBy(100);
    await expect(pending).rejects.toMatchObject({
      category: "timeout",
      retryable: false,
      attempt: 1,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });
});

describe("ResilientProvider retry policy", () => {
  it.each([
    "rate_limit",
    "network",
    "timeout",
    "server",
    "overloaded",
  ] as const)("retries retryable %s before any event", async (category) => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      { error: new ProviderError("retry me", { category, retryable: true }) },
      { events: [textEvent("ok")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      observer,
      policy: {
        timeouts: { totalTimeoutMs: 1_000 },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([textEvent("ok")]);
    expect(provider.requests).toHaveLength(2);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations[0]).toMatchObject({
      category,
      retryable: true,
      waitMs: 0,
    });
  });

  it.each([
    "credential",
    "authentication",
    "quota",
    "invalid_request",
    "context_length",
    "content_filter",
    "unsupported_capability",
    "protocol",
    "cancelled",
    "batch",
  ] as const)(
    "never retries %s even when marked retryable",
    async (category) => {
      const clock = new ManualProviderClock();
      const provider = new ScriptedProvider([
        { error: new ProviderError("no retry", { category, retryable: true }) },
        { events: [textEvent("unexpected")] },
      ]);
      const wrapped = createResilientProvider(provider, {
        ports: clock,
        policy: { retry: { maxAttempts: 3, baseDelayMs: 0 } },
      });

      const result = await collect(wrapped.stream(request()));
      expect(result.events).toEqual([]);
      expect(result.error).toMatchObject({ category, attempt: 1 });
      expect(provider.requests).toHaveLength(1);
      expect(clock.pendingTimerCount()).toBe(0);
    },
  );

  it.each([
    "rate_limit",
    "network",
    "timeout",
    "server",
    "overloaded",
  ] as const)("honors retryable:false for %s", async (category) => {
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("not retryable", {
          category,
          retryable: false,
        }),
      },
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      policy: { retry: { maxAttempts: 3, baseDelayMs: 0 } },
    });
    const result = await collect(wrapped.stream(request()));
    expect(result.events).toEqual([]);
    expect(result.error).toMatchObject({
      category,
      retryable: false,
      attempt: 1,
    });
    expect(provider.requests).toHaveLength(1);
  });

  it.each(postEmitEvents)(
    "never retries after emitting $type",
    async (event) => {
      const provider = new ScriptedProvider([
        {
          events: [event],
          error: new ProviderError("stream broke", {
            category: "rate_limit",
            retryable: true,
          }),
        },
        { events: [textEvent("unexpected")] },
      ]);
      const wrapped = createResilientProvider(provider, {
        policy: { retry: { maxAttempts: 3, baseDelayMs: 0 } },
      });

      const result = await collect(wrapped.stream(request()));
      expect(result.events).toEqual([event]);
      expect(result.error).toMatchObject({
        category: "rate_limit",
        retryable: true,
        attempt: 1,
      });
      expect(provider.requests).toHaveLength(1);
    },
  );

  it("applies exponential backoff with jitter and caps attempts", async () => {
    const clock = new ManualProviderClock({ random: 0.5 });
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("network one", {
          category: "network",
          retryable: true,
        }),
      },
      {
        error: new ProviderError("network two", {
          category: "network",
          retryable: true,
        }),
      },
      {
        error: new ProviderError("network three", {
          category: "network",
          retryable: true,
        }),
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        retry: {
          maxAttempts: 3,
          baseDelayMs: 100,
          maxDelayMs: 300,
          maxRetryAfterMs: 0,
        },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);
    expect(clock.pendingTimerCount()).toBe(1);

    clock.advanceBy(149);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);
    clock.advanceBy(1);
    await flushAsync();
    expect(provider.requests).toHaveLength(2);

    clock.advanceBy(249);
    await flushAsync();
    expect(provider.requests).toHaveLength(2);
    clock.advanceBy(1);
    await flushAsync();
    expect(provider.requests).toHaveLength(3);

    await expect(pending).rejects.toMatchObject({
      category: "network",
      attempt: 3,
    });
    expect(provider.requests).toHaveLength(3);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "retry",
      "fail",
    ]);
    expect(observations.map((entry) => entry.attempt)).toEqual([1, 2, 3]);
    expect(observations.map((entry) => entry.waitMs)).toEqual([
      150,
      250,
      undefined,
    ]);
  });

  it("waits exactly for Retry-After without jitter and retries", async () => {
    const clock = new ManualProviderClock({ random: 0.9 });
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("rate limited", {
          category: "rate_limit",
          retryable: true,
          status: 429,
          retryAfterMs: 100,
        }),
      },
      { events: [textEvent("after retry-after")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: {
        retry: {
          maxAttempts: 2,
          baseDelayMs: 10,
          maxDelayMs: 100,
          maxRetryAfterMs: 1_000,
        },
      },
    });

    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);

    clock.advanceBy(99);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);
    clock.advanceBy(1);
    await flushAsync();
    expect(provider.requests).toHaveLength(2);

    expect((await pending).value).toEqual(textEvent("after retry-after"));
    expect((await iterator.next()).done).toBe(true);
    expect(observations[0]).toMatchObject({
      decision: "retry",
      waitMs: 100,
      category: "rate_limit",
      status: 429,
    });
  });

  it("fails fast when Retry-After exceeds the maximum wait", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("rate limited", {
          category: "rate_limit",
          retryable: true,
          status: 429,
          retryAfterMs: 5_000,
          requestId: "req_1",
          detail: "retry later",
        }),
      },
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: { retry: { maxAttempts: 3, maxRetryAfterMs: 1_000 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: false,
      status: 429,
      retryAfterMs: 5_000,
      requestId: "req_1",
      detail: "retry later",
      attempt: 1,
      provider: "scripted",
      connection: "conn",
      model: "test-model",
    });
    expect(error.message).toMatch(/5000ms.*1000ms/);
    expect(String(error.cause)).toContain("rate limited");
    expect(provider.requests).toHaveLength(1);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "fail_fast",
      category: "rate_limit",
      retryable: false,
      status: 429,
    });
  });

  it("fails fast for over-cap Retry-After on the final attempt or non-retryable flag", async () => {
    for (const retryable of [true, false]) {
      const provider = new ScriptedProvider([
        {
          error: new ProviderError("rate limited", {
            category: "rate_limit",
            retryable,
            status: 429,
            retryAfterMs: 5_000,
          }),
        },
      ]);
      const wrapped = createResilientProvider(provider, {
        policy: {
          retry: { maxAttempts: 1, maxRetryAfterMs: 1_000 },
        },
      });

      const result = await collect(wrapped.stream(request()));
      expect(result.error, String(retryable)).toMatchObject({
        category: "rate_limit",
        retryable: false,
        status: 429,
        retryAfterMs: 5_000,
        attempt: 1,
      });
      expect(String((result.error as ProviderError).cause)).toContain(
        "rate limited",
      );
      expect(provider.requests).toHaveLength(1);
    }
  });

  it("enriches final errors with attempt/context and preserves fields", async () => {
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("first failure", {
          category: "network",
          retryable: true,
          status: 503,
          requestId: "req_1",
          detail: "first detail",
        }),
      },
      {
        error: new ProviderError("second failure", {
          category: "server",
          retryable: true,
          status: 500,
          requestId: "req_2",
          detail: "second detail",
        }),
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn-a",
      policy: { retry: { maxAttempts: 2, baseDelayMs: 0 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      message: "second failure",
      category: "server",
      retryable: true,
      status: 500,
      requestId: "req_2",
      detail: "second detail",
      attempt: 2,
      provider: "scripted",
      connection: "conn-a",
      model: "test-model",
    });
  });

  it("normalizes adapter-internal AbortError to non-retryable protocol", async () => {
    const provider = new ScriptedProvider([
      { error: new DOMException("adapter aborted", "AbortError") },
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      policy: { retry: { maxAttempts: 3, baseDelayMs: 0 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
      attempt: 1,
      provider: "scripted",
      connection: "conn",
      model: "test-model",
    });
    expect(provider.requests).toHaveLength(1);
  });

  it("normalizes unknown errors to non-retryable protocol errors with redaction", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const secret = "sk-live-secret-123456";
    const provider = new ScriptedProvider([
      {
        error: new Error(
          `failed ${secret} at https://user:pass@example.test/v1?api_key=query-secret#frag`,
        ),
      },
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      connection: "conn",
      ports: clock,
      observer,
      policy: { retry: { maxAttempts: 3, baseDelayMs: 0 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      attempt: 1,
      provider: "scripted",
      connection: "conn",
      model: "test-model",
    });
    expect(provider.requests).toHaveLength(1);
    const inspected = inspect(error);
    for (const leaked of [
      secret,
      "pass",
      "query-secret",
      "#frag",
      "api_key=",
    ]) {
      expect(error.message).not.toContain(leaked);
      expect(inspected).not.toContain(leaked);
    }
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "protocol",
      retryable: false,
    });
  });

  it("propagates ProviderRequestError without retry", async () => {
    const preflight = new ProviderRequestError([
      { path: "model", message: "invalid", code: "invalid_request" },
    ]);
    const provider = new ScriptedProvider([
      { error: preflight },
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      policy: { retry: { maxAttempts: 3, baseDelayMs: 0 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toBe(preflight);
    expect(provider.requests).toHaveLength(1);
  });
});

describe("ResilientProvider cancellation and cleanup", () => {
  it("propagates a pre-aborted caller Error reason without starting an attempt", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      observer,
    });
    const controller = new AbortController();
    const reason = new Error("stop now");
    controller.abort(reason);

    const result = await collect(
      wrapped.stream(request({ signal: controller.signal })),
    );
    expect(result.error).toBe(reason);
    expect(provider.requests).toHaveLength(0);
    expect(observations).toEqual([]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("propagates default AbortError for a pre-aborted caller signal", async () => {
    const provider = new ScriptedProvider([
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider);
    const controller = new AbortController();
    controller.abort();

    const result = await collect(
      wrapped.stream(request({ signal: controller.signal })),
    );
    expect(result.error).toBeInstanceOf(DOMException);
    expect((result.error as Error).name).toBe("AbortError");
    expect(provider.requests).toHaveLength(0);
  });

  it("propagates a caller Error reason while an attempt is streaming", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new AttemptAwareScriptedProvider([
      async function* (context) {
        context.reportResponseStart();
        await waitForAbort(context.signal);
        yield* EMPTY_EVENTS;
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      observer,
      policy: { retry: { maxAttempts: 3 } },
    });
    const controller = new AbortController();
    const reason = new Error("user cancelled");
    const iterator = wrapped
      .stream(request({ signal: controller.signal }))
      [Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);

    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(provider.contexts[0]?.signal.aborted).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });
    expect(observations[0]?.timeoutKind).toBeUndefined();
  });

  it("converts a non-Error abort reason to DOMException AbortError", async () => {
    const provider = new AttemptAwareScriptedProvider([
      (context) => waitForAbortOnly(context.signal),
    ]);
    const wrapped = createResilientProvider(provider, {
      policy: { retry: { maxAttempts: 1 } },
    });
    const controller = new AbortController();
    const iterator = wrapped
      .stream(request({ signal: controller.signal }))
      [Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    controller.abort("stop");

    const result = await pending.catch((error: unknown) => error);
    expect(result).toBeInstanceOf(DOMException);
    expect((result as Error).name).toBe("AbortError");
    expect((result as Error).message).toBe("The operation was aborted.");
  });

  it("cancels a pending retry wait, clears its timer, and does not retry", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      {
        error: new ProviderError("retry me", {
          category: "network",
          retryable: true,
        }),
      },
      { events: [textEvent("unexpected")] },
    ]);
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      observer,
      policy: { retry: { maxAttempts: 3, baseDelayMs: 500 } },
    });
    const controller = new AbortController();
    const reason = new Error("cancel waiting");
    const iterator = wrapped
      .stream(request({ signal: controller.signal }))
      [Symbol.asyncIterator]();
    const pending = iterator.next();
    pending.catch(() => undefined);
    await flushAsync();
    expect(provider.requests).toHaveLength(1);
    expect(clock.pendingTimerCount()).toBe(1);
    expect(observations.map((entry) => entry.decision)).toEqual(["retry"]);

    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(provider.requests).toHaveLength(1);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("cleans up timers and the inner iterator on early consumer return", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    let cleaned = false;
    const provider: LLMProvider = {
      name: "generic",
      async *stream() {
        try {
          yield textEvent("first");
          yield textEvent("second");
        } finally {
          await Promise.resolve();
          cleaned = true;
        }
      },
    };
    const wrapped = createResilientProvider(provider, {
      ports: clock,
      observer,
    });
    const iterator = wrapped.stream(request())[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(textEvent("first"));
    await iterator.return(undefined);

    expect(cleaned).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });
  });

  it("awaits async inner cleanup when an attempt fails", async () => {
    let cleaned = false;
    const provider: LLMProvider = {
      name: "generic",
      async *stream() {
        try {
          yield* EMPTY_EVENTS;
          throw new ProviderError("failed", {
            category: "network",
            retryable: false,
          });
        } finally {
          await Promise.resolve();
          cleaned = true;
        }
      },
    };
    const wrapped = createResilientProvider(provider, {
      policy: { retry: { maxAttempts: 1 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toMatchObject({ category: "network" });
    expect(cleaned).toBe(true);
  });
});

describe("ResilientProvider observations", () => {
  it("reports success with usage, latency, and bounded sanitized fields", async () => {
    const clock = new ManualProviderClock();
    const { observations, observer } = recordingObserver();
    const secret = "sk-live-secret-123456";
    const provider = new ScriptedProvider(
      [{ events: [textEvent("ok"), { type: "usage", usage }, doneEvent()] }],
      `adapter ${secret}`,
    );
    const wrapped = createResilientProvider(provider, {
      connection: `conn ${secret} https://user:pass@example.test/v1?api_key=query-secret`,
      ports: clock,
      observer,
    });

    const result = await collect(
      wrapped.stream(request({ model: `model ${secret} ${"x".repeat(400)}` })),
    );
    expect(result.error).toBeUndefined();
    expect(observations).toHaveLength(1);
    const observation = observations[0] as ProviderAttemptObservation;
    expect(observation).toMatchObject({
      attempt: 1,
      outcome: "success",
      decision: "completed",
      latencyMs: 0,
      breakerState: "closed",
      usage,
    });
    expect(observation.connection).not.toContain(secret);
    expect(observation.connection).not.toContain("pass");
    expect(observation.connection).not.toContain("query-secret");
    expect(observation.adapter).not.toContain(secret);
    expect(observation.model).not.toContain(secret);
    expect(Array.from(observation.connection).length).toBeLessThanOrEqual(256);
    expect(Array.from(observation.adapter).length).toBeLessThanOrEqual(256);
    expect(Array.from(observation.model).length).toBeLessThanOrEqual(256);
  });

  it("records reported request ids on successful and failed attempt observations", async () => {
    const { observations, observer } = recordingObserver();
    const successProvider = new AttemptAwareScriptedProvider([
      async function* (context: ProviderAttemptContext) {
        context.reportResponseStart();
        context.reportRequestId?.("req_success");
        yield textEvent("ok");
        yield doneEvent();
      },
    ]);
    const successWrapped = createResilientProvider(successProvider, {
      observer,
    });

    const success = await collect(successWrapped.stream(request()));
    expect(success.error).toBeUndefined();
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "success",
      decision: "completed",
      requestId: "req_success",
    });

    const failedProvider = new AttemptAwareScriptedProvider([
      async function* (context: ProviderAttemptContext) {
        context.reportResponseStart();
        context.reportRequestId?.("req_failed");
        yield* EMPTY_EVENTS;
        throw new ProviderError("server failed", {
          category: "server",
          status: 503,
          retryable: false,
        });
      },
    ]);
    const failedWrapped = createResilientProvider(failedProvider, {
      observer,
      policy: { retry: { maxAttempts: 1 } },
    });

    const failed = await collect(failedWrapped.stream(request()));
    expect(failed.error).toMatchObject({ category: "server", status: 503 });
    expect(observations).toHaveLength(2);
    expect(observations[1]).toMatchObject({
      outcome: "error",
      category: "server",
      status: 503,
      decision: "fail",
      requestId: "req_failed",
    });
  });

  it("sanitizes and bounds request ids reported by custom adapters", async () => {
    const { observations, observer } = recordingObserver();
    const secret = "sk-live-observation-request-id-secret-123456";
    const malicious = `\u001b[31mBearer ${secret} ${"x".repeat(400)}`;
    const provider = new AttemptAwareScriptedProvider([
      async function* (context: ProviderAttemptContext) {
        context.reportResponseStart();
        context.reportRequestId?.(malicious);
        yield textEvent("ok");
        yield doneEvent();
      },
    ]);
    const wrapped = createResilientProvider(provider, { observer });

    const result = await collect(wrapped.stream(request()));

    expect(result.error).toBeUndefined();
    const observation = observations[0] as ProviderAttemptObservation;
    expect(observation.requestId).toBeDefined();
    expect(observation.requestId).toContain("Bearer [REDACTED]");
    expect(observation.requestId).not.toContain(secret);
    expect(observation.requestId).not.toContain("\u001b");
    expect(Array.from(observation.requestId ?? "").length).toBeLessThanOrEqual(
      128,
    );
  });

  it("keeps a ProviderError request id on failed attempt observations", async () => {
    const { observations, observer } = recordingObserver();
    const provider = new AttemptAwareScriptedProvider([
      async function* () {
        yield* EMPTY_EVENTS;
        throw new ProviderError("failed", {
          category: "network",
          retryable: false,
          requestId: "req_from_error",
        });
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      observer,
      policy: { retry: { maxAttempts: 1 } },
    });

    const result = await collect(wrapped.stream(request()));

    expect(result.error).toMatchObject({ category: "network" });
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "fail",
      requestId: "req_from_error",
    });
  });

  it("includes usage observed before a failed attempt", async () => {
    const { observations, observer } = recordingObserver();
    const provider = new ScriptedProvider([
      {
        events: [{ type: "usage", usage }],
        error: new ProviderError("broke", {
          category: "network",
          retryable: true,
        }),
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      observer,
      policy: { retry: { maxAttempts: 1 } },
    });

    const result = await collect(wrapped.stream(request()));
    expect(result.error).toMatchObject({ category: "network", attempt: 1 });
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "fail",
      usage,
    });
  });

  it("records operation and bounded stream statistics without event content", async () => {
    const { observations, observer } = recordingObserver();
    const events: ProviderEvent[] = [
      { type: "text_delta", text: "secret text" },
      { type: "text_delta", text: " more" },
      { type: "reasoning_delta", text: "secret reasoning" },
      { type: "reasoning_end" },
      {
        type: "citations",
        citations: [{ title: "secret citation" }, { title: "second" }],
      },
      {
        type: "tool_call_delta",
        index: 0,
        id: "call_secret",
        name: "echo",
        argumentsDelta: "secret-args",
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "call_secret",
        name: "echo",
        arguments: "secret-args",
      },
      { type: "usage", usage },
      doneEvent(),
    ];
    const wrapped = createResilientProvider(
      new ScriptedProvider([{ events }]),
      { observer },
    );

    const result = await collect(
      wrapped.stream(
        request({
          messages: [
            { role: "user", parts: [{ type: "text", text: "secret prompt" }] },
          ],
        }),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(events);
    expect(observations).toHaveLength(1);
    const observation = observations[0] as ProviderAttemptObservation;
    expect(observation).toMatchObject({
      adapter: "scripted",
      connection: "scripted",
      model: "test-model",
      attempt: 1,
      outcome: "success",
      decision: "completed",
      operation: "stream",
      stats: {
        chunks: 4,
        textDeltas: 2,
        reasoningDeltas: 1,
        toolCalls: 1,
        citations: 2,
        events: 9,
      },
      usage,
      breakerState: "closed",
    });
    expect(observation.latencyMs).toBeGreaterThanOrEqual(0);
    expect(observation.latencyMs).toBeLessThan(60_000);
    const serialized = JSON.stringify(observation);
    for (const secret of [
      "secret text",
      "secret reasoning",
      "secret citation",
      "call_secret",
      "secret-args",
      "secret prompt",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
