import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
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

function sse(
  type: string,
  fields: Record<string, unknown> = {},
  sequenceNumber?: number,
): MockSseEvent {
  return {
    event: type,
    data: {
      type,
      ...(sequenceNumber !== undefined
        ? { sequence_number: sequenceNumber }
        : {}),
      ...fields,
    },
  };
}

function successEvents(text: string): MockSseEvent[] {
  const item = {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    sse(
      "response.created",
      {
        response: { id: "resp_1", status: "in_progress", output: [] },
      },
      0,
    ),
    sse(
      "response.output_item.added",
      {
        output_index: 0,
        item: {
          id: "msg_1",
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        },
      },
      1,
    ),
    sse(
      "response.content_part.added",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      2,
    ),
    ...(text === ""
      ? []
      : [
          sse(
            "response.output_text.delta",
            {
              item_id: "msg_1",
              output_index: 0,
              content_index: 0,
              delta: text,
            },
            3,
          ),
        ]),
    sse("response.output_item.done", { output_index: 0, item }, 4),
    sse(
      "response.completed",
      {
        response: {
          id: "resp_1",
          object: "response",
          status: "completed",
          output: [item],
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 2 },
            output_tokens: 5,
            output_tokens_details: { reasoning_tokens: 1 },
            total_tokens: 15,
          },
        },
      },
      5,
    ),
  ];
}

function partialEvents(text: string): MockSseEvent[] {
  return [
    sse(
      "response.created",
      {
        response: { id: "resp_1", status: "in_progress", output: [] },
      },
      0,
    ),
    sse(
      "response.output_item.added",
      {
        output_index: 0,
        item: {
          id: "msg_1",
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        },
      },
      1,
    ),
    sse(
      "response.content_part.added",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      2,
    ),
    sse(
      "response.output_text.delta",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: text,
      },
      3,
    ),
  ];
}

function errorEvent(code: string, message = "upstream error"): MockSseEvent {
  return sse("error", { code, message });
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gpt-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 64,
    ...overrides,
  };
}

const SUCCESS_RESULT: ProviderEvent[] = [
  { type: "text_delta", text: "ok" },
  {
    type: "usage",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 2,
      reasoningTokens: 1,
      source: "provider",
    },
  },
  { type: "done", finishReason: "stop", rawFinishReason: "completed" },
];

async function createFactoryProvider(
  server: MockProviderServer,
  retryMaxAttempts: number,
): Promise<Awaited<ReturnType<ProviderFactory["createProvider"]>>> {
  const { config } = normalizeProviderConfig({
    providers: {
      primary: {
        adapter: "openai-responses",
        baseURL: `${server.url}/v1`,
        retry: { maxAttempts: retryMaxAttempts, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    },
    models: {
      main: { connection: "primary", model: "gpt-test" },
    },
  });
  const factory = new ProviderFactory({
    config,
    env: { OPENAI_API_KEY: "retry-secret" },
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

describe("OpenAIResponsesProvider resilience through ProviderFactory", () => {
  it("retries retryable SSE errors before semantic output", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress" },
              }),
              errorEvent("overloaded_error", "overloaded"),
            ],
          },
        },
        { sse: { events: successEvents("ok") } },
      ],
    });
    const provider = await createFactoryProvider(server, 2);
    const result = await collect(provider.stream(baseRequest()));

    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(2);
    expect(result.events).toEqual(SUCCESS_RESULT);
  });

  it("retries retryable HTTP status failures before semantic output", async () => {
    const server = await startServer({
      responses: [
        {
          status: 500,
          body: "RETRY_BODY_SECRET",
        },
        { sse: { events: successEvents("ok") } },
      ],
    });
    const provider = await createFactoryProvider(server, 2);
    const result = await collect(provider.stream(baseRequest()));

    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(2);
    expect(result.events).toEqual(SUCCESS_RESULT);
  });

  it("never retries after semantic output is emitted", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              ...partialEvents("partial"),
              errorEvent("overloaded_error", "late overload"),
            ],
          },
        },
        { sse: { events: successEvents("should-not-run") } },
      ],
    });
    const provider = await createFactoryProvider(server, 3);
    const result = await collect(provider.stream(baseRequest()));

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([{ type: "text_delta", text: "partial" }]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "overloaded",
      retryable: true,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
    });
  });

  it("does not retry non-retryable SSE errors", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [errorEvent("authentication_error", "bad key")],
          },
        },
        { sse: { events: successEvents("should-not-run") } },
      ],
    });
    const provider = await createFactoryProvider(server, 3);
    const result = await collect(provider.stream(baseRequest()));

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([]);
    expect(result.error).toMatchObject({
      category: "authentication",
      retryable: false,
      attempt: 1,
    });
  });

  it("cancels an in-flight stream promptly through the shared wrapper", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              ...partialEvents("first"),
              sse("response.output_text.delta", {
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "late",
                delayMs: 5_000,
              }),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server, 1);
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

  it("times out waiting for response headers through the shared pipeline", async () => {
    const server = await startServer({
      responses: [
        {
          delayMs: 1_000,
          sse: { events: successEvents("late") },
        },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "openai-responses",
          baseURL: `${server.url}/v1`,
          retry: { maxAttempts: 1 },
          limits: { rateLimit: null },
          timeouts: {
            headersTimeoutMs: 100,
            idleTimeoutMs: 1_000,
            totalTimeoutMs: 5_000,
          },
        },
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
    });
    const factory = new ProviderFactory({
      config,
      env: { OPENAI_API_KEY: "timeout-secret" },
    });
    const provider = await factory.createProvider("main");
    const result = await collect(provider.stream(baseRequest()));

    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
    });
    expect((result.error as ProviderError).message).toContain("headers");
  });

  it("surfaces credential resolution failures before any network request", async () => {
    const server = await startServer({
      responses: [{ sse: { events: successEvents("ok") } }],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "openai-responses",
          baseURL: `${server.url}/v1`,
        },
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
    });
    const factory = new ProviderFactory({
      config,
      env: {},
      credentialResolver: {
        resolve: async () => {
          throw new ProviderError(
            "Provider credential is not configured for connection primary.",
            {
              category: "credential",
              retryable: false,
              provider: "openai-responses",
              connection: "primary",
            },
          );
        },
      },
    });
    await expect(factory.createProvider("main")).rejects.toMatchObject({
      category: "credential",
      retryable: false,
      provider: "openai-responses",
      connection: "primary",
    });
    expect(server.requests).toHaveLength(0);
  });
});
