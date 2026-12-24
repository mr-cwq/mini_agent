import { inspect } from "node:util";
import {
  MAX_RAW_FINISH_REASON_LENGTH,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderAuthStrategy } from "./adapters/types.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  mapOpenAIResponsesErrorCategory,
  OPENAI_RESPONSES_CAPABILITIES,
  OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE,
  OpenAIResponsesProvider,
  type OpenAIResponsesProviderOptions,
  preflightOpenAIResponsesRequest,
  validateOpenAIResponsesMessages,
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

function userMessage(text: string) {
  return { role: "user" as const, parts: [{ type: "text" as const, text }] };
}

function assistantMessage(text: string) {
  return {
    role: "assistant" as const,
    parts: [{ type: "text" as const, text }],
  };
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gpt-test",
    messages: [userMessage("hello")],
    tools: [],
    ...overrides,
  };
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

const DEFAULT_USAGE = {
  input_tokens: 10,
  input_tokens_details: { cached_tokens: 2 },
  output_tokens: 5,
  output_tokens_details: { reasoning_tokens: 1 },
  total_tokens: 15,
};

interface OkEventsOptions {
  readonly deltas?: readonly string[];
  readonly usage?: Record<string, unknown> | null | undefined;
  readonly includeSequence?: boolean;
  readonly snapshotText?: string;
}

function okEvents(
  text = "Hello",
  options: OkEventsOptions = {},
): MockSseEvent[] {
  const deltas = options.deltas ?? (text === "" ? [] : [text]);
  const snapshotText = options.snapshotText ?? text;
  const usage = options.usage === undefined ? DEFAULT_USAGE : options.usage;
  let sequence = 0;
  const nextSequence = () =>
    options.includeSequence === false ? undefined : sequence++;
  const item = outputMessageItem(snapshotText);
  return [
    sse(
      "response.created",
      { response: { id: "resp_1", status: "in_progress", output: [] } },
      nextSequence(),
    ),
    sse(
      "response.in_progress",
      { response: { id: "resp_1", status: "in_progress", output: [] } },
      nextSequence(),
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
      nextSequence(),
    ),
    sse(
      "response.content_part.added",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: outputTextPart(""),
      },
      nextSequence(),
    ),
    ...deltas.map((delta) =>
      sse(
        "response.output_text.delta",
        {
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta,
          logprobs: [],
        },
        nextSequence(),
      ),
    ),
    sse(
      "response.output_text.done",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        text: snapshotText,
        logprobs: [],
      },
      nextSequence(),
    ),
    sse(
      "response.content_part.done",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: outputTextPart(snapshotText),
      },
      nextSequence(),
    ),
    sse("response.output_item.done", { output_index: 0, item }, nextSequence()),
    sse(
      "response.completed",
      {
        response: {
          id: "resp_1",
          object: "response",
          status: "completed",
          output: [item],
          ...(usage !== null ? { usage } : {}),
        },
      },
      nextSequence(),
    ),
  ];
}

