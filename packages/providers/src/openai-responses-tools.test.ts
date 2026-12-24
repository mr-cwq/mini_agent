import { inspect } from "node:util";
import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
  resolveCapabilities,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES,
  OPENAI_RESPONSES_CAPABILITIES,
  OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE,
  OpenAIResponsesProvider,
  type OpenAIResponsesProviderOptions,
} from "./openai-responses.js";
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

function outputTextPart(text: string) {
  return { type: "output_text", text, annotations: [] };
}

function outputMessageItem(
  text: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [outputTextPart(text)],
    ...overrides,
  };
}

function functionCallItem(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "fc_1",
    type: "function_call",
    status: "completed",
    call_id: "call_1",
    name: "read_file",
    arguments: "{}",
    ...overrides,
  };
}

const DEFAULT_USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  total_tokens: 15,
};

const DEFAULT_USAGE_EVENT = {
  type: "usage" as const,
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    source: "provider" as const,
  },
};

function okEvents(text = "ok"): MockSseEvent[] {
  return [
    sse("response.created", {
      response: { id: "resp_1", status: "in_progress", output: [] },
    }),
    sse("response.completed", {
      response: {
        id: "resp_1",
        status: "completed",
        output: [outputMessageItem(text)],
        usage: DEFAULT_USAGE,
      },
    }),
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
      additionalProperties: false,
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
    type: "function",
    name: "read_file",
    description: "Read a file.",
    parameters: tools[0]?.parameters,
  },
  {
    type: "function",
    name: "echo",
    description: "Echo text.",
    parameters: tools[1]?.parameters,
  },
];

function msg(
  role: "user" | "assistant" | "tool",
  parts: readonly unknown[],
): ProviderRequest["messages"][number] {
  return { role, parts } as unknown as ProviderRequest["messages"][number];
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gpt-test",
    messages: [msg("user", [{ type: "text", text: "hello" }])],
    tools: [],
    ...overrides,
  };
}

