import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createResilientProvider,
  type ProviderAttemptObservation,
  type ProviderExecutionObserver,
  type ProviderExecutionPolicyInput,
  ProviderExecutionRuntime,
  type ResilientProvider,
} from "./execution/index.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import {
  createManualProviderClock,
  type ManualProviderClock,
} from "./testing/manual-clock.js";
import {
  type MockProviderServer,
  type MockResponseScript,
  startMockProviderServer,
} from "./testing/mock-server.js";

const servers: MockProviderServer[] = [];

afterEach(async () => {
  const closing = servers.splice(0);
  await Promise.all(closing.map((server) => server.close()));
});

async function startServer(
  responses: MockResponseScript[],
): Promise<MockProviderServer> {
  const server = await startMockProviderServer({ responses });
  servers.push(server);
  return server;
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

function sseFrame(chunk: unknown): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function textFrame(text: string): string {
  return sseFrame({ choices: [{ delta: { content: text } }] });
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await delay(5);
  }
  return predicate();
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
  observer: ProviderExecutionObserver;
} {
  const observations: ProviderAttemptObservation[] = [];
  return {
    observations,
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
    },
  };
}

interface WrappedOptions {
  clock?: ManualProviderClock;
  observer?: ProviderExecutionObserver;
  policy?: ProviderExecutionPolicyInput;
  fetchImpl?: typeof fetch;
}

