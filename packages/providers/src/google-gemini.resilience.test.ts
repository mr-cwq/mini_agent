import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultProviderRegistry } from "./adapters/registry.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./execution/index.js";
import { ProviderFactory } from "./provider-factory.js";
import {
  type MockProviderServer,
  type MockSseEvent,
  startMockProviderServer,
} from "./testing/mock-server.js";

const servers: MockProviderServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0] = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

function sseChunk(data: Record<string, unknown>): MockSseEvent {
  return { data };
}

function textChunk(text: string, delayMs?: number): MockSseEvent {
  return {
    data: {
      candidates: [{ content: { role: "model", parts: [{ text }] } }],
    },
    ...(delayMs !== undefined ? { delayMs } : {}),
  };
}

function finishChunk(
  finishReason: string,
  usageMetadata?: Record<string, unknown>,
): MockSseEvent {
  return {
    data: {
      candidates: [{ finishReason }],
      ...(usageMetadata !== undefined ? { usageMetadata } : {}),
    },
  };
}

function successEvents(text: string): MockSseEvent[] {
  return [
    textChunk(text, undefined),
    finishChunk("STOP", {
      promptTokenCount: 4,
      candidatesTokenCount: 2,
      totalTokenCount: 6,
    }),
  ];
}

function errorChunk(
  code: number,
  status: string,
  message = "upstream error",
): MockSseEvent {
  return sseChunk({
    error: { code, status, message },
  });
}

function rateLimitResponse(retryDelay = "0s") {
  return {
    status: 429,
    body: JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "rate limited",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay,
          },
        ],
      },
    }),
  };
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gemini-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 64,
    ...overrides,
  };
}

