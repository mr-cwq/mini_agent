import {
  createPermissionPolicy,
  MAX_MESSAGE_PROVIDER_METADATA_BYTES,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  MAX_REASONING_MESSAGE_BYTES,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderRequest,
  runAgent,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildOpenAIResponsesRequestBody,
  createOpenAIResponsesReasoningMetadata,
  MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
  mapOpenAIResponsesMessages,
  OPENAI_RESPONSES_CAPABILITIES,
  OPENAI_RESPONSES_REASONING_DIALECT_ID,
  OpenAIResponsesProvider,
  type OpenAIResponsesProviderOptions,
  selectOpenAIResponsesReasoningMetadata,
  validateOpenAIResponsesMessages,
} from "./openai-responses.js";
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

function sse(type: string, fields: Record<string, unknown> = {}): MockSseEvent {
  return { event: type, data: { type, ...fields } };
}

const DEFAULT_USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  total_tokens: 15,
};

const USAGE_EVENT = {
  type: "usage" as const,
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    source: "provider" as const,
  },
};

function outputTextPart(text: string) {
  return { type: "output_text", text, annotations: [] };
}

function messageItem(text: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [outputTextPart(text)],
    ...overrides,
  };
}

function reasoningItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "rs_1",
    type: "reasoning",
    summary: [{ type: "summary_text", text: "plan" }],
    encrypted_content: "enc_1",
    ...overrides,
  };
}

function functionCallItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "fc_1",
    type: "function_call",
    status: "completed",
    call_id: "call_1",
    name: "echo",
    arguments: '{"x":1}',
    ...overrides,
  };
}

function created(): MockSseEvent {
  return sse("response.created", {
    response: { id: "resp_1", status: "in_progress", output: [] },
  });
}

function completed(
  output: readonly unknown[],
  usage: Record<string, unknown> = DEFAULT_USAGE,
): MockSseEvent {
  return sse("response.completed", {
    response: { id: "resp_1", status: "completed", output, usage },
  });
}

function reasoningAdded(
  outputIndex: number,
  id = "rs_1",
  summary: readonly unknown[] = [],
): MockSseEvent {
  return sse("response.output_item.added", {
    output_index: outputIndex,
    item: { id, type: "reasoning", summary },
  });
}

function summaryPartAdded(
  outputIndex: number,
  summaryIndex = 0,
  itemId = "rs_1",
  text = "",
): MockSseEvent {
  return sse("response.reasoning_summary_part.added", {
    item_id: itemId,
    output_index: outputIndex,
    summary_index: summaryIndex,
    part: { type: "summary_text", text },
  });
}

function summaryDelta(
  outputIndex: number,
  delta: string,
  summaryIndex = 0,
  itemId = "rs_1",
): MockSseEvent {
  return sse("response.reasoning_summary_text.delta", {
    item_id: itemId,
    output_index: outputIndex,
    summary_index: summaryIndex,
    delta,
  });
}

function summaryTextDone(
  outputIndex: number,
  text: string,
  summaryIndex = 0,
  itemId = "rs_1",
): MockSseEvent {
  return sse("response.reasoning_summary_text.done", {
    item_id: itemId,
    output_index: outputIndex,
    summary_index: summaryIndex,
    text,
  });
}

function summaryPartDone(
  outputIndex: number,
  text: string,
  summaryIndex = 0,
  itemId = "rs_1",
): MockSseEvent {
  return sse("response.reasoning_summary_part.done", {
    item_id: itemId,
    output_index: outputIndex,
    summary_index: summaryIndex,
    part: { type: "summary_text", text },
  });
}

function messageEvents(
  outputIndex: number,
  text: string,
  itemId = "msg_1",
  deltas: readonly string[] = [text],
): MockSseEvent[] {
  const item = messageItem(text, { id: itemId });
  return [
    sse("response.output_item.added", {
      output_index: outputIndex,
      item: {
        id: itemId,
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: [],
      },
    }),
    sse("response.content_part.added", {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: outputTextPart(""),
    }),
    ...deltas.map((delta) =>
      sse("response.output_text.delta", {
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        delta,
      }),
    ),
    sse("response.output_text.done", {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      text,
    }),
    sse("response.content_part.done", {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: outputTextPart(text),
    }),
    sse("response.output_item.done", { output_index: outputIndex, item }),
  ];
}

