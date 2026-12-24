import { inspect } from "node:util";
import {
  MAX_CITATION_TITLE_LENGTH,
  MAX_CITATION_URL_LENGTH,
  MAX_CITATIONS_PER_MESSAGE,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  OPENAI_RESPONSES_CAPABILITIES,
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

function sequenced(events: readonly MockSseEvent[]): MockSseEvent[] {
  return events.map((event, index) => ({
    ...event,
    data: {
      ...(event.data as Record<string, unknown>),
      sequence_number: index,
    },
  }));
}

const USAGE = { input_tokens: 2, output_tokens: 1 };
const USAGE_EVENT: ProviderEvent = {
  type: "usage",
  usage: {
    inputTokens: 2,
    outputTokens: 1,
    totalTokens: 3,
    source: "provider",
  },
};
const DONE_EVENT: ProviderEvent = {
  type: "done",
  finishReason: "stop",
  rawFinishReason: "completed",
};

function baseRequest(): ProviderRequest {
  return {
    model: "gpt-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
  };
}

function createProvider(
  server: MockProviderServer,
  options: Partial<OpenAIResponsesProviderOptions> = {},
): OpenAIResponsesProvider {
  return new OpenAIResponsesProvider({
    baseURL: `${server.url}/v1`,
    apiKey: "test-api-key",
    ...options,
  });
}

async function collect(
  provider: { stream(request: ProviderRequest): AsyncIterable<ProviderEvent> },
  request: ProviderRequest = baseRequest(),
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

function textPart(text: string, annotations?: unknown) {
  return {
    type: "output_text",
    text,
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

function messageItem(
  text: string,
  annotations: unknown = [],
): Record<string, unknown> {
  return {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [textPart(text, annotations)],
  };
}

function createdEvent(): MockSseEvent {
  return sse("response.created", {
    response: { id: "resp_1", status: "in_progress" },
  });
}

function itemAddedEvent(): MockSseEvent {
  return sse("response.output_item.added", {
    output_index: 0,
    item: {
      id: "msg_1",
      type: "message",
      status: "in_progress",
      role: "assistant",
      content: [],
    },
  });
}

function partAddedEvent(
  part: Record<string, unknown> = textPart(""),
): MockSseEvent {
  return sse("response.content_part.added", {
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    part,
  });
}

function deltaEvent(delta: string): MockSseEvent {
  return sse("response.output_text.delta", {
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta,
    logprobs: [],
  });
}

function annotationEvent(
  annotation: unknown,
  overrides: Record<string, unknown> = {},
): MockSseEvent {
  return sse("response.output_text.annotation.added", {
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    annotation_index: 0,
    annotation,
    ...overrides,
  });
}

function textDoneEvent(text: string): MockSseEvent {
  return sse("response.output_text.done", {
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    text,
    logprobs: [],
  });
}

function partDoneEvent(part: Record<string, unknown>): MockSseEvent {
  return sse("response.content_part.done", {
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    part,
  });
}

function itemDoneEvent(item: Record<string, unknown>): MockSseEvent {
  return sse("response.output_item.done", { output_index: 0, item });
}

function completedEvent(
  item: Record<string, unknown>,
  response: Record<string, unknown> = {},
): MockSseEvent {
  return sse("response.completed", {
    response: {
      id: "resp_1",
      status: "completed",
      output: [item],
      usage: USAGE,
      ...response,
    },
  });
}

describe("OpenAIResponses citation capabilities", () => {
  it("advertises citations on the default descriptor and factory providers", async () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.citations).toBe(true);

    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              completedEvent(messageItem("ok")),
            ]),
          },
        },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: { adapter: "openai-responses", baseURL: `${server.url}/v1` },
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
    expect(provider.capabilities?.citations).toBe(true);
  });

  it("narrows citations off through ProviderFactory while keeping text and usage", async () => {
    const citations = [
      {
        type: "url_citation",
        url: "https://example.com/a",
        title: "A",
        start_index: 0,
        end_index: 1,
      },
      { type: "url_citation", url: "https://example.com/b" },
    ];
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("Hel"),
              annotationEvent(citations[0]),
              deltaEvent("lo"),
              textDoneEvent("Hello"),
              partDoneEvent(textPart("Hello", [citations[1]])),
              itemDoneEvent(messageItem("Hello", citations)),
              completedEvent(messageItem("Hello", citations)),
            ]),
          },
        },
      ],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: { adapter: "openai-responses", baseURL: `${server.url}/v1` },
      },
      models: {
        main: {
          connection: "primary",
          model: "gpt-test",
          capabilityOverrides: { citations: false },
        },
      },
    });
    const factory = new ProviderFactory({
      config,
      env: { OPENAI_API_KEY: "factory-secret" },
    });
    const provider = await factory.createProvider("main");
    expect(provider.capabilities?.citations).toBe(false);

    const result = await collect(provider);
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
    expect(server.requests).toHaveLength(1);
  });
});

