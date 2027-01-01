import {
  MAX_PROVIDER_OUTPUT_TEXT_BYTES,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicProvider } from "./anthropic.js";
import { GoogleGeminiProvider } from "./google-gemini.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import {
  OpenAIResponsesProvider,
  streamOpenAIResponses,
} from "./openai-responses.js";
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

function baseRequest(model: string): ProviderRequest {
  return {
    model,
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
  };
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

function expectProtocolError(
  result: { events: ProviderEvent[]; error?: unknown },
  pattern: RegExp,
): void {
  expect(result.error).toBeInstanceOf(ProviderError);
  expect(result.error).toMatchObject({
    category: "protocol",
    retryable: false,
  });
  expect((result.error as ProviderError).message).toMatch(pattern);
}

const LARGE_CHUNK_BYTES = 1_000_000;
const LARGE_REMAINDER = MAX_PROVIDER_OUTPUT_TEXT_BYTES - LARGE_CHUNK_BYTES * 4;

function largeChunks(extraBytes = 0): string[] {
  return [
    "a".repeat(LARGE_CHUNK_BYTES),
    "a".repeat(LARGE_CHUNK_BYTES),
    "a".repeat(LARGE_CHUNK_BYTES),
    "a".repeat(LARGE_CHUNK_BYTES),
    "b".repeat(LARGE_REMAINDER + extraBytes),
  ];
}

function openAITextEvents(chunks: readonly string[]): MockSseEvent[] {
  return [
    ...chunks.map((text) => ({
      data: { choices: [{ index: 0, delta: { content: text } }] },
    })),
    {
      data: {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    },
  ];
}

function openAIDuplicateToolEvents(): MockSseEvent[] {
  return [
    {
      data: {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_dup",
                  function: { name: "first", arguments: "{}" },
                },
                {
                  index: 1,
                  id: "call_dup",
                  function: { name: "second", arguments: "{}" },
                },
              ],
            },
          },
        ],
      },
    },
  ];
}

function anthropicMessageStart(): MockSseEvent {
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
      },
    },
  };
}

function anthropicTextEvents(chunks: readonly string[]): MockSseEvent[] {
  return [
    anthropicMessageStart(),
    {
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    },
    ...chunks.map((text) => ({
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    })),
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
  ];
}

function anthropicDuplicateToolEvents(): MockSseEvent[] {
  return [
    anthropicMessageStart(),
    {
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "call_dup",
          name: "first",
          input: {},
        },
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
        content_block: {
          type: "tool_use",
          id: "call_dup",
          name: "second",
          input: {},
        },
      },
    },
  ];
}

function geminiTextEvents(chunks: readonly string[]): MockSseEvent[] {
  return [
    ...chunks.map((text) => ({
      data: {
        candidates: [{ content: { role: "model", parts: [{ text }] } }],
      },
    })),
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
  ];
}

function geminiDuplicateToolEvents(): MockSseEvent[] {
  return [
    {
      data: {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "call_dup",
                    name: "first",
                    args: {},
                  },
                },
                {
                  functionCall: {
                    id: "call_dup",
                    name: "second",
                    args: {},
                  },
                },
              ],
            },
          },
        ],
      },
    },
  ];
}

function responsesCreated(): MockSseEvent {
  return {
    event: "response.created",
    data: {
      type: "response.created",
      response: { id: "resp_1", status: "in_progress", output: [] },
    },
  };
}

function responsesMessageStart(): MockSseEvent[] {
  return [
    responsesCreated(),
    {
      event: "response.output_item.added",
      data: {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "msg_1",
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        },
      },
    },
    {
      event: "response.content_part.added",
      data: {
        type: "response.content_part.added",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
    },
  ];
}

function responsesDelta(text: string): MockSseEvent {
  return {
    event: "response.output_text.delta",
    data: {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: text,
    },
  };
}

function responsesDuplicateToolEvents(): MockSseEvent[] {
  return [
    responsesCreated(),
    {
      event: "response.output_item.added",
      data: {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          status: "in_progress",
          call_id: "call_dup",
          name: "first",
          arguments: "",
        },
      },
    },
    {
      event: "response.output_item.added",
      data: {
        type: "response.output_item.added",
        output_index: 1,
        item: {
          id: "fc_2",
          type: "function_call",
          status: "in_progress",
          call_id: "call_dup",
          name: "second",
          arguments: "",
        },
      },
    },
  ];
}

async function responsesBoundaryEvents(
  extraBytes: number,
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const chunks = largeChunks(extraBytes);
  const text = chunks.join("");
  const outputItem = {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    ...responsesMessageStart().map((event) => event.data),
    ...chunks.map((delta) => responsesDelta(delta).data),
    {
      type: "response.output_text.done",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: "response.content_part.done",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text, annotations: [] },
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: outputItem,
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [outputItem],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ];
  const transport = {
    async *streamSse() {
      for (const event of events) {
        yield { data: JSON.stringify(event) };
      }
    },
  } as never;
  const controller = new AbortController();
  const response = {
    status: 200,
    headers: new Headers(),
    url: "https://example.test/v1/responses",
    body: null,
  } as never;
  const context = {
    attempt: 1,
    signal: controller.signal,
    reportResponseStart() {},
    reportActivity() {},
  };
  return collect(
    streamOpenAIResponses({
      transport,
      response,
      context,
      errorMetadata: { provider: "openai-responses", model: "gpt-test" },
    }),
  );
}