function reasoningStreamEvents(
  options: {
    readonly id?: string;
    readonly summary?: string;
    readonly deltas?: readonly string[];
    readonly encryptedContent?: string;
  } = {},
): MockSseEvent[] {
  const id = options.id ?? "rs_1";
  const summary = options.summary ?? "plan";
  const deltas = options.deltas ?? (summary === "" ? [] : [summary]);
  const item = reasoningItem({
    id,
    summary: [{ type: "summary_text", text: summary }],
    encrypted_content: options.encryptedContent ?? "enc_1",
  });
  return [
    created(),
    reasoningAdded(0, id),
    summaryPartAdded(0, 0, id),
    ...deltas.map((delta) => summaryDelta(0, delta, 0, id)),
    summaryTextDone(0, summary, 0, id),
    summaryPartDone(0, summary, 0, id),
    sse("response.output_item.done", { output_index: 0, item }),
    completed([item]),
  ];
}

function expectedReasoningMetadata(
  model = "gpt-test",
  adapter = "openai-responses",
  itemId = "rs_1",
  encryptedContent = "enc_1",
) {
  return [
    {
      adapter,
      model,
      connection: adapter,
      data: {
        kind: "reasoning",
        dialect: OPENAI_RESPONSES_REASONING_DIALECT_ID,
        itemId,
        encryptedContent,
      },
    },
  ];
}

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
    ...(options.name !== undefined ? { name: options.name } : {}),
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

function metadataFor(
  overrides: {
    readonly adapter?: string;
    readonly model?: string;
    readonly connection?: string;
    readonly kind?: unknown;
    readonly dialect?: unknown;
    readonly itemId?: unknown;
    readonly encryptedContent?: unknown;
  } = {},
): ProviderMetadata {
  return [
    {
      adapter: overrides.adapter ?? "openai-responses",
      model: overrides.model ?? "gpt-test",
      connection:
        overrides.connection ?? overrides.adapter ?? "openai-responses",
      data: {
        kind: overrides.kind ?? "reasoning",
        dialect: overrides.dialect ?? OPENAI_RESPONSES_REASONING_DIALECT_ID,
        itemId: overrides.itemId ?? "rs_valid",
        encryptedContent: overrides.encryptedContent ?? "enc_valid",
      },
    },
  ] as unknown as ProviderMetadata;
}

describe("OpenAI Responses reasoning capabilities and metadata helpers", () => {
  it("advertises reasoning blocks, signatures, and summaries", () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.reasoning).toEqual({
      blocks: true,
      signatures: true,
      summaries: true,
    });
  });

  it("creates and selects only exact adapter/model-bound reasoning metadata", () => {
    const target = {
      adapter: "openai-responses",
      model: "gpt-test",
      connection: "openai-responses",
    };
    const metadata = createOpenAIResponsesReasoningMetadata(target, {
      itemId: "rs_1",
      encryptedContent: "enc_1",
    });
    expect(metadata).toEqual(expectedReasoningMetadata());
    expect(selectOpenAIResponsesReasoningMetadata(metadata, target)).toEqual([
      { itemId: "rs_1", encryptedContent: "enc_1" },
    ]);

    for (const candidate of [
      metadataFor({ adapter: "other-adapter" }),
      metadataFor({ model: "gpt-other" }),
      metadataFor({ kind: "thinking" }),
      metadataFor({ dialect: "other-dialect" }),
      metadataFor({ itemId: "" }),
      metadataFor({ itemId: "   " }),
      metadataFor({ encryptedContent: "" }),
      metadataFor({ encryptedContent: "   " }),
      metadataFor({ encryptedContent: 5 }),
      [
        {
          adapter: "openai-responses",
          model: "gpt-test",
          data: "not-an-object",
        },
      ] as unknown as ProviderMetadata,
      [null] as unknown as ProviderMetadata,
      "not-an-array" as unknown as ProviderMetadata,
      metadataFor({
        encryptedContent: `marker-${"x".repeat(MAX_PROVIDER_METADATA_ENTRY_BYTES)}`,
      }),
    ]) {
      expect(selectOpenAIResponsesReasoningMetadata(candidate, target)).toEqual(
        [],
      );
    }
    expect(selectOpenAIResponsesReasoningMetadata(undefined, target)).toEqual(
      [],
    );
    expect(
      selectOpenAIResponsesReasoningMetadata(metadata, {
        adapter: "",
        model: "gpt-test",
        connection: "openai-responses",
      }),
    ).toEqual([]);
    expect(
      selectOpenAIResponsesReasoningMetadata(metadata, {
        adapter: "openai-responses",
        model: "",
        connection: "openai-responses",
      }),
    ).toEqual([]);
  });

  it("validates assistant reasoning parts but ignores metadata shape and size during preflight", () => {
    expect(
      validateOpenAIResponsesMessages([
        msg("user", [{ type: "text", text: "hi" }]),
        msg("assistant", [
          { type: "reasoning", text: "note", summary: "brief" },
          { type: "text", text: "answer" },
        ]),
        msg("assistant", [
          { type: "reasoning", providerMetadata: metadataFor({ itemId: 5 }) },
        ]),
      ]),
    ).toEqual([]);

    expect(
      validateOpenAIResponsesMessages([
        msg("user", [{ type: "reasoning", text: "nope" }]),
      ]),
    ).toEqual([
      expect.objectContaining({
        path: "messages.0.parts.0",
        code: "invalid_request",
      }),
    ]);

    expect(
      validateOpenAIResponsesMessages([
        msg("assistant", [{ type: "reasoning", text: 5, summary: false }]),
      ]),
    ).toEqual([
      expect.objectContaining({
        path: "messages.0.parts.0.text",
        code: "invalid_request",
      }),
      expect.objectContaining({
        path: "messages.0.parts.0.summary",
        code: "invalid_request",
      }),
    ]);
  });
});