describe("OpenAIResponses citation normalization", () => {
  it("maps flat url_citation annotation events with validated offsets and optional fields without fetching URLs", async () => {
    const citationServer = await startServer();
    const opaqueUrl = `${citationServer.url}/source?token=opaque#frag`;
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("Hello"),
              annotationEvent({
                type: "url_citation",
                url: opaqueUrl,
                title: "First",
                start_index: 1,
                end_index: 4,
              }),
              annotationEvent({
                type: "url_citation",
                url: "https://example.com/no-offsets",
              }),
              annotationEvent({
                type: "url_citation",
                url: "https://example.com/only-start",
                start_index: 2,
              }),
              annotationEvent({
                type: "url_citation",
                url: "https://example.com/empty-title",
                title: "",
                start_index: 0,
                end_index: 0,
              }),
              textDoneEvent("Hello"),
              partDoneEvent(textPart("Hello", [])),
              itemDoneEvent(messageItem("Hello", [])),
              completedEvent(messageItem("Hello", [])),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hello" },
      {
        type: "citations",
        citations: [
          {
            url: opaqueUrl,
            title: "First",
            startIndex: 1,
            endIndex: 4,
          },
        ],
      },
      {
        type: "citations",
        citations: [{ url: "https://example.com/no-offsets" }],
      },
      {
        type: "citations",
        citations: [{ url: "https://example.com/only-start", startIndex: 2 }],
      },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/empty-title",
            startIndex: 0,
            endIndex: 0,
          },
        ],
      },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/responses");
    expect(citationServer.requests).toHaveLength(0);
  });

  it("merges annotation events and final snapshots with field-level dedupe in first-seen order", async () => {
    const shared = {
      type: "url_citation",
      url: "https://example.com/a",
      title: "A",
      start_index: 0,
      end_index: 1,
    };
    const b = { type: "url_citation", url: "https://example.com/b" };
    const c1 = {
      type: "url_citation",
      url: "https://example.com/c1",
      start_index: 1,
      end_index: 2,
    };
    const c2 = {
      type: "url_citation",
      url: "https://example.com/c2",
      title: "C2",
      start_index: 0,
      end_index: 0,
    };
    const d = {
      type: "url_citation",
      url: "https://example.com/d",
      title: "D",
      start_index: 2,
    };
    const e = {
      type: "url_citation",
      url: "https://example.com/e",
      start_index: 0,
      end_index: 3,
    };
    const f = {
      type: "url_citation",
      url: "https://example.com/f",
      title: "F",
      start_index: 3,
      end_index: 3,
    };
    const addedOnly = {
      type: "url_citation",
      url: "https://example.com/added-only",
    };
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(textPart("", [addedOnly])),
              deltaEvent("Hel"),
              annotationEvent(shared),
              annotationEvent(b),
              deltaEvent("lo"),
              textDoneEvent("Hello"),
              partDoneEvent(textPart("Hello", [shared, c1, c2, c1])),
              itemDoneEvent(messageItem("Hello", [b, c2, d])),
              completedEvent(messageItem("Hello", [shared, d, e, f, e])),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hel" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/a",
            title: "A",
            startIndex: 0,
            endIndex: 1,
          },
        ],
      },
      {
        type: "citations",
        citations: [{ url: "https://example.com/b" }],
      },
      { type: "text_delta", text: "lo" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/c1",
            startIndex: 1,
            endIndex: 2,
          },
          {
            url: "https://example.com/c2",
            title: "C2",
            startIndex: 0,
            endIndex: 0,
          },
        ],
      },
      {
        type: "citations",
        citations: [
          { url: "https://example.com/d", title: "D", startIndex: 2 },
        ],
      },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/e",
            startIndex: 0,
            endIndex: 3,
          },
          {
            url: "https://example.com/f",
            title: "F",
            startIndex: 3,
            endIndex: 3,
          },
        ],
      },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
  });

  it("emits terminal-only snapshot citations before usage and done", async () => {
    const annotation = {
      type: "url_citation",
      url: "https://example.com/terminal",
      title: "Terminal",
      start_index: 0,
      end_index: 8,
    };
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              completedEvent(messageItem("Snapshot answer", [annotation])),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Snapshot answer" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/terminal",
            title: "Terminal",
            startIndex: 0,
            endIndex: 8,
          },
        ],
      },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
  });

  it("emits terminal-only incomplete snapshot citations before usage and done", async () => {
    const annotation = {
      type: "url_citation",
      url: "https://example.com/incomplete",
    };
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              sse("response.incomplete", {
                response: {
                  id: "resp_1",
                  status: "incomplete",
                  output: [messageItem("Partial", [annotation])],
                  usage: USAGE,
                  incomplete_details: { reason: "max_output_tokens" },
                },
              }),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Partial" },
      {
        type: "citations",
        citations: [{ url: "https://example.com/incomplete" }],
      },
      USAGE_EVENT,
      {
        type: "done",
        finishReason: "length",
        rawFinishReason: "max_output_tokens",
      },
    ]);
  });

  it("drops annotations with invalid offset types or ranges from events and snapshots", async () => {
    const invalid = [
      {
        type: "url_citation",
        url: "https://example.com/neg-start",
        start_index: -1,
      },
      {
        type: "url_citation",
        url: "https://example.com/frac-end",
        end_index: 1.5,
      },
      {
        type: "url_citation",
        url: "https://example.com/string-start",
        start_index: "0",
      },
      {
        type: "url_citation",
        url: "https://example.com/order",
        start_index: 9,
        end_index: 2,
      },
      {
        type: "url_citation",
        url: "https://example.com/unsafe-end",
        end_index: Number.MAX_SAFE_INTEGER + 1,
      },
      {
        type: "url_citation",
        url: "https://example.com/null-start",
        start_index: null,
      },
      {
        type: "url_citation",
        url: "https://example.com/null-end",
        end_index: null,
      },
      {
        type: "url_citation",
        url: "https://example.com/bool-start",
        start_index: true,
      },
    ];
    const eventCitation = {
      type: "url_citation",
      url: "https://example.com/zero",
      start_index: 0,
      end_index: 0,
    };
    const snapshotCitation = {
      type: "url_citation",
      url: "https://example.com/snapshot",
      start_index: 3,
      end_index: 3,
    };
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("x"),
              ...invalid.map((annotation) => annotationEvent(annotation)),
              annotationEvent(eventCitation),
              textDoneEvent("x"),
              partDoneEvent(textPart("x", [...invalid, snapshotCitation])),
              itemDoneEvent(messageItem("x", invalid)),
              completedEvent(messageItem("x", [eventCitation, ...invalid])),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "x" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/zero",
            startIndex: 0,
            endIndex: 0,
          },
        ],
      },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/snapshot",
            startIndex: 3,
            endIndex: 3,
          },
        ],
      },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
  });

  it("drops unknown and malformed annotation entries without failing protocol", async () => {
    const malformed = [
      null,
      42,
      "https://example.com/string",
      [],
      {},
      { type: "file_citation", file_id: "file_1" },
      { url: "https://example.com/missing-type" },
      { type: "url_citation" },
      { type: "url_citation", url: "" },
      { type: "url_citation", url: 7 },
      {
        type: "url_citation",
        url_citation: { url: "https://example.com/nested" },
      },
      {
        type: "url_citation",
        url: "https://example.com/bad-title",
        title: 5,
      },
      {
        type: "url_citation",
        url: "https://example.com/null-title",
        title: null,
      },
      {
        type: "url_citation",
        url: `https://example.com/${"a".repeat(MAX_CITATION_URL_LENGTH)}`,
      },
      {
        type: "url_citation",
        url: "https://example.com/long-title",
        title: "t".repeat(MAX_CITATION_TITLE_LENGTH + 1),
      },
    ];
    const eventCitation = {
      type: "url_citation",
      url: "https://example.com/event",
      title: "Event",
      start_index: 0,
      end_index: 1,
      quote: "ignored",
    };
    const snapshotCitation = {
      type: "url_citation",
      url: "https://example.com/snapshot",
      extra_field: "ignored",
    };
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("ok"),
              ...malformed.map((annotation) => annotationEvent(annotation)),
              annotationEvent(eventCitation),
              textDoneEvent("ok"),
              partDoneEvent(textPart("ok", [...malformed, snapshotCitation])),
              itemDoneEvent(messageItem("ok", malformed)),
              completedEvent(messageItem("ok", malformed)),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "ok" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/event",
            title: "Event",
            startIndex: 0,
            endIndex: 1,
          },
        ],
      },
      {
        type: "citations",
        citations: [{ url: "https://example.com/snapshot" }],
      },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
  });

  it("tolerates non-array annotations fields and malformed annotation payloads", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("ok"),
              annotationEvent(null),
              annotationEvent("bad"),
              annotationEvent({ type: "unknown_kind" }),
              annotationEvent({ type: "url_citation", annotations: [] }),
              textDoneEvent("ok"),
              partDoneEvent({
                type: "output_text",
                text: "ok",
                annotations: { bad: true },
              }),
              itemDoneEvent({
                id: "msg_1",
                type: "message",
                role: "assistant",
                content: [
                  { type: "output_text", text: "ok", annotations: "bad" },
                ],
              }),
              completedEvent({
                id: "msg_1",
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok", annotations: 42 }],
              }),
            ]),
          },
        },
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("ok"),
              textDoneEvent("ok"),
              partDoneEvent({ type: "output_text", text: "ok" }),
              itemDoneEvent(messageItem("ok")),
              completedEvent(messageItem("ok")),
            ]),
          },
        },
      ],
    });
    const provider = createProvider(server);
    const first = await collect(provider);
    expect(first.error).toBeUndefined();
    expect(first.events).toEqual([
      { type: "text_delta", text: "ok" },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
    const second = await collect(provider);
    expect(second.error).toBeUndefined();
    expect(second.events).toEqual([
      { type: "text_delta", text: "ok" },
      USAGE_EVENT,
      DONE_EVENT,
    ]);
  });

  it("caps cumulative citations at MAX_CITATIONS_PER_MESSAGE across sources", async () => {
    const makeCitation = (index: number) => ({
      type: "url_citation",
      url: `https://example.com/${index}`,
    });
    const firstBatch = Array.from({ length: 200 }, (_, index) =>
      makeCitation(index),
    );
    const secondBatch = [
      ...Array.from({ length: 200 }, (_, index) => makeCitation(index)),
      ...Array.from({ length: 100 }, (_, index) => makeCitation(200 + index)),
    ];
    const terminalBatch = Array.from({ length: 100 }, (_, index) =>
      makeCitation(300 + index),
    );
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("ok"),
              textDoneEvent("ok"),
              partDoneEvent(textPart("ok", firstBatch)),
              itemDoneEvent(messageItem("ok", secondBatch)),
              completedEvent(messageItem("ok", terminalBatch)),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events.map((event) => event.type)).toEqual([
      "text_delta",
      "citations",
      "citations",
      "usage",
      "done",
    ]);
    const citationEvents = result.events.filter(
      (event): event is Extract<ProviderEvent, { type: "citations" }> =>
        event.type === "citations",
    );
    expect(citationEvents.map((event) => event.citations.length)).toEqual([
      200,
      MAX_CITATIONS_PER_MESSAGE - 200,
    ]);
    expect(citationEvents[0]?.citations[0]?.url).toBe("https://example.com/0");
    expect(citationEvents[0]?.citations[199]?.url).toBe(
      "https://example.com/199",
    );
    expect(citationEvents[1]?.citations[0]?.url).toBe(
      "https://example.com/200",
    );
    expect(citationEvents[1]?.citations.at(-1)?.url).toBe(
      "https://example.com/255",
    );
    const total = citationEvents.reduce(
      (sum, event) => sum + event.citations.length,
      0,
    );
    expect(total).toBe(MAX_CITATIONS_PER_MESSAGE);
  });

  it("caps a single oversized annotation batch at MAX_CITATIONS_PER_MESSAGE", async () => {
    const batch = Array.from(
      { length: MAX_CITATIONS_PER_MESSAGE + 44 },
      (_, index) => ({
        type: "url_citation",
        url: `https://example.com/single/${index}`,
      }),
    );
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("ok"),
              textDoneEvent("ok"),
              partDoneEvent(textPart("ok", batch)),
              itemDoneEvent(messageItem("ok", batch)),
              completedEvent(messageItem("ok", batch)),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events.map((event) => event.type)).toEqual([
      "text_delta",
      "citations",
      "usage",
      "done",
    ]);
    const citations = result.events.find(
      (event): event is Extract<ProviderEvent, { type: "citations" }> =>
        event.type === "citations",
    );
    expect(citations?.citations).toHaveLength(MAX_CITATIONS_PER_MESSAGE);
  });
});

