import { inspect } from "node:util";
import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
  type ToolChoice,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnthropicProvider,
  MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES,
} from "./anthropic.js";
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

function toolStart(
  index: number,
  id: unknown,
  name: unknown,
  input: unknown = {},
): MockSseEvent {
  const contentBlock: Record<string, unknown> = { type: "tool_use" };
  contentBlock.id = id;
  contentBlock.name = name;
  contentBlock.input = input;
  return blockStart(index, contentBlock);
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

function inputJsonDelta(index: number, partialJson: unknown): MockSseEvent {
  return {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: partialJson },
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
  return { event: "message_stop", data: { type: "message_stop" } };
}

function okEvents(): MockSseEvent[] {
  return [
    messageStart({ input_tokens: 1, output_tokens: 0 }),
    blockStart(),
    textDelta(0, "ok"),
    blockStop(),
    messageDelta("end_turn", { output_tokens: 1 }),
    messageStop(),
  ];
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
  {
    name: "echo",
    description: "Echo text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    readOnly: true,
  },
];

const expectedTools = [
  {
    name: "read_file",
    description: "Read a file.",
    input_schema: tools[0]?.parameters,
  },
  {
    name: "echo",
    description: "Echo text.",
    input_schema: tools[1]?.parameters,
  },
];

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "claude-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 256,
    ...overrides,
  };
}

function createProvider(server: MockProviderServer): AnthropicProvider {
  return new AnthropicProvider({
    baseURL: server.url,
    apiKey: "test-api-key",
  });
}