describe("OpenAI Responses reasoning streaming", () => {
  it("streams summary deltas and emits adapter/model-bound reasoning_end metadata", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: reasoningStreamEvents({
              summary: "Thinking",
              deltas: ["Th", "ink", "ing"],
              encryptedContent: "enc_round",
            }),
          },
        },
      ],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "Th" },
      { type: "reasoning_delta", text: "ink" },
      { type: "reasoning_delta", text: "ing" },
      {
        type: "reasoning_end",
        providerMetadata: expectedReasoningMetadata(
          "gpt-test",
          "openai-responses",
          "rs_1",
          "enc_round",
        ),
      },
      USAGE_EVENT,
      { type: "done", finishReason: "stop", rawFinishReason: "completed" },
    ]);
  });

  it("emits missing summary deltas from done snapshots and terminal snapshots", async () => {
    const fromDone = await startServer({
      responses: [
        {
          sse: {
            events: [
              created(),
              reasoningAdded(0),
              summaryPartAdded(0),
              summaryTextDone(0, "Snapshot plan"),
              summaryPartDone(0, "Snapshot plan"),
              sse("response.output_item.done", {
                output_index: 0,
                item: reasoningItem({
                  summary: [{ type: "summary_text", text: "Snapshot plan" }],
                }),
              }),
              completed([
                reasoningItem({
                  summary: [{ type: "summary_text", text: "Snapshot plan" }],
                }),
              ]),
            ],
          },
        },
      ],
    });
    const doneResult = await collectProvider(createProvider(fromDone));
    expect(doneResult.error).toBeUndefined();
    expect(doneResult.events).toEqual([
      { type: "reasoning_delta", text: "Snapshot plan" },
      {
        type: "reasoning_end",
        providerMetadata: expectedReasoningMetadata(),
      },
      USAGE_EVENT,
      { type: "done", finishReason: "stop", rawFinishReason: "completed" },
    ]);

    const terminal = await startServer({
      responses: [
        {
          sse: {
            events: [
              created(),
              completed([
                reasoningItem({
                  summary: [{ type: "summary_text", text: "Terminal plan" }],
                  encrypted_content: "enc_terminal",
                }),
              ]),
            ],
          },
        },
      ],
    });
    const terminalResult = await collectProvider(createProvider(terminal));
    expect(terminalResult.error).toBeUndefined();
    expect(terminalResult.events).toEqual([
      { type: "reasoning_delta", text: "Terminal plan" },
      {
        type: "reasoning_end",
        providerMetadata: expectedReasoningMetadata(
          "gpt-test",
          "openai-responses",
          "rs_1",
          "enc_terminal",
        ),
      },
      USAGE_EVENT,
      { type: "done", finishReason: "stop", rawFinishReason: "completed" },
    ]);
  });

  it("ignores raw reasoning text events for forward compatibility", async () => {
    const events = reasoningStreamEvents({ summary: "summary" });
    events.splice(
      2,
      0,
      sse("response.reasoning_text.delta", {
        item_id: "rs_1",
        output_index: 0,
        delta: "RAW-REASONING-SECRET",
      }),
      sse("response.reasoning_text.done", {
        item_id: "rs_1",
        output_index: 0,
        text: "RAW-REASONING-SECRET",
      }),
    );
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collectProvider(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "summary" },
      {
        type: "reasoning_end",
        providerMetadata: expectedReasoningMetadata(),
      },
      USAGE_EVENT,
      { type: "done", finishReason: "stop", rawFinishReason: "completed" },
    ]);
  });

  it("preserves output item order with reasoning, text, and function calls", async () => {
    const reasoning = reasoningItem({
      summary: [{ type: "summary_text", text: "think" }],
    });
    const message = messageItem("answer");
    const call = functionCallItem();
    const streamedEvents = [
      created(),
      reasoningAdded(0),
      summaryPartAdded(0),
      summaryDelta(0, "think"),
      summaryTextDone(0, "think"),
      summaryPartDone(0, "think"),
      sse("response.output_item.done", {
        output_index: 0,
        item: reasoning,
      }),
      ...messageEvents(1, "answer"),
      sse("response.output_item.added", {
        output_index: 2,
        item: { ...call, status: "in_progress", arguments: "" },
      }),
      sse("response.function_call_arguments.delta", {
        output_index: 2,
        delta: '{"x":1}',
      }),
      sse("response.function_call_arguments.done", {
        output_index: 2,
        arguments: '{"x":1}',
      }),
      sse("response.output_item.done", { output_index: 2, item: call }),
      completed([reasoning, message, call]),
    ];
    const streamedServer = await startServer({
      responses: [{ sse: { events: streamedEvents } }],
    });
    const streamed = await collectProvider(createProvider(streamedServer));
    expect(streamed.error).toBeUndefined();
    expect(streamed.events).toEqual([
      { type: "reasoning_delta", text: "think" },
      {
        type: "reasoning_end",
        providerMetadata: expectedReasoningMetadata(),
      },
      { type: "text_delta", text: "answer" },
      {
        type: "tool_call_delta",
        index: 2,
        id: "call_1",
        name: "echo",
      },
      {
        type: "tool_call_delta",
        index: 2,
        argumentsDelta: '{"x":1}',
      },
      {
        type: "tool_call_end",
        index: 2,
        id: "call_1",
        name: "echo",
        arguments: '{"x":1}',
      },
      USAGE_EVENT,
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "completed",
      },
    ]);

    const snapshotServer = await startServer({
      responses: [
        {
          sse: {
            events: [created(), completed([reasoning, message, call])],
          },
        },
      ],
    });
    const snapshot = await collectProvider(createProvider(snapshotServer));
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.events).toEqual([
      { type: "reasoning_delta", text: "think" },
      {
        type: "reasoning_end",
        providerMetadata: expectedReasoningMetadata(),
      },
      { type: "text_delta", text: "answer" },
      {
        type: "tool_call_delta",
        index: 2,
        id: "call_1",
        name: "echo",
        argumentsDelta: '{"x":1}',
      },
      {
        type: "tool_call_end",
        index: 2,
        id: "call_1",
        name: "echo",
        arguments: '{"x":1}',
      },
      USAGE_EVENT,
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "completed",
      },
    ]);
    expect(snapshot.events).not.toContainEqual(
      expect.objectContaining({ type: "reasoning_delta", text: "plan" }),
    );
  });

  it("binds metadata to the provider adapter name when configured", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: reasoningStreamEvents({ summary: "custom" }),
          },
        },
      ],
    });
    const provider = createProvider(server, {
      name: "custom-responses",
    });
    const result = await collectProvider(
      provider,
      baseRequest({
        providerOptions: {
          "custom-responses": { reasoning: { effort: "high" } },
        },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(
      server.requests[0]?.json<Record<string, unknown>>()?.reasoning,
    ).toEqual({ effort: "high" });
    expect(result.events).toContainEqual({
      type: "reasoning_end",
      providerMetadata: expectedReasoningMetadata(
        "gpt-test",
        "custom-responses",
      ),
    });
  });

  it("fails closed on malformed reasoning stream state", async () => {
    const baseAdded = [created(), reasoningAdded(0), summaryPartAdded(0)];
    const cases: Array<{ name: string; events: MockSseEvent[] }> = [
      {
        name: "summary delta for unknown item",
        events: [created(), summaryDelta(0, "orphan")],
      },
      {
        name: "summary delta for unknown part",
        events: [created(), summaryAddedOnly(0), summaryDelta(0, "x", 1)],
      },
      {
        name: "duplicate summary part index",
        events: [
          created(),
          reasoningAdded(0),
          summaryPartAdded(0),
          summaryPartAdded(0),
        ],
      },
      {
        name: "summary part for message output item",
        events: [created(), ...messageEvents(0, "text"), summaryPartAdded(0)],
      },
      {
        name: "invalid summary part type",
        events: [
          created(),
          reasoningAdded(0),
          sse("response.reasoning_summary_part.added", {
            item_id: "rs_1",
            output_index: 0,
            summary_index: 0,
            part: { type: "text", text: "" },
          }),
        ],
      },
      {
        name: "non-string summary part text",
        events: [
          created(),
          reasoningAdded(0),
          sse("response.reasoning_summary_part.added", {
            item_id: "rs_1",
            output_index: 0,
            summary_index: 0,
            part: { type: "summary_text", text: 5 },
          }),
        ],
      },
      {
        name: "non-string summary delta",
        events: [
          ...baseAdded,
          sse("response.reasoning_summary_text.delta", {
            item_id: "rs_1",
            output_index: 0,
            summary_index: 0,
            delta: 5,
          }),
        ],
      },
      {
        name: "delta after summary text done",
        events: [
          ...baseAdded,
          summaryTextDone(0, "done"),
          summaryDelta(0, "late"),
        ],
      },
      {
        name: "conflicting summary text snapshot",
        events: [
          ...baseAdded,
          summaryDelta(0, "secret-summary"),
          summaryTextDone(0, "other"),
        ],
      },
      {
        name: "conflicting summary part snapshot",
        events: [
          ...baseAdded,
          summaryDelta(0, "secret-summary"),
          summaryPartDone(0, "other"),
        ],
      },
      {
        name: "output item done missing streamed summary part",
        events: [
          ...baseAdded,
          summaryDelta(0, "secret-summary"),
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({ summary: [] }),
          }),
        ],
      },
      {
        name: "output item done conflicting summary",
        events: [
          ...baseAdded,
          summaryDelta(0, "secret-summary"),
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({
              summary: [{ type: "summary_text", text: "other" }],
            }),
          }),
        ],
      },
      {
        name: "output item done missing id",
        events: [
          ...baseAdded,
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({ id: undefined }),
          }),
        ],
      },
      {
        name: "output item done missing encrypted_content",
        events: [
          ...baseAdded,
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({ encrypted_content: undefined }),
          }),
        ],
      },
      {
        name: "output item done empty encrypted_content",
        events: [
          ...baseAdded,
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({ encrypted_content: "   " }),
          }),
        ],
      },
      {
        name: "output item done non-string encrypted_content",
        events: [
          ...baseAdded,
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({ encrypted_content: 5 }),
          }),
        ],
      },
      {
        name: "terminal reasoning missing encrypted_content",
        events: [
          created(),
          completed([reasoningItem({ encrypted_content: undefined })]),
        ],
      },
      {
        name: "terminal reasoning missing id",
        events: [created(), completed([reasoningItem({ id: undefined })])],
      },
      {
        name: "terminal reasoning conflicts with completed item",
        events: [
          created(),
          reasoningAdded(0),
          summaryPartAdded(0),
          summaryDelta(0, "abc"),
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({
              summary: [{ type: "summary_text", text: "abc" }],
            }),
          }),
          completed([
            reasoningItem({
              summary: [{ type: "summary_text", text: "xyz" }],
            }),
          ]),
        ],
      },
      {
        name: "event after output item done",
        events: [
          created(),
          reasoningAdded(0),
          summaryPartAdded(0),
          sse("response.output_item.done", {
            output_index: 0,
            item: reasoningItem({
              summary: [{ type: "summary_text", text: "" }],
            }),
          }),
          summaryDelta(0, "late"),
        ],
      },
      {
        name: "summary index out of range",
        events: [
          created(),
          reasoningAdded(0),
          sse("response.reasoning_summary_part.added", {
            item_id: "rs_1",
            output_index: 0,
            summary_index: 1024,
            part: { type: "summary_text", text: "" },
          }),
        ],
      },
      {
        name: "output index out of range",
        events: [created(), reasoningAdded(MAX_OPENAI_RESPONSES_OUTPUT_ITEMS)],
      },
    ];

    for (const scenario of cases) {
      const server = await startServer({
        responses: [{ sse: { events: scenario.events } }],
      });
      const result = await collectProvider(createProvider(server));
      expect(result.error, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
      });
      if (result.error instanceof Error) {
        expect(result.error.message, scenario.name).not.toContain(
          "secret-summary",
        );
      }
    }
  });

  it("enforces reasoning summary, metadata entry, cumulative metadata, and output item bounds", async () => {
    const overSummaryServer = await startServer({
      responses: [
        {
          sse: {
            events: [
              created(),
              reasoningAdded(0),
              summaryPartAdded(0),
              summaryDelta(0, "a".repeat(600 * 1024)),
              summaryDelta(0, "b".repeat(600 * 1024)),
            ],
          },
        },
      ],
    });
    const overSummary = await collectProvider(
      createProvider(overSummaryServer),
    );
    expect(overSummary.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    if (overSummary.error instanceof Error) {
      expect(overSummary.error.message).toContain(
        "accumulated reasoning summary",
      );
      expect(overSummary.error.message).not.toContain("aaaa");
    }
    expect(MAX_REASONING_MESSAGE_BYTES).toBe(1024 * 1024);

    const secretMarker = "TOP-SECRET-ENCRYPTED-CONTENT-";
    const oversizedEntryServer = await startServer({
      responses: [
        {
          sse: {
            events: reasoningStreamEvents({
              encryptedContent: `${secretMarker}${"x".repeat(MAX_PROVIDER_METADATA_ENTRY_BYTES)}`,
            }),
          },
        },
      ],
    });
    const oversizedEntry = await collectProvider(
      createProvider(oversizedEntryServer),
    );
    expect(oversizedEntry.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    if (oversizedEntry.error instanceof Error) {
      expect(oversizedEntry.error.message).toContain("maximum entry size");
      expect(oversizedEntry.error.message).not.toContain(secretMarker);
    }

    const perItemEncrypted = `e-${"y".repeat(250 * 1024)}`;
    const cumulativeEvents: MockSseEvent[] = [created()];
    for (let index = 0; index < 5; index += 1) {
      const id = `rs_${index}`;
      cumulativeEvents.push(
        reasoningAdded(index, id),
        sse("response.output_item.done", {
          output_index: index,
          item: reasoningItem({
            id,
            summary: [],
            encrypted_content: perItemEncrypted,
          }),
        }),
      );
    }
    const cumulativeServer = await startServer({
      responses: [{ sse: { events: cumulativeEvents } }],
    });
    const cumulative = await collectProvider(createProvider(cumulativeServer));
    expect(cumulative.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    if (cumulative.error instanceof Error) {
      expect(cumulative.error.message).toContain(
        "maximum response metadata size",
      );
    }
    expect(MAX_MESSAGE_PROVIDER_METADATA_BYTES).toBe(1024 * 1024);

    const tooManyServer = await startServer({
      responses: [
        {
          sse: {
            events: [
              created(),
              completed(
                Array.from(
                  { length: MAX_OPENAI_RESPONSES_OUTPUT_ITEMS + 1 },
                  () => ({}),
                ),
              ),
            ],
          },
        },
      ],
    });
    const tooMany = await collectProvider(createProvider(tooManyServer));
    expect(tooMany.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });
});

function summaryAddedOnly(outputIndex: number, itemId = "rs_1"): MockSseEvent {
  return sse("response.output_item.added", {
    output_index: outputIndex,
    item: { id: itemId, type: "reasoning", summary: [] },
  });
}

describe("OpenAI Responses reasoning history replay", () => {
  it("round-trips reasoning through session history preserving item order and never replaying summary text", async () => {
    const reasoning = reasoningItem({
      id: "rs_round",
      summary: [{ type: "summary_text", text: "reasoning-secret-plan" }],
      encrypted_content: "enc_round",
    });
    const message = messageItem("Final answer");
    const firstEvents = [
      created(),
      reasoningAdded(0, "rs_round"),
      summaryPartAdded(0, 0, "rs_round"),
      summaryDelta(0, "reasoning-secret-plan", 0, "rs_round"),
      summaryTextDone(0, "reasoning-secret-plan", 0, "rs_round"),
      summaryPartDone(0, "reasoning-secret-plan", 0, "rs_round"),
      sse("response.output_item.done", {
        output_index: 0,
        item: reasoning,
      }),
      ...messageEvents(1, "Final answer"),
      completed([reasoning, message]),
    ];
    const server = await startServer({
      responses: [
        { sse: { events: firstEvents } },
        {
          sse: {
            events: [
              created(),
              ...messageEvents(0, "Second"),
              completed([messageItem("Second")]),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const execution = {
      provider,
      model: "gpt-test",
      permissions: createPermissionPolicy("auto"),
      workspaceRoot: process.cwd(),
      maxSteps: 1,
    };
    const first = await runAgent("first", { execution, tools: [] });
    expect(first.reason).toBe("completed");
    const assistant = first.messages.at(-1);
    expect(assistant?.parts).toEqual([
      expect.objectContaining({
        type: "reasoning",
        text: "reasoning-secret-plan",
        providerMetadata: expectedReasoningMetadata(
          "gpt-test",
          "openai-responses",
          "rs_round",
          "enc_round",
        ),
      }),
      expect.objectContaining({ type: "text", text: "Final answer" }),
    ]);

    const second = await runAgent("second", {
      execution,
      tools: [],
      initialMessages: first.messages,
    });
    expect(second.reason).toBe("completed");
    const body = server.requests[1]?.json<Record<string, unknown>>();
    expect(body?.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "first" }],
      },
      {
        type: "reasoning",
        id: "rs_round",
        summary: [],
        encrypted_content: "enc_round",
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Final answer" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "second" }],
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("reasoning-secret-plan");
  });

  it("strips foreign, mismatched, unbound, malformed, and oversized reasoning while keeping text and tools", async () => {
    const oversized = `oversized-secret-${"z".repeat(
      MAX_PROVIDER_METADATA_ENTRY_BYTES,
    )}`;
    const messages = [
      msg("user", [{ type: "text", text: "hi" }]),
      msg("assistant", [
        { type: "text", text: "intro" },
        {
          type: "reasoning",
          text: "valid reasoning text stays local",
          providerMetadata: metadataFor({
            itemId: "rs_valid",
            encryptedContent: "enc_valid",
          }),
        },
        { type: "text", text: "after-r1" },
        {
          type: "reasoning",
          text: "foreign secret",
          providerMetadata: metadataFor({
            adapter: "other-adapter",
            itemId: "rs_foreign",
          }),
        },
        { type: "text", text: "after-foreign" },
        {
          type: "reasoning",
          text: "mismatch secret",
          providerMetadata: metadataFor({
            model: "gpt-other",
            itemId: "rs_mismatch",
          }),
        },
        { type: "reasoning", text: "unbound secret" },
        {
          type: "reasoning",
          text: "malformed secret",
          providerMetadata: metadataFor({
            kind: "thinking",
            itemId: "rs_malformed",
          }),
        },
        {
          type: "reasoning",
          text: "oversized secret",
          providerMetadata: metadataFor({
            itemId: "rs_oversized",
            encryptedContent: oversized,
          }),
        },
        { type: "text", text: "before-call" },
        {
          type: "tool_call",
          id: "call_1",
          name: "echo",
          arguments: '{"x":1}',
        },
      ]),
      msg("tool", [
        {
          type: "tool_result",
          toolCallId: "call_1",
          content: "ok",
          isError: false,
        },
      ]),
    ];
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              created(),
              ...messageEvents(0, "ok"),
              completed([messageItem("ok")]),
            ],
          },
        },
      ],
    });
    const result = await collectProvider(
      createProvider(server),
      baseRequest({ messages }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>();
    expect(body?.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hi" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "intro" }],
      },
      {
        type: "reasoning",
        id: "rs_valid",
        summary: [],
        encrypted_content: "enc_valid",
      },
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "after-r1" },
          { type: "output_text", text: "after-foreign" },
          { type: "output_text", text: "before-call" },
        ],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "echo",
        arguments: '{"x":1}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "ok",
      },
    ]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("valid reasoning text stays local");
    expect(serialized).not.toContain("foreign secret");
    expect(serialized).not.toContain("oversized-secret");
  });

  it("uses exact adapter/model options, message-level fallback, and de-duplicates replay ids", () => {
    const messages = [
      msg("user", [{ type: "text", text: "hi" }]),
      msg("assistant", [
        {
          type: "reasoning",
          text: "one",
          providerMetadata: metadataFor({
            itemId: "rs_dup",
            encryptedContent: "enc_a",
          }),
        },
        {
          type: "reasoning",
          text: "duplicate",
          providerMetadata: metadataFor({
            itemId: "rs_dup",
            encryptedContent: "enc_b",
          }),
        },
      ]),
      {
        role: "assistant",
        providerMetadata: metadataFor({
          itemId: "rs_message",
          encryptedContent: "enc_message",
        }),
        parts: [
          { type: "reasoning", text: "fallback" },
          {
            type: "reasoning",
            text: "part-level foreign is authoritative",
            providerMetadata: metadataFor({ adapter: "other-adapter" }),
          },
        ],
      },
    ] as unknown as ProviderRequest["messages"];
    expect(mapOpenAIResponsesMessages(messages, { model: "gpt-test" })).toEqual(
      [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
        },
        {
          type: "reasoning",
          id: "rs_dup",
          summary: [],
          encrypted_content: "enc_a",
        },
        {
          type: "reasoning",
          id: "rs_message",
          summary: [],
          encrypted_content: "enc_message",
        },
      ],
    );

    const customMessages = [
      msg("user", [{ type: "text", text: "hi" }]),
      msg("assistant", [
        {
          type: "reasoning",
          text: "custom",
          providerMetadata: metadataFor({
            adapter: "custom-responses",
            itemId: "rs_custom",
            encryptedContent: "enc_custom",
          }),
        },
        {
          type: "reasoning",
          text: "default adapter",
          providerMetadata: metadataFor({
            itemId: "rs_default",
            encryptedContent: "enc_default",
          }),
        },
      ]),
    ] as unknown as ProviderRequest["messages"];
    const customRequest = baseRequest({ messages: customMessages });
    expect(
      mapOpenAIResponsesMessages(customMessages, {
        adapterName: "custom-responses",
        model: "gpt-test",
      }),
    ).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hi" }],
      },
      {
        type: "reasoning",
        id: "rs_custom",
        summary: [],
        encrypted_content: "enc_custom",
      },
    ]);
    expect(
      buildOpenAIResponsesRequestBody(customRequest, {
        adapterName: "custom-responses",
      }).input,
    ).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hi" }],
      },
      {
        type: "reasoning",
        id: "rs_custom",
        summary: [],
        encrypted_content: "enc_custom",
      },
    ]);
  });

  it("drops reasoning when a message's combined metadata exceeds 1 MiB", () => {
    const largeEncrypted = `e-${"y".repeat(250 * 1024)}`;
    const reasoningParts = Array.from({ length: 5 }, (_, index) => ({
      type: "reasoning",
      text: `secret-${index}`,
      providerMetadata: metadataFor({
        itemId: `rs_${index}`,
        encryptedContent: largeEncrypted,
      }),
    }));
    const messages = [
      msg("user", [{ type: "text", text: "hi" }]),
      msg("assistant", [{ type: "text", text: "visible" }, ...reasoningParts]),
    ] as unknown as ProviderRequest["messages"];
    expect(mapOpenAIResponsesMessages(messages, { model: "gpt-test" })).toEqual(
      [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "visible" }],
        },
      ],
    );
  });

  it("falls back to message metadata when part metadata is empty", () => {
    const messageMetadata = metadataFor({
      itemId: "rs_message_empty_part",
      encryptedContent: "enc_message_empty_part",
    });
    const messages = [
      msg("user", [{ type: "text", text: "hi" }]),
      {
        role: "assistant",
        providerMetadata: messageMetadata,
        parts: [
          {
            type: "reasoning",
            text: "effective message metadata",
            providerMetadata: [],
          },
        ],
      },
    ] as unknown as ProviderRequest["messages"];
    expect(mapOpenAIResponsesMessages(messages, { model: "gpt-test" })).toEqual(
      [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
        },
        {
          type: "reasoning",
          id: "rs_message_empty_part",
          summary: [],
          encrypted_content: "enc_message_empty_part",
        },
      ],
    );
  });
});