describe("OpenAIResponses citation protocol and redaction", () => {
  it.each([
    [
      "unknown output item",
      {
        item_id: "msg_1",
        output_index: 4,
        content_index: 0,
        annotation: { type: "url_citation", url: "https://example.com/x" },
      },
    ],
    [
      "unknown content part",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: 3,
        annotation: { type: "url_citation", url: "https://example.com/x" },
      },
    ],
    [
      "invalid output_index",
      {
        item_id: "msg_1",
        output_index: -1,
        content_index: 0,
        annotation: { type: "url_citation", url: "https://example.com/x" },
      },
    ],
    [
      "invalid content_index",
      {
        item_id: "msg_1",
        output_index: 0,
        content_index: "zero",
        annotation: { type: "url_citation", url: "https://example.com/x" },
      },
    ],
    [
      "mismatched item id",
      {
        item_id: "msg_other",
        output_index: 0,
        content_index: 0,
        annotation: { type: "url_citation", url: "https://example.com/x" },
      },
    ],
  ])("fails protocol on annotation.added with %s", async (_name, fields) => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              sse("response.output_text.annotation.added", fields),
              textDoneEvent(""),
              partDoneEvent(textPart("", [])),
              itemDoneEvent(messageItem("", [])),
              completedEvent(messageItem("", [])),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("fails protocol on annotation.added for a completed output item", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("ok"),
              textDoneEvent("ok"),
              partDoneEvent(textPart("ok", [])),
              itemDoneEvent(messageItem("ok", [])),
              annotationEvent({
                type: "url_citation",
                url: "https://example.com/late",
              }),
              completedEvent(messageItem("ok", [])),
            ]),
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("keeps sequence_number validation intact for annotation events", async () => {
    const events = sequenced([
      createdEvent(),
      itemAddedEvent(),
      partAddedEvent(),
      annotationEvent({
        type: "url_citation",
        url: "https://example.com/seq",
      }),
      textDoneEvent(""),
      partDoneEvent(textPart("", [])),
      itemDoneEvent(messageItem("", [])),
      completedEvent(messageItem("", [])),
    ]);
    const annotation = events[3];
    const previous = events[2];
    if (
      annotation === undefined ||
      previous === undefined ||
      typeof annotation.data !== "object" ||
      annotation.data === null ||
      typeof previous.data !== "object" ||
      previous.data === null
    ) {
      throw new Error("expected sequenced annotation events");
    }
    (annotation.data as Record<string, unknown>).sequence_number = (
      previous.data as Record<string, unknown>
    ).sequence_number;
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("keeps error redaction and never fetches citation URLs on failed streams", async () => {
    const citationServer = await startServer();
    const citationUrl = `${citationServer.url}/secret-source?token=source-secret`;
    const server = await startServer({
      responses: [
        {
          headers: { "x-request-id": "req_citation_fail" },
          sse: {
            events: sequenced([
              createdEvent(),
              itemAddedEvent(),
              partAddedEvent(),
              deltaEvent("Hi"),
              annotationEvent({
                type: "url_citation",
                url: citationUrl,
                title: "Secret",
              }),
              sse("response.failed", {
                response: {
                  status: "failed",
                  error: {
                    code: "server_error",
                    message: `failed ${citationUrl} upstream-secret`,
                  },
                },
              }),
            ]),
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server, { apiKey: "api-secret" }),
    );
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "server",
      retryable: true,
      requestId: "req_citation_fail",
    });
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hi" },
      {
        type: "citations",
        citations: [{ url: citationUrl, title: "Secret" }],
      },
    ]);
    const serialized = inspect(result.error, { depth: 5 });
    expect(serialized).not.toContain("upstream-secret");
    expect(serialized).not.toContain("source-secret");
    expect(serialized).not.toContain("api-secret");
    expect(server.requests).toHaveLength(1);
    expect(citationServer.requests).toHaveLength(0);
  });
});