const DEFAULT_OK_EVENT_RESULT: ProviderEvent[] = [
  { type: "text_delta", text: "Hello" },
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

function createProvider(
  server: MockProviderServer,
  options: Partial<OpenAIResponsesProviderOptions> = {},
): OpenAIResponsesProvider {
  return new OpenAIResponsesProvider({
    baseURL: options.baseURL ?? `${server.url}/v1`,
    apiKey: options.apiKey ?? "test-api-key",
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.connection !== undefined
      ? { connection: options.connection }
      : {}),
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

describe("OpenAIResponsesProvider foundation", () => {
  it("exposes the implemented capability descriptor", () => {
    const provider = new OpenAIResponsesProvider({
      baseURL: "https://api.openai.com/v1",
      apiKey: "secret",
    });
    expect(provider.name).toBe("openai-responses");
    expect(provider.capabilities).toBe(OPENAI_RESPONSES_CAPABILITIES);
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
      structuredOutput: true,
      inputModalities: {
        text: true,
        image: true,
        document: true,
        audio: true,
      },
      citations: true,
      promptCaching: { auto: true, explicitBreakpoints: false },
      usageDetails: {
        cacheRead: true,
        cacheWrite: false,
        reasoningTokens: true,
      },
    });
    expect(provider.capabilities?.reasoning).toEqual({
      blocks: true,
      signatures: true,
      summaries: true,
    });
  });

  it("streams text through ProviderFactory with bearer auth and stateless request mapping", async () => {
    const server = await startServer({
      responses: [
        {
          headers: { "x-request-id": "req_factory_1" },
          sse: { events: okEvents("Hello", { deltas: ["Hel", "lo"] }) },
        },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "openai-responses",
          baseURL: `${server.url}/v1/`,
          headers: { "OpenAI-Project": "project_1", "X-Custom": "yes" },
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
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
      inputModalities: {
        text: true,
        image: true,
        document: true,
        audio: true,
      },
      citations: true,
      usageDetails: { cacheRead: true, reasoningTokens: true },
    });

    const result = await collect(
      provider.stream(
        baseRequest({
          system: "You are helpful.",
          messages: [
            userMessage("hi "),
            assistantMessage("hello"),
            userMessage("again"),
          ],
          maxOutputTokens: 128,
          temperature: 0.4,
          generation: { topP: 0.8 },
          responseFormat: "text",
          cache: { mode: "off" },
          providerOptions: { "other-adapter": { ignored: true } },
        }),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      ...DEFAULT_OK_EVENT_RESULT.slice(1),
    ]);

    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/responses");
    expect(request?.header("authorization")).toBe("Bearer factory-secret");
    expect(request?.header("x-api-key")).toBeUndefined();
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("openai-project")).toBe("project_1");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.header("openai-beta")).toBeUndefined();
    expect(request?.json()).toEqual({
      model: "gpt-test",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi " }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "hello" }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "again" }],
        },
      ],
      stream: true,
      store: false,
      include: [OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE],
      instructions: "You are helpful.",
      max_output_tokens: 128,
      temperature: 0.4,
      top_p: 0.8,
    });
  });

  it("supports explicit bearer auth and omits empty instructions", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents("ok") } }],
    });
    const bearer = {
      id: "bearer",
      headerName: "authorization",
      reservedHeaders: ["authorization"],
      createHeaders: (credential: string) => ({
        authorization: `Bearer ${credential}`,
      }),
    } satisfies ProviderAuthStrategy;
    const provider = createProvider(server, {
      apiKey: "bearer-secret",
      auth: bearer,
      headers: { "x-trace": "yes" },
    });
    const result = await collectProvider(provider, baseRequest({ system: "" }));
    expect(result.error).toBeUndefined();
    const request = server.requests[0];
    expect(request?.header("authorization")).toBe("Bearer bearer-secret");
    expect(request?.header("x-trace")).toBe("yes");
    const body = request?.json<Record<string, unknown>>();
    expect(body).toBeDefined();
    expect(Object.hasOwn(body as object, "instructions")).toBe(false);
  });
});

