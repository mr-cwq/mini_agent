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

function messageStart(usage?: Record<string, unknown>): MockSseEvent {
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
      },
    },
  };
}

function blockStart(index = 0): MockSseEvent {
  return {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    },
  };
}

function textDelta(
  index: number,
  text: string,
  delayMs?: number,
): MockSseEvent {
  return {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text },
    },
    ...(delayMs !== undefined ? { delayMs } : {}),
  };
}

function blockStop(index = 0): MockSseEvent {
  return {
    event: "content_block_stop",
    data: { type: "content_block_stop", index },
  };
}

function messageDelta(stopReason: string): MockSseEvent {
  return {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 2 },
    },
  };
}

function messageStop(): MockSseEvent {
  return { event: "message_stop", data: { type: "message_stop" } };
}

function errorEvent(type: string, message = "error"): MockSseEvent {
  return {
    event: "error",
    data: { type: "error", error: { type, message } },
  };
}

function successEvents(text: string): MockSseEvent[] {
  return [
    messageStart({
      input_tokens: 2,
      output_tokens: 0,
      cache_read_input_tokens: 1,
    }),
    blockStart(),
    textDelta(0, text),
    blockStop(),
    messageDelta("end_turn"),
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
    maxOutputTokens: 64,
    ...overrides,
  };
}

async function createFactoryProvider(
  server: MockProviderServer,
  retryMaxAttempts: number,
): Promise<ReturnType<ProviderFactory["createProvider"]>> {
  const { config } = normalizeProviderConfig({
    providers: {
      primary: {
        adapter: "anthropic",
        baseURL: server.url,
        retry: { maxAttempts: retryMaxAttempts, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    },
    models: {
      main: { connection: "primary", model: "claude-test" },
    },
  });
  const factory = new ProviderFactory({
    config,
    env: { ANTHROPIC_API_KEY: "retry-secret" },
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

describe("AnthropicProvider resilience through ProviderFactory", () => {
  it("retries retryable SSE errors before semantic output", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 99, output_tokens: 0 }),
              errorEvent("overloaded_error", "overloaded"),
            ],
          },
        },
        {
          sse: {
            events: successEvents("ok"),
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server, 2);
    const result = await collect(provider.stream(baseRequest()));

    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(2);
    expect(result.events).toEqual([
      { type: "text_delta", text: "ok" },
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          cacheReadInputTokens: 1,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("never retries after semantic output is emitted", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "partial"),
              errorEvent("overloaded_error", "late overload"),
            ],
          },
        },
        {
          sse: {
            events: successEvents("should-not-run"),
          },
        },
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
        {
          sse: {
            events: successEvents("should-not-run"),
          },
        },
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
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              blockStart(),
              textDelta(0, "first"),
              textDelta(0, "late", 5_000),
              blockStop(),
              messageDelta("end_turn"),
              messageStop(),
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
});