function createProvider(
  server: MockProviderServer,
  options: Partial<OpenAIResponsesProviderOptions> = {},
): OpenAIResponsesProvider {
  return new OpenAIResponsesProvider({
    baseURL: options.baseURL ?? `${server.url}/v1`,
    apiKey: options.apiKey ?? "test-api-key",
    ...(options.capabilities !== undefined
      ? { capabilities: options.capabilities }
      : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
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

async function collectProvider(
  provider: OpenAIResponsesProvider,
  request: ProviderRequest = baseRequest(),
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  return collect(provider.stream(request));
}

function functionCallAdded(
  outputIndex: number,
  overrides: Record<string, unknown> = {},
): MockSseEvent {
  return sse("response.output_item.added", {
    output_index: outputIndex,
    item: functionCallItem({
      status: "in_progress",
      arguments: "",
      ...overrides,
    }),
  });
}

function argumentDelta(
  outputIndex: number,
  delta: unknown,
  overrides: Record<string, unknown> = {},
): MockSseEvent {
  return sse("response.function_call_arguments.delta", {
    item_id: "fc_1",
    output_index: outputIndex,
    delta,
    ...overrides,
  });
}

function argumentDone(
  outputIndex: number,
  argumentsValue: unknown,
  overrides: Record<string, unknown> = {},
): MockSseEvent {
  return sse("response.function_call_arguments.done", {
    item_id: "fc_1",
    output_index: outputIndex,
    arguments: argumentsValue,
    ...overrides,
  });
}

function completed(
  output: readonly unknown[],
  usage: Record<string, unknown> | undefined = DEFAULT_USAGE,
): MockSseEvent {
  return sse("response.completed", {
    response: {
      id: "resp_1",
      status: "completed",
      output,
      ...(usage !== undefined ? { usage } : {}),
    },
  });
}

function parallelToolEvents(): MockSseEvent[] {
  const first = functionCallItem({
    id: "fc_1",
    call_id: "call_1",
    name: "read_file",
    arguments: '{"path":"a.txt"}',
  });
  const second = functionCallItem({
    id: "fc_2",
    call_id: "call_2",
    name: "echo",
    arguments: '{"text":"hi"}',
  });
  return [
    sse("response.created", {
      response: { id: "resp_1", status: "in_progress", output: [] },
    }),
    functionCallAdded(0, { id: "fc_1", call_id: "call_1", name: "read_file" }),
    functionCallAdded(1, { id: "fc_2", call_id: "call_2", name: "echo" }),
    argumentDelta(0, '{"path":', { item_id: "fc_1" }),
    argumentDelta(1, '{"text":', { item_id: "fc_2" }),
    argumentDelta(0, '"a.txt"}', { item_id: "fc_1" }),
    argumentDelta(1, '"hi"}', { item_id: "fc_2" }),
    argumentDone(0, '{"path":"a.txt"}', { item_id: "fc_1" }),
    argumentDone(1, '{"text":"hi"}', { item_id: "fc_2" }),
    sse("response.output_item.done", { output_index: 0, item: first }),
    sse("response.output_item.done", { output_index: 1, item: second }),
    completed([first, second]),
  ];
}

const parallelExpectedEvents: ProviderEvent[] = [
  {
    type: "tool_call_delta",
    index: 0,
    id: "call_1",
    name: "read_file",
  },
  { type: "tool_call_delta", index: 1, id: "call_2", name: "echo" },
  { type: "tool_call_delta", index: 0, argumentsDelta: '{"path":' },
  { type: "tool_call_delta", index: 1, argumentsDelta: '{"text":' },
  { type: "tool_call_delta", index: 0, argumentsDelta: '"a.txt"}' },
  { type: "tool_call_delta", index: 1, argumentsDelta: '"hi"}' },
  {
    type: "tool_call_end",
    index: 0,
    id: "call_1",
    name: "read_file",
    arguments: '{"path":"a.txt"}',
  },
  {
    type: "tool_call_end",
    index: 1,
    id: "call_2",
    name: "echo",
    arguments: '{"text":"hi"}',
  },
  DEFAULT_USAGE_EVENT,
  { type: "done", finishReason: "tool_calls", rawFinishReason: "completed" },
];

describe("OpenAIResponses function tool request mapping", () => {
  it("maps tools, tool choice variants, and parallel control onto the wire body", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);

    const scenarios: Array<{
      name: string;
      request: ProviderRequest;
      expectedToolChoice?: unknown;
      expectedParallel?: boolean;
    }> = [
      {
        name: "omitted choice and parallel",
        request: baseRequest({ tools }),
      },
      {
        name: "parallel enabled",
        request: baseRequest({ tools, parallelToolCalls: true }),
        expectedParallel: true,
      },
      {
        name: "parallel disabled with tools",
        request: baseRequest({ tools, parallelToolCalls: false }),
        expectedParallel: false,
      },
      {
        name: "explicit auto",
        request: baseRequest({ tools, toolChoice: "auto" }),
        expectedToolChoice: "auto",
      },
      {
        name: "explicit none with tools",
        request: baseRequest({ tools, toolChoice: "none" }),
        expectedToolChoice: "none",
      },
      {
        name: "explicit none without tools",
        request: baseRequest({ toolChoice: "none" }),
        expectedToolChoice: "none",
      },
      {
        name: "explicit required",
        request: baseRequest({ tools, toolChoice: "required" }),
        expectedToolChoice: "required",
      },
      {
        name: "named tool choice",
        request: baseRequest({
          tools,
          toolChoice: { name: "read_file" },
        }),
        expectedToolChoice: { type: "function", name: "read_file" },
      },
    ];

    for (const scenario of scenarios) {
      const before = server.requests.length;
      const result = await collectProvider(provider, scenario.request);
      expect(result.error, scenario.name).toBeUndefined();
      const body =
        server.requests[before]?.json<Record<string, unknown>>() ?? {};
      if (scenario.request.tools.length > 0) {
        expect(body.tools, scenario.name).toEqual(expectedTools);
      } else {
        expect(body, scenario.name).not.toHaveProperty("tools");
      }
      if (scenario.expectedToolChoice === undefined) {
        expect(body, scenario.name).not.toHaveProperty("tool_choice");
      } else {
        expect(body.tool_choice, scenario.name).toEqual(
          scenario.expectedToolChoice,
        );
      }
      if (scenario.expectedParallel === undefined) {
        expect(body, scenario.name).not.toHaveProperty("parallel_tool_calls");
      } else {
        expect(body.parallel_tool_calls, scenario.name).toBe(
          scenario.expectedParallel,
        );
      }
    }
  });

  it("maps assistant text/tool_call parts and tool results in original order", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const result = await collectProvider(
      provider,
      baseRequest({
        system: "sys",
        maxOutputTokens: 64,
        temperature: 0.2,
        generation: { topP: 0.7 },
        tools,
        toolChoice: "auto",
        parallelToolCalls: true,
        messages: [
          msg("user", [{ type: "text", text: "go" }]),
          msg("assistant", [
            { type: "text", text: "one" },
            { type: "text", text: "two" },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: '{"path":"a.txt"}',
            },
            { type: "text", text: "between" },
            {
              type: "tool_call",
              id: "call_2",
              name: "echo",
              arguments: '{"text":"hi"}',
            },
          ]),
          msg("tool", [
            {
              type: "tool_result",
              toolCallId: "call_2",
              content: "two",
              isError: true,
            },
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "one",
              isError: false,
            },
          ]),
        ],
      }),
    );

    expect(result.error).toBeUndefined();
    expect(server.requests[0]?.json()).toEqual({
      model: "gpt-test",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "go" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "one" },
            { type: "output_text", text: "two" },
          ],
        },
        {
          type: "function_call",
          call_id: "call_1",
          name: "read_file",
          arguments: '{"path":"a.txt"}',
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "between" }],
        },
        {
          type: "function_call",
          call_id: "call_2",
          name: "echo",
          arguments: '{"text":"hi"}',
        },
        {
          type: "function_call_output",
          call_id: "call_2",
          output: "two",
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "one",
        },
      ],
      stream: true,
      store: false,
      include: [OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE],
      instructions: "sys",
      max_output_tokens: 64,
      temperature: 0.2,
      top_p: 0.7,
      tools: expectedTools,
      tool_choice: "auto",
      parallel_tool_calls: true,
    });
  });

  it("round-trips parallel tool calls and results end to end through ProviderFactory", async () => {
    const server = await startServer({
      responses: [{ sse: { events: parallelToolEvents() } }],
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
      env: { OPENAI_API_KEY: "factory-secret" },
    });
    const provider = await factory.createProvider("main");
    expect(provider.capabilities).toMatchObject({
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
    });

    const result = await collect(
      provider.stream(
        baseRequest({
          tools,
          toolChoice: "auto",
          parallelToolCalls: true,
          messages: [
            msg("user", [{ type: "text", text: "read and echo" }]),
            msg("assistant", [
              { type: "text", text: "working" },
              {
                type: "tool_call",
                id: "call_1",
                name: "read_file",
                arguments: '{"path":"a.txt"}',
              },
              {
                type: "tool_call",
                id: "call_2",
                name: "echo",
                arguments: '{"text":"hi"}',
              },
            ]),
            msg("tool", [
              {
                type: "tool_result",
                toolCallId: "call_2",
                content: "hi",
                isError: false,
              },
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "A",
                isError: false,
              },
            ]),
          ],
        }),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(parallelExpectedEvents);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/responses");
    expect(request?.header("authorization")).toBe("Bearer factory-secret");
    const body = request?.json<Record<string, unknown>>();
    expect(body?.tools).toEqual(expectedTools);
    expect(body?.tool_choice).toBe("auto");
    expect(body?.parallel_tool_calls).toBe(true);
    expect(body?.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "read and echo" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "working" }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "function_call",
        call_id: "call_2",
        name: "echo",
        arguments: '{"text":"hi"}',
      },
      { type: "function_call_output", call_id: "call_2", output: "hi" },
      { type: "function_call_output", call_id: "call_1", output: "A" },
    ]);
  });

  it("honors narrowed tool capabilities before I/O", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const capabilities = resolveCapabilities({
      adapterDefaults: OPENAI_RESPONSES_CAPABILITIES,
      profileOverrides: {
        tools: false,
        toolChoice: false,
        parallelToolCalls: false,
      },
    });
    const provider = createProvider(server, { capabilities });
    const result = await collectProvider(
      provider,
      baseRequest({
        tools,
        toolChoice: "auto",
        parallelToolCalls: true,
      }),
    );
    expect(server.requests).toHaveLength(0);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    const issues = (result.error as ProviderRequestError).issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "tools",
          code: "unsupported_capability",
        }),
        expect.objectContaining({
          path: "toolChoice",
          code: "unsupported_capability",
        }),
        expect.objectContaining({
          path: "parallelToolCalls",
          code: "unsupported_capability",
        }),
      ]),
    );
  });
});