describe("OpenAIResponsesProvider request mapping and preflight", () => {
  it("maps all supported request options and omits unsupported cache fields", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents("ok") } }],
    });
    const provider = createProvider(server);
    const result = await collectProvider(
      provider,
      baseRequest({
        system: "sys",
        maxOutputTokens: 64,
        temperature: 0.2,
        generation: { topP: 0.7 },
        cache: { mode: "off" },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(server.requests[0]?.json()).toEqual({
      model: "gpt-test",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
      ],
      stream: true,
      store: false,
      include: [OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE],
      instructions: "sys",
      max_output_tokens: 64,
      temperature: 0.2,
      top_p: 0.7,
    });
  });

  it.each([
    {
      name: "empty messages",
      request: baseRequest({ messages: [] }),
      path: "messages",
      code: "invalid_request",
    },
    {
      name: "empty message parts",
      request: baseRequest({
        messages: [{ role: "user", parts: [] }],
      }),
      path: "messages.0.parts",
      code: "invalid_request",
    },
    {
      name: "invalid role",
      request: baseRequest({
        messages: [
          {
            role: "system",
            parts: [{ type: "text", text: "no" }],
          } as unknown as ProviderRequest["messages"][number],
        ],
      }),
      path: "messages.0.role",
      code: "invalid_request",
    },
    {
      name: "non-string text",
      request: baseRequest({
        messages: [
          {
            role: "user",
            parts: [{ type: "text", text: 42 }],
          } as unknown as ProviderRequest["messages"][number],
        ],
      }),
      path: "messages.0.parts.0.text",
      code: "invalid_request",
    },
    {
      name: "orphan tool result",
      request: baseRequest({
        messages: [
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "ok",
                isError: false,
              },
            ],
          },
        ],
      }),
      path: "messages.0.parts.0.toolCallId",
      code: "invalid_request",
    },
    {
      name: "artifact image unsupported",
      request: baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "artifact",
                  sha256: "0".repeat(64),
                  mediaType: "image/png",
                  bytes: 1,
                },
              },
            ],
          },
        ],
      }),
      path: "messages.0.parts.0.source",
      code: "unsupported_capability",
    },
    {
      name: "assistant tool call without tool result",
      request: baseRequest({
        messages: [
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
        ],
      }),
      path: "messages.0.parts.0.id",
      code: "invalid_request",
    },
    {
      name: "topK unsupported",
      request: baseRequest({ generation: { topK: 5 } }),
      path: "generation.topK",
      code: "unsupported_capability",
    },
    {
      name: "stop unsupported",
      request: baseRequest({ generation: { stop: ["END"] } }),
      path: "generation.stop",
      code: "unsupported_capability",
    },
    {
      name: "seed unsupported",
      request: baseRequest({ generation: { seed: 7 } }),
      path: "generation.seed",
      code: "unsupported_capability",
    },
    {
      name: "reasoning budget unsupported",
      request: baseRequest({
        generation: { reasoning: { effort: "high", budgetTokens: 1024 } },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "unsupported_capability",
    },
    {
      name: "invalid tool name",
      request: baseRequest({
        tools: [
          {
            name: "bad name",
            description: "read",
            parameters: { type: "object" },
            readOnly: true,
          },
        ],
      }),
      path: "tools.0.name",
      code: "invalid_request",
    },
    {
      name: "tool choice without declared tools",
      request: baseRequest({ toolChoice: "auto" }),
      path: "toolChoice",
      code: "invalid_request",
    },
    {
      name: "non-string reasoning text part",
      request: baseRequest({
        parallelToolCalls: true,
        messages: [
          {
            role: "assistant",
            parts: [{ type: "reasoning", text: 5 }],
          } as unknown as ProviderRequest["messages"][number],
        ],
      }),
      path: "messages.0.parts.0.text",
      code: "invalid_request",
    },
    {
      name: "cache explicit unsupported",
      request: baseRequest({
        cache: { mode: "explicit", breakpoints: [{ target: "system" }] },
      }),
      path: "cache",
      code: "unsupported_capability",
    },
    {
      name: "unknown adapter provider option",
      request: baseRequest({
        providerOptions: { "openai-responses": { unknownOption: true } },
      }),
      path: "providerOptions.openai-responses.unknownOption",
      code: "invalid_provider_options",
    },
    {
      name: "invalid maxOutputTokens",
      request: baseRequest({ maxOutputTokens: 0 }),
      path: "maxOutputTokens",
      code: "invalid_request",
    },
  ])("rejects $name before network I/O", async ({ request, path, code }) => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents("ok") } }],
    });
    const provider = createProvider(server);
    const result = await collectProvider(provider, request);
    expect(server.requests).toHaveLength(0);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    const issues = (result.error as ProviderRequestError).issues;
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ path, code })]),
    );
  });

  it("ignores foreign providerOptions and validates message helper directly", () => {
    expect(validateOpenAIResponsesMessages([userMessage("hi")]).length).toBe(0);
    expect(validateOpenAIResponsesMessages([userMessage("hi")])).toEqual([]);

    const request = baseRequest({
      providerOptions: { "other-adapter": { foo: "bar" } },
    });
    expect(() =>
      preflightOpenAIResponsesRequest(request, {
        capabilities: OPENAI_RESPONSES_CAPABILITIES,
      }),
    ).not.toThrow();
  });
});

