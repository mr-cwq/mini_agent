import {
  type JsonValue,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  type Message,
  ProviderError,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderRequest,
  ProviderRequestError,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "./config/normalize.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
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

function okServer(): Promise<MockProviderServer> {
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

const tool: ToolDefinition = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  readOnly: true,
};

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

function expectRequestError(
  result: { error?: unknown },
  predicate: (issue: {
    path: string;
    code: string;
    message: string;
  }) => boolean,
): void {
  expect(result.error).toBeInstanceOf(ProviderRequestError);
  const issues = (result.error as ProviderRequestError).issues;
  expect(issues.some(predicate), JSON.stringify(issues)).toBe(true);
}

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const PDF_BASE64 = "JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PA==";
const WAV_BASE64 =
  "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=";

describe("DeepSeek dialect", () => {
  it("declares the agreed capability matrix", () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "secret",
      dialect: "deepseek",
    });
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: false,
      structuredOutput: true,
      reasoning: { blocks: true, signatures: false, summaries: false },
      inputModalities: {
        text: true,
        image: true,
        document: false,
        audio: false,
      },
      citations: false,
      promptCaching: { auto: true, explicitBreakpoints: false },
      embeddings: false,
      batch: false,
      modelListing: true,
      tokenCounting: { provider: false, estimated: true },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
    });
  });

  it("rejects unsupported DeepSeek requests preflight", async () => {
    const server = await okServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "deepseek",
    });
    const strictSchema = {
      type: "object" as const,
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const cases: Array<{
      request: Partial<ProviderRequest>;
      predicate: (issue: {
        path: string;
        code: string;
        message: string;
      }) => boolean;
    }> = [
      {
        request: {
          responseFormat: {
            type: "json_schema",
            name: "answer",
            schema: strictSchema,
          },
        },
        predicate: (issue) =>
          issue.path === "responseFormat" &&
          issue.code === "unsupported_capability",
      },
      {
        request: {
          providerOptions: {
            "openai-compatible": { reasoningEffort: "medium" },
          },
        },
        predicate: (issue) =>
          issue.path === "providerOptions.openai-compatible.reasoningEffort",
      },
      {
        request: {
          providerOptions: {
            "openai-compatible": { maxTokensField: "max_completion_tokens" },
          },
        },
        predicate: (issue) =>
          issue.path === "providerOptions.openai-compatible.maxTokensField",
      },
      {
        request: { generation: { reasoning: { effort: "medium" } } },
        predicate: (issue) =>
          issue.path === "generation.reasoning.effort" &&
          issue.code === "unsupported_capability",
      },
      {
        request: { generation: { reasoning: { budgetTokens: 100 } } },
        predicate: (issue) =>
          issue.path === "generation.reasoning.budgetTokens" &&
          issue.code === "unsupported_capability",
      },
      {
        request: { generation: { seed: 12 } },
        predicate: (issue) =>
          issue.path === "generation.seed" &&
          issue.code === "unsupported_capability",
      },
      {
        request: { n: 1 },
        predicate: (issue) =>
          issue.path === "n" && issue.code === "unsupported_capability",
      },
      {
        request: { parallelToolCalls: true },
        predicate: (issue) =>
          issue.path === "parallelToolCalls" &&
          issue.code === "unsupported_capability",
      },
      {
        request: {
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "document",
                  source: {
                    type: "inline",
                    mediaType: "application/pdf",
                    base64: PDF_BASE64,
                    bytes: PDF_BASE64.length,
                  },
                },
              ],
            },
          ],
        },
        predicate: (issue) =>
          issue.code === "unsupported_capability" &&
          issue.path.includes("document"),
      },
      {
        request: {
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "audio",
                  source: {
                    type: "inline",
                    mediaType: "audio/wav",
                    base64: WAV_BASE64,
                    bytes: WAV_BASE64.length,
                  },
                },
              ],
            },
          ],
        },
        predicate: (issue) =>
          issue.code === "unsupported_capability" &&
          issue.path.includes("audio"),
      },
      {
        request: {
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: {
                    type: "artifact",
                    sha256: "a".repeat(64),
                    mediaType: "image/png",
                    bytes: PNG_BASE64.length,
                  },
                },
              ],
            },
          ],
        },
        predicate: (issue) =>
          issue.path === "messages.0.parts.0.source" &&
          issue.code === "unsupported_capability",
      },
      {
        request: {
          tools: [tool],
          messages: [
            {
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallId: "call_1",
                  content: "result",
                  isError: false,
                  attachments: [
                    {
                      type: "document",
                      source: {
                        type: "inline",
                        mediaType: "application/pdf",
                        base64: PDF_BASE64,
                        bytes: PDF_BASE64.length,
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
        predicate: (issue) =>
          issue.code === "unsupported_capability" &&
          issue.path.includes("attachments"),
      },
    ];
    for (const [index, scenario] of cases.entries()) {
      const result = await collect(
        provider,
        baseRequest({ ...scenario.request, model: "deepseek-chat" }),
      );
      expect(result.error, `case ${index}`).toBeInstanceOf(
        ProviderRequestError,
      );
      expectRequestError(result, scenario.predicate);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("maps DeepSeek request fields, reasoning effort, vendor fields, json_object, and tool-result images", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    { delta: { content: "ok" }, finish_reason: "stop" },
                  ],
                },
              },
            ],
            done: true,
          },
        },
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    { delta: { content: "ok" }, finish_reason: "stop" },
                  ],
                },
              },
            ],
            done: true,
          },
        },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "sk-deepseek-secret-value",
      dialect: "deepseek",
    });
    const request = baseRequest({
      model: "deepseek-chat",
      system: "System",
      messages: [
        {
          role: "user",
          parts: [
            { type: "text", text: "look" },
            {
              type: "image",
              source: {
                type: "inline",
                mediaType: "image/png",
                base64: PNG_BASE64,
                bytes: PNG_BASE64.length,
              },
            },
          ],
        },
        {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: '{"path":"a"}',
            },
          ],
        },
        {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "result",
              isError: false,
              attachments: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    url: "https://images.example/a.png",
                  },
                },
              ],
            },
          ],
        },
      ],
      tools: [tool],
      responseFormat: "json_object",
      temperature: 0.3,
      maxOutputTokens: 55,
      generation: { topP: 0.9, stop: ["END"], reasoning: { effort: "high" } },
      providerOptions: {
        "openai-compatible": {
          vendorFields: { thinking: { type: "enabled" } },
        },
      },
    });
    const result = await collect(provider, request);
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body).toMatchObject({
      model: "deepseek-chat",
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.3,
      max_tokens: 55,
      top_p: 0.9,
      stop: ["END"],
      response_format: { type: "json_object" },
      reasoning_effort: "high",
      thinking: { type: "enabled" },
    });
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(body).not.toHaveProperty("parallel_tool_calls");
    expect(body).not.toHaveProperty("n");
    expect(body).not.toHaveProperty("seed");
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "look" },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${PNG_BASE64}` },
        },
      ],
    });
    expect(messages[3]).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
      content: [
        { type: "text", text: "result" },
        {
          type: "image_url",
          image_url: { url: "https://images.example/a.png" },
        },
      ],
    });

    await collect(
      provider,
      baseRequest({
        model: "deepseek-chat",
        providerOptions: {
          "openai-compatible": { streamUsage: false, reasoningEffort: "low" },
        },
      }),
    );
    const secondBody =
      server.requests[1]?.json<Record<string, unknown>>() ?? {};
    expect(secondBody).not.toHaveProperty("stream_options");
    expect(secondBody.reasoning_effort).toBe("low");
  });

  it("streams reasoning_content as reasoning events with bound metadata and normalizes cache/reasoning usage", async () => {
    const events: MockSseEvent[] = [
      { data: { choices: [{ delta: { reasoning_content: "think " } }] } },
      { data: { choices: [{ delta: { reasoning_content: "more" } }] } },
      {
        data: {
          choices: [
            {
              delta: {
                content: "answer",
                annotations: [
                  {
                    type: "url_citation",
                    url_citation: {
                      url: "https://example.com",
                      title: "ignored",
                    },
                  },
                ],
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            prompt_cache_hit_tokens: 3,
            prompt_cache_miss_tokens: 7,
            reasoning_tokens: 4,
          },
        },
      },
    ];
    const server = await startServer({
      responses: [{ sse: { events, done: true } }],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "deepseek",
    });
    const result = await collect(
      provider,
      baseRequest({ model: "deepseek-reasoner" }),
    );
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "think " },
      { type: "reasoning_delta", text: "more" },
      {
        type: "reasoning_end",
        providerMetadata: [
          {
            adapter: "openai-compatible",
            model: "deepseek-reasoner",
            connection: "openai-compatible",
            data: { dialect: "deepseek" },
          },
        ],
      },
      { type: "text_delta", text: "answer" },
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 7,
          reasoningTokens: 4,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "stop" },
    ]);
  });

  it("round-trips reasoning_content only with tools and matching metadata", async () => {
    const server = await startServer({
      responses: [0, 1].map(() => ({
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
      })),
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "deepseek",
    });
    const matching: ProviderMetadata = [
      {
        adapter: "openai-compatible",
        model: "deepseek-chat",
        connection: "openai-compatible",
        data: { dialect: "deepseek" },
      },
    ];
    const messages: Message[] = [
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "ds-thought", providerMetadata: matching },
          {
            type: "reasoning",
            text: "foreign-dialect",
            providerMetadata: [
              {
                adapter: "openai-compatible",
                model: "deepseek-chat",
                connection: "openai-compatible",
                data: { dialect: "openrouter" },
              },
            ],
          },
          {
            type: "reasoning",
            text: "foreign-adapter",
            providerMetadata: [
              {
                adapter: "other-adapter",
                model: "deepseek-chat",
                connection: "openai-compatible",
                data: { dialect: "deepseek" },
              },
            ],
          },
          { type: "text", text: "answer" },
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: "{}",
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "done",
            isError: false,
          },
        ],
      },
    ];

    await collect(
      provider,
      baseRequest({ model: "deepseek-chat", messages, tools: [tool] }),
    );
    const withTools = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    const assistantWithTools = (
      withTools.messages as Array<Record<string, unknown>>
    )[0];
    expect(assistantWithTools).toMatchObject({
      role: "assistant",
      content: "answer",
      reasoning_content: "ds-thought",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: "{}" },
        },
      ],
    });
    const serializedWithTools = JSON.stringify(withTools);
    expect(serializedWithTools).not.toContain("foreign-dialect");
    expect(serializedWithTools).not.toContain("foreign-adapter");

    await collect(
      provider,
      baseRequest({ model: "deepseek-chat", messages, tools: [] }),
    );
    const withoutTools =
      server.requests[1]?.json<Record<string, unknown>>() ?? {};
    const assistantWithoutTools = (
      withoutTools.messages as Array<Record<string, unknown>>
    )[0];
    expect(assistantWithoutTools).not.toHaveProperty("reasoning_content");
    expect(JSON.stringify(withoutTools)).not.toContain("ds-thought");
  });

  it("redacts secrets and response bodies from errors while sending image data to loopback", async () => {
    const secret = "sk-deepseek-loopback-secret";
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    { delta: { content: "ok" }, finish_reason: "stop" },
                  ],
                },
              },
            ],
            done: true,
          },
        },
        {
          status: 500,
          json: { error: { message: "SECRET_RESPONSE_BODY_MARKER" } },
        },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: secret,
      dialect: "deepseek",
    });
    const request = baseRequest({
      model: "deepseek-chat",
      messages: [
        {
          role: "user",
          parts: [
            {
              type: "image",
              source: {
                type: "inline",
                mediaType: "image/png",
                base64: PNG_BASE64,
                bytes: PNG_BASE64.length,
              },
            },
          ],
        },
      ],
    });
    const success = await collect(provider, request);
    expect(success.error).toBeUndefined();
    const requestBody =
      server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(JSON.stringify(requestBody)).toContain(
      `data:image/png;base64,${PNG_BASE64}`,
    );
    expect(server.requests[0]?.header("authorization")).toBe(
      `Bearer ${secret}`,
    );

    const failed = await collect(provider, request);
    expect(failed.error).toBeInstanceOf(ProviderError);
    const error = failed.error as ProviderError;
    const serialized = JSON.stringify({
      message: error.message,
      detail: error.detail,
      cause: error.cause instanceof Error ? error.cause.message : error.cause,
    });
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("SECRET_RESPONSE_BODY_MARKER");
  });
});

describe("OpenRouter dialect", () => {
  it("declares the agreed capability matrix", () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: "secret",
      dialect: "openrouter",
    });
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
      structuredOutput: true,
      reasoning: { blocks: true, signatures: true, summaries: true },
      inputModalities: {
        text: true,
        image: true,
        document: true,
        audio: true,
      },
      citations: true,
      promptCaching: { auto: true, explicitBreakpoints: true },
      embeddings: false,
      batch: false,
      modelListing: true,
      tokenCounting: { provider: false, estimated: true },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
    });
  });

  it("maps explicit cache_control, structured output, multimodal content, and tool-result attachments", async () => {
    const server = await okServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const schema = {
      type: "object" as const,
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const result = await collect(
      provider,
      baseRequest({
        model: "openrouter/model",
        system: "System",
        tools: [tool, { ...tool, name: "second_tool" }],
        responseFormat: {
          type: "json_schema",
          name: "answer",
          schema,
          strict: true,
        },
        providerOptions: {
          "openai-compatible": {
            streamUsage: true,
            vendorFields: { transforms: ["middle-out"] },
          },
        },
        cache: {
          mode: "explicit",
          breakpoints: [
            { target: "system", ttlMs: 3_600_000 },
            { target: "message", index: 0, ttlMs: 3_600_000 },
            { target: "tool", index: 0, ttlMs: 3_600_000 },
          ],
        },
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "describe" },
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/png",
                  base64: PNG_BASE64,
                  bytes: PNG_BASE64.length,
                },
              },
              {
                type: "document",
                source: {
                  type: "inline",
                  mediaType: "application/pdf",
                  base64: PDF_BASE64,
                  bytes: PDF_BASE64.length,
                },
              },
              {
                type: "audio",
                source: {
                  type: "inline",
                  mediaType: "audio/wav",
                  base64: WAV_BASE64,
                  bytes: WAV_BASE64.length,
                },
              },
            ],
          },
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
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "result",
                isError: false,
                attachments: [
                  {
                    type: "image",
                    source: {
                      type: "url",
                      url: "https://images.example/a.png",
                    },
                  },
                  {
                    type: "document",
                    source: {
                      type: "inline",
                      mediaType: "application/pdf",
                      base64: PDF_BASE64,
                      bytes: PDF_BASE64.length,
                    },
                  },
                  {
                    type: "audio",
                    source: {
                      type: "inline",
                      mediaType: "audio/wav",
                      base64: WAV_BASE64,
                      bytes: WAV_BASE64.length,
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body).not.toHaveProperty("stream_options");
    expect(body).not.toHaveProperty("prompt_cache_options");
    expect(body).toMatchObject({
      model: "openrouter/model",
      stream: true,
      response_format: {
        type: "json_schema",
        json_schema: { name: "answer", schema, strict: true },
      },
      transforms: ["middle-out"],
    });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({
      role: "system",
      content: [
        {
          type: "text",
          text: "System",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    });
    const userParts = messages[1]?.content as Array<Record<string, unknown>>;
    expect(userParts[0]).toEqual({
      type: "text",
      text: "describe",
      cache_control: { type: "ephemeral", ttl: "1h" },
    });
    expect(userParts[1]).toEqual({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${PNG_BASE64}` },
    });
    expect(userParts[2]).toEqual({
      type: "file",
      file: { file_data: `data:application/pdf;base64,${PDF_BASE64}` },
    });
    expect(userParts[3]).toEqual({
      type: "input_audio",
      input_audio: { data: WAV_BASE64, format: "wav" },
    });
    expect(messages[3]).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
      content: [
        { type: "text", text: "result" },
        {
          type: "image_url",
          image_url: { url: "https://images.example/a.png" },
        },
        {
          type: "file",
          file: { file_data: `data:application/pdf;base64,${PDF_BASE64}` },
        },
        {
          type: "input_audio",
          input_audio: { data: WAV_BASE64, format: "wav" },
        },
      ],
    });
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({
      type: "function",
      cache_control: { type: "ephemeral", ttl: "1h" },
      function: { name: "read_file" },
    });
    expect(tools[1]).not.toHaveProperty("cache_control");
  });

  it("rejects unsupported OpenRouter cache options preflight", async () => {
    const server = await okServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const cases: Array<{
      request: Partial<ProviderRequest>;
      predicate: (issue: {
        path: string;
        code: string;
        message: string;
      }) => boolean;
    }> = [
      {
        request: {
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system", ttlMs: 1_800_000 }],
          },
          system: "System",
        },
        predicate: (issue) =>
          issue.path === "cache.breakpoints.0.ttlMs" &&
          issue.code === "invalid_cache",
      },
      {
        request: {
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system" }],
          },
          system: "System",
        },
        predicate: (issue) =>
          issue.path === "cache.breakpoints.0.ttlMs" &&
          issue.code === "invalid_cache",
      },
      {
        request: {
          cache: {
            mode: "explicit",
            breakpoints: [
              { target: "system" },
              { target: "system" },
              { target: "system" },
              { target: "system" },
              { target: "system" },
            ],
          },
          system: "System",
        },
        predicate: (issue) =>
          issue.path === "cache.breakpoints" && issue.code === "invalid_cache",
      },
      {
        request: {
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system" }],
          },
        },
        predicate: (issue) =>
          issue.path === "cache.breakpoints.0.target" &&
          issue.code === "invalid_cache",
      },
      {
        request: {
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "message", index: 0 }],
          },
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: {
                    type: "inline",
                    mediaType: "image/png",
                    base64: PNG_BASE64,
                    bytes: PNG_BASE64.length,
                  },
                },
              ],
            },
          ],
        },
        predicate: (issue) =>
          issue.path === "cache.breakpoints.0.index" &&
          issue.code === "invalid_cache",
      },
    ];
    for (const [index, scenario] of cases.entries()) {
      const result = await collect(
        provider,
        baseRequest({ ...scenario.request, model: "openrouter/model" }),
      );
      expect(result.error, `case ${index}`).toBeInstanceOf(
        ProviderRequestError,
      );
      expectRequestError(result, scenario.predicate);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("streams reasoning, reasoning_details metadata, citations, and usage events", async () => {
    const events: MockSseEvent[] = [
      {
        data: {
          choices: [
            {
              delta: {
                reasoning: "Part A",
                reasoning_details: [
                  { type: "reasoning.text", index: 0, text: "Part A" },
                  { type: "reasoning.summary", index: 1, summary: "Summ" },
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
              delta: {
                reasoning: "Part B",
                reasoning_details: [
                  { type: "reasoning.text", index: 0, text: "Part B" },
                  { type: "reasoning.summary", index: 1, summary: "ary" },
                  {
                    type: "reasoning.encrypted",
                    index: 2,
                    data: "opaque",
                    format: "openrouter-v1",
                  },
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
              delta: {
                content: "answer",
                annotations: [
                  {
                    type: "url_citation",
                    url_citation: {
                      url: "https://example.com",
                      title: "Example",
                      start_index: 0,
                      end_index: 6,
                    },
                  },
                ],
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 5,
            completion_tokens: 4,
            total_tokens: 9,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        },
      },
    ];
    const server = await startServer({
      responses: [{ sse: { events, done: true } }],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const result = await collect(
      provider,
      baseRequest({ model: "openrouter/model" }),
    );
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "Part A" },
      { type: "reasoning_delta", text: "Part B" },
      {
        type: "reasoning_end",
        summary: "Summary",
        providerMetadata: [
          {
            adapter: "openai-compatible",
            model: "openrouter/model",
            connection: "openai-compatible",
            data: {
              dialect: "openrouter",
              reasoning_details: [
                { type: "reasoning.text", index: 0, text: "Part APart B" },
                { type: "reasoning.summary", index: 1, summary: "Summary" },
                {
                  type: "reasoning.encrypted",
                  index: 2,
                  data: "opaque",
                  format: "openrouter-v1",
                },
              ],
            },
          },
        ],
      },
      { type: "text_delta", text: "answer" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com",
            title: "Example",
            startIndex: 0,
            endIndex: 6,
          },
        ],
      },
      {
        type: "usage",
        usage: {
          inputTokens: 5,
          outputTokens: 4,
          totalTokens: 9,
          cacheReadInputTokens: 2,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "stop" },
    ]);
  });

  it("round-trips reasoning_details unchanged only for matching metadata", async () => {
    const server = await okServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const details: JsonValue[] = [
      { type: "reasoning.text", index: 0, text: "opaque thought" },
      { type: "reasoning.encrypted", index: 1, data: "signature-data" },
    ];
    const messages: Message[] = [
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "hidden-thought",
            providerMetadata: [
              {
                adapter: "openai-compatible",
                model: "openrouter/model",
                connection: "openai-compatible",
                data: { dialect: "openrouter", reasoning_details: details },
              },
            ],
          },
          { type: "text", text: "answer" },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "foreign-thought",
            providerMetadata: [
              {
                adapter: "openai-compatible",
                model: "other-model",
                connection: "openai-compatible",
                data: {
                  dialect: "openrouter",
                  reasoning_details: [{ type: "reasoning.text", text: "x" }],
                },
              },
            ],
          },
          { type: "text", text: "other" },
        ],
      },
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "unbound-thought" },
          { type: "text", text: "unbound" },
        ],
      },
    ];
    const result = await collect(
      provider,
      baseRequest({ model: "openrouter/model", messages }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    const wireMessages = body.messages as Array<Record<string, unknown>>;
    expect(wireMessages[0]).toEqual({
      role: "assistant",
      content: "answer",
      reasoning_details: details,
    });
    expect(wireMessages[1]).toEqual({ role: "assistant", content: "other" });
    expect(wireMessages[2]).toEqual({ role: "assistant", content: "unbound" });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("hidden-thought");
    expect(serialized).not.toContain("foreign-thought");
    expect(serialized).not.toContain("unbound-thought");
  });

  it("deduplicates cumulative reasoning_details while preserving metadata", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    {
                      delta: {
                        reasoning: "Part A",
                        reasoning_details: [
                          {
                            type: "reasoning.text",
                            index: 0,
                            text: "Part A",
                          },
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
                      delta: {
                        reasoning: "Part B",
                        reasoning_details: [
                          {
                            type: "reasoning.text",
                            index: 0,
                            text: "Part APart B",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                data: {
                  choices: [
                    { delta: { content: "answer" }, finish_reason: "stop" },
                  ],
                },
              },
            ],
            done: true,
          },
        },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const result = await collect(
      provider,
      baseRequest({ model: "openrouter/model" }),
    );
    expect(result.error).toBeUndefined();
    expect(
      result.events.filter((event) => event.type === "reasoning_delta"),
    ).toEqual([
      { type: "reasoning_delta", text: "Part A" },
      { type: "reasoning_delta", text: "Part B" },
    ]);
    expect(
      result.events.find((event) => event.type === "reasoning_end"),
    ).toMatchObject({
      providerMetadata: [
        {
          data: {
            reasoning_details: [
              { type: "reasoning.text", index: 0, text: "Part APart B" },
            ],
          },
        },
      ],
    });
  });

  it("combines reasoning_details from multiple matching reasoning parts", async () => {
    const server = await okServer();
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const first: JsonValue[] = [
      { type: "reasoning.text", index: 0, text: "first" },
    ];
    const second: JsonValue[] = [
      { type: "reasoning.encrypted", index: 1, data: "second" },
    ];
    const messages: Message[] = [
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "one",
            providerMetadata: [
              {
                adapter: "openai-compatible",
                model: "openrouter/model",
                connection: "openai-compatible",
                data: { dialect: "openrouter", reasoning_details: first },
              },
            ],
          },
          {
            type: "reasoning",
            text: "two",
            providerMetadata: [
              {
                adapter: "openai-compatible",
                model: "openrouter/model",
                connection: "openai-compatible",
                data: { dialect: "openrouter", reasoning_details: second },
              },
            ],
          },
          { type: "text", text: "answer" },
        ],
      },
    ];
    const result = await collect(
      provider,
      baseRequest({ model: "openrouter/model", messages }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    const wireMessages = body.messages as Array<Record<string, unknown>>;
    expect(wireMessages[0]).toMatchObject({
      role: "assistant",
      content: "answer",
      reasoning_details: [...first, ...second],
    });
  });

  it("redacts secrets and response bodies and rejects oversized reasoning metadata", async () => {
    const secret = "sk-openrouter-loopback-secret";
    const server = await startServer({
      responses: [
        {
          status: 500,
          json: { error: { message: "OPENROUTER_SECRET_BODY_MARKER" } },
        },
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    {
                      delta: {
                        reasoning_details: [
                          {
                            type: "reasoning.text",
                            index: 0,
                            text: "x".repeat(
                              MAX_PROVIDER_METADATA_ENTRY_BYTES + 1_000,
                            ),
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
            done: true,
          },
        },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: secret,
      dialect: "openrouter",
    });
    const failed = await collect(
      provider,
      baseRequest({ model: "openrouter/model" }),
    );
    expect(failed.error).toBeInstanceOf(ProviderError);
    const error = failed.error as ProviderError;
    const serialized = JSON.stringify({
      message: error.message,
      detail: error.detail,
      cause: error.cause instanceof Error ? error.cause.message : error.cause,
    });
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("OPENROUTER_SECRET_BODY_MARKER");

    const oversized = await collect(
      provider,
      baseRequest({ model: "openrouter/model" }),
    );
    expect(oversized.error).toBeInstanceOf(ProviderError);
    expect(oversized.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect(
      oversized.events.some((event) => event.type === "reasoning_end"),
    ).toBe(false);
  });

  it("supports offline estimated token counting through the dialect profile", async () => {
    const factory = new ProviderFactory({
      config: normalizeProviderConfig(
        {
          providers: {
            primary: {
              adapter: "openai-compatible",
              baseURL: "https://openrouter.ai/api/v1",
              apiKeyEnv: "OPENROUTER_KEY",
              dialect: "openrouter",
            },
          },
          models: {
            main: { connection: "primary", model: "openrouter/model" },
          },
        },
        { env: {} },
      ).config,
      env: { OPENROUTER_KEY: "secret" },
    });
    const result = await factory.countTokens("main", {
      model: "openrouter/model",
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
      tools: [],
    });
    expect(result.source).toBe("estimated");
    expect(result.inputTokens).toBeGreaterThan(0);
  });

  it("maps reasoning effort/budget and omits stream_options for streamUsage false while normalizing reporting usage", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    { delta: { content: "ok" }, finish_reason: "stop" },
                  ],
                  usage: {
                    prompt_tokens: 2,
                    completion_tokens: 1,
                    total_tokens: 3,
                  },
                },
              },
            ],
            done: true,
          },
        },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "secret",
      dialect: "openrouter",
    });
    const result = await collect(
      provider,
      baseRequest({
        model: "openrouter/model",
        generation: { reasoning: { effort: "medium", budgetTokens: 128 } },
        providerOptions: {
          "openai-compatible": { streamUsage: false },
        },
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.reasoning).toEqual({ effort: "medium", max_tokens: 128 });
    expect(body).not.toHaveProperty("stream_options");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(result.events).toContainEqual({
      type: "usage",
      usage: {
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
        source: "provider",
      },
    });
  });
});
