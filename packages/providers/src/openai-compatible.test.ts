import { inspect } from "node:util";
import {
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  MAX_RAW_FINISH_REASON_LENGTH,
  ProviderError,
  type ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  OPENAI_COMPATIBLE_CAPABILITIES,
  OpenAICompatibleProvider,
} from "./openai-compatible.js";

function sseBody(chunks: unknown[]): string {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n`);
  return `${lines.join("")}data: [DONE]\n`;
}

function streamFrom(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "read a.txt" }] }],
    tools: [],
    ...overrides,
  };
}

describe("OpenAICompatibleProvider", () => {
  it("exposes its public capability descriptor", () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://example.test/v1",
      apiKey: "test-key",
    });

    expect(provider.capabilities).toBe(OPENAI_COMPATIBLE_CAPABILITIES);
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      tools: true,
      inputModalities: { text: true },
      tokenCounting: { estimated: true },
    });
  });

  it("parses streamed text and tool calls", async () => {
    const chunks = [
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "read_file", arguments: '{"pa' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: 'th":"a.txt"}' } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ];

    const urls: string[] = [];
    const requests: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      urls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      requests.push(init ?? {});
      return new Response(streamFrom(sseBody(chunks)), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1/",
      apiKey: "secret",
      fetchImpl,
    });

    const events: unknown[] = [];
    for await (const event of provider.stream(
      baseRequest({
        system: "You are helpful.",
        tools: [
          {
            name: "read_file",
            description: "Read a file.",
            parameters: { type: "object" },
            readOnly: true,
          },
        ],
      }),
    )) {
      events.push(event);
    }

    expect(urls[0]).toBe("https://api.example.com/v1/chat/completions");

    const body = JSON.parse(String(requests[0]?.body)) as {
      model: string;
      stream: boolean;
      messages: unknown[];
      tools: unknown[];
    };
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(true);
    expect(body.messages[0]).toEqual({
      role: "system",
      content: "You are helpful.",
    });
    expect(body.tools).toHaveLength(1);

    const headers = requests[0]?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer secret");

    const text = events
      .map((event) => {
        const typed = event as { type: string; text?: string };
        return typed.type === "text_delta" ? (typed.text ?? "") : "";
      })
      .join("");
    expect(text).toBe("Hello");

    const end = events.find(
      (event) => (event as { type: string }).type === "tool_call_end",
    ) as
      | {
          type: "tool_call_end";
          index: number;
          id: string;
          name: string;
          arguments: string;
        }
      | undefined;
    expect(end).toMatchObject({
      index: 0,
      id: "call_1",
      name: "read_file",
    });
    expect(JSON.parse(end?.arguments ?? "")).toEqual({ path: "a.txt" });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      finishReason: "tool_calls",
    });
  });

  it("normalizes provider finish reasons and bounds the raw reason", async () => {
    const cases: Array<[string, string]> = [
      ["length", "length"],
      ["content_filter", "content_filter"],
      ["future_reason", "incomplete"],
      ["r".repeat(1_000), "incomplete"],
    ];

    for (const [raw, expected] of cases) {
      const fetchImpl: typeof fetch = async () =>
        new Response(
          streamFrom(
            sseBody([
              {
                choices: [{ delta: { content: "ok" }, finish_reason: raw }],
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      const provider = new OpenAICompatibleProvider({
        baseURL: "https://api.example.com/v1",
        apiKey: "secret",
        fetchImpl,
      });
      const events: unknown[] = [];
      for await (const event of provider.stream(baseRequest())) {
        events.push(event);
      }

      const done = events.at(-1) as {
        type: string;
        finishReason: string | null;
        rawFinishReason?: string;
      };
      expect(done.type).toBe("done");
      expect(done.finishReason).toBe(expected);
      expect(done.rawFinishReason).toBeDefined();
      expect(done.rawFinishReason?.length).toBeLessThanOrEqual(
        MAX_RAW_FINISH_REASON_LENGTH,
      );
      if (raw.length <= MAX_RAW_FINISH_REASON_LENGTH) {
        expect(done.rawFinishReason).toBe(raw);
      }
    }
  });

  it("marks rate limits as retryable", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "2" },
      });

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl,
    });

    let caught: unknown;
    try {
      const events: unknown[] = [];
      for await (const event of provider.stream(baseRequest())) {
        events.push(event);
      }
      expect(events).toHaveLength(0);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 429,
      retryAfterMs: 2_000,
      provider: "openai-compatible",
      model: "test-model",
      attempt: 1,
    });
    const error = caught as ProviderError;
    expect(error.message).toContain("429");
    expect(error.message).toContain("rate_limit");
    expect(error.message).not.toContain("slow down");
  });

  it("maps HTTP statuses and provider hints to categories without leaking bodies", async () => {
    const cases: Array<[number, string, string]> = [
      [401, "BODY_MARKER unauthorized", "authentication"],
      [402, "BODY_MARKER payment required", "quota"],
      [408, "BODY_MARKER timeout", "timeout"],
      [413, "BODY_MARKER too large", "context_length"],
      [429, "BODY_MARKER rate limited", "rate_limit"],
      [
        429,
        '{"error":{"message":"BODY_MARKER","code":"insufficient_quota"}}',
        "quota",
      ],
      [
        400,
        '{"error":{"message":"BODY_MARKER","code":"context_length_exceeded"}}',
        "context_length",
      ],
      [
        400,
        '{"error":{"message":"BODY_MARKER","code":"content_policy_violation"}}',
        "content_filter",
      ],
      [400, "BODY_MARKER bad request", "invalid_request"],
      [404, "BODY_MARKER not found", "invalid_request"],
      [500, "BODY_MARKER server error", "server"],
      [503, "BODY_MARKER service unavailable", "overloaded"],
      [529, "BODY_MARKER overloaded", "overloaded"],
    ];

    for (const [status, body, category] of cases) {
      const fetchImpl: typeof fetch = async () =>
        new Response(body, { status });
      const provider = new OpenAICompatibleProvider({
        baseURL: "https://api.example.com/v1",
        apiKey: "test-key",
        fetchImpl,
      });

      let caught: unknown;
      try {
        for await (const _event of provider.stream(baseRequest())) {
          // Consume the stream to trigger the error.
        }
      } catch (error) {
        caught = error;
      }

      expect(caught, `${status} ${category}`).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error, `${status} ${category}`).toMatchObject({
        category,
        status,
      });
      expect(error.message).toContain(String(status));
      expect(error.message).toContain(category);
      expect(error.message).not.toContain("BODY_MARKER");
      expect(error.detail).toBeUndefined();
    }
  });

  it("extracts request ids and sanitizes auth and body secrets", async () => {
    const apiKey = "sk-live-secret-key-123456";
    const bodySecret = "SECRET_UPSTREAM_BODY";
    const requestId = "req_abc123";
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: bodySecret,
            authorization: `Bearer ${apiKey}`,
          },
        }),
        {
          status: 401,
          statusText: "Unauthorized SECRET_STATUS_TEXT",
          headers: {
            "x-request-id": requestId,
            "x-secret-header": "RESPONSE_HEADER_SECRET",
          },
        },
      );
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey,
      headers: { "x-api-key": "header-secret-999" },
      name: "custom-openai",
      fetchImpl,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.stream(baseRequest())) {
        // Consume the stream to trigger the error.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "custom-openai",
      model: "test-model",
      requestId,
      attempt: 1,
    });
    expect(error.message).toContain("401");
    expect(error.message).toContain("authentication");
    expect(error.message).toContain(requestId);
    expect(error.message).not.toContain(bodySecret);
    expect(error.message).not.toContain("SECRET_STATUS_TEXT");
    expect(error.message).not.toContain("RESPONSE_HEADER_SECRET");
    expect(error.message).not.toContain(apiKey);
    expect(error.message).not.toContain("header-secret-999");
    expect(error.detail).toBeUndefined();
    expect(inspect(error)).not.toContain(bodySecret);
    expect(inspect(error)).not.toContain("RESPONSE_HEADER_SECRET");
    expect(inspect(error)).not.toContain(apiKey);
  });

  it("bounds long request ids and error messages", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("BODY_MARKER", {
        status: 500,
        headers: { "x-request-id": `req_${"x".repeat(500)}` },
      });
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.stream(baseRequest())) {
        // Consume the stream to trigger the error.
      }
    } catch (error) {
      caught = error;
    }

    const error = caught as ProviderError;
    expect(error.requestId).toHaveLength(MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH);
    expect(error.message.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
  });

  it("sanitizes network error messages, URLs, causes, and known secrets", async () => {
    const apiKey = "sk-live-network-secret-123456";
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      throw new Error(`connect failed to ${url} with ${apiKey}`);
    };
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://user:pass@api.example.com/v1?api_key=query-secret#frag",
      apiKey,
      fetchImpl,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.stream(baseRequest())) {
        // Consume the stream to trigger the error.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "network",
      retryable: true,
      provider: "openai-compatible",
      model: "test-model",
      attempt: 1,
    });
    expect(error.message).toContain("https://api.example.com/v1");
    expect(error.message).toContain("connect failed");
    expect(error.message).not.toContain("user:pass");
    expect(error.message).not.toContain("query-secret");
    expect(error.message).not.toContain("api_key=");
    expect(error.message).not.toContain("#frag");
    expect(error.message).not.toContain(apiKey);
    expect(String(error.cause)).not.toContain(apiKey);
    expect(inspect(error)).not.toContain(apiKey);
  });

  it("propagates local AbortError without wrapping", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async () => {
      controller.abort();
      throw abort;
    };
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.stream(
        baseRequest({ signal: controller.signal }),
      )) {
        // Consume the stream to trigger the error.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(abort);
    expect(caught).not.toBeInstanceOf(ProviderError);
    expect((caught as Error).name).toBe("AbortError");
  });

  it("maps stream read failures to sanitized network errors", async () => {
    const apiKey = "sk-live-stream-secret-123456";
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(`socket closed with ${apiKey}`));
      },
    });
    const fetchImpl: typeof fetch = async () =>
      new Response(stream, { status: 200 });
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey,
      fetchImpl,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.stream(baseRequest())) {
        // Consume the stream to trigger the error.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "network",
      retryable: false,
      provider: "openai-compatible",
      model: "test-model",
      attempt: 1,
    });
    expect(error.message).toContain("stream failed");
    expect(error.message).not.toContain(apiKey);
    expect(String(error.cause)).not.toContain(apiKey);
    expect(inspect(error)).not.toContain(apiKey);
  });

  it("maps an empty response body to a protocol error", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(null, { status: 200 });
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl,
    });

    let caught: unknown;
    try {
      for await (const _event of provider.stream(baseRequest())) {
        // Consume the stream to trigger the error.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "protocol",
      retryable: true,
      provider: "openai-compatible",
      model: "test-model",
      attempt: 1,
    });
  });

  it("rejects unsupported media and own providerOptions before fetch", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(streamFrom(sseBody([])), { status: 200 });
    };
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl,
    });

    for (const request of [
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  base64: "",
                  mediaType: "image/png",
                  bytes: 0,
                },
              },
            ],
          },
        ],
      }),
      baseRequest({ providerOptions: { "openai-compatible": { x: 1 } } }),
    ]) {
      let caught: unknown;
      try {
        for await (const _event of provider.stream(request)) {
          // Should fail during preflight.
        }
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ name: "ProviderRequestError" });
    }
    expect(fetchCalls).toBe(0);
  });

  it("normalizes cache and reasoning usage details", async () => {
    const chunks = [
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          prompt_tokens_details: { cached_tokens: 4 },
          completion_tokens_details: { reasoning_tokens: 3 },
        },
      },
    ];
    const fetchImpl: typeof fetch = async () =>
      new Response(streamFrom(sseBody(chunks)), { status: 200 });
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl,
    });

    let usage: unknown;
    for await (const event of provider.stream(baseRequest())) {
      if (event.type === "usage") {
        usage = event.usage;
      }
    }
    expect(usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 4,
      reasoningTokens: 3,
      source: "provider",
    });
  });

  it("treats a non-string finish reason as incomplete instead of crashing", async () => {
    const chunks = [
      {
        choices: [{ delta: { content: "ok" }, finish_reason: 42 }],
      },
    ];
    const fetchImpl: typeof fetch = async () =>
      new Response(streamFrom(sseBody(chunks)), { status: 200 });
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl,
    });

    const events: unknown[] = [];
    for await (const event of provider.stream(baseRequest())) {
      events.push(event);
    }
    expect(events.at(-1)).toEqual({
      type: "done",
      finishReason: null,
    });
  });
});