describe("OpenAIResponsesProvider streaming state machine", () => {
  it("ignores well-formed unknown event types and permits sequence gaps", async () => {
    const events = okEvents("ok").map((event, index) => ({
      ...event,
      data: {
        ...(event.data as Record<string, unknown>),
        sequence_number: index * 2,
      },
    }));
    const inserted: MockSseEvent[] = [
      ...events.slice(0, 4),
      sse("response.future_event", { detail: { added: true } }, 7),
      ...events.slice(4),
    ];
    const server = await startServer({
      responses: [{ sse: { events: inserted } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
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
    ]);
  });

  it("uses the terminal response snapshot as authoritative when deltas are absent", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress" },
              }),
              sse("response.completed", {
                response: {
                  id: "resp_1",
                  status: "completed",
                  output: [outputMessageItem("Snapshot answer")],
                  usage: {
                    input_tokens: 3,
                    output_tokens: 2,
                    total_tokens: 5,
                  },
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
      { type: "text_delta", text: "Snapshot answer" },
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "completed" },
    ]);
  });

  it("emits text from output item completion snapshots when deltas are absent", async () => {
    const item = outputMessageItem("Final item text");
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.output_item.added", {
                output_index: 0,
                item: {
                  id: "msg_1",
                  type: "message",
                  role: "assistant",
                  content: [],
                },
              }),
              sse("response.output_item.done", {
                output_index: 0,
                item,
              }),
              sse("response.completed", {
                response: {
                  status: "completed",
                  output: [item],
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
              }),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events[0]).toEqual({
      type: "text_delta",
      text: "Final item text",
    });
    expect(result.events.at(-1)).toEqual({
      type: "done",
      finishReason: "stop",
      rawFinishReason: "completed",
    });
  });

  it("fails protocol when the terminal snapshot conflicts with streamed text", async () => {
    const server = await startServer({
      responses: [
        { sse: { events: okEvents("Hello", { snapshotText: "Hello!" }) } },
      ],
    });
    const result = await collectProvider(
      createProvider(server, { connection: "primary" }),
    );
    expect(result.events).toEqual([{ type: "text_delta", text: "Hello" }]);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
    });
  });

  it("fails protocol on output_item.done text conflicts and deltas after final text", async () => {
    const conflict = okEvents("Hello");
    const itemDoneIndex = conflict.findIndex(
      (event) =>
        (event.data as { type?: string } | undefined)?.type ===
        "response.output_item.done",
    );
    (conflict[itemDoneIndex]?.data as Record<string, unknown>).item =
      outputMessageItem("Different");
    const conflictServer = await startServer({
      responses: [{ sse: { events: conflict } }],
    });
    const conflictResult = await collectProvider(
      createProvider(conflictServer),
    );
    expect(conflictResult.error).toMatchObject({ category: "protocol" });

    const events = okEvents("Hello", { deltas: ["Hel"] });
    const doneIndex = events.findIndex(
      (event) =>
        (event.data as { type?: string } | undefined)?.type ===
        "response.output_text.done",
    );
    events.splice(
      doneIndex + 1,
      0,
      sse("response.output_text.delta", {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "lo",
      }),
    );
    const lateServer = await startServer({
      responses: [{ sse: { events } }],
    });
    const lateResult = await collectProvider(createProvider(lateServer));
    expect(lateResult.error).toMatchObject({ category: "protocol" });
  });

  it.each([
    [
      "duplicate output item",
      "response.output_item.added",
      {
        output_index: 0,
        item: { id: "msg_2", type: "message", role: "assistant", content: [] },
      },
    ],
    [
      "unknown content part",
      "response.output_text.delta",
      { item_id: "msg_1", output_index: 0, content_index: 3, delta: "x" },
    ],
    [
      "duplicate content part",
      "response.content_part.added",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: outputTextPart(""),
      },
    ],
    [
      "unknown output item",
      "response.output_text.delta",
      { item_id: "msg_1", output_index: 4, content_index: 0, delta: "x" },
    ],
    [
      "unsupported content part type",
      "response.content_part.added",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 1,
        part: { type: "refusal", refusal: "no" },
      },
    ],
    [
      "unsupported output item type",
      "response.output_item.added",
      {
        output_index: 1,
        item: {
          id: "rs_2",
          type: "reasoning",
          summary: [],
        },
      },
    ],
    [
      "invalid delta type",
      "response.output_text.delta",
      { item_id: "msg_1", output_index: 0, content_index: 0, delta: 5 },
    ],
    [
      "invalid output_index",
      "response.output_item.added",
      {
        output_index: -1,
        item: { type: "message", role: "assistant", content: [] },
      },
    ],
    [
      "invalid content_index",
      "response.content_part.added",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: "zero",
        part: outputTextPart(""),
      },
    ],
  ])("fails protocol on %s", async (_name, type, fields) => {
    const events = okEvents("Hello");
    const target = events.findIndex(
      (event) => (event.data as { type?: string } | undefined)?.type === type,
    );
    events.splice(target + 1, 0, sse(type, fields));
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["non-object JSON", "[1,2]"],
    ["null payload", "null"],
    ["missing type", JSON.stringify({ sequence_number: 0 })],
    ["empty type", JSON.stringify({ type: "   ", sequence_number: 0 })],
    ["non-string type", JSON.stringify({ type: 42, sequence_number: 0 })],
  ])("fails protocol on %s SSE data", async (_name, data) => {
    const server = await startServer({
      responses: [{ sse: { events: [{ data }] } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("fails protocol on missing terminal or truncated streams", async () => {
    const events = okEvents("Hello").slice(0, -1);
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({ category: "protocol" });
  });

  it("fails protocol when the terminal response omits its output array", async () => {
    const events = okEvents("Hello");
    const terminal = events.at(-1);
    if (terminal === undefined) {
      throw new Error("expected terminal event");
    }
    (terminal.data as Record<string, unknown>).response = {
      status: "completed",
      usage: DEFAULT_USAGE,
    };
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("fails protocol on duplicate terminal events and events after terminal", async () => {
    const events = okEvents("Hello");
    const duplicated = [
      ...events,
      sse("response.completed", {
        response: {
          status: "completed",
          output: [outputMessageItem("Hello")],
          usage: DEFAULT_USAGE,
        },
      }),
    ];
    const server = await startServer({
      responses: [{ sse: { events: duplicated } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({ category: "protocol" });
  });

  it("accepts [DONE] after terminal but rejects [DONE] before terminal", async () => {
    const after = await startServer({
      responses: [{ sse: { events: okEvents("Hello"), done: true } }],
    });
    const afterResult = await collectProvider(createProvider(after));
    expect(afterResult.error).toBeUndefined();
    expect(afterResult.events).toEqual(DEFAULT_OK_EVENT_RESULT);

    const before = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", { response: { status: "in_progress" } }),
            ],
            done: true,
          },
        },
      ],
    });
    const beforeResult = await collectProvider(createProvider(before));
    expect(beforeResult.error).toMatchObject({ category: "protocol" });
  });

  it.each([
    ["duplicate", 1],
    ["decreasing", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["string", "2"],
    ["null", null],
  ])("fails protocol on %s sequence_number", async (_name, badSequence) => {
    const events = okEvents("Hello");
    const target = events.findIndex(
      (event) =>
        (event.data as { type?: string } | undefined)?.type ===
        "response.output_text.delta",
    );
    (events[target]?.data as Record<string, unknown>).sequence_number =
      badSequence;
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({ category: "protocol" });
  });

  it("accepts events without sequence_number and still enforces order when present", async () => {
    const events = okEvents("Hello", { includeSequence: false });
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(DEFAULT_OK_EVENT_RESULT);
  });
});

describe("OpenAIResponsesProvider usage and finish normalization", () => {
  it("sums total tokens when omitted and omits absent detail fields", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: okEvents("ok", {
              usage: { input_tokens: 4, output_tokens: 6 },
            }),
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events[1]).toEqual({
      type: "usage",
      usage: {
        inputTokens: 4,
        outputTokens: 6,
        totalTokens: 10,
        source: "provider",
      },
    });
  });

  it.each([
    [
      "cached exceeds input",
      {
        input_tokens: 5,
        input_tokens_details: { cached_tokens: 6 },
        output_tokens: 1,
      },
    ],
    [
      "reasoning exceeds output",
      {
        input_tokens: 5,
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 3 },
      },
    ],
    ["negative input", { input_tokens: -1, output_tokens: 1 }],
    ["non-integer output", { input_tokens: 1, output_tokens: 1.2 }],
    ["negative total", { input_tokens: 1, output_tokens: 1, total_tokens: -1 }],
    [
      "invalid input details record",
      { input_tokens: 1, output_tokens: 1, input_tokens_details: [] },
    ],
    [
      "invalid cached token",
      {
        input_tokens: 1,
        output_tokens: 1,
        input_tokens_details: { cached_tokens: "0" },
      },
    ],
    [
      "invalid output details record",
      { input_tokens: 1, output_tokens: 1, output_tokens_details: 3 },
    ],
    [
      "invalid reasoning token",
      {
        input_tokens: 1,
        output_tokens: 1,
        output_tokens_details: { reasoning_tokens: "1" },
      },
    ],
    [
      "unsafe token sum",
      { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 },
    ],
  ])("fails protocol for usage with %s", async (_name, usage) => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents("ok", { usage }) } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it.each([
    ["missing usage", null],
    ["non-object usage", "usage"],
  ])("fails protocol for terminal response with %s", async (_name, usage) => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: okEvents("ok", {
              usage: usage as unknown as Record<string, unknown> | null,
            }),
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({ category: "protocol" });
  });

  it.each([
    ["max_output_tokens", "length"],
    ["content_filter", "content_filter"],
    ["cancelled", "cancelled"],
    ["future_reason", "incomplete"],
    [undefined, "incomplete"],
  ] as const)("maps incomplete reason %s to %s", async (reason, expected) => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.created", {
                response: { id: "resp_1", status: "in_progress" },
              }),
              sse("response.incomplete", {
                response: {
                  id: "resp_1",
                  status: "incomplete",
                  output: [],
                  usage: { input_tokens: 2, output_tokens: 1 },
                  ...(reason !== undefined
                    ? { incomplete_details: { reason } }
                    : {}),
                },
              }),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    const done = result.events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      finishReason: expected,
    });
    const raw = (done as { rawFinishReason?: string }).rawFinishReason;
    expect(raw).toBeDefined();
    expect((raw ?? "").length).toBeLessThanOrEqual(
      MAX_RAW_FINISH_REASON_LENGTH,
    );
  });

  it("bounds long incomplete raw finish reasons", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.incomplete", {
                response: {
                  status: "incomplete",
                  output: [],
                  usage: { input_tokens: 1, output_tokens: 1 },
                  incomplete_details: { reason: "r".repeat(1_000) },
                },
              }),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    const done = result.events.at(-1) as {
      finishReason: string;
      rawFinishReason?: string;
    };
    expect(done.finishReason).toBe("incomplete");
    expect(done.rawFinishReason?.length).toBeLessThanOrEqual(
      MAX_RAW_FINISH_REASON_LENGTH,
    );
  });

  it("fails protocol when terminal response status disagrees with the event type", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("response.completed", {
                response: {
                  status: "incomplete",
                  output: [],
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
              }),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toMatchObject({ category: "protocol" });
  });
});