describe("OpenAIResponses tool history preflight", () => {
  it("rejects role/part misuse and broken pairing before network I/O", async () => {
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
      path: string;
      code: string;
    }> = [
      {
        name: "invalid tool call JSON",
        request: baseRequest({
          messages: [
            msg("assistant", [{ ...toolCall, arguments: "{not-json" }]),
          ],
        }),
        path: "messages.0.parts.0.arguments",
        code: "invalid_request",
      },
      {
        name: "tool call arguments JSON array",
        request: baseRequest({
          messages: [msg("assistant", [{ ...toolCall, arguments: "[]" }])],
        }),
        path: "messages.0.parts.0.arguments",
        code: "invalid_request",
      },
      {
        name: "tool call arguments JSON null",
        request: baseRequest({
          messages: [msg("assistant", [{ ...toolCall, arguments: "null" }])],
        }),
        path: "messages.0.parts.0.arguments",
        code: "invalid_request",
      },
      {
        name: "tool call arguments non-string",
        request: baseRequest({
          messages: [msg("assistant", [{ ...toolCall, arguments: 42 }])],
        }),
        path: "messages.0.parts.0.arguments",
        code: "invalid_request",
      },
      {
        name: "tool call empty id",
        request: baseRequest({
          messages: [msg("assistant", [{ ...toolCall, id: "  " }])],
        }),
        path: "messages.0.parts.0.id",
        code: "invalid_request",
      },
      {
        name: "tool call empty name",
        request: baseRequest({
          messages: [msg("assistant", [{ ...toolCall, name: "" }])],
        }),
        path: "messages.0.parts.0.name",
        code: "invalid_request",
      },
      {
        name: "tool result outside tool role",
        request: baseRequest({
          messages: [msg("user", [toolResult])],
        }),
        path: "messages.0.parts.0",
        code: "invalid_request",
      },
      {
        name: "tool call outside assistant role",
        request: baseRequest({
          messages: [msg("user", [toolCall])],
        }),
        path: "messages.0.parts.0",
        code: "invalid_request",
      },
      {
        name: "text part in tool role",
        request: baseRequest({
          messages: [msg("tool", [{ type: "text", text: "nope" }])],
        }),
        path: "messages.0.parts.0",
        code: "invalid_request",
      },
      {
        name: "tool call in tool role",
        request: baseRequest({ messages: [msg("tool", [toolCall])] }),
        path: "messages.0.parts.0",
        code: "invalid_request",
      },
      {
        name: "empty tool message",
        request: baseRequest({ messages: [msg("tool", [])] }),
        path: "messages.0.parts",
        code: "invalid_request",
      },
      {
        name: "tool result missing toolCallId",
        request: baseRequest({
          messages: [msg("tool", [{ ...toolResult, toolCallId: undefined }])],
        }),
        path: "messages.0.parts.0.toolCallId",
        code: "invalid_request",
      },
      {
        name: "tool result non-string content",
        request: baseRequest({
          messages: [msg("tool", [{ ...toolResult, content: 5 }])],
        }),
        path: "messages.0.parts.0.content",
        code: "invalid_request",
      },
      {
        name: "tool result non-boolean isError",
        request: baseRequest({
          messages: [msg("tool", [{ ...toolResult, isError: "no" }])],
        }),
        path: "messages.0.parts.0.isError",
        code: "invalid_request",
      },
      {
        name: "audio tool result attachment unsupported",
        request: baseRequest({
          messages: [
            msg("tool", [
              {
                ...toolResult,
                attachments: [
                  {
                    type: "audio",
                    source: {
                      type: "inline",
                      base64: Buffer.from("x").toString("base64"),
                      mediaType: "audio/wav",
                      bytes: 1,
                    },
                  },
                ],
              },
            ]),
          ],
        }),
        path: "messages.0.parts.0.attachments.0",
        code: "unsupported_capability",
      },
      {
        name: "assistant reasoning unsupported",
        request: baseRequest({
          messages: [
            msg("assistant", [{ type: "reasoning", text: "thinking" }]),
          ],
        }),
        path: "messages.0.parts.0",
        code: "unsupported_capability",
      },
      {
        name: "reasoning outside assistant role",
        request: baseRequest({
          messages: [msg("user", [{ type: "reasoning", text: "thinking" }])],
        }),
        path: "messages.0.parts.0",
        code: "invalid_request",
      },
      {
        name: "orphan tool result",
        request: baseRequest({ messages: [msg("tool", [toolResult])] }),
        path: "messages.0.parts.0.toolCallId",
        code: "invalid_request",
      },
      {
        name: "duplicate tool call ids in one turn",
        request: baseRequest({
          messages: [
            msg("assistant", [toolCall, toolCall]),
            msg("tool", [toolResult]),
          ],
        }),
        path: "messages.0.parts.1.id",
        code: "invalid_request",
      },
      {
        name: "duplicate tool call id across history",
        request: baseRequest({
          messages: [
            msg("assistant", [toolCall]),
            msg("tool", [toolResult]),
            msg("assistant", [toolCall]),
            msg("tool", [toolResult]),
          ],
        }),
        path: "messages.2.parts.0.id",
        code: "invalid_request",
      },
      {
        name: "duplicate tool result",
        request: baseRequest({
          messages: [
            msg("assistant", [toolCall]),
            msg("tool", [toolResult, toolResult]),
          ],
        }),
        path: "messages.1.parts.1.toolCallId",
        code: "invalid_request",
      },
      {
        name: "user turn while calls are pending",
        request: baseRequest({
          messages: [
            msg("assistant", [toolCall]),
            msg("user", [{ type: "text", text: "next" }]),
          ],
        }),
        path: "messages.1",
        code: "invalid_request",
      },
      {
        name: "assistant turn while calls are pending",
        request: baseRequest({
          messages: [
            msg("assistant", [toolCall]),
            msg("assistant", [{ type: "text", text: "next" }]),
          ],
        }),
        path: "messages.1",
        code: "invalid_request",
      },
      {
        name: "pending call at history end",
        request: baseRequest({
          messages: [msg("assistant", [toolCall])],
        }),
        path: "messages.0.parts.0.id",
        code: "invalid_request",
      },
      {
        name: "one parallel pending call at history end",
        request: baseRequest({
          messages: [
            msg("assistant", [
              toolCall,
              {
                type: "tool_call",
                id: "call_2",
                name: "echo",
                arguments: "{}",
              },
            ]),
            msg("tool", [toolResult]),
          ],
        }),
        path: "messages.0.parts.1.id",
        code: "invalid_request",
      },
    ];

    for (const scenario of cases) {
      const result = await collectProvider(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      expect(result.events, scenario.name).toEqual([]);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === scenario.code,
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("rejects invalid tool definitions and tool choices before network I/O", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);

    const cases: Array<{
      name: string;
      request: ProviderRequest;
      path: string;
      code: string;
    }> = [
      {
        name: "auto choice without tools",
        request: baseRequest({ toolChoice: "auto" }),
        path: "toolChoice",
        code: "invalid_request",
      },
      {
        name: "required choice without tools",
        request: baseRequest({ toolChoice: "required" }),
        path: "toolChoice",
        code: "invalid_request",
      },
      {
        name: "named choice without tools",
        request: baseRequest({ toolChoice: { name: "read_file" } }),
        path: "toolChoice",
        code: "invalid_request",
      },
      {
        name: "named choice references unknown tool",
        request: baseRequest({
          tools,
          toolChoice: { name: "missing_tool" },
        }),
        path: "toolChoice.name",
        code: "invalid_request",
      },
      {
        name: "named choice has whitespace-only name",
        request: baseRequest({
          tools,
          toolChoice: { name: "   " },
        }),
        path: "toolChoice.name",
        code: "invalid_request",
      },
      {
        name: "tool definition not an object",
        request: baseRequest({
          tools: [null as unknown as ToolDefinition],
        }),
        path: "tools.0",
        code: "invalid_request",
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
        path: "tools.0.name",
        code: "invalid_request",
      },
      {
        name: "tool empty name",
        request: baseRequest({
          tools: [{ ...(tools[0] as ToolDefinition), name: "" }],
        }),
        path: "tools.0.name",
        code: "invalid_request",
      },
      {
        name: "tool name too long",
        request: baseRequest({
          tools: [{ ...(tools[0] as ToolDefinition), name: "t".repeat(65) }],
        }),
        path: "tools.0.name",
        code: "invalid_request",
      },
      {
        name: "tool name invalid characters",
        request: baseRequest({
          tools: [{ ...(tools[0] as ToolDefinition), name: "bad name" }],
        }),
        path: "tools.0.name",
        code: "invalid_request",
      },
      {
        name: "duplicate tool names",
        request: baseRequest({
          tools: [tools[0] as ToolDefinition, tools[0] as ToolDefinition],
        }),
        path: "tools.1.name",
        code: "invalid_request",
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
        path: "tools.0.description",
        code: "invalid_request",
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
        path: "tools.0.description",
        code: "invalid_request",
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
        path: "tools.0.parameters",
        code: "invalid_request",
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
        path: "tools.0.parameters",
        code: "invalid_request",
      },
      {
        name: "tool parameters not valid JSON",
        request: baseRequest({
          tools: [
            {
              name: "read_file",
              description: "Read",
              parameters: { type: "object", bad: Number.NaN },
              readOnly: true,
            } as unknown as ToolDefinition,
          ],
        }),
        path: "tools.0.parameters",
        code: "invalid_request",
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
        path: "tools.0.parameters.type",
        code: "invalid_request",
      },
    ];

    for (const scenario of cases) {
      const result = await collectProvider(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      expect(result.events, scenario.name).toEqual([]);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === scenario.code,
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(server.requests).toHaveLength(0);
  });
});

describe("OpenAIResponses function call streaming", () => {
  it("streams parallel function calls with stable output indices and call ids", async () => {
    const server = await startServer({
      responses: [{ sse: { events: parallelToolEvents() } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(parallelExpectedEvents);
  });

  it("preserves message text and uses output_index for mixed function calls", async () => {
    const call = functionCallItem({
      id: "fc_1",
      call_id: "call_1",
      name: "get_weather",
      arguments: '{"city":"Paris"}',
    });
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
                item: {
                  id: "msg_1",
                  type: "message",
                  status: "in_progress",
                  role: "assistant",
                  content: [],
                },
              }),
              sse("response.content_part.added", {
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                part: outputTextPart(""),
              }),
              sse("response.output_text.delta", {
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "Hi",
              }),
              functionCallAdded(1, {
                id: "fc_1",
                call_id: "call_1",
                name: "get_weather",
              }),
              argumentDelta(1, '{"city":"Paris"}', { item_id: "fc_1" }),
              argumentDone(1, '{"city":"Paris"}', { item_id: "fc_1" }),
              sse("response.output_item.done", { output_index: 1, item: call }),
              completed([outputMessageItem("Hi"), call]),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hi" },
      {
        type: "tool_call_delta",
        index: 1,
        id: "call_1",
        name: "get_weather",
      },
      {
        type: "tool_call_delta",
        index: 1,
        argumentsDelta: '{"city":"Paris"}',
      },
      {
        type: "tool_call_end",
        index: 1,
        id: "call_1",
        name: "get_weather",
        arguments: '{"city":"Paris"}',
      },
      DEFAULT_USAGE_EVENT,
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "completed",
      },
    ]);
  });

  it("synthesizes function calls from the terminal snapshot only", async () => {
    const first = functionCallItem({
      id: "fc_1",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
    });
    const second = functionCallItem({
      id: "fc_2",
      call_id: "call_2",
      name: "echo",
      arguments: "{}",
    });
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              completed([first, second]),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      {
        type: "tool_call_delta",
        index: 0,
        id: "call_1",
        name: "read_file",
        argumentsDelta: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_delta",
        index: 1,
        id: "call_2",
        name: "echo",
        argumentsDelta: "{}",
      },
      {
        type: "tool_call_end",
        index: 1,
        id: "call_2",
        name: "echo",
        arguments: "{}",
      },
      DEFAULT_USAGE_EVENT,
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "completed",
      },
    ]);
  });

  it("emits missing argument deltas from arguments.done and output_item.done snapshots", async () => {
    const call = functionCallItem({
      id: "fc_1",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
    });
    const withDone = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              functionCallAdded(0),
              argumentDone(0, '{"path":"a.txt"}'),
              sse("response.output_item.done", { output_index: 0, item: call }),
              completed([call]),
            ],
          },
        },
      ],
    });
    const doneResult = await collectProvider(createProvider(withDone));
    expect(doneResult.error).toBeUndefined();
    expect(doneResult.events).toEqual([
      { type: "tool_call_delta", index: 0, id: "call_1", name: "read_file" },
      {
        type: "tool_call_delta",
        index: 0,
        argumentsDelta: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      DEFAULT_USAGE_EVENT,
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "completed",
      },
    ]);

    const withItemDone = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              functionCallAdded(0),
              sse("response.output_item.done", { output_index: 0, item: call }),
              completed([call]),
            ],
          },
        },
      ],
    });
    const itemDoneResult = await collectProvider(createProvider(withItemDone));
    expect(itemDoneResult.error).toBeUndefined();
    expect(itemDoneResult.events).toEqual(doneResult.events);
  });

  it("accepts initial function call arguments deterministically", async () => {
    const call = functionCallItem({
      id: "fc_1",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
    });
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              functionCallAdded(0, { arguments: '{"path":"a.txt"}' }),
              sse("response.output_item.done", { output_index: 0, item: call }),
              completed([call]),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      {
        type: "tool_call_delta",
        index: 0,
        id: "call_1",
        name: "read_file",
        argumentsDelta: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      DEFAULT_USAGE_EVENT,
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "completed",
      },
    ]);
  });

  it("keeps incomplete response finish mapping while reconciling function calls", async () => {
    const call = functionCallItem({
      id: "fc_1",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
    });
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              functionCallAdded(0),
              argumentDelta(0, '{"path":"a.txt"}'),
              sse("response.incomplete", {
                response: {
                  id: "resp_1",
                  status: "incomplete",
                  output: [call],
                  usage: DEFAULT_USAGE,
                  incomplete_details: { reason: "max_output_tokens" },
                },
              }),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "tool_call_delta", index: 0, id: "call_1", name: "read_file" },
      {
        type: "tool_call_delta",
        index: 0,
        argumentsDelta: '{"path":"a.txt"}',
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      DEFAULT_USAGE_EVENT,
      {
        type: "done",
        finishReason: "length",
        rawFinishReason: "max_output_tokens",
      },
    ]);
  });

  it("fails protocol on malformed or conflicting function call stream state", async () => {
    const marker = "SECRET_TOOL_STREAM_MARKER";
    const created = sse("response.created", {
      response: { id: "resp_1", status: "in_progress", output: [] },
    });
    const doneItem = functionCallItem({
      id: "fc_1",
      call_id: "call_1",
      name: "read_file",
      arguments: '{"x":1}',
    });
    const cases: Array<{ name: string; events: MockSseEvent[] }> = [
      {
        name: "added missing call_id",
        events: [created, functionCallAdded(0, { call_id: undefined })],
      },
      {
        name: "added whitespace call_id",
        events: [created, functionCallAdded(0, { call_id: "  " })],
      },
      {
        name: "added missing name",
        events: [created, functionCallAdded(0, { name: undefined })],
      },
      {
        name: "added empty name",
        events: [created, functionCallAdded(0, { name: "" })],
      },
      {
        name: "added non-string arguments",
        events: [created, functionCallAdded(0, { arguments: 5 })],
      },
      {
        name: "duplicate output item index",
        events: [created, functionCallAdded(0), functionCallAdded(0)],
      },
      {
        name: "argument delta unknown output index",
        events: [created, functionCallAdded(0), argumentDelta(1, "{}")],
      },
      {
        name: "argument delta references message item",
        events: [
          created,
          sse("response.output_item.added", {
            output_index: 0,
            item: {
              id: "msg_1",
              type: "message",
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          }),
          argumentDelta(0, "{}", { item_id: "msg_1" }),
        ],
      },
      {
        name: "argument delta item_id mismatch",
        events: [
          created,
          functionCallAdded(0),
          argumentDelta(0, "{}", { item_id: "fc_other" }),
        ],
      },
      {
        name: "argument delta non-string",
        events: [created, functionCallAdded(0), argumentDelta(0, 42)],
      },
      {
        name: "argument delta after arguments.done",
        events: [
          created,
          functionCallAdded(0),
          argumentDone(0, "{}"),
          argumentDelta(0, "x"),
        ],
      },
      {
        name: "arguments.done non-string",
        events: [created, functionCallAdded(0), argumentDone(0, 42)],
      },
      {
        name: "arguments.done invalid JSON",
        events: [created, functionCallAdded(0), argumentDone(0, "not-json")],
      },
      {
        name: "arguments.done non-object JSON",
        events: [
          created,
          functionCallAdded(0),
          argumentDone(0, '["not","an","object"]'),
        ],
      },
      {
        name: "output_item.done invalid JSON arguments",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", {
            output_index: 0,
            item: { ...doneItem, arguments: "not-json" },
          }),
        ],
      },
      {
        name: "terminal streamed function_call invalid JSON arguments",
        events: [
          created,
          functionCallAdded(0),
          completed([{ ...doneItem, arguments: "not-json" }]),
        ],
      },
      {
        name: "terminal new function_call invalid JSON arguments",
        events: [created, completed([{ ...doneItem, arguments: "not-json" }])],
      },
      {
        name: "arguments.done conflicts with deltas",
        events: [
          created,
          functionCallAdded(0),
          argumentDelta(0, '{"x":1}'),
          argumentDone(0, '{"x":2}'),
        ],
      },
      {
        name: "duplicate conflicting arguments.done",
        events: [
          created,
          functionCallAdded(0),
          argumentDone(0, "{}"),
          argumentDone(0, '{"x":1}'),
        ],
      },
      {
        name: "arguments.done before added",
        events: [created, argumentDone(0, "{}")],
      },
      {
        name: "output_item.done unknown item",
        events: [
          created,
          sse("response.output_item.done", {
            output_index: 0,
            item: doneItem,
          }),
        ],
      },
      {
        name: "duplicate output_item.done",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", { output_index: 0, item: doneItem }),
          sse("response.output_item.done", { output_index: 0, item: doneItem }),
        ],
      },
      {
        name: "output_item.done name conflict",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", {
            output_index: 0,
            item: { ...doneItem, name: "other_tool" },
          }),
        ],
      },
      {
        name: "output_item.done call_id conflict",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", {
            output_index: 0,
            item: { ...doneItem, call_id: "call_other" },
          }),
        ],
      },
      {
        name: "output_item.done arguments conflict",
        events: [
          created,
          functionCallAdded(0),
          argumentDelta(0, '{"x":1}'),
          sse("response.output_item.done", {
            output_index: 0,
            item: { ...doneItem, arguments: '{"x":2}' },
          }),
        ],
      },
      {
        name: "output_item.done missing arguments",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", {
            output_index: 0,
            item: { ...doneItem, arguments: undefined },
          }),
        ],
      },
      {
        name: "output_item.done item type mismatch",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", {
            output_index: 0,
            item: outputMessageItem("not a function call"),
          }),
        ],
      },
      {
        name: "argument delta after output_item.done",
        events: [
          created,
          functionCallAdded(0),
          sse("response.output_item.done", { output_index: 0, item: doneItem }),
          argumentDelta(0, "x"),
        ],
      },
      {
        name: "arguments.done conflicts with output_item.done",
        events: [
          created,
          functionCallAdded(0),
          argumentDone(0, '{"x":1}'),
          sse("response.output_item.done", {
            output_index: 0,
            item: { ...doneItem, arguments: '{"x":2}' },
          }),
        ],
      },
      {
        name: "terminal missing streamed function call",
        events: [
          created,
          functionCallAdded(0),
          argumentDelta(0, '{"x":1}'),
          completed([]),
        ],
      },
      {
        name: "terminal unknown output item type",
        events: [
          created,
          sse("response.completed", {
            response: {
              status: "completed",
              output: [{ type: "reasoning", id: "rs_1", summary: [] }],
              usage: DEFAULT_USAGE,
            },
          }),
        ],
      },
      {
        name: "terminal function_call missing call_id",
        events: [
          created,
          completed([
            {
              id: "fc_1",
              type: "function_call",
              name: "read_file",
              arguments: "{}",
            },
          ]),
        ],
      },
      {
        name: "terminal function_call missing arguments",
        events: [
          created,
          completed([
            {
              id: "fc_1",
              type: "function_call",
              call_id: "call_1",
              name: "read_file",
            },
          ]),
        ],
      },
      {
        name: "terminal function_call arguments conflict",
        events: [
          created,
          functionCallAdded(0),
          argumentDelta(0, '{"x":1}'),
          completed([{ ...doneItem, arguments: '{"x":2}' }]),
        ],
      },
      {
        name: "terminal changed output item type",
        events: [
          created,
          sse("response.output_item.added", {
            output_index: 0,
            item: {
              id: "msg_1",
              type: "message",
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          }),
          completed([doneItem]),
        ],
      },
    ];

    for (const scenario of cases) {
      const server = await startServer({
        responses: [{ sse: { events: scenario.events } }],
      });
      const result = await collectProvider(createProvider(server));
      expect(result.error, scenario.name).toBeInstanceOf(ProviderError);
      expect(result.error, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "openai-responses",
        model: "gpt-test",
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
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress", output: [] },
              }),
              functionCallAdded(0),
              ...Array.from({ length: 6 }, () =>
                argumentDelta(0, "😀".repeat(200_000)),
              ),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((result.error as ProviderError).message).toContain(
      String(MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES),
    );
  });
});
