import {
  MAX_CITATIONS_PER_MESSAGE,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeOpenAIAnnotations,
  OpenAICompatibleProvider,
} from "./openai-compatible.js";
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

function startOkServer(): Promise<MockProviderServer> {
  return startServer({
    responses: [
      {
        sse: {
          events: [
            {
              data: {
                choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
              },
            },
          ],
          done: true,
        },
      },
    ],
  });
}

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

describe("openai-compatible structured output and citations", () => {
  it("maps text, json_object, and json_schema response formats without rewriting schemas", async () => {
    const server = await startOkServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });
    const looseSchema = {
      type: "object" as const,
      properties: { answer: { type: "string", minLength: 1 } },
      required: ["answer"],
      additionalProperties: false,
    };

    await collect(provider, baseRequest({ responseFormat: "text" }));
    await collect(provider, baseRequest({ responseFormat: "json_object" }));
    await collect(
      provider,
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "answer_1",
          schema: looseSchema,
        },
      }),
    );
    await collect(
      provider,
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "answer_2",
          schema: looseSchema,
          strict: false,
        },
      }),
    );
    const strictSchema = {
      type: "object" as const,
      properties: {
        answer: { type: "string" },
        nested: {
          type: "object",
          properties: { flag: { type: "boolean" } },
          required: ["flag"],
          additionalProperties: false,
        },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "integer" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
        choice: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: { n: { type: "number" } },
              required: ["n"],
              additionalProperties: false,
            },
          ],
        },
      },
      required: ["answer", "nested", "items", "choice"],
      additionalProperties: false,
    };
    await collect(
      provider,
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "strict_answer",
          schema: strictSchema,
          strict: true,
        },
      }),
    );

    expect(server.requests).toHaveLength(5);
    const bodies = server.requests.map(
      (request) => request.json<Record<string, unknown>>() ?? {},
    );
    expect(bodies[0]).not.toHaveProperty("response_format");
    expect(bodies[1]?.response_format).toEqual({ type: "json_object" });
    expect(bodies[2]?.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "answer_1", schema: looseSchema },
    });
    expect(bodies[3]?.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "answer_2", schema: looseSchema, strict: false },
    });
    expect(bodies[4]?.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "strict_answer",
        schema: strictSchema,
        strict: true,
      },
    });
  });

  it("reports malformed responseFormat and cache shapes as preflight issues", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      },
    });
    for (const request of [
      baseRequest({
        responseFormat: null as never,
      }),
      baseRequest({ cache: null as never }),
      baseRequest({
        cache: { mode: "explicit", breakpoints: "bad" } as never,
      }),
    ]) {
      const result = await collect(provider, request);
      expect(result.error).toBeInstanceOf(ProviderRequestError);
    }
    expect(fetchCalls).toBe(0);
  });

  it("rejects invalid schema names and strict schema violations with path-named issues", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      },
    });
    const cases: Array<{
      name: string;
      responseFormat: ProviderRequest["responseFormat"];
      path: string;
      code: string;
    }> = [
      {
        name: "invalid name",
        responseFormat: {
          type: "json_schema",
          name: "bad name!",
          schema: { type: "object" },
        },
        path: "responseFormat.name",
        code: "invalid_request",
      },
      {
        name: "missing additionalProperties",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: {
              nested: {
                type: "object",
                properties: { flag: { type: "boolean" } },
                required: ["flag"],
              },
            },
            required: ["nested"],
            additionalProperties: false,
          },
        },
        path: "responseFormat.schema.properties.nested.additionalProperties",
        code: "invalid_request",
      },
      {
        name: "missing required property",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: {
              nested: {
                type: "object",
                properties: {
                  a: { type: "string" },
                  b: { type: "string" },
                },
                required: ["a"],
                additionalProperties: false,
              },
            },
            required: ["nested"],
            additionalProperties: false,
          },
        },
        path: "responseFormat.schema.properties.nested.required",
        code: "invalid_request",
      },
      {
        name: "unsupported keyword",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: {
              answer: { type: "string", minLength: 1, pattern: "^a" },
            },
            required: ["answer"],
            additionalProperties: false,
          },
        },
        path: "responseFormat.schema.properties.answer.minLength",
        code: "unsupported_capability",
      },
      {
        name: "unsupported tuple items",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: {
              pair: { type: "array", items: [{ type: "string" }] },
            },
            required: ["pair"],
            additionalProperties: false,
          },
        },
        path: "responseFormat.schema.properties.pair.items",
        code: "unsupported_capability",
      },
      {
        name: "unsupported oneOf at root",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
            oneOf: [{ type: "object" }],
          },
        },
        path: "responseFormat.schema.oneOf",
        code: "unsupported_capability",
      },
      {
        name: "unsupported format keyword",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: { when: { type: "string", format: "date-time" } },
            required: ["when"],
            additionalProperties: false,
          },
        },
        path: "responseFormat.schema.properties.when.format",
        code: "unsupported_capability",
      },
      {
        name: "type array object bypass",
        responseFormat: {
          type: "json_schema",
          name: "strict",
          strict: true,
          schema: {
            type: "object",
            properties: {
              nested: { type: ["object"] },
            },
            required: ["nested"],
            additionalProperties: false,
          },
        },
        path: "responseFormat.schema.properties.nested.additionalProperties",
        code: "invalid_request",
      },
    ];
    for (const scenario of cases) {
      const result = await collect(
        provider,
        baseRequest({ responseFormat: scenario.responseFormat }),
      );
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === scenario.code,
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
  });

  it("normalizes bounded url_citation annotations and drops malformed entries", () => {
    const citations = normalizeOpenAIAnnotations([
      {
        type: "url_citation",
        url_citation: {
          start_index: 1,
          end_index: 5,
          title: "Source",
          url: "https://example.com/a",
        },
      },
      { type: "file_citation", file_citation: { file_id: "f" } },
      { type: "url_citation", url_citation: { title: "no url" } },
      {
        type: "url_citation",
        url_citation: { url: "https://example.com/b", start_index: -1 },
      },
      { type: "url_citation", url_citation: "bad" },
      {
        type: "url_citation",
        url_citation: {
          start_index: 9,
          end_index: 2,
          url: "https://example.com/order",
        },
      },
    ]);
    expect(citations).toEqual([
      {
        url: "https://example.com/a",
        title: "Source",
        startIndex: 1,
        endIndex: 5,
      },
    ]);
    expect(normalizeOpenAIAnnotations("not-array")).toEqual([]);
    expect(
      normalizeOpenAIAnnotations(
        [
          {
            type: "url_citation",
            url_citation: {
              start_index: 9,
              end_index: 2,
              url: "https://example.com/order",
            },
          },
          {
            type: "url_citation",
            url_citation: { url: "https://example.com/valid" },
          },
        ],
        { limit: 1 },
      ),
    ).toEqual([{ url: "https://example.com/valid" }]);

    const oversized = Array.from(
      { length: MAX_CITATIONS_PER_MESSAGE + 44 },
      (_, index) => ({
        type: "url_citation",
        url_citation: { url: `https://example.com/${index}` },
      }),
    );
    expect(normalizeOpenAIAnnotations(oversized)).toHaveLength(
      MAX_CITATIONS_PER_MESSAGE,
    );
    expect(normalizeOpenAIAnnotations(oversized, { limit: 10 })).toHaveLength(
      10,
    );
  });

  it("emits streaming citations from deltas and final messages without modifying text or fetching URLs", async () => {
    const server = await startServer({
      responses: [
        {
          fragmentSize: 13,
          sse: {
            lineEnding: "\r\n",
            done: true,
            events: [
              {
                data: {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        content: "Hello world",
                        annotations: [
                          {
                            type: "url_citation",
                            url_citation: {
                              start_index: 0,
                              end_index: 5,
                              title: "First",
                              url: "https://example.com/first",
                            },
                          },
                          { type: "unknown" },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                data: {
                  choices: [
                    {
                      index: 0,
                      delta: { content: "!" },
                      finish_reason: "stop",
                      message: {
                        role: "assistant",
                        annotations: [
                          {
                            type: "url_citation",
                            url_citation: {
                              start_index: 6,
                              end_index: 11,
                              url: "https://example.com/second",
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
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
      { type: "text_delta", text: "Hello world" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/first",
            title: "First",
            startIndex: 0,
            endIndex: 5,
          },
        ],
      },
      { type: "text_delta", text: "!" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/second",
            startIndex: 6,
            endIndex: 11,
          },
        ],
      },
      { type: "done", finishReason: "stop", rawFinishReason: "stop" },
    ]);
    expect(server.requests).toHaveLength(1);
  });

  it("caps cumulative streaming citations and drops malformed annotation lists", async () => {
    const events: MockSseEvent[] = Array.from({ length: 2 }, () => ({
      data: {
        choices: [
          {
            delta: {
              annotations: Array.from({ length: 200 }, (_, index) => ({
                type: "url_citation",
                url_citation: {
                  url: `https://example.com/${index}`,
                },
              })),
            },
          },
        ],
      },
    }));
    events.push({
      data: {
        choices: [
          {
            delta: { content: "done", annotations: { bad: true } },
            finish_reason: "stop",
          },
        ],
      },
    });
    const server = await startServer({
      responses: [{ sse: { events, done: true } }],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });
    const result = await collect(provider, baseRequest());
    expect(result.error).toBeUndefined();
    const citationEvents = result.events.filter(
      (event) => event.type === "citations",
    );
    const total = citationEvents.reduce(
      (sum, event) => sum + event.citations.length,
      0,
    );
    expect(total).toBe(MAX_CITATIONS_PER_MESSAGE);
    expect(citationEvents.map((event) => event.citations.length)).toEqual([
      200,
      MAX_CITATIONS_PER_MESSAGE - 200,
    ]);
  });
});

describe("openai-compatible prompt caching", () => {
  it("sends no cache hints for off and auto modes", async () => {
    const server = await startOkServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });
    await collect(provider, baseRequest({ cache: { mode: "off" } }));
    await collect(provider, baseRequest({ cache: { mode: "auto" } }));
    expect(server.requests).toHaveLength(2);
    for (const request of server.requests) {
      const body = request.json<Record<string, unknown>>() ?? {};
      expect(body).not.toHaveProperty("prompt_cache_options");
      expect(body.messages).toEqual([{ role: "user", content: "hello" }]);
    }
  });

  it("maps explicit system/message breakpoints, TTLs, and content-part normalization", async () => {
    const server = await startOkServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });
    await collect(
      provider,
      baseRequest({
        system: "System prompt",
        messages: [
          { role: "user", parts: [{ type: "text", text: "first" }] },
          {
            role: "user",
            parts: [
              { type: "text", text: "look" },
              {
                type: "image",
                source: {
                  type: "inline",
                  base64: "AAAA",
                  mediaType: "image/png",
                  bytes: 3,
                },
              },
            ],
          },
          { role: "assistant", parts: [{ type: "text", text: "reply" }] },
        ],
        cache: {
          mode: "explicit",
          breakpoints: [
            { target: "system", ttlMs: 30 * 60 * 1_000 },
            { target: "message", index: 0, ttlMs: 12 * 60 * 60 * 1_000 },
            { target: "message", index: 1 },
            { target: "message", index: 2 },
          ],
        },
      }),
    );
    expect(server.requests).toHaveLength(1);
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(body.messages).toEqual([
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "System prompt",
            prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "first",
            prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "look",
            prompt_cache_breakpoint: { mode: "explicit" },
          },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "reply",
            prompt_cache_breakpoint: { mode: "explicit" },
          },
        ],
      },
    ]);
  });

  it("rejects invalid standard cache breakpoints before fetch", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      },
    });
    const cases: Array<{ request: ProviderRequest; path: string }> = [
      {
        request: baseRequest({
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "tool", index: 0 }],
          },
        }),
        path: "cache.breakpoints.0.target",
      },
      {
        request: baseRequest({
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "message", index: 0, ttlMs: 60_000 }],
          },
        }),
        path: "cache.breakpoints.0.ttlMs",
      },
      {
        request: baseRequest({
          cache: {
            mode: "explicit",
            breakpoints: [
              { target: "message", index: 0 },
              { target: "message", index: 0 },
              { target: "message", index: 0 },
              { target: "message", index: 0 },
              { target: "message", index: 0 },
            ],
          },
        }),
        path: "cache.breakpoints",
      },
      {
        request: baseRequest({
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system" }],
          },
        }),
        path: "cache.breakpoints.0.target",
      },
      {
        request: {
          ...baseRequest({
            messages: [
              {
                role: "assistant",
                parts: [
                  {
                    type: "tool_call",
                    id: "c1",
                    name: "f",
                    arguments: "{}",
                  },
                ],
              },
            ],
            cache: {
              mode: "explicit",
              breakpoints: [{ target: "message", index: 0 }],
            },
          }),
        },
        path: "cache.breakpoints.0.index",
      },
    ];
    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.path).toBeInstanceOf(ProviderRequestError);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === "invalid_cache",
        ),
        `${scenario.path}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
  });
});

describe("openai-compatible multimodal content and history", () => {
  it("maps history deterministically, splits tool results, and omits non-portable reasoning and citations", async () => {
    const server = await startOkServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });
    await collect(
      provider,
      baseRequest({
        system: "System",
        messages: [
          { role: "user", parts: [{ type: "text", text: "question" }] },
          {
            role: "assistant",
            parts: [
              { type: "reasoning", text: "private reasoning" },
              {
                type: "text",
                text: "answer",
                citations: [{ url: "https://example.com/cite" }],
              },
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
      }),
    );
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(JSON.stringify(body)).not.toContain("private reasoning");
    expect(JSON.stringify(body)).not.toContain("example.com/cite");
    expect(body.messages).toEqual([
      { role: "system", content: "System" },
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: "answer",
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

  it("maps standard image, document, and audio sources without reading files or fetching URLs", async () => {
    const server = await startOkServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
    });
    await collect(
      provider,
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "inspect" },
              {
                type: "image",
                source: {
                  type: "inline",
                  base64: "AAAA",
                  mediaType: "image/png",
                  bytes: 3,
                },
              },
              {
                type: "image",
                source: {
                  type: "url",
                  url: "https://images.example.com/cat.png",
                },
              },
              {
                type: "document",
                source: {
                  type: "inline",
                  base64: "BBBB",
                  mediaType: "application/pdf",
                  bytes: 3,
                },
              },
              {
                type: "document",
                source: {
                  type: "fileId",
                  fileId: "file-123",
                },
              },
              {
                type: "audio",
                source: {
                  type: "inline",
                  base64: "CCCC",
                  mediaType: "audio/wav",
                  bytes: 3,
                },
              },
              {
                type: "audio",
                source: {
                  type: "inline",
                  base64: "DDDD",
                  mediaType: "audio/mpeg",
                  bytes: 3,
                },
              },
            ],
          },
        ],
      }),
    );
    expect(server.requests).toHaveLength(1);
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
          {
            type: "image_url",
            image_url: { url: "https://images.example.com/cat.png" },
          },
          {
            type: "file",
            file: { file_data: "data:application/pdf;base64,BBBB" },
          },
          { type: "file", file: { file_id: "file-123" } },
          {
            type: "input_audio",
            input_audio: { data: "CCCC", format: "wav" },
          },
          {
            type: "input_audio",
            input_audio: { data: "DDDD", format: "mp3" },
          },
        ],
      },
    ]);
  });

  it("rejects artifact sources, tool-result attachments, and unsupported source combinations before fetch", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      },
    });
    const artifact = {
      type: "artifact" as const,
      sha256: "0".repeat(64),
      mediaType: "image/png",
      bytes: 1,
    };
    const cases: Array<{
      name: string;
      request: ProviderRequest;
      path: string;
    }> = [
      {
        name: "artifact image",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [{ type: "image", source: artifact }],
            },
          ],
        }),
        path: "messages.0.parts.0.source",
      },
      {
        name: "image fileId",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: { type: "fileId", fileId: "file-1" },
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0.source",
      },
      {
        name: "document url",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "document",
                  source: {
                    type: "url",
                    url: "https://example.com/doc.pdf",
                  },
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0.source",
      },
      {
        name: "audio url",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "audio",
                  source: {
                    type: "url",
                    url: "https://example.com/a.wav",
                  },
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0.source",
      },
      {
        name: "unsupported audio type",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "audio",
                  source: {
                    type: "inline",
                    base64: "AAAA",
                    mediaType: "audio/ogg",
                    bytes: 3,
                  },
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0.source.mediaType",
      },
      {
        name: "tool result attachment",
        request: baseRequest({
          messages: [
            {
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallId: "c1",
                  content: "ok",
                  isError: false,
                  attachments: [
                    {
                      type: "image",
                      source: {
                        type: "inline",
                        base64: "AAAA",
                        mediaType: "image/png",
                        bytes: 3,
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0.attachments",
      },
      {
        name: "media in assistant message",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    url: "https://example.com/a.png",
                  },
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0",
      },
    ];
    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path &&
            issue.code === "unsupported_capability",
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
  });
});

describe("standard capability flags", () => {
  it("advertises structured output, citations, caching, and multimodal input", () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
    });
    expect(provider.capabilities).toMatchObject({
      structuredOutput: true,
      citations: true,
      promptCaching: { auto: true, explicitBreakpoints: true },
      inputModalities: {
        text: true,
        image: true,
        document: true,
        audio: true,
      },
      embeddings: true,
      batch: true,
    });
    expect(provider.capabilities?.reasoning).toEqual({
      blocks: false,
      signatures: false,
      summaries: false,
    });
  });
});