async function collect(
  provider: AnthropicProvider,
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

async function collectResilient(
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

describe("Anthropic tool request mapping", () => {
  it("maps tools, tool choice variants, and parallel control onto the wire body", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);

    const scenarios: Array<{
      name: string;
      request: ProviderRequest;
      expectedToolChoice?: unknown;
    }> = [
      {
        name: "omitted choice, parallel omitted",
        request: baseRequest({ tools }),
      },
      {
        name: "omitted choice, parallel enabled",
        request: baseRequest({ tools, parallelToolCalls: true }),
      },
      {
        name: "omitted choice, parallel disabled synthesizes auto",
        request: baseRequest({ tools, parallelToolCalls: false }),
        expectedToolChoice: { type: "auto", disable_parallel_tool_use: true },
      },
      {
        name: "explicit auto",
        request: baseRequest({ tools, toolChoice: "auto" }),
        expectedToolChoice: { type: "auto" },
      },
      {
        name: "explicit auto, parallel disabled",
        request: baseRequest({
          tools,
          toolChoice: "auto",
          parallelToolCalls: false,
        }),
        expectedToolChoice: { type: "auto", disable_parallel_tool_use: true },
      },
      {
        name: "explicit required maps to any",
        request: baseRequest({
          tools,
          toolChoice: "required",
          parallelToolCalls: false,
        }),
        expectedToolChoice: { type: "any", disable_parallel_tool_use: true },
      },
      {
        name: "named tool choice",
        request: baseRequest({
          tools,
          toolChoice: { name: "read_file" },
          parallelToolCalls: false,
        }),
        expectedToolChoice: {
          type: "tool",
          name: "read_file",
          disable_parallel_tool_use: true,
        },
      },
      {
        name: "explicit none omits parallel flag",
        request: baseRequest({
          tools,
          toolChoice: "none",
          parallelToolCalls: false,
        }),
        expectedToolChoice: { type: "none" },
      },
      {
        name: "parallel disabled without tools omits choice",
        request: baseRequest({ parallelToolCalls: false }),
        expectedToolChoice: undefined,
      },
      {
        name: "toolChoice none without tools remains valid",
        request: baseRequest({
          toolChoice: "none",
          parallelToolCalls: false,
        }),
        expectedToolChoice: { type: "none" },
      },
    ];

    for (const scenario of scenarios) {
      const before = server.requests.length;
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.name).toBeUndefined();
      const captured = server.requests[before];
      expect(captured, scenario.name).toBeDefined();
      const body = captured?.json<Record<string, unknown>>() ?? {};
      expect(body.tools, scenario.name).toEqual(
        scenario.request.tools.length > 0 ? expectedTools : undefined,
      );
      if (scenario.expectedToolChoice === undefined) {
        expect(body, scenario.name).not.toHaveProperty("tool_choice");
      } else {
        expect(body.tool_choice, scenario.name).toEqual(
          scenario.expectedToolChoice,
        );
      }
    }
  });

  it("ignores additive tool fields and preserves existing request fields", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const rawTools = [
      {
        ...tools[0],
        strict: true,
        unknownField: "ignored",
      },
    ];
    const result = await collect(
      provider,
      baseRequest({
        system: "System prompt",
        tools: rawTools as ToolDefinition[],
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body).toEqual({
      model: "claude-test",
      max_tokens: 256,
      stream: true,
      system: "System prompt",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          name: "read_file",
          description: "Read a file.",
          input_schema: tools[0]?.parameters,
        },
      ],
    });
  });

  it("accepts an empty tool description", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const tool = { ...(tools[0] as ToolDefinition), description: "" };

    const result = await collect(provider, baseRequest({ tools: [tool] }));

    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.tools).toEqual([
      {
        name: "read_file",
        description: "",
        input_schema: tools[0]?.parameters,
      },
    ]);
  });

  it("maps assistant tool calls in part order and merges consecutive tool results", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const messages = [
      { role: "user" as const, parts: [{ type: "text" as const, text: "go" }] },
      {
        role: "assistant" as const,
        parts: [
          { type: "text" as const, text: "calling" },
          {
            type: "tool_call" as const,
            id: "call_1",
            name: "read_file",
            arguments: '{"path":"a.txt"}',
          },
          {
            type: "tool_call" as const,
            id: "call_2",
            name: "echo",
            arguments: '{"text":"hi"}',
          },
        ],
      },
      {
        role: "tool" as const,
        parts: [
          {
            type: "tool_result" as const,
            toolCallId: "call_1",
            content: "first",
            isError: false,
          },
          {
            type: "tool_result" as const,
            toolCallId: "call_1",
            content: "second",
            isError: true,
          },
        ],
      },
      {
        role: "tool" as const,
        parts: [
          {
            type: "tool_result" as const,
            toolCallId: "call_2",
            content: "third",
            isError: false,
          },
          {
            type: "tool_result" as const,
            toolCallId: "call_2",
            content: "fourth",
            isError: false,
          },
          {
            type: "tool_result" as const,
            toolCallId: "call_1",
            content: "fifth",
            isError: true,
          },
        ],
      },
    ];

    const result = await collect(provider, baseRequest({ messages }));
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling" },
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: { path: "a.txt" },
          },
          {
            type: "tool_use",
            id: "call_2",
            name: "echo",
            input: { text: "hi" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "first",
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "second",
            is_error: true,
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            content: "third",
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            content: "fourth",
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "fifth",
            is_error: true,
          },
        ],
      },
    ]);
  });

  it("keeps text-only history compact and does not merge non-consecutive tool results", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const result = await collect(
      provider,
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "hi " },
              { type: "text", text: "there" },
            ],
          },
          { role: "assistant", parts: [{ type: "text", text: "hello" }] },
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "one",
                isError: false,
              },
            ],
          },
          { role: "user", parts: [{ type: "text", text: "next" }] },
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_2",
                content: "two",
                isError: true,
              },
            ],
          },
        ],
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      { role: "user", content: "hi there" },
      { role: "assistant", content: "hello" },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "one",
            is_error: false,
          },
        ],
      },
      { role: "user", content: "next" },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_2",
            content: "two",
            is_error: true,
          },
        ],
      },
    ]);
  });
});

