import type {
  LLMProvider,
  ProviderEvent,
  ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicProvider } from "./anthropic.js";
import { createResilientProvider } from "./execution/provider.js";
import {
  buildGoogleGeminiRequestBody,
  GoogleGeminiProvider,
} from "./google-gemini.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { OpenAIResponsesProvider } from "./openai-responses.js";
import {
  type MockProviderServer,
  type MockSseEvent,
  startMockProviderServer,
} from "./testing/mock-server.js";

const servers: MockProviderServer[] = [];

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0],
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function baseRequest(
  model: string,
  messages: ProviderRequest["messages"] = [
    { role: "user", parts: [{ type: "text", text: "hello" }] },
  ],
): ProviderRequest {
  return { model, messages, tools: [] };
}

async function collect(
  stream: AsyncIterable<ProviderEvent>,
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function doneMetadata(events: readonly ProviderEvent[]) {
  const done = events.find((event) => event.type === "done");
  return done?.type === "done" ? done.providerMetadata : undefined;
}

describe("connection-scoped provider metadata", () => {
  it("stamps OpenAI Chat dialect metadata with the configured connection and filters history", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: { choices: [{ delta: { reasoning_content: "think" } }] },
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
      apiKey: "test-key",
      dialect: "deepseek",
      connection: "primary",
    });
    const first = await collect(provider.stream(baseRequest("deepseek-chat")));
    const reasoningEnd = first.find((event) => event.type === "reasoning_end");
    expect(
      reasoningEnd?.type === "reasoning_end"
        ? reasoningEnd.providerMetadata
        : undefined,
    ).toEqual([
      {
        adapter: "openai-compatible",
        model: "deepseek-chat",
        connection: "primary",
        data: { dialect: "deepseek" },
      },
    ]);

    const metadata = (connection: string | undefined) => [
      {
        adapter: "openai-compatible",
        model: "deepseek-chat",
        ...(connection !== undefined ? { connection } : {}),
        data: { dialect: "deepseek" },
      },
    ];
    const messages: ProviderRequest["messages"] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "primary-thought",
            providerMetadata: metadata("primary"),
          },
          { type: "text", text: "primary-answer" },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "secondary-thought",
            providerMetadata: metadata("secondary"),
          },
          { type: "text", text: "secondary-answer" },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "legacy-thought",
            providerMetadata: metadata(undefined),
          },
          { type: "text", text: "legacy-answer" },
        ],
      },
    ];
    await collect(
      provider.stream({
        ...baseRequest("deepseek-chat", messages),
        tools: [
          {
            name: "lookup",
            description: "Lookup.",
            parameters: { type: "object", properties: {} },
            readOnly: true,
          },
        ],
      }),
    );
    const body = server.requests[1]?.json<Record<string, unknown>>() ?? {};
    const wire = body.messages as Array<Record<string, unknown>>;
    expect(wire[1]?.reasoning_content).toBe("primary-thought");
    expect(wire[2]).not.toHaveProperty("reasoning_content");
    expect(wire[3]).not.toHaveProperty("reasoning_content");
  });

  it("stamps Anthropic thinking metadata with the configured connection and filters history", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                event: "message_start",
                data: {
                  type: "message_start",
                  message: {
                    id: "msg_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-test",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                  },
                },
              },
              {
                event: "content_block_start",
                data: {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "thinking", thinking: "think" },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "signature_delta", signature: "sig" },
                },
              },
              {
                event: "content_block_stop",
                data: { type: "content_block_stop", index: 0 },
              },
              {
                event: "content_block_start",
                data: {
                  type: "content_block_start",
                  index: 1,
                  content_block: { type: "text", text: "" },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "text_delta", text: "answer" },
                },
              },
              {
                event: "content_block_stop",
                data: { type: "content_block_stop", index: 1 },
              },
              {
                event: "message_delta",
                data: {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { output_tokens: 1 },
                },
              },
              { event: "message_stop", data: { type: "message_stop" } },
            ],
          },
        },
        {
          sse: {
            events: [
              {
                event: "message_start",
                data: {
                  type: "message_start",
                  message: {
                    id: "msg_2",
                    type: "message",
                    role: "assistant",
                    model: "claude-test",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                  },
                },
              },
              {
                event: "content_block_start",
                data: {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "ok" },
                },
              },
              {
                event: "content_block_stop",
                data: { type: "content_block_stop", index: 0 },
              },
              {
                event: "message_delta",
                data: {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { output_tokens: 1 },
                },
              },
              { event: "message_stop", data: { type: "message_stop" } },
            ],
          },
        },
      ],
    });
    const provider = new AnthropicProvider({
      baseURL: server.url,
      apiKey: "test-key",
      connection: "primary",
    });
    const request = {
      ...baseRequest("claude-test"),
      maxOutputTokens: 256,
    };
    const first = await collect(provider.stream(request));
    const reasoningEnd = first.find((event) => event.type === "reasoning_end");
    expect(
      reasoningEnd?.type === "reasoning_end"
        ? reasoningEnd.providerMetadata
        : undefined,
    ).toEqual([
      {
        adapter: "anthropic",
        model: "claude-test",
        connection: "primary",
        data: {
          kind: "thinking",
          signature: "sig",
          dialect: "anthropic-thinking",
        },
      },
    ]);

    const metadata = (connection: string | undefined) => [
      {
        adapter: "anthropic",
        model: "claude-test",
        ...(connection !== undefined ? { connection } : {}),
        data: {
          kind: "thinking",
          signature: `sig-${connection ?? "legacy"}`,
          dialect: "anthropic-thinking",
        },
      },
    ];
    const messages: ProviderRequest["messages"] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      ...[
        ["primary", "p"],
        ["secondary", "s"],
        [undefined, "l"],
      ].map(([connection, label]) => ({
        role: "assistant" as const,
        parts: [
          {
            type: "reasoning" as const,
            text: `${label}-thought`,
            providerMetadata: metadata(connection as string | undefined),
          },
          { type: "text" as const, text: `${label}-answer` },
        ],
      })),
    ];
    await collect(
      provider.stream({
        ...baseRequest("claude-test", messages),
        maxOutputTokens: 256,
      }),
    );
    const body = server.requests[1]?.json<Record<string, unknown>>() ?? {};
    const wire = body.messages as Array<{ content: unknown }>;
    const thinkingBlocks = wire.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter(
            (block): block is Record<string, unknown> =>
              typeof block === "object" &&
              block !== null &&
              (block as Record<string, unknown>).type === "thinking",
          )
        : [],
    );
    expect(thinkingBlocks).toEqual([
      { type: "thinking", thinking: "p-thought", signature: "sig-primary" },
    ]);
  });

  it("stamps Responses reasoning metadata with the configured connection and filters history", async () => {
    const sse = (
      type: string,
      fields: Record<string, unknown> = {},
    ): MockSseEvent => ({
      event: type,
      data: { type, ...fields },
    });
    const reasoningItem = {
      id: "rs_1",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "plan" }],
      encrypted_content: "enc_1",
    };
    const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              sse("response.output_item.added", {
                output_index: 0,
                item: { id: "rs_1", type: "reasoning", summary: [] },
              }),
              sse("response.reasoning_summary_part.added", {
                item_id: "rs_1",
                output_index: 0,
                summary_index: 0,
                part: { type: "summary_text", text: "" },
              }),
              sse("response.reasoning_summary_text.delta", {
                item_id: "rs_1",
                output_index: 0,
                summary_index: 0,
                delta: "plan",
              }),
              sse("response.reasoning_summary_text.done", {
                item_id: "rs_1",
                output_index: 0,
                summary_index: 0,
                text: "plan",
              }),
              sse("response.reasoning_summary_part.done", {
                item_id: "rs_1",
                output_index: 0,
                summary_index: 0,
                part: { type: "summary_text", text: "plan" },
              }),
              sse("response.output_item.done", {
                output_index: 0,
                item: reasoningItem,
              }),
              sse("response.completed", {
                response: {
                  id: "resp_1",
                  status: "completed",
                  output: [reasoningItem],
                  usage,
                },
              }),
            ],
          },
        },
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_2", status: "in_progress", output: [] },
              }),
              sse("response.completed", {
                response: {
                  id: "resp_2",
                  status: "completed",
                  output: [
                    {
                      id: "msg_ok",
                      type: "message",
                      status: "completed",
                      role: "assistant",
                      content: [
                        { type: "output_text", text: "ok", annotations: [] },
                      ],
                    },
                  ],
                  usage,
                },
              }),
            ],
          },
        },
      ],
    });
    const provider = new OpenAIResponsesProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "test-key",
      connection: "primary",
    });
    const first = await collect(provider.stream(baseRequest("gpt-test")));
    const reasoningEnd = first.find((event) => event.type === "reasoning_end");
    expect(
      reasoningEnd?.type === "reasoning_end"
        ? reasoningEnd.providerMetadata
        : undefined,
    ).toEqual([
      {
        adapter: "openai-responses",
        model: "gpt-test",
        connection: "primary",
        data: {
          kind: "reasoning",
          dialect: "openai-responses-reasoning",
          itemId: "rs_1",
          encryptedContent: "enc_1",
        },
      },
    ]);

    const metadata = (connection: string | undefined) => [
      {
        adapter: "openai-responses",
        model: "gpt-test",
        ...(connection !== undefined ? { connection } : {}),
        data: {
          kind: "reasoning",
          dialect: "openai-responses-reasoning",
          itemId: `rs_${connection ?? "legacy"}`,
          encryptedContent: `enc_${connection ?? "legacy"}`,
        },
      },
    ];
    const messages: ProviderRequest["messages"] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      ...[
        ["primary", "p"],
        ["secondary", "s"],
        [undefined, "l"],
      ].map(([connection, label]) => ({
        role: "assistant" as const,
        parts: [
          {
            type: "reasoning" as const,
            text: `${label}-thought`,
            providerMetadata: metadata(connection as string | undefined),
          },
          { type: "text" as const, text: `${label}-answer` },
        ],
      })),
    ];
    await collect(provider.stream(baseRequest("gpt-test", messages)));
    const body = server.requests[1]?.json<Record<string, unknown>>() ?? {};
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.filter((item) => item.type === "reasoning")).toEqual([
      {
        type: "reasoning",
        id: "rs_primary",
        summary: [],
        encrypted_content: "enc_primary",
      },
    ]);
  });

  it("stamps Gemini metadata with the configured connection and filters history", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [
                          {
                            functionCall: {
                              id: "call_1",
                              name: "lookup",
                              args: {},
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                data: {
                  candidates: [{ finishReason: "STOP" }],
                  usageMetadata: {
                    promptTokenCount: 1,
                    candidatesTokenCount: 1,
                    totalTokenCount: 2,
                  },
                },
              },
            ],
          },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-key",
      connection: "primary",
    });
    const first = await collect(provider.stream(baseRequest("gemini-test")));
    expect(doneMetadata(first)).toEqual([
      {
        adapter: "google-gemini",
        model: "gemini-test",
        connection: "primary",
        data: {
          kind: "tool_call_id",
          dialect: "google-gemini-tool-call-id",
          apiVersion: "v1beta",
          callIndex: 0,
          callId: "call_1",
          origin: "provider",
        },
      },
    ]);

    const messageWithCall = (connection: string | undefined) => [
      {
        role: "assistant" as const,
        providerMetadata: [
          {
            adapter: "google-gemini",
            model: "gemini-test",
            ...(connection !== undefined ? { connection } : {}),
            data: {
              kind: "tool_call_id",
              dialect: "google-gemini-tool-call-id",
              apiVersion: "v1beta",
              callIndex: 0,
              callId: "call_1",
              origin: "provider",
            },
          },
        ],
        parts: [
          {
            type: "tool_call" as const,
            id: "call_1",
            name: "lookup",
            arguments: "{}",
          },
        ],
      },
      {
        role: "tool" as const,
        parts: [
          {
            type: "tool_result" as const,
            toolCallId: "call_1",
            content: "ok",
            isError: false,
          },
        ],
      },
    ];
    const build = (connection: string | undefined) =>
      buildGoogleGeminiRequestBody(
        baseRequest("gemini-test", [
          { role: "user", parts: [{ type: "text", text: "hi" }] },
          ...messageWithCall(connection),
        ]),
        {
          adapterName: "google-gemini",
          connection: "primary",
          apiVersion: "v1beta",
        },
      );
    const functionCallOf = (connection: string | undefined) =>
      (
        build(connection).contents[1]?.parts[0] as
          | { functionCall?: unknown }
          | undefined
      )?.functionCall;
    expect(functionCallOf("primary")).toEqual({
      id: "call_1",
      name: "lookup",
      args: {},
    });
    expect(functionCallOf("secondary")).toEqual({
      name: "lookup",
      args: {},
    });
    expect(functionCallOf(undefined)).toEqual({
      name: "lookup",
      args: {},
    });
  });

  it("stamps metadata without a connection at the execution boundary for custom providers", async () => {
    const inner: LLMProvider = {
      name: "custom-adapter",
      async *stream() {
        yield {
          type: "reasoning_end",
          providerMetadata: [
            {
              adapter: "custom-adapter",
              model: "custom-model",
              data: { opaque: 1 },
            },
          ],
        };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const provider = createResilientProvider(inner, {
      connection: "custom-primary",
    });
    const events = await collect(provider.stream(baseRequest("custom-model")));
    const reasoningEnd = events.find((event) => event.type === "reasoning_end");
    expect(
      reasoningEnd?.type === "reasoning_end"
        ? reasoningEnd.providerMetadata
        : undefined,
    ).toEqual([
      {
        adapter: "custom-adapter",
        model: "custom-model",
        connection: "custom-primary",
        data: { opaque: 1 },
      },
    ]);
  });

  it("inherits the inner provider connection when ResilientProvider options omit it", async () => {
    const inner: LLMProvider = {
      name: "custom-adapter",
      connection: "inherited-connection",
      async *stream() {
        yield {
          type: "reasoning_end",
          providerMetadata: [
            {
              adapter: "custom-adapter",
              model: "custom-model",
              data: { opaque: 2 },
            },
          ],
        };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const provider = createResilientProvider(inner);
    expect(provider.connection).toBe("inherited-connection");
    const events = await collect(provider.stream(baseRequest("custom-model")));
    const reasoningEnd = events.find((event) => event.type === "reasoning_end");
    expect(
      reasoningEnd?.type === "reasoning_end"
        ? reasoningEnd.providerMetadata
        : undefined,
    ).toEqual([
      {
        adapter: "custom-adapter",
        model: "custom-model",
        connection: "inherited-connection",
        data: { opaque: 2 },
      },
    ]);
  });
});
