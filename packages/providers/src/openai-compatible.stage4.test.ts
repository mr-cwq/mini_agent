import {
  type JsonObject,
  MAX_RAW_FINISH_REASON_LENGTH,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import {
  type MockProviderServer,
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

function sseBody(chunks: unknown[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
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
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

const tools: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    readOnly: true,
  },
];

async function collect(
  provider: OpenAICompatibleProvider,
  request: ProviderRequest,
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

function captureRequests(): {
  urls: string[];
  requests: RequestInit[];
  fetchImpl: typeof fetch;
} {
  const urls: string[] = [];
  const requests: RequestInit[] = [];
  return {
    urls,
    requests,
    fetchImpl: async (input, init) => {
      urls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      requests.push(init ?? {});
      return new Response(
        streamFrom(
          sseBody([
            {
              choices: [
                {
                  delta: { content: "ok" },
                  finish_reason: "stop",
                },
              ],
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  };
}

describe("OpenAICompatibleProvider stage 4 standard chat", () => {
  it("maps standard request fields, tools, tool choice, parallel control, generation, and max token override", async () => {
    const { urls, requests, fetchImpl } = captureRequests();
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1/",
      apiKey: "secret",
      fetchImpl,
    });

    const result = await collect(
      provider,
      baseRequest({
        system: "System prompt",
        messages: [
          { role: "user", parts: [{ type: "text", text: "read" }] },
          {
            role: "assistant",
            parts: [
              { type: "text", text: "calling" },
              {
                type: "tool_call",
                id: "call_1",
                name: "read_file",
                arguments: '{"path":"a.txt"}',
              },
            ],
          },
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "first",
                isError: false,
              },
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "second",
                isError: false,
              },
            ],
          },
        ],
        tools,
        toolChoice: { name: "read_file" },
        parallelToolCalls: false,
        temperature: 0.4,
        n: 1,
        maxOutputTokens: 256,
        generation: { topP: 0.8, stop: ["END", "STOP"], seed: 7 },
        providerOptions: {
          "openai-compatible": {
            streamUsage: true,
            reasoningEffort: "high",
            maxTokensField: "max_tokens",
            vendorFields: { user: "vendor-user", custom: { flag: true } },
          },
          anthropic: { ignored: true },
        },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(urls).toEqual(["https://api.example.com/v1/chat/completions"]);
    const body = JSON.parse(String(requests[0]?.body)) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      model: "test-model",
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.4,
      n: 1,
      max_tokens: 256,
      top_p: 0.8,
      stop: ["END", "STOP"],
      seed: 7,
      reasoning_effort: "high",
      parallel_tool_calls: false,
      tool_choice: { type: "function", function: { name: "read_file" } },
      user: "vendor-user",
      custom: { flag: true },
    });
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file.",
          parameters: tools[0]?.parameters,
        },
      },
    ]);
    expect(body.messages).toEqual([
      { role: "system", content: "System prompt" },
      { role: "user", content: "read" },
      {
        role: "assistant",
        content: "calling",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"a.txt"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "first" },
      { role: "tool", tool_call_id: "call_1", content: "second" },
    ]);
  });

  it("defaults to max_completion_tokens and stream usage, omitting stream_options when disabled", async () => {
    const { requests, fetchImpl } = captureRequests();
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl,
    });

    await collect(provider, baseRequest({ maxOutputTokens: 100 }));
    await collect(
      provider,
      baseRequest({
        maxOutputTokens: 100,
        providerOptions: { "openai-compatible": { streamUsage: false } },
      }),
    );

    const first = JSON.parse(String(requests[0]?.body)) as Record<
      string,
      unknown
    >;
    expect(first.max_completion_tokens).toBe(100);
    expect(first).not.toHaveProperty("max_tokens");
    expect(first.stream_options).toEqual({ include_usage: true });

    const second = JSON.parse(String(requests[1]?.body)) as Record<
      string,
      unknown
    >;
    expect(second).not.toHaveProperty("stream_options");
  });

  it("parses fragmented CRLF SSE, multiple tool calls, buffered usage, missing ids, and unknown additive fields", async () => {
    const server = await startServer({
      responses: [
        {
          fragmentSize: 7,
          chunks: [
            'data: {"id":"c1","unknown":true,"choices":[{"index":0,"delta":{"content":"Hel","extra":1}}]}\r\n\r\n',
            'data: {"choices":[{"index":0,"delta":{"content":"lo","tool_calls":[{"index":0,"id":"call_a","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\r\n\r\n',
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}},{"index":1,"function":{"name":"echo","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\r\n\r\n',
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4,"cache_write_tokens":2},"completion_tokens_details":{"reasoning_tokens":3},"unknown":1}}\r\n\r\n',
            "data: [DONE]\r\n\r\n",
          ],
        },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });

    const result = await collect(provider, baseRequest());
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      {
        type: "tool_call_delta",
        index: 0,
        id: "call_a",
        name: "read_file",
        argumentsDelta: '{"pa',
      },
      { type: "tool_call_delta", index: 0, argumentsDelta: 'th":"a.txt"}' },
      {
        type: "tool_call_delta",
        index: 1,
        name: "echo",
        argumentsDelta: "{}",
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "call_a",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_end",
        index: 1,
        id: "call_1",
        name: "echo",
        arguments: "{}",
      },
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cacheReadInputTokens: 4,
          cacheWriteInputTokens: 2,
          reasoningTokens: 3,
          source: "provider",
        },
      },
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "tool_calls",
      },
    ]);
  });

  it("allows usage-only chunks with empty or absent choices and usage null", async () => {
    const chunks = [
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: null,
      },
      {
        choices: [],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      },
    ];
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(streamFrom(sseBody(chunks)), { status: 200 });
    };
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl,
    });

    const result = await collect(provider, baseRequest());
    expect(fetchCalls).toBe(1);
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "ok" },
      {
        type: "usage",
        usage: {
          inputTokens: 2,
          outputTokens: 1,
          totalTokens: 3,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "stop" },
    ]);

    let quietCalls = 0;
    const quietProvider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        quietCalls += 1;
        return new Response(
          streamFrom(
            sseBody([
              { choices: [{ delta: { content: "a" }, finish_reason: "stop" }] },
              { usage: { prompt_tokens: 1, completion_tokens: 1 } },
            ]),
          ),
          { status: 200 },
        );
      },
    });
    const quiet = await collect(quietProvider, baseRequest());
    expect(quietCalls).toBe(1);
    expect(quiet.error).toBeUndefined();
    expect(quiet.events.at(-1)).toMatchObject({
      type: "done",
      finishReason: "stop",
    });
    expect(quiet.events.at(-2)).toMatchObject({
      type: "usage",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
  });

  it("rejects malformed choices, conflicting finish reasons, tool conflicts, missing names, out-of-range indices, and malformed usage", async () => {
    const marker = "SECRET_PROTOCOL_MARKER";
    const cases: Array<{ name: string; chunks: unknown[] }> = [
      {
        name: "multiple choices",
        chunks: [
          {
            choices: [
              { index: 0, delta: { content: "a" } },
              { index: 1, delta: { content: "b" } },
            ],
          },
        ],
      },
      {
        name: "non-zero choice index",
        chunks: [{ choices: [{ index: 1, delta: { content: "a" } }] }],
      },
      {
        name: "conflicting finish reasons",
        chunks: [
          { choices: [{ delta: { content: "a" }, finish_reason: "stop" }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ],
      },
      {
        name: "conflicting tool id",
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${marker}`,
                      function: { name: "f", arguments: "{}" },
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
                    { index: 0, id: "call_other", function: { arguments: "" } },
                  ],
                },
              },
            ],
          },
        ],
      },
      {
        name: "conflicting tool name",
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name: "f", arguments: "{}" },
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
                    {
                      index: 0,
                      function: { name: `g_${marker}`, arguments: "" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      {
        name: "missing tool name",
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", function: { arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ],
      },
      {
        name: "negative tool index",
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: -1, function: { name: "f", arguments: "{}" } },
                  ],
                },
              },
            ],
          },
        ],
      },
      {
        name: "tool index at bound",
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 512, function: { name: "f", arguments: "{}" } },
                  ],
                },
              },
            ],
          },
        ],
      },
      {
        name: "fractional tool index",
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 1.5, function: { name: "f", arguments: "{}" } },
                  ],
                },
              },
            ],
          },
        ],
      },
      {
        name: "negative usage",
        chunks: [
          {
            choices: [],
            usage: { prompt_tokens: -1, completion_tokens: 1 },
          },
        ],
      },
      {
        name: "non-numeric usage",
        chunks: [
          {
            choices: [],
            usage: { prompt_tokens: "1", completion_tokens: 1 },
          },
        ],
      },
      {
        name: "conflicting usage",
        chunks: [
          {
            choices: [],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          },
          {
            choices: [],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          },
        ],
      },
      {
        name: "malformed usage details",
        chunks: [
          {
            choices: [],
            usage: {
              prompt_tokens: 1,
              completion_tokens: 1,
              prompt_tokens_details: { cached_tokens: -2 },
            },
          },
        ],
      },
    ];

    for (const scenario of cases) {
      let fetchCalls = 0;
      const provider = new OpenAICompatibleProvider({
        baseURL: "https://api.example.com/v1",
        apiKey: "secret",
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(streamFrom(sseBody(scenario.chunks)), {
            status: 200,
            headers: { "x-request-id": "req_proto" },
          });
        },
      });
      const result = await collect(provider, baseRequest());
      expect(fetchCalls, scenario.name).toBe(1);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderError);
      expect(result.error, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "openai-compatible",
        model: "test-model",
        requestId: "req_proto",
        attempt: 1,
      });
      expect((result.error as Error).message, scenario.name).not.toContain(
        marker,
      );
    }
  });

  it("rejects non-string finish reasons and bounds raw finish reasons", async () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () =>
        new Response(
          streamFrom(
            sseBody([
              { choices: [{ delta: { content: "ok" }, finish_reason: 42 }] },
            ]),
          ),
          { status: 200 },
        ),
    });
    const nonString = await collect(provider, baseRequest());
    expect(nonString.error).toBeInstanceOf(ProviderError);
    expect(nonString.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });

    const longReason = "r".repeat(1_000);
    const bounded = await collect(
      new OpenAICompatibleProvider({
        baseURL: "https://api.example.com/v1",
        apiKey: "secret",
        fetchImpl: async () =>
          new Response(
            streamFrom(
              sseBody([
                {
                  choices: [
                    { delta: { content: "ok" }, finish_reason: longReason },
                  ],
                },
              ]),
            ),
            { status: 200 },
          ),
      }),
      baseRequest(),
    );
    const done = bounded.events.at(-1) as {
      finishReason: string;
      rawFinishReason?: string;
    };
    expect(done.finishReason).toBe("incomplete");
    expect(Array.from(done.rawFinishReason ?? "").length).toBeLessThanOrEqual(
      MAX_RAW_FINISH_REASON_LENGTH,
    );
  });

  it("rejects invalid providerOptions with path-named issues before fetch", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(streamFrom(sseBody([])), { status: 200 });
      },
    });
    const deepVendor: JsonObject = {};
    let current: JsonObject = deepVendor;
    for (let depth = 0; depth < 9; depth += 1) {
      const next: JsonObject = {};
      current.nested = next;
      current = next;
    }
    const cases: Array<{ options: JsonObject; path: string }> = [
      {
        options: { extra: 1 },
        path: "providerOptions.openai-compatible.extra",
      },
      {
        options: { streamUsage: "yes" },
        path: "providerOptions.openai-compatible.streamUsage",
      },
      {
        options: { reasoningEffort: "extreme" },
        path: "providerOptions.openai-compatible.reasoningEffort",
      },
      {
        options: { maxTokensField: "max_output_tokens" },
        path: "providerOptions.openai-compatible.maxTokensField",
      },
      {
        options: { vendorFields: [] },
        path: "providerOptions.openai-compatible.vendorFields",
      },
      {
        options: { vendorFields: { model: "other-model" } },
        path: "providerOptions.openai-compatible.vendorFields.model",
      },
      {
        options: { vendorFields: { big: "x".repeat(9_000) } },
        path: "providerOptions.openai-compatible.vendorFields",
      },
      {
        options: { vendorFields: deepVendor },
        path: "providerOptions.openai-compatible.vendorFields",
      },
    ];

    for (const scenario of cases) {
      const result = await collect(
        provider,
        baseRequest({
          providerOptions: { "openai-compatible": scenario.options },
        }),
      );
      expect(result.error).toBeInstanceOf(ProviderRequestError);
      const error = result.error as ProviderRequestError;
      expect(
        error.issues.some((issue) => issue.path === scenario.path),
        scenario.path,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
  });

  it("bounds extremely deep vendorFields without overflowing validation", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(streamFrom(sseBody([])), { status: 200 });
      },
    });
    const deep: Record<string, unknown> = {};
    let current = deep;
    for (let depth = 0; depth < 400; depth += 1) {
      const next: Record<string, unknown> = {};
      current.nested = next;
      current = next;
    }
    const result = await collect(
      provider,
      baseRequest({
        providerOptions: {
          "openai-compatible": {
            vendorFields: deep as never,
          },
        },
      }),
    );
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    expect(
      (result.error as ProviderRequestError).issues.some((issue) =>
        issue.path.startsWith("providerOptions.openai-compatible"),
      ),
    ).toBe(true);
    expect(fetchCalls).toBe(0);
  });

  it("rejects unsupported core generation and structured options preflight", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(streamFrom(sseBody([])), { status: 200 });
      },
    });
    const cases: Array<{
      request: ProviderRequest;
      path: string;
      code: string;
    }> = [
      {
        request: baseRequest({ generation: { topK: 20 } }),
        path: "generation.topK",
        code: "unsupported_capability",
      },
      {
        request: baseRequest({
          generation: { stop: ["a", "b", "c", "d", "e"] },
        }),
        path: "generation.stop",
        code: "invalid_request",
      },
      {
        request: baseRequest({ responseFormat: "json_object" }),
        path: "responseFormat",
        code: "unsupported_capability",
      },
      {
        request: baseRequest({
          generation: { reasoning: { effort: "high" } },
        }),
        path: "generation.reasoning",
        code: "unsupported_capability",
      },
      {
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [{ type: "reasoning", text: "private reasoning" }],
            },
          ],
        }),
        path: "messages.0.parts.0",
        code: "unsupported_capability",
      },
    ];
    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.path).toBeInstanceOf(ProviderRequestError);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === scenario.code,
        ),
        scenario.path,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
  });
});