describe("Anthropic tool streaming", () => {
  it("streams text and multiple tool calls through ProviderFactory with stable block indices", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 10, output_tokens: 1 }),
              blockStart(0),
              textDelta(0, "Let me "),
              textDelta(0, "check."),
              blockStop(0),
              toolStart(1, "toolu_1", "read_file"),
              inputJsonDelta(1, '{"pa'),
              inputJsonDelta(1, 'th":"a.txt"}'),
              blockStop(1),
              toolStart(2, "toolu_2", "echo"),
              blockStop(2),
              blockStart(3),
              textDelta(3, "done"),
              blockStop(3),
              messageDelta("tool_use", { output_tokens: 8 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: { adapter: "anthropic", baseURL: server.url },
      },
      models: { main: { connection: "primary", model: "claude-test" } },
    });
    const factory = new ProviderFactory({
      config,
      env: { ANTHROPIC_API_KEY: "factory-secret" },
    });
    const provider = await factory.createProvider("main");

    const result = await collectResilient(
      provider.stream(
        baseRequest({
          tools,
          toolChoice: "required",
          parallelToolCalls: false,
        }),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Let me " },
      { type: "text_delta", text: "check." },
      {
        type: "tool_call_delta",
        index: 1,
        id: "toolu_1",
        name: "read_file",
      },
      { type: "tool_call_delta", index: 1, argumentsDelta: '{"pa' },
      { type: "tool_call_delta", index: 1, argumentsDelta: 'th":"a.txt"}' },
      {
        type: "tool_call_end",
        index: 1,
        id: "toolu_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_delta",
        index: 2,
        id: "toolu_2",
        name: "echo",
      },
      {
        type: "tool_call_end",
        index: 2,
        id: "toolu_2",
        name: "echo",
        arguments: "{}",
      },
      { type: "text_delta", text: "done" },
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          outputTokens: 8,
          totalTokens: 18,
          source: "provider",
        },
      },
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "tool_use",
      },
    ]);

    const request = server.requests[0];
    expect(request?.path).toBe("/v1/messages");
    expect(request?.json()).toMatchObject({
      model: "claude-test",
      max_tokens: 256,
      tools: expectedTools,
      tool_choice: { type: "any", disable_parallel_tool_use: true },
    });
  });

  it("parses fragmented CRLF SSE with initial empty input and partial JSON chunks", async () => {
    const server = await startServer({
      responses: [
        {
          fragmentSize: 5,
          sse: {
            lineEnding: "\r\n",
            events: [
              messageStart({ input_tokens: 3, output_tokens: 0 }),
              toolStart(0, "toolu_crlf", "read_file"),
              inputJsonDelta(0, '{"path":'),
              inputJsonDelta(0, '"a.txt"}'),
              blockStop(0),
              messageDelta("tool_use", { output_tokens: 4 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server),
      baseRequest({ tools }),
    );

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      {
        type: "tool_call_delta",
        index: 0,
        id: "toolu_crlf",
        name: "read_file",
      },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"path":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"a.txt"}' },
      {
        type: "tool_call_end",
        index: 0,
        id: "toolu_crlf",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          totalTokens: 7,
          source: "provider",
        },
      },
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "tool_use",
      },
    ]);
  });

  it("accepts non-empty initial input deterministically and rejects conflicting later deltas", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              toolStart(0, "toolu_init", "read_file", { path: "a.txt" }),
              blockStop(0),
              messageDelta("tool_use", { output_tokens: 2 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const valid = await collect(createProvider(server), baseRequest({ tools }));
    expect(valid.error).toBeUndefined();
    expect(valid.events).toEqual([
      {
        type: "tool_call_delta",
        index: 0,
        id: "toolu_init",
        name: "read_file",
        argumentsDelta: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "toolu_init",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "usage",
        usage: {
          inputTokens: 2,
          outputTokens: 2,
          totalTokens: 4,
          source: "provider",
        },
      },
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "tool_use",
      },
    ]);

    const conflictServer = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 2, output_tokens: 0 }),
              toolStart(0, "toolu_init", "read_file", { path: "a.txt" }),
              inputJsonDelta(0, '{"path":"b.txt"}'),
              blockStop(0),
              messageDelta("tool_use", { output_tokens: 2 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const conflict = await collect(
      createProvider(conflictServer),
      baseRequest({ tools }),
    );
    expect(conflict.error).toBeInstanceOf(ProviderError);
    expect(conflict.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect(
      conflict.events.some((event) => event.type === "tool_call_end"),
    ).toBe(false);
  });
});