describe("adapter stream hardening: duplicate tool-call ids", () => {
  it("rejects duplicate tool-call ids across OpenAI Chat", async () => {
    const server = await startServer({
      responses: [{ sse: { events: openAIDuplicateToolEvents() } }],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "test-key",
    });
    const result = await collect(provider.stream(baseRequest("test-model")));
    expectProtocolError(result, /duplicate tool call id/i);
    expect(result.events).toEqual([]);
  });

  it("rejects duplicate tool-call ids across Anthropic", async () => {
    const server = await startServer({
      responses: [{ sse: { events: anthropicDuplicateToolEvents() } }],
    });
    const provider = new AnthropicProvider({
      baseURL: server.url,
      apiKey: "test-key",
    });
    const result = await collect(
      provider.stream({ ...baseRequest("claude-test"), maxOutputTokens: 256 }),
    );
    expectProtocolError(result, /duplicate tool_use id/i);
  });

  it("rejects duplicate tool-call ids across OpenAI Responses", async () => {
    const server = await startServer({
      responses: [{ sse: { events: responsesDuplicateToolEvents() } }],
    });
    const provider = new OpenAIResponsesProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "test-key",
    });
    const result = await collect(provider.stream(baseRequest("gpt-test")));
    expectProtocolError(result, /duplicate function_call call_ids/i);
  });

  it("rejects duplicate tool-call ids across Google Gemini", async () => {
    const server = await startServer({
      responses: [{ sse: { events: geminiDuplicateToolEvents() } }],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-key",
    });
    const result = await collect(provider.stream(baseRequest("gemini-test")));
    expectProtocolError(result, /duplicate functionCall id/i);
  });
});

describe("adapter stream hardening: 4 MiB output text cap", () => {
  it("allows exactly 4 MiB and rejects 4 MiB + 1 on OpenAI Chat", async () => {
    const allowedServer = await startServer({
      responses: [{ sse: { events: openAITextEvents(largeChunks()) } }],
    });
    const allowedProvider = new OpenAICompatibleProvider({
      baseURL: `${allowedServer.url}/v1`,
      apiKey: "test-key",
    });
    const allowed = await collect(
      allowedProvider.stream(baseRequest("test-model")),
    );
    expect(allowed.error).toBeUndefined();

    const rejectedServer = await startServer({
      responses: [{ sse: { events: openAITextEvents(largeChunks(1)) } }],
    });
    const rejectedProvider = new OpenAICompatibleProvider({
      baseURL: `${rejectedServer.url}/v1`,
      apiKey: "test-key",
    });
    const rejected = await collect(
      rejectedProvider.stream(baseRequest("test-model")),
    );
    expectProtocolError(rejected, /output text/i);
  });

  it("allows exactly 4 MiB and rejects 4 MiB + 1 on Anthropic", async () => {
    const allowedServer = await startServer({
      responses: [{ sse: { events: anthropicTextEvents(largeChunks()) } }],
    });
    const allowedProvider = new AnthropicProvider({
      baseURL: allowedServer.url,
      apiKey: "test-key",
    });
    const allowed = await collect(
      allowedProvider.stream({
        ...baseRequest("claude-test"),
        maxOutputTokens: 256,
      }),
    );
    expect(allowed.error).toBeUndefined();

    const rejectedServer = await startServer({
      responses: [{ sse: { events: anthropicTextEvents(largeChunks(1)) } }],
    });
    const rejectedProvider = new AnthropicProvider({
      baseURL: rejectedServer.url,
      apiKey: "test-key",
    });
    const rejected = await collect(
      rejectedProvider.stream({
        ...baseRequest("claude-test"),
        maxOutputTokens: 256,
      }),
    );
    expectProtocolError(rejected, /output text/i);
  });

  it("allows exactly 4 MiB and rejects 4 MiB + 1 on Google Gemini", async () => {
    const allowedServer = await startServer({
      responses: [{ sse: { events: geminiTextEvents(largeChunks()) } }],
    });
    const allowedProvider = new GoogleGeminiProvider({
      baseURL: allowedServer.url,
      apiKey: "test-key",
    });
    const allowed = await collect(
      allowedProvider.stream(baseRequest("gemini-test")),
    );
    expect(allowed.error).toBeUndefined();

    const rejectedServer = await startServer({
      responses: [{ sse: { events: geminiTextEvents(largeChunks(1)) } }],
    });
    const rejectedProvider = new GoogleGeminiProvider({
      baseURL: rejectedServer.url,
      apiKey: "test-key",
    });
    const rejected = await collect(
      rejectedProvider.stream(baseRequest("gemini-test")),
    );
    expectProtocolError(rejected, /output text/i);
  });

  it("allows exactly 4 MiB and rejects 4 MiB + 1 on OpenAI Responses", async () => {
    const allowed = await responsesBoundaryEvents(0);
    expect(allowed.error).toBeUndefined();
    expect(allowed.events.some((event) => event.type === "text_delta")).toBe(
      true,
    );
    const rejected = await responsesBoundaryEvents(1);
    expectProtocolError(rejected, /output text/i);
  });

  it("rejects an over-cap Responses delta stream through the provider", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              ...responsesMessageStart(),
              ...largeChunks(1).map(responsesDelta),
            ],
          },
        },
      ],
    });
    const provider = new OpenAIResponsesProvider({
      baseURL: `${server.url}/v1`,
      apiKey: "test-key",
    });
    const result = await collect(provider.stream(baseRequest("gpt-test")));
    expectProtocolError(result, /output text/i);
  });
});