async function createFactoryProvider(
  server: MockProviderServer,
  options: {
    readonly retryMaxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxRetryAfterMs?: number;
    readonly timeouts?: {
      readonly headersTimeoutMs?: number;
      readonly idleTimeoutMs?: number;
      readonly totalTimeoutMs?: number;
    };
    readonly observations?: ProviderAttemptObservation[];
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<ReturnType<ProviderFactory["createProvider"]>> {
  const { config } = normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL: server.url,
          retry: {
            maxAttempts: options.retryMaxAttempts ?? 1,
            baseDelayMs: options.baseDelayMs ?? 0,
            ...(options.maxRetryAfterMs !== undefined
              ? { maxRetryAfterMs: options.maxRetryAfterMs }
              : {}),
          },
          limits: { rateLimit: null },
          ...(options.timeouts !== undefined
            ? { timeouts: options.timeouts }
            : {}),
        },
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
    },
    {
      registry: createDefaultProviderRegistry(),
      env: { GEMINI_API_KEY: "retry-secret" },
    },
  );
  const executionRuntime =
    options.observations !== undefined
      ? new ProviderExecutionRuntime({
          observer: {
            onAttempt(observation) {
              options.observations?.push(observation);
            },
          },
        })
      : undefined;
  const factory = new ProviderFactory({
    config,
    env: { GEMINI_API_KEY: "retry-secret" },
    ...(executionRuntime !== undefined ? { executionRuntime } : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  return factory.createProvider("main");
}

async function collect(
  stream: AsyncIterable<ProviderEvent>,
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of stream) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

const SUCCESS_RESULT: ProviderEvent[] = [
  { type: "text_delta", text: "ok" },
  {
    type: "usage",
    usage: {
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      source: "provider",
    },
  },
  { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
];

describe("GoogleGeminiProvider resilience through ProviderFactory", () => {
  it("retries HTTP retryable errors with RetryInfo metadata and records observations", async () => {
    const server = await startServer({
      responses: [
        rateLimitResponse("0s"),
        { sse: { events: successEvents("ok") } },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 2,
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(SUCCESS_RESULT);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.header("x-goog-api-key")).toBe("retry-secret");
    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      adapter: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 1,
      outcome: "error",
      category: "rate_limit",
      retryable: true,
      status: 429,
      decision: "retry",
      waitMs: 0,
      operation: "stream",
    });
    expect(observations[1]).toMatchObject({
      attempt: 2,
      outcome: "success",
      decision: "completed",
      operation: "stream",
      stats: {
        textDeltas: 1,
        events: 3,
      },
    });
  });

  it("retries in-stream retryable errors before semantic output", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [errorChunk(503, "UNAVAILABLE", "overloaded")],
          },
        },
        { sse: { events: successEvents("ok") } },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 2,
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(SUCCESS_RESULT);
    expect(server.requests).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "overloaded",
      retryable: true,
      decision: "retry",
    });
  });

  it("never retries after semantic output is emitted", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("partial"),
              errorChunk(503, "UNAVAILABLE", "late overload"),
            ],
          },
        },
        { sse: { events: successEvents("should-not-run") } },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 3,
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([{ type: "text_delta", text: "partial" }]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "overloaded",
      retryable: true,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 1,
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "overloaded",
      retryable: true,
      decision: "fail",
    });
  });

  it("never retries after a function call event is emitted", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ functionCall: { name: "lookup", args: {} } }],
                    },
                  },
                ],
              }),
              errorChunk(503, "UNAVAILABLE", "late overload"),
            ],
          },
        },
        { sse: { events: successEvents("should-not-run") } },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 3,
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([
      {
        type: "tool_call_delta",
        index: 0,
        id: "google-gemini-call-0",
        name: "lookup",
        argumentsDelta: "{}",
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "google-gemini-call-0",
        name: "lookup",
        arguments: "{}",
      },
    ]);
    expect(result.error).toMatchObject({
      category: "overloaded",
      retryable: true,
      attempt: 1,
    });
    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "overloaded",
      retryable: true,
      decision: "fail",
    });
  });

  it("does not retry non-retryable HTTP errors", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          body: JSON.stringify({
            error: {
              code: 401,
              status: "UNAUTHENTICATED",
              message: "invalid api key",
            },
          }),
        },
        { sse: { events: successEvents("should-not-run") } },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 3,
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([]);
    expect(result.error).toMatchObject({
      category: "authentication",
      retryable: false,
      attempt: 1,
    });
    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "authentication",
      retryable: false,
      decision: "fail",
    });
  });

  it("fails fast when RetryInfo exceeds the maximum retry delay", async () => {
    const server = await startServer({
      responses: [
        rateLimitResponse("2s"),
        { sse: { events: successEvents("should-not-run") } },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 2,
      maxRetryAfterMs: 1_000,
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([]);
    expect(result.error).toMatchObject({
      category: "rate_limit",
      retryable: false,
      retryAfterMs: 2_000,
      attempt: 1,
    });
    expect(observations[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      category: "rate_limit",
      retryable: false,
      decision: "fail_fast",
    });
  });

  it("times out waiting for response headers", async () => {
    const server = await startServer({
      responses: [
        {
          delayMs: 5_000,
          sse: { events: successEvents("late") },
        },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 1,
      timeouts: {
        headersTimeoutMs: 100,
        idleTimeoutMs: 1_000,
        totalTimeoutMs: 5_000,
      },
      observations,
    });
    const result = await collect(provider.stream(baseRequest()));

    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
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
  });

  it("times out on stream-idle after headers", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("first"),
              textChunk("late", 5_000),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 1,
      timeouts: {
        headersTimeoutMs: 1_000,
        idleTimeoutMs: 100,
        totalTimeoutMs: 5_000,
      },
      observations,
    });
    const iterator = provider.stream(baseRequest())[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: "text_delta", text: "first" },
    });
    await expect(iterator.next()).rejects.toMatchObject({
      category: "timeout",
      retryable: false,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 1,
    });
    expect(
      (observations.at(-1) as ProviderAttemptObservation).timeoutKind,
    ).toBe("idle");
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "fail",
      retryable: false,
      timeoutKind: "idle",
    });
  });

  it("times out on total attempt wall-clock after a semantic event", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("first"),
              textChunk("late", 5_000),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const observations: ProviderAttemptObservation[] = [];
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 1,
      timeouts: {
        headersTimeoutMs: 1_000,
        idleTimeoutMs: 5_000,
        totalTimeoutMs: 150,
      },
      observations,
    });
    const iterator = provider.stream(baseRequest())[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: "text_delta", text: "first" },
    });
    const pending = iterator.next();
    await expect(pending).rejects.toMatchObject({
      category: "timeout",
      retryable: false,
      attempt: 1,
    });
    await expect(pending).rejects.toThrow(/total timeout/i);
    expect(observations.at(-1)).toMatchObject({
      outcome: "error",
      decision: "fail",
      retryable: false,
      timeoutKind: "total",
    });
  });

  it("cancels before output while waiting for response headers", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [textChunk("late", 5_000), finishChunk("STOP")],
          },
        },
      ],
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 1,
      fetchImpl: async (input, init) => {
        startedResolve();
        return fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new DOMException("stop before output", "AbortError");
    const startedAt = Date.now();
    const pending = collect(
      provider.stream(baseRequest({ signal: controller.signal })),
    );
    await started;
    controller.abort(reason);
    const result = await pending;

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(result.events).toEqual([]);
    expect(result.error).toBe(reason);
    expect(result.error).not.toBeInstanceOf(ProviderError);
  });

  it("cancels an in-flight stream promptly through the shared wrapper", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("first"),
              textChunk("late", 5_000),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 1,
    });
    const controller = new AbortController();
    const reason = new DOMException("stop now", "AbortError");
    const events: ProviderEvent[] = [];
    let caught: unknown;
    const startedAt = Date.now();
    try {
      for await (const event of provider.stream(
        baseRequest({ signal: controller.signal }),
      )) {
        events.push(event);
        if (event.type === "text_delta") {
          controller.abort(reason);
        }
      }
    } catch (error) {
      caught = error;
    }

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(events).toEqual([{ type: "text_delta", text: "first" }]);
    expect(caught).toBe(reason);
    expect(caught).not.toBeInstanceOf(ProviderError);
    expect((caught as Error).name).toBe("AbortError");
  });

  it("cancels an in-flight function-call stream promptly", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        {
                          functionCall: {
                            id: "provider_call",
                            name: "lookup",
                            args: { query: "a" },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              textChunk("late", 5_000),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server, {
      retryMaxAttempts: 1,
    });
    const controller = new AbortController();
    const reason = new DOMException("stop after function call", "AbortError");
    const events: ProviderEvent[] = [];
    let caught: unknown;
    const startedAt = Date.now();
    try {
      for await (const event of provider.stream(
        baseRequest({ signal: controller.signal }),
      )) {
        events.push(event);
        if (event.type === "tool_call_end") {
          controller.abort(reason);
        }
      }
    } catch (error) {
      caught = error;
    }

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(events.map((event) => event.type)).toEqual([
      "tool_call_delta",
      "tool_call_end",
    ]);
    expect(events[1]).toMatchObject({
      id: "provider_call",
      name: "lookup",
      arguments: '{"query":"a"}',
    });
    expect(caught).toBe(reason);
    expect(caught).not.toBeInstanceOf(ProviderError);
    expect((caught as Error).name).toBe("AbortError");
  });
});