describe("Anthropic tool preflight", () => {
  it("rejects invalid tool history, tool choice combinations, and tool shapes before I/O", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);

    const toolResult = {
      type: "tool_result",
      toolCallId: "call_1",
      content: "result",
      isError: false,
    } as const;
    const toolCall = {
      type: "tool_call",
      id: "call_1",
      name: "read_file",
      arguments: "{}",
    } as const;

    const cases: Array<{
      name: string;
      request: ProviderRequest;
      expectedPath: string;
      expectedCode: string;
    }> = [
      {
        name: "invalid tool call JSON",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [{ ...toolCall, arguments: "{not-json" }],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0.arguments",
        expectedCode: "invalid_request",
      },
      {
        name: "tool call arguments JSON array",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [{ ...toolCall, arguments: "[]" }],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0.arguments",
        expectedCode: "invalid_request",
      },
      {
        name: "tool call arguments JSON null",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [{ ...toolCall, arguments: "null" }],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0.arguments",
        expectedCode: "invalid_request",
      },
      {
        name: "tool call arguments non-string",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [
                { ...toolCall, arguments: 42 } as unknown as {
                  type: "tool_call";
                  id: string;
                  name: string;
                  arguments: string;
                },
              ],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0.arguments",
        expectedCode: "invalid_request",
      },
      {
        name: "tool result outside tool role",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                toolResult as unknown as ProviderRequest["messages"][number]["parts"][number],
              ],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0",
        expectedCode: "invalid_request",
      },
      {
        name: "tool call outside assistant role",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                toolCall as unknown as ProviderRequest["messages"][number]["parts"][number],
              ],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0",
        expectedCode: "invalid_request",
      },
      {
        name: "text part in tool role",
        request: baseRequest({
          messages: [{ role: "tool", parts: [{ type: "text", text: "nope" }] }],
        }),
        expectedPath: "messages.0.parts.0",
        expectedCode: "invalid_request",
      },
      {
        name: "tool call in tool role",
        request: baseRequest({
          messages: [
            {
              role: "tool",
              parts: [
                toolCall as unknown as ProviderRequest["messages"][number]["parts"][number],
              ],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0",
        expectedCode: "invalid_request",
      },
      {
        name: "empty tool message",
        request: baseRequest({
          messages: [{ role: "tool", parts: [] }],
        }),
        expectedPath: "messages.0.parts",
        expectedCode: "invalid_request",
      },
      {
        name: "unsupported audio tool result attachment",
        request: baseRequest({
          messages: [
            {
              role: "tool",
              parts: [
                {
                  ...toolResult,
                  attachments: [
                    {
                      type: "audio" as const,
                      source: {
                        type: "inline" as const,
                        base64: "AAAA",
                        mediaType: "audio/wav",
                        bytes: 3,
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0.attachments.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "reasoning content outside assistant role",
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [{ type: "reasoning", text: "thinking" }],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0",
        expectedCode: "invalid_request",
      },
      {
        name: "audio content",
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
                    mediaType: "audio/wav",
                    bytes: 3,
                  },
                },
              ],
            },
          ],
        }),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "auto choice without tools",
        request: baseRequest({ toolChoice: "auto" }),
        expectedPath: "toolChoice",
        expectedCode: "invalid_request",
      },
      {
        name: "required choice without tools",
        request: baseRequest({ toolChoice: "required" }),
        expectedPath: "toolChoice",
        expectedCode: "invalid_request",
      },
      {
        name: "named choice without tools",
        request: baseRequest({ toolChoice: { name: "read_file" } }),
        expectedPath: "toolChoice",
        expectedCode: "invalid_request",
      },
      {
        name: "named choice references unknown tool",
        request: baseRequest({
          tools,
          toolChoice: { name: "missing_tool" },
        }),
        expectedPath: "toolChoice.name",
        expectedCode: "invalid_request",
      },
      {
        name: "named choice has whitespace-only name",
        request: baseRequest({
          tools,
          toolChoice: { name: "   " },
        }),
        expectedPath: "toolChoice.name",
        expectedCode: "invalid_request",
      },
      {
        name: "tool definition not an object",
        request: baseRequest({
          tools: [null as unknown as ToolDefinition],
        }),
        expectedPath: "tools.0",
        expectedCode: "invalid_request",
      },
      {
        name: "tool missing name",
        request: baseRequest({
          tools: [
            {
              description: "Read",
              parameters: { type: "object" },
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        expectedPath: "tools.0.name",
        expectedCode: "invalid_request",
      },
      {
        name: "tool empty name",
        request: baseRequest({
          tools: [{ ...(tools[0] as ToolDefinition), name: "" }],
        }),
        expectedPath: "tools.0.name",
        expectedCode: "invalid_request",
      },
      {
        name: "tool name too long",
        request: baseRequest({
          tools: [{ ...(tools[0] as ToolDefinition), name: "t".repeat(129) }],
        }),
        expectedPath: "tools.0.name",
        expectedCode: "invalid_request",
      },
      {
        name: "tool name invalid characters",
        request: baseRequest({
          tools: [{ ...(tools[0] as ToolDefinition), name: "bad name" }],
        }),
        expectedPath: "tools.0.name",
        expectedCode: "invalid_request",
      },
      {
        name: "duplicate tool names",
        request: baseRequest({
          tools: [tools[0] as ToolDefinition, tools[0] as ToolDefinition],
        }),
        expectedPath: "tools.1.name",
        expectedCode: "invalid_request",
      },
      {
        name: "tool missing description",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              parameters: { type: "object" },
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        expectedPath: "tools.0.description",
        expectedCode: "invalid_request",
      },
      {
        name: "tool non-string description",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              description: 5,
              parameters: { type: "object" },
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        expectedPath: "tools.0.description",
        expectedCode: "invalid_request",
      },
      {
        name: "tool missing parameters",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              description: "Read",
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        expectedPath: "tools.0.parameters",
        expectedCode: "invalid_request",
      },
      {
        name: "tool parameters not an object",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              description: "Read",
              parameters: [],
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        expectedPath: "tools.0.parameters",
        expectedCode: "invalid_request",
      },
      {
        name: "tool parameters wrong type",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              description: "Read",
              parameters: { type: "string" },
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        expectedPath: "tools.0.parameters.type",
        expectedCode: "invalid_request",
      },
    ];

    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      expect(result.events, scenario.name).toEqual([]);
      const issues = (result.error as ProviderRequestError).issues ?? [];
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.expectedPath &&
            issue.code === scenario.expectedCode,
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(server.requests).toHaveLength(0);
  });
});

describe("Anthropic tool stream protocol hardening", () => {
  it("fails closed as non-retryable protocol errors on malformed tool stream state", async () => {
    const marker = "SECRET_TOOL_STREAM_MARKER";
    const cases: Array<{ name: string; events: MockSseEvent[] }> = [
      {
        name: "tool_use missing id",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, undefined, "read_file"),
        ],
      },
      {
        name: "tool_use empty id",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "", "read_file"),
        ],
      },
      {
        name: "tool_use non-string id",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, 42, "read_file"),
        ],
      },
      {
        name: "tool_use missing name",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", undefined),
        ],
      },
      {
        name: "tool_use empty name",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "   "),
        ],
      },
      {
        name: "tool_use non-string name",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", 7),
        ],
      },
      {
        name: "tool_use missing input",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          blockStart(0, { type: "tool_use", id: "toolu_1", name: "f" }),
        ],
      },
      {
        name: "tool_use array input",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f", []),
        ],
      },
      {
        name: "tool_use null input",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f", null),
        ],
      },
      {
        name: "tool_use string input",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f", "{}"),
        ],
      },
      {
        name: "text delta on tool_use block",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          textDelta(0, "x"),
        ],
      },
      {
        name: "missing delta type on tool_use block",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          {
            event: "content_block_delta",
            data: { type: "content_block_delta", index: 0, delta: {} },
          },
        ],
      },
      {
        name: "missing partial_json",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          inputJsonDelta(0, undefined),
        ],
      },
      {
        name: "non-string partial_json",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          inputJsonDelta(0, 42),
        ],
      },
      {
        name: "malformed delta before tool_use start",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          inputJsonDelta(0, "{}"),
        ],
      },
      {
        name: "invalid assembled JSON at tool block stop",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          inputJsonDelta(0, `{"secret":"${marker}"`),
          blockStop(0),
        ],
      },
      {
        name: "assembled JSON array at tool block stop",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          inputJsonDelta(0, "[]"),
          blockStop(0),
        ],
      },
      {
        name: "assembled JSON primitive at tool block stop",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          inputJsonDelta(0, '"text"'),
          blockStop(0),
        ],
      },
      {
        name: "tool block stopped twice",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          blockStop(0),
          blockStop(0),
        ],
      },
      {
        name: "duplicate tool block start index",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          toolStart(0, "toolu_2", "f"),
        ],
      },
      {
        name: "message_delta with open tool block",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          messageDelta("tool_use", { output_tokens: 1 }),
        ],
      },
      {
        name: "message_stop with open tool block",
        events: [
          messageStart({ input_tokens: 1, output_tokens: 0 }),
          toolStart(0, "toolu_1", "f"),
          messageStop(),
        ],
      },
    ];

    for (const scenario of cases) {
      const server = await startServer({
        responses: [{ sse: { events: scenario.events } }],
      });
      const result = await collect(createProvider(server), baseRequest());
      expect(result.error, scenario.name).toBeInstanceOf(ProviderError);
      expect(result.error, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "anthropic",
        model: "claude-test",
        attempt: 1,
      });
      const error = result.error as ProviderError;
      expect(error.message, scenario.name).not.toContain(marker);
      expect(inspect(error), scenario.name).not.toContain(marker);
      expect(
        result.events.some((event) => event.type === "done"),
        scenario.name,
      ).toBe(false);
    }
  });

  it("bounds accumulated tool arguments by UTF-8 bytes", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              toolStart(0, "toolu_big", "read_file"),
              ...Array.from({ length: 6 }, () =>
                inputJsonDelta(0, "😀".repeat(200_000)),
              ),
            ],
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server),
      baseRequest({ tools }),
    );
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((result.error as ProviderError).message).toContain(
      String(MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES),
    );
  });

  it("keeps protocol failures non-retryable and redacted through ProviderFactory", async () => {
    const marker = "SECRET_FACTORY_MARKER";
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              toolStart(0, `toolu_${marker}`, 42),
            ],
          },
        },
        { sse: { events: okEvents() } },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "anthropic",
          baseURL: server.url,
          retry: { maxAttempts: 2, baseDelayMs: 0 },
          limits: { rateLimit: null },
        },
      },
      models: { main: { connection: "primary", model: "claude-test" } },
    });
    const factory = new ProviderFactory({
      config,
      env: { ANTHROPIC_API_KEY: "retry-secret" },
    });
    const provider = await factory.createProvider("main");
    const result = await collectResilient(
      provider.stream(baseRequest({ tools })),
    );

    expect(server.requests).toHaveLength(1);
    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
      attempt: 1,
    });
    const error = result.error as ProviderError;
    expect(error.message).not.toContain(marker);
    expect(inspect(error)).not.toContain(marker);
  });

  it("exposes the tool-choice name type through request history mapping", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const choice: ToolChoice = { name: "read_file" };
    const result = await collect(
      createProvider(server),
      baseRequest({ tools, toolChoice: choice }),
    );
    expect(result.error).toBeUndefined();
    expect(server.requests[0]?.json()).toMatchObject({
      tool_choice: { type: "tool", name: "read_file" },
    });
  });
});