function createWrapped(
  server: MockProviderServer,
  options: WrappedOptions = {},
): {
  wrapped: ResilientProvider;
  clock: ManualProviderClock;
  observations: ProviderAttemptObservation[];
  observer: ProviderExecutionObserver;
} {
  const clock = options.clock ?? createManualProviderClock();
  const recorded = recordingObserver();
  const observer = options.observer ?? recorded.observer;
  const runtime = new ProviderExecutionRuntime({
    ports: clock,
    observer,
  });
  const provider = new OpenAICompatibleProvider({
    baseURL: `${server.url}/v1`,
    apiKey: "test-key",
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  const wrapped = createResilientProvider(provider, {
    runtime,
    connection: "conn",
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
  });
  return { wrapped, clock, observations: recorded.observations, observer };
}

describe("OpenAICompatibleProvider through ResilientProvider and loopback mock server", () => {
  it("times out waiting for response headers and clears timers", async () => {
    const server = await startServer([
      {
        delayMs: 10_000,
        sse: {
          done: true,
          events: [{ data: { choices: [{ delta: { content: "late" } }] } }],
        },
      },
    ]);
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    const { wrapped, clock, observations } = createWrapped(server, {
      fetchImpl: (input, init) => {
        fetchStartedResolve();
        return fetch(input, init);
      },
      policy: {
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 10_000,
        },
        retry: { maxAttempts: 1 },
        limits: { rateLimit: null },
      },
    });

    const pending = collect(wrapped.stream(baseRequest()));
    await fetchStarted;
    await flushAsync();
    clock.advanceBy(100);
    const result = await pending;

    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "openai-compatible",
      connection: "conn",
      model: "test-model",
      attempt: 1,
    });
    expect((result.error as ProviderError).message).toContain("headers");
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "fail",
      category: "timeout",
      retryable: true,
      timeoutKind: "headers",
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("times out on stream-idle after headers and cancels the socket", async () => {
    const server = await startServer([{ fault: "hang" }]);
    let headersArrivedResolve!: () => void;
    const headersArrived = new Promise<void>((resolve) => {
      headersArrivedResolve = resolve;
    });
    const { wrapped, clock, observations } = createWrapped(server, {
      fetchImpl: async (input, init) => {
        const response = await fetch(input, init);
        headersArrivedResolve();
        return response;
      },
      policy: {
        timeouts: {
          headersTimeoutMs: 5_000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 10_000,
        },
        retry: { maxAttempts: 1 },
        limits: { rateLimit: null },
      },
    });

    const pending = collect(wrapped.stream(baseRequest()));
    await headersArrived;
    await flushAsync();
    clock.advanceBy(100);
    const result = await pending;

    expect(result.events).toEqual([]);
    expect(result.error).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "openai-compatible",
      connection: "conn",
      model: "test-model",
      attempt: 1,
    });
    expect((result.error as ProviderError).message).toMatch(/timed out/i);
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "fail",
      category: "timeout",
      retryable: true,
      timeoutKind: "idle",
    });
    expect(clock.pendingTimerCount()).toBe(0);
    expect(await waitUntil(() => server.socketCount === 0)).toBe(true);
  });

  it("times out on total attempt wall-clock after a semantic event", async () => {
    const server = await startServer([
      {
        chunks: [
          textFrame("first"),
          {
            data: textFrame("late"),
            delayMs: 60_000,
          },
        ],
      },
    ]);
    const { wrapped, clock, observations } = createWrapped(server, {
      policy: {
        timeouts: {
          headersTimeoutMs: 5_000,
          idleTimeoutMs: 10_000,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
        limits: { rateLimit: null },
      },
    });

    const iterator = wrapped.stream(baseRequest())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first).toEqual({
      done: false,
      value: { type: "text_delta", text: "first" },
    });

    const pending = iterator.next();
    await delay(0);
    clock.advanceBy(1_000);

    await expect(pending).rejects.toMatchObject({
      category: "timeout",
      retryable: false,
      provider: "openai-compatible",
      connection: "conn",
      model: "test-model",
      attempt: 1,
    });
    expect(observations.at(-1)).toMatchObject({
      decision: "fail",
      category: "timeout",
      retryable: false,
      timeoutKind: "total",
    });
    expect(clock.pendingTimerCount()).toBe(0);
    expect(await waitUntil(() => server.socketCount === 0)).toBe(true);
  });

  it("retries a pre-event network failure and then streams successfully", async () => {
    const server = await startServer([
      { fault: "reset" },
      {
        sse: {
          done: true,
          events: [
            {
              data: {
                choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
              },
            },
          ],
        },
      },
    ]);
    const { wrapped, clock, observations } = createWrapped(server, {
      policy: {
        retry: { maxAttempts: 2, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });

    const result = await collect(wrapped.stream(baseRequest()));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "ok" },
      { type: "done", finishReason: "stop", rawFinishReason: "stop" },
    ]);
    expect(server.requests).toHaveLength(2);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations.map((entry) => entry.attempt)).toEqual([1, 2]);
    expect(observations[0]).toMatchObject({
      category: "network",
      retryable: true,
      waitMs: 0,
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("never retries after text or tool-call output is emitted", async () => {
    const cases = [
      {
        name: "text",
        frame: textFrame("partial"),
        expectedType: "text_delta",
      },
      {
        name: "tool_call_delta",
        frame: sseFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: {
                      name: "read_file",
                      arguments: '{"path":"a',
                    },
                  },
                ],
              },
            },
          ],
        }),
        expectedType: "tool_call_delta",
      },
    ];

    for (const scenario of cases) {
      const server = await startServer([
        {
          chunks: [
            scenario.frame,
            {
              data: textFrame("late"),
              delayMs: 60_000,
            },
          ],
        },
      ]);
      const { wrapped, clock, observations } = createWrapped(server, {
        policy: {
          retry: { maxAttempts: 2, baseDelayMs: 0 },
          limits: { rateLimit: null },
        },
      });

      const iterator = wrapped.stream(baseRequest())[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done, scenario.name).toBe(false);
      expect((first.value as { type: string }).type, scenario.name).toBe(
        scenario.expectedType,
      );

      const pending = iterator.next();
      await delay(0);
      await server.close();
      await expect(pending, scenario.name).rejects.toMatchObject({
        category: "network",
        retryable: true,
        provider: "openai-compatible",
        connection: "conn",
        model: "test-model",
        attempt: 1,
      });
      expect(server.requests, scenario.name).toHaveLength(1);
      expect(observations, scenario.name).toHaveLength(1);
      expect(observations[0], scenario.name).toMatchObject({
        outcome: "error",
        decision: "fail",
        category: "network",
        retryable: true,
        attempt: 1,
      });
      expect(clock.pendingTimerCount(), scenario.name).toBe(0);
    }
  });

  it("does not retry non-retryable authentication or protocol failures", async () => {
    const authServer = await startServer([
      { status: 401, json: { error: { message: "SECRET_AUTH_BODY" } } },
    ]);
    const auth = createWrapped(authServer, {
      policy: {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });
    const authResult = await collect(auth.wrapped.stream(baseRequest()));
    expect(authResult.events).toEqual([]);
    expect(authResult.error).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "openai-compatible",
      connection: "conn",
      model: "test-model",
      attempt: 1,
    });
    expect((authResult.error as ProviderError).message).not.toContain(
      "SECRET_AUTH_BODY",
    );
    expect(authServer.requests).toHaveLength(1);
    expect(auth.observations).toHaveLength(1);
    expect(auth.observations[0]).toMatchObject({
      decision: "fail",
      category: "authentication",
      retryable: false,
    });

    const protocolServer = await startServer([
      { body: 'data: {"broken":}\n\n' },
    ]);
    const protocol = createWrapped(protocolServer, {
      policy: {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });
    const protocolResult = await collect(
      protocol.wrapped.stream(baseRequest()),
    );
    expect(protocolResult.events).toEqual([]);
    expect(protocolResult.error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "openai-compatible",
      connection: "conn",
      model: "test-model",
      attempt: 1,
    });
    expect(protocolServer.requests).toHaveLength(1);
    expect(protocol.observations).toHaveLength(1);
    expect(protocol.observations[0]).toMatchObject({
      decision: "fail",
      category: "protocol",
      retryable: false,
    });
  });

  it("cancels the loopback reader and closes sockets on caller abort", async () => {
    const server = await startServer([
      {
        chunks: [
          textFrame("first"),
          {
            data: textFrame("second"),
            delayMs: 60_000,
          },
        ],
      },
    ]);
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const { wrapped, clock, observations } = createWrapped(server, {
      policy: { limits: { rateLimit: null } },
    });

    const iterator = wrapped
      .stream(baseRequest({ signal: controller.signal }))
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first).toEqual({
      done: false,
      value: { type: "text_delta", text: "first" },
    });

    const pending = iterator.next();
    await delay(0);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });
    expect(clock.pendingTimerCount()).toBe(0);
    expect(await waitUntil(() => server.socketCount === 0)).toBe(true);
  });

  it("cancels the loopback reader when a direct consumer stops early", async () => {
    const server = await startServer([
      {
        chunks: [
          textFrame("first"),
          {
            data: textFrame("second"),
            delayMs: 60_000,
          },
        ],
      },
    ]);
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "test-key",
    });

    const iterator = provider.stream(baseRequest())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first).toEqual({
      done: false,
      value: { type: "text_delta", text: "first" },
    });
    await iterator.return?.(undefined);
    expect(await waitUntil(() => server.socketCount === 0)).toBe(true);
  });
});
