import { inspect } from "node:util";
import {
  MAX_RAW_FINISH_REASON_LENGTH,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderAuthStrategy } from "./adapters/types.js";
import { ANTHROPIC_CAPABILITIES, AnthropicProvider } from "./anthropic.js";
import { normalizeProviderConfig } from "./config/normalize.js";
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

function messageStart(
  usage?: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): MockSseEvent {
  return {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        ...(usage !== undefined ? { usage } : {}),
        ...overrides,
      },
    },
  };
}

function blockStart(
  index = 0,
  contentBlock: Record<string, unknown> = { type: "text", text: "" },
): MockSseEvent {
  return {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index,
      content_block: contentBlock,
    },
  };
}

function textDelta(index: number, text: string): MockSseEvent {
  return {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text },
    },
  };
}

function blockStop(index = 0): MockSseEvent {
  return {
    event: "content_block_stop",
    data: { type: "content_block_stop", index },
  };
}

function messageDelta(
  stopReason: string | null | undefined,
  usage?: Record<string, unknown>,
): MockSseEvent {
  return {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: {
        stop_reason: stopReason ?? null,
        stop_sequence: null,
      },
      ...(usage !== undefined ? { usage } : {}),
    },
  };
}

function messageStop(): MockSseEvent {
  return {
    event: "message_stop",
    data: { type: "message_stop" },
  };
}

function ping(): MockSseEvent {
  return { event: "ping", data: { type: "ping" } };
}

function errorEvent(type: string, message = "error body secret"): MockSseEvent {
  return {
    event: "error",
    data: { type: "error", error: { type, message } },
  };
}

function okEvents(text = "ok"): MockSseEvent[] {
  return [
    messageStart({
      input_tokens: 10,
      output_tokens: 1,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
    }),
    blockStart(),
    ...(text === "" ? [] : [textDelta(0, text)]),
    blockStop(),
    messageDelta("end_turn", { output_tokens: 5 }),
    messageStop(),
  ];
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "claude-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 128,
    ...overrides,
  };
}