describe("OpenAIResponsesProvider error classification and redaction", () => {
  it.each([
    ["invalid_api_key", "authentication", false],
    ["authentication_error", "authentication", false],
    ["rate_limit_exceeded", "rate_limit", true],
    ["insufficient_quota", "quota", false],
    ["context_length_exceeded", "context_length", false],
    ["content_filter", "content_filter", false],
    ["invalid_request_error", "invalid_request", false],
    ["server_error", "server", true],
    ["overloaded_error", "overloaded", true],
    ["timeout_error", "timeout", true],
    ["cancelled", "cancelled", false],
    ["unknown_provider_error", "protocol", false],
  ] as const)(
    "classifies SSE error %s as %s",
    async (code, category, retryable) => {
      const server = await startServer({
        responses: [
          {
            headers: { "x-request-id": "req_err_1" },
            sse: {
              events: [
                sse("response.created", {
                  response: { id: "resp_1", status: "in_progress" },
                }),
                sse("error", {
                  code,
                  message: "upstream-secret-message",
                }),
              ],
            },
          },
        ],
      });
      const result = await collectProvider(
        createProvider(server, {
          apiKey: "known-api-secret",
          connection: "primary",
        }),
      );
      expect(result.events).toEqual([]);
      expect(result.error).toBeInstanceOf(ProviderError);
      expect(result.error).toMatchObject({
        category,
        retryable,
        provider: "openai-responses",
        connection: "primary",
        model: "gpt-test",
        attempt: 1,
        requestId: "req_err_1",
      });
      const serialized = inspect(result.error, { depth: 5 });
      expect(serialized).not.toContain("upstream-secret-message");
      expect(serialized).not.toContain("known-api-secret");
    },
  );

  it("supports nested error payloads and context hints on invalid_request", async () => {
    const nestedServer = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("error", {
                error: {
                  code: "invalid_api_key",
                  message: "bad key upstream-secret",
                },
              }),
            ],
          },
        },
      ],
    });
    const nested = await collectProvider(createProvider(nestedServer));
    expect(nested.error).toMatchObject({ category: "authentication" });

    const hintServer = await startServer({
      responses: [
        {
          sse: {
            events: [
              sse("error", {
                code: "invalid_request_error",
                message: "maximum context length exceeded",
              }),
            ],
          },
        },
      ],
    });
    const hinted = await collectProvider(createProvider(hintServer));
    expect(hinted.error).toMatchObject({ category: "context_length" });
  });

  it("classifies response.failed errors and rejects malformed failed responses", async () => {
    const server = await startServer({
      responses: [
        {
          headers: { "x-request-id": "req_failed_1" },
          sse: {
            events: [
              sse("response.failed", {
                response: {
                  status: "failed",
                  error: {
                    code: "server_error",
                    message: "failed-body-secret",
                  },
                },
              }),
            ],
          },
        },
        {
          sse: {
            events: [
              sse("response.failed", {
                response: { status: "failed" },
              }),
            ],
          },
        },
        {
          sse: {
            events: [
              sse("response.failed", {
                response: {
                  status: "completed",
                  error: { code: "server_error" },
                },
              }),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const classified = await collectProvider(provider);
    expect(classified.error).toMatchObject({
      category: "server",
      retryable: true,
      requestId: "req_failed_1",
    });
    expect(inspect(classified.error, { depth: 5 })).not.toContain(
      "failed-body-secret",
    );

    const missingError = await collectProvider(provider);
    expect(missingError.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });

    const mismatchedStatus = await collectProvider(provider);
    expect(mismatchedStatus.error).toMatchObject({
      category: "protocol",
    });
  });

  it("maps error categories consistently through the exported helper", () => {
    expect(mapOpenAIResponsesErrorCategory("", "authentication_error")).toBe(
      "authentication",
    );
    expect(
      mapOpenAIResponsesErrorCategory(
        "invalid_request_error",
        "",
        "prompt is too long",
      ),
    ).toBe("context_length");
    expect(mapOpenAIResponsesErrorCategory("unexpected", "")).toBe("protocol");
  });

  it("does not expose upstream error bodies or secrets on HTTP status failures", async () => {
    const server = await startServer({
      responses: [
        {
          status: 500,
          headers: { "x-request-id": "req_500" },
          body: "HTTP_BODY_SECRET",
        },
      ],
    });
    const provider = createProvider(server, { apiKey: "http-secret" });
    const result = await collectProvider(provider);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "server",
      retryable: true,
      status: 500,
      requestId: "req_500",
    });
    const serialized = inspect(result.error, { depth: 5 });
    expect(serialized).not.toContain("HTTP_BODY_SECRET");
    expect(serialized).not.toContain("http-secret");
  });
});