function createProvider(
  server: MockProviderServer,
  options: {
    apiKey?: string;
    baseURL?: string;
    apiVersion?: string;
    headers?: Record<string, string>;
    auth?: ProviderAuthStrategy;
    fetchImpl?: typeof fetch;
  } = {},
): AnthropicProvider {
  return new AnthropicProvider({
    baseURL: options.baseURL ?? server.url,
    apiKey: options.apiKey ?? "test-api-key",
    ...(options.apiVersion !== undefined
      ? { apiVersion: options.apiVersion }
      : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
}

async function collect(
  provider: AnthropicProvider,
  request: ProviderRequest = baseRequest(),
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of provider.stream(request)) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

async function collectResilient(
  provider: AsyncIterable<ProviderEvent>,
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of provider) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

describe("AnthropicProvider streaming foundation", () => {
  it("exposes only foundation capabilities", () => {
    const provider = new AnthropicProvider({
      baseURL: "https://api.anthropic.com",
      apiKey: "secret",
    });
    expect(provider.name).toBe("anthropic");
    expect(provider.capabilities).toBe(ANTHROPIC_CAPABILITIES);
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      inputModalities: { text: true },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
    });
    expect(provider.capabilities?.tools).toBe(false);
    expect(provider.capabilities?.modelListing).toBe(false);
    expect(provider.capabilities?.tokenCounting.provider).toBe(false);
  });

  it("streams text through ProviderFactory with default auth, version header, and request mapping", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({
                input_tokens: 4,
                output_tokens: 1,
                cache_read_input_tokens: 2,
              }),
              blockStart(),
              textDelta(0, "Hel"),
              textDelta(0, "lo"),
              blockStop(),
              messageDelta("end_turn", { output_tokens: 5 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "anthropic",
          baseURL: `${server.url}/`,
          headers: { "X-Custom": "yes" },
        },
      },
      models: {
        main: { connection: "primary", model: "claude-test" },
      },
    });
    const factory = new ProviderFactory({
      config,
      env: { ANTHROPIC_API_KEY: "factory-secret" },
    });
    const provider = await factory.createProvider("main");

    const result = await collectResilient(
      provider.stream(
        baseRequest({
          system: "You are helpful.",
          messages: [
            { role: "user", parts: [{ type: "text", text: "hi " }] },
            { role: "assistant", parts: [{ type: "text", text: "hello" }] },
            { role: "user", parts: [{ type: "text", text: "again" }] },
          ],
          generation: {
            stop: ["END", "STOP"],
          },
        }),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      {
        type: "usage",
        usage: {
          inputTokens: 6,
          outputTokens: 5,
          totalTokens: 11,
          cacheReadInputTokens: 2,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);

    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/messages");
    expect(request?.header("x-api-key")).toBe("factory-secret");
    expect(request?.header("authorization")).toBeUndefined();
    expect(request?.header("anthropic-version")).toBe("2026-10-21");
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.header("anthropic-beta")).toBeUndefined();
    expect(request?.json()).toEqual({
      model: "claude-test",
      max_tokens: 128,
      stream: true,
      system: "You are helpful.",
      stop_sequences: ["END", "STOP"],
      messages: [
        { role: "user", content: "hi " },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    });
  });

  it("supports explicit bearer auth and custom apiVersion over the loopback server", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents("ok") } }],
    });
    const provider = createProvider(server, {
      apiKey: "bearer-secret",
      auth: resolveBearerAuth(),
      apiVersion: "2023-06-01",
    });

    const result = await collect(
      provider,
      baseRequest({ temperature: 0.4, generation: { topP: 0.8, topK: 5 } }),
    );
    expect(result.error).toBeUndefined();
    const request = server.requests[0];
    expect(request?.path).toBe("/v1/messages");
    expect(request?.header("authorization")).toBe("Bearer bearer-secret");
    expect(request?.header("x-api-key")).toBeUndefined();
    expect(request?.header("anthropic-version")).toBe("2023-06-01");
    expect(request?.json()).toMatchObject({
      temperature: 0.4,
      top_p: 0.8,
      top_k: 5,
    });
  });

  it("normalizes cache, thinking, and cumulative streaming usage", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({
                input_tokens: 10,
                cache_creation_input_tokens: 7,
                cache_read_input_tokens: 3,
                output_tokens: 1,
                cache_creation: {
                  ephemeral_5m_input_tokens: 7,
                  ephemeral_1h_input_tokens: 0,
                },
                output_tokens_details: { thinking_tokens: 4 },
              }),
              blockStart(),
              textDelta(0, "answer"),
              blockStop(),
              messageDelta("end_turn", {
                input_tokens: 10,
                cache_creation_input_tokens: 7,
                cache_read_input_tokens: 3,
                output_tokens: 9,
              }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const result = await collect(provider);
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "answer" },
      {
        type: "usage",
        usage: {
          inputTokens: 20,
          outputTokens: 9,
          totalTokens: 29,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 7,
          reasoningTokens: 4,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("ignores ping events and preserves ping-free event ordering", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              ping(),
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              ping(),
              blockStart(),
              textDelta(0, "p"),
              blockStop(),
              ping(),
              messageDelta("stop_sequence", { output_tokens: 1 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "p" },
      {
        type: "usage",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "stop_sequence" },
    ]);
  });

  it.each([
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["tool_use", "tool_calls"],
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
    ["refusal", "content_filter"],
    ["pause_turn", "incomplete"],
    ["schema_enforcement_failed", "error"],
    ["future_stop_reason", "incomplete"],
    ["r".repeat(1_000), "incomplete"],
  ])("maps stop reason %s to %s", async (raw, expected) => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "x"),
              blockStop(),
              messageDelta(raw, { output_tokens: 1 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    const done = result.events.at(-1);
    expect(done).toMatchObject({ type: "done", finishReason: expected });
    const rawReason = (done as { rawFinishReason?: string }).rawFinishReason;
    if (raw === "future_stop_reason") {
      expect(rawReason).toBe("future_stop_reason");
    } else {
      expect(rawReason?.length ?? 0).toBeLessThanOrEqual(
        MAX_RAW_FINISH_REASON_LENGTH,
      );
      expect(rawReason).toBeDefined();
    }
  });

  it("handles clean EOF without message_stop using the existing terminal contract", async () => {
    const withStopReason = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "ok"),
              blockStop(),
              messageDelta("end_turn", { output_tokens: 2 }),
            ],
          },
        },
      ],
    });
    const mapped = await collect(createProvider(withStopReason));
    expect(mapped.error).toBeUndefined();
    expect(mapped.events.at(-1)).toEqual({
      type: "done",
      finishReason: "stop",
      rawFinishReason: "end_turn",
    });

    const withoutStopReason = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "partial"),
            ],
          },
        },
      ],
    });
    const incomplete = await collect(createProvider(withoutStopReason));
    expect(incomplete.error).toBeUndefined();
    expect(incomplete.events).toEqual([
      { type: "text_delta", text: "partial" },
      {
        type: "usage",
        usage: {
          inputTokens: 2,
          outputTokens: 0,
          totalTokens: 2,
          source: "provider",
        },
      },
      { type: "done", finishReason: "incomplete" },
    ]);

    const noStopReasonAfterDelta = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "partial"),
              blockStop(),
              messageDelta(undefined, { output_tokens: 3 }),
            ],
          },
        },
      ],
    });
    const noReason = await collect(createProvider(noStopReasonAfterDelta));
    expect(noReason.error).toBeUndefined();
    expect(noReason.events.at(-1)).toEqual({
      type: "done",
      finishReason: "incomplete",
    });
  });

  it("emits a null finish reason for message_stop without an observed stop reason", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "ok"),
              blockStop(),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events.at(-1)).toEqual({
      type: "done",
      finishReason: null,
    });
  });

  it.each<{
    name: string;
    eventType: string;
    message: string;
    category: string;
    retryable: boolean;
  }>([
    {
      name: "overloaded",
      eventType: "overloaded_error",
      message: "UPSTREAM_BODY_MARKER overloaded",
      category: "overloaded",
      retryable: true,
    },
    {
      name: "rate limit",
      eventType: "rate_limit_error",
      message: "slow down",
      category: "rate_limit",
      retryable: true,
    },
    {
      name: "authentication",
      eventType: "authentication_error",
      message: "bad key",
      category: "authentication",
      retryable: false,
    },
    {
      name: "permission",
      eventType: "permission_error",
      message: "forbidden",
      category: "authentication",
      retryable: false,
    },
    {
      name: "not found",
      eventType: "not_found_error",
      message: "missing",
      category: "invalid_request",
      retryable: false,
    },
    {
      name: "invalid request",
      eventType: "invalid_request_error",
      message: "bad field",
      category: "invalid_request",
      retryable: false,
    },
    {
      name: "context too long",
      eventType: "invalid_request_error",
      message: "prompt is too long: 300000 tokens",
      category: "context_length",
      retryable: false,
    },
    {
      name: "request too large",
      eventType: "request_too_large",
      message: "request exceeds size limit",
      category: "context_length",
      retryable: false,
    },
    {
      name: "billing",
      eventType: "billing_error",
      message: "billing issue",
      category: "quota",
      retryable: false,
    },
    {
      name: "credit hint",
      eventType: "invalid_request_error",
      message: "Your credit balance is too low to access the API",
      category: "quota",
      retryable: false,
    },
    {
      name: "api error",
      eventType: "api_error",
      message: "internal",
      category: "server",
      retryable: true,
    },
    {
      name: "timeout",
      eventType: "timeout_error",
      message: "timed out",
      category: "timeout",
      retryable: true,
    },
    {
      name: "unknown",
      eventType: "mystery_error",
      message: "???",
      category: "protocol",
      retryable: false,
    },
  ])(
    "maps SSE error $name to $category",
    async ({ eventType, message, category, retryable }) => {
      const server = await startServer({
        responses: [
          {
            sse: {
              events: [errorEvent(eventType, message)],
            },
          },
        ],
      });
      const result = await collect(createProvider(server));
      expect(result.events).toEqual([]);
      expect(result.error).toBeInstanceOf(ProviderError);
      expect(result.error).toMatchObject({
        category,
        retryable,
        provider: "anthropic",
        model: "claude-test",
        attempt: 1,
      });
      expect((result.error as ProviderError).message).not.toContain(
        "UPSTREAM_BODY_MARKER",
      );
    },
  );

  it("does not leak SSE error messages, keys, or bodies in mapped errors", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              errorEvent(
                "invalid_request_error",
                "SECRET_BODY_MARKER test-api-key prompt too long",
              ),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error.category).toBe("context_length");
    expect(error.message).not.toContain("SECRET_BODY_MARKER");
    expect(error.message).not.toContain("test-api-key");
    expect(inspect(error)).not.toContain("SECRET_BODY_MARKER");
    expect(inspect(error)).not.toContain("test-api-key");
  });

  it.each<{
    name: string;
    events?: MockSseEvent[];
    rawSse?: string;
  }>([
    {
      name: "empty stream",
      events: [],
    },
    {
      name: "unknown event type",
      events: [
        { event: "future_event", data: { type: "future_event", value: 1 } },
      ],
    },
    {
      name: "event/JSON type mismatch",
      events: [{ event: "message_start", data: { type: "ping" } }],
    },
    {
      name: "malformed JSON data",
      rawSse: "event: message_start\ndata: {not-json\n\n",
    },
    {
      name: "non-object JSON data",
      events: [{ event: "message_start", data: [] as unknown as object }],
    },
    {
      name: "message_start missing message",
      events: [{ event: "message_start", data: { type: "message_start" } }],
    },
    {
      name: "content block before message_start",
      events: [blockStart(), textDelta(0, "x"), blockStop()],
    },
    {
      name: "unknown content block type",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(0, { type: "tool_use", id: "t1", name: "x", input: {} }),
      ],
    },
    {
      name: "unknown text delta type",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(),
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: "{}" },
          },
        },
      ],
    },
    {
      name: "delta before content block start",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        textDelta(0, "x"),
      ],
    },
    {
      name: "content block stop without start",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStop(0),
      ],
    },
    {
      name: "out-of-order content block index",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(1),
      ],
    },
    {
      name: "duplicate content block index",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(0),
        blockStart(0),
      ],
    },
    {
      name: "malformed text delta",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(),
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: 42 },
          },
        },
      ],
    },
    {
      name: "message_delta before message_start",
      events: [messageDelta("end_turn", { output_tokens: 1 })],
    },
    {
      name: "message_delta with open content block",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(),
        messageDelta("end_turn", { output_tokens: 1 }),
      ],
    },
    {
      name: "message_stop with open content block",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(),
        messageStop(),
      ],
    },
    {
      name: "duplicate message_start",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        messageStart({ input_tokens: 1, output_tokens: 0 }),
      ],
    },
    {
      name: "event after message_stop",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(),
        blockStop(),
        messageDelta("end_turn", { output_tokens: 1 }),
        messageStop(),
        blockStart(1),
      ],
    },
    {
      name: "error event after message_stop",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        blockStart(),
        blockStop(),
        messageDelta("end_turn", { output_tokens: 1 }),
        messageStop(),
        errorEvent("overloaded_error", "late failure"),
      ],
    },
    {
      name: "malformed usage",
      events: [
        messageStart({ input_tokens: -1, output_tokens: 0 }),
        messageStop(),
      ],
    },
    {
      name: "empty usage object",
      events: [messageStart({}), messageStop()],
    },
    {
      name: "malformed message_delta delta",
      events: [
        messageStart({ input_tokens: 1, output_tokens: 0 }),
        {
          event: "message_delta",
          data: { type: "message_delta", delta: null },
        },
      ],
    },
  ])(
    "fails closed as a non-retryable protocol error on $name",
    async ({ events, rawSse }) => {
      const server = await startServer({
        responses: [
          rawSse !== undefined
            ? { sse: rawSse }
            : {
                sse: {
                  events: events ?? [],
                },
              },
        ],
      });
      const result = await collect(createProvider(server));
      expect(result.error).toBeInstanceOf(ProviderError);
      expect(result.error).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "anthropic",
        model: "claude-test",
        attempt: 1,
      });
      expect(result.events.every((event) => event.type === "text_delta")).toBe(
        true,
      );
    },
  );

  it("fails closed when sequential content blocks exceed the cap", async () => {
    const events: MockSseEvent[] = [
      messageStart({ input_tokens: 1, output_tokens: 0 }),
    ];
    for (let index = 0; index <= 1024; index += 1) {
      events.push(blockStart(index), blockStop(index));
    }
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("rejects malformed SSE error events as protocol errors", async () => {
    for (const data of [
      { type: "error" },
      { type: "error", error: { type: 42 } },
      { type: "error", error: { type: "api_error", message: 5 } },
    ]) {
      const server = await startServer({
        responses: [
          {
            sse: {
              events: [{ event: "error", data }],
            },
          },
        ],
      });
      const result = await collect(createProvider(server));
      expect(result.error).toMatchObject({
        category: "protocol",
        retryable: false,
      });
    }
  });

  it("fails preflight before I/O when maxOutputTokens is missing or options are unsupported", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const invalidRequests: Array<{ name: string; request: ProviderRequest }> = [
      {
        name: "missing maxOutputTokens",
        request: { ...baseRequest(), maxOutputTokens: undefined },
      },
      {
        name: "tools",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              description: "Read",
              parameters: { type: "object" },
              readOnly: true,
            },
          ],
        }),
      },
      {
        name: "structured output",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "answer",
            schema: { type: "object" },
          },
        }),
      },
      {
        name: "automatic caching",
        request: baseRequest({ cache: { mode: "auto" } }),
      },
      {
        name: "generation reasoning",
        request: baseRequest({ generation: { reasoning: { effort: "high" } } }),
      },
      {
        name: "generation seed",
        request: baseRequest({ generation: { seed: 7 } }),
      },
      {
        name: "temperature removed by default API version",
        request: baseRequest({ temperature: 0.4 }),
      },
      {
        name: "topP removed by default API version",
        request: baseRequest({ generation: { topP: 0.8 } }),
      },
      {
        name: "topK removed by default API version",
        request: baseRequest({ generation: { topK: 5 } }),
      },
      {
        name: "unknown anthropic provider option",
        request: baseRequest({
          providerOptions: { anthropic: { beta: "prompt-caching" } },
        }),
      },
      {
        name: "tool_call message part",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [
                {
                  type: "tool_call",
                  id: "call_1",
                  name: "read_file",
                  arguments: "{}",
                },
              ],
            },
          ],
        }),
      },
      {
        name: "tool_result message part",
        request: baseRequest({
          messages: [
            {
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallId: "call_1",
                  content: "result",
                  isError: false,
                },
              ],
            },
          ],
        }),
      },
      {
        name: "reasoning message part",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [{ type: "reasoning", text: "thinking" }],
            },
          ],
        }),
      },
      {
        name: "media message part",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    url: "https://example.com/image.png",
                  },
                },
              ],
            },
          ],
        }),
      },
    ];

    for (const { name, request } of invalidRequests) {
      const result = await collect(provider, request);
      expect(result.error, name).toBeInstanceOf(ProviderRequestError);
      expect(result.events, name).toEqual([]);
    }
    expect(server.requests).toHaveLength(0);

    const missing = await collect(provider, {
      ...baseRequest(),
      maxOutputTokens: undefined,
    });
    expect(missing.error).toBeInstanceOf(ProviderRequestError);
    expect((missing.error as ProviderRequestError).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "maxOutputTokens",
          code: "invalid_request",
        }),
      ]),
    );
  });

  it("redacts secrets, bodies, headers, and URL query strings from HTTP and network errors", async () => {
    const apiKey = "sk-ant-test-secret-123456";
    const bodyMarker = "SECRET_BODY_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "request-id": `req_${apiKey}` },
          json: {
            type: "error",
            error: {
              type: "authentication_error",
              message: `${bodyMarker} ${apiKey}`,
            },
          },
        },
      ],
    });
    const httpResult = await collect(createProvider(server, { apiKey }));
    expect(httpResult.error).toBeInstanceOf(ProviderError);
    const httpError = httpResult.error as ProviderError;
    expect(httpError).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "anthropic",
      model: "claude-test",
      attempt: 1,
    });
    expect(httpError.message).not.toContain(bodyMarker);
    expect(httpError.message).not.toContain(apiKey);
    expect(httpError.message).not.toContain("authorization");
    expect(inspect(httpError)).not.toContain(bodyMarker);
    expect(inspect(httpError)).not.toContain(apiKey);

    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      throw new Error(`connect failed to ${url} with ${apiKey}`);
    };
    const networkProvider = new AnthropicProvider({
      baseURL: "https://user:pass@api.example.com?api_key=query-secret#frag",
      apiKey,
      fetchImpl,
    });
    const network = await collect(networkProvider);
    expect(network.error).toBeInstanceOf(ProviderError);
    const networkError = network.error as ProviderError;
    expect(networkError).toMatchObject({
      category: "network",
      retryable: true,
      provider: "anthropic",
      model: "claude-test",
      attempt: 1,
    });
    expect(networkError.message).toContain("https://api.example.com");
    expect(networkError.message).not.toContain("user:pass");
    expect(networkError.message).not.toContain("query-secret");
    expect(networkError.message).not.toContain("api_key=");
    expect(networkError.message).not.toContain("#frag");
    expect(networkError.message).not.toContain(apiKey);
    expect(inspect(networkError)).not.toContain(apiKey);
  });

  it("does not leak malformed stream data or unknown block names in protocol errors", async () => {
    const marker = "SECRET_STREAM_MARKER";
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: `tool_use_${marker}`, text: marker }),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect((result.error as ProviderError).message).not.toContain(marker);
    expect(inspect(result.error)).not.toContain(marker);
  });
});

function resolveBearerAuth(): ProviderAuthStrategy {
  const auth = {
    id: "bearer" as const,
    headerName: "authorization",
    reservedHeaders: ["authorization"],
    createHeaders(credential: string) {
      return { authorization: `Bearer ${credential}` };
    },
  };
  return auth;
}
