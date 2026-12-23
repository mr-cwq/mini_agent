import { inspect } from "node:util";
import {
  MAX_CITATIONS_PER_MESSAGE,
  type ProviderBatchRequest,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTHROPIC_CAPABILITIES,
  AnthropicProvider,
  buildAnthropicBatchRequestBody,
  buildAnthropicRequestBody,
  normalizeAnthropicCitation,
  normalizeAnthropicCitations,
  parseAnthropicBatchResults,
  preflightAnthropicRequest,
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
  index: number,
  contentBlock: Record<string, unknown>,
): MockSseEvent {
  return {
    event: "content_block_start",
    data: { type: "content_block_start", index, content_block: contentBlock },
  };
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

function citationDelta(index: number, citation: unknown): MockSseEvent {
  return {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index,
      delta: { type: "citations_delta", citation },
    },
  };
}

function blockStop(index: number): MockSseEvent {
  return {
    event: "content_block_stop",
    data: { type: "content_block_stop", index },
  };
}

function messageDelta(stopReason = "end_turn"): MockSseEvent {
  return {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
    },
  };
}

function messageStop(): MockSseEvent {
  return { event: "message_stop", data: { type: "message_stop" } };
}

function okEvents(): MockSseEvent[] {
  return [
    messageStart(),
    blockStart(0, { type: "text", text: "" }),
    textDelta(0, "ok"),
    blockStop(0),
    messageDelta(),
    messageStop(),
  ];
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "claude-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 128,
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

function documentUrlPart(url: string) {
  return {
    type: "document" as const,
    source: { type: "url" as const, url },
  };
}

function imageUrlPart(url: string) {
  return {
    type: "image" as const,
    source: { type: "url" as const, url },
  };
}

const WEB_CITATION = {
  type: "web_search_result_location",
  url: "https://example.com/web",
  title: "Web",
  cited_text: "web quote",
  encrypted_index: "opaque-index",
  start_char_index: 0,
  end_char_index: 8,
  extra_field: "ignored",
} as const;

const CHAR_CITATION = {
  type: "char_location",
  document_index: 0,
  document_title: "Char Doc",
  cited_text: "char quote",
  start_char_index: 2,
  end_char_index: 9,
} as const;

const PAGE_CITATION = {
  type: "page_location",
  document_index: 0,
  document_title: "Page Doc",
  cited_text: "page quote",
  start_page_number: 1,
  end_page_number: 2,
} as const;

const BLOCK_CITATION = {
  type: "content_block_location",
  document_index: 0,
  document_title: "Block Doc",
  cited_text: "block quote",
  start_block_index: 0,
  end_block_index: 1,
} as const;

const MALFORMED_CITATION = { title: 42, start_char_index: 0 } as const;

describe("Anthropic citation capabilities and request mapping", () => {
  it("advertises citations alongside explicit prompt caching", () => {
    expect(ANTHROPIC_CAPABILITIES.citations).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.promptCaching).toEqual({
      auto: false,
      explicitBreakpoints: true,
    });
  });

  it("narrows document citations off when capabilities.citations is false and rejects structured output with document citations", () => {
    const capabilities = { ...ANTHROPIC_CAPABILITIES, citations: false };
    const documentRequest = baseRequest({
      messages: [
        {
          role: "user",
          parts: [
            documentUrlPart("https://docs.example/narrowed.pdf"),
            imageUrlPart("https://images.example/cat.png"),
          ],
        },
      ],
    });
    const narrowed = buildAnthropicRequestBody(documentRequest, {
      capabilities,
    });
    expect(narrowed.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "document",
            source: {
              type: "url",
              url: "https://docs.example/narrowed.pdf",
            },
          },
          {
            type: "image",
            source: { type: "url", url: "https://images.example/cat.png" },
          },
        ],
      },
    ]);
    expect(
      (narrowed.messages as Array<{ content: unknown[] }>)[0]?.content[0],
    ).not.toHaveProperty("citations");

    const strictSchema = {
      type: "object" as const,
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const structured = baseRequest({
      messages: documentRequest.messages,
      responseFormat: {
        type: "json_schema",
        name: "answer",
        schema: strictSchema,
      },
    });
    let caught: unknown;
    try {
      preflightAnthropicRequest(structured);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect((caught as ProviderRequestError).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "responseFormat",
          code: "unsupported_capability",
        }),
      ]),
    );
    expect(() =>
      preflightAnthropicRequest(structured, { capabilities }),
    ).not.toThrow();
    const narrowedStructured = buildAnthropicRequestBody(structured, {
      capabilities,
    });
    expect(narrowedStructured.output_config).toEqual({
      format: { type: "json_schema", schema: strictSchema },
    });
    const narrowedStructuredContent = (
      narrowedStructured.messages as Array<{ content: unknown[] }>
    )[0]?.content;
    expect(narrowedStructuredContent?.[0]).not.toHaveProperty("citations");
  });

  it("propagates profile citation narrowing through ProviderFactory streaming", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const { config } = normalizeProviderConfig({
      providers: {
        primary: { adapter: "anthropic", baseURL: server.url },
      },
      models: {
        main: {
          connection: "primary",
          model: "claude-test",
          capabilityOverrides: { citations: false },
        },
      },
    });
    const factory = new ProviderFactory({
      config,
      env: { ANTHROPIC_API_KEY: "factory-secret" },
    });
    const provider = await factory.createProvider("main");
    const result = await collect(
      provider,
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [documentUrlPart("https://docs.example/narrowed.pdf")],
          },
        ],
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    const messages = body.messages as Array<{ content: unknown[] }>;
    expect(messages[0]?.content[0]).toEqual({
      type: "document",
      source: { type: "url", url: "https://docs.example/narrowed.pdf" },
    });
    expect(messages[0]?.content[0]).not.toHaveProperty("citations");
  });

  it("composes document citations with explicit cache breakpoints in message and batch requests", () => {
    const messages = [
      {
        role: "user" as const,
        parts: [
          { type: "text" as const, text: "inspect" },
          documentUrlPart("https://docs.example/cached.pdf"),
        ],
      },
    ];
    const request = baseRequest({
      system: "stable system",
      messages,
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "system" },
          { target: "message", index: 0, ttlMs: 300_000 },
        ],
      },
    });
    const body = buildAnthropicRequestBody(request);
    expect(body.system).toEqual([
      {
        type: "text",
        text: "stable system",
        cache_control: { type: "ephemeral" },
      },
    ]);
    const content = (body.messages as Array<{ content: unknown[] }>)[0]
      ?.content;
    expect(content?.[1]).toEqual({
      type: "document",
      source: { type: "url", url: "https://docs.example/cached.pdf" },
      citations: { enabled: true },
      cache_control: { type: "ephemeral", ttl: "5m" },
    });

    const batch = buildAnthropicBatchRequestBody(
      {
        items: [
          {
            customId: "req-1",
            request: {
              system: "stable system",
              messages,
              tools: [],
              maxOutputTokens: 64,
              cache: request.cache,
            },
          },
        ],
      },
      { model: "claude-test" },
    );
    const params = batch.requests[0]?.params as Record<string, unknown>;
    expect(params.system).toEqual([
      {
        type: "text",
        text: "stable system",
        cache_control: { type: "ephemeral" },
      },
    ]);
    const batchContent = (params.messages as Array<{ content: unknown[] }>)[0]
      ?.content;
    expect(batchContent?.[1]).toEqual({
      type: "document",
      source: { type: "url", url: "https://docs.example/cached.pdf" },
      citations: { enabled: true },
      cache_control: { type: "ephemeral", ttl: "5m" },
    });
  });

  it("enables citations on every mapped document block but not images", () => {
    const body = buildAnthropicRequestBody(
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "inspect" },
              documentUrlPart("https://docs.example/report.pdf"),
              imageUrlPart("https://images.example/cat.png"),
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
                  documentUrlPart("https://docs.example/attached.pdf"),
                  imageUrlPart("https://images.example/attached.png"),
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          {
            type: "document",
            source: {
              type: "url",
              url: "https://docs.example/report.pdf",
            },
            citations: { enabled: true },
          },
          {
            type: "image",
            source: {
              type: "url",
              url: "https://images.example/cat.png",
            },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: {},
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            is_error: false,
            content: [
              { type: "text", text: "result" },
              {
                type: "document",
                source: {
                  type: "url",
                  url: "https://docs.example/attached.pdf",
                },
                citations: { enabled: true },
              },
              {
                type: "image",
                source: {
                  type: "url",
                  url: "https://images.example/attached.png",
                },
              },
            ],
          },
        ],
      },
    ]);
  });

  it("includes document citations in batch request bodies", () => {
    const request: ProviderBatchRequest = {
      items: [
        {
          customId: "doc",
          request: {
            messages: [
              {
                role: "user",
                parts: [
                  { type: "text", text: "inspect" },
                  documentUrlPart("https://docs.example/batch.pdf"),
                  imageUrlPart("https://images.example/batch.png"),
                ],
              },
            ],
            tools: [],
            maxOutputTokens: 64,
          },
        },
        {
          customId: "tool",
          request: {
            messages: [
              { role: "user", parts: [{ type: "text", text: "go" }] },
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
                      documentUrlPart("https://docs.example/attached.pdf"),
                    ],
                  },
                ],
              },
            ],
            tools: [],
            maxOutputTokens: 64,
          },
        },
      ],
    };
    const body = buildAnthropicBatchRequestBody(request, {
      model: "claude-batch",
    });
    expect(body.requests[0]?.params).toMatchObject({
      model: "claude-batch",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "inspect" },
            {
              type: "document",
              source: {
                type: "url",
                url: "https://docs.example/batch.pdf",
              },
              citations: { enabled: true },
            },
            {
              type: "image",
              source: {
                type: "url",
                url: "https://images.example/batch.png",
              },
            },
          ],
        },
      ],
    });
    expect(body.requests[1]?.params).toMatchObject({
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_1",
              name: "read_file",
              input: {},
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              is_error: false,
              content: [
                { type: "text", text: "result" },
                {
                  type: "document",
                  source: {
                    type: "url",
                    url: "https://docs.example/attached.pdf",
                  },
                  citations: { enabled: true },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it("sends streamed document citations without fetching media or document URLs", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);
    const documentUrl = `${server.url}/media/report.pdf`;
    const imageUrl = `${server.url}/media/cat.png`;
    const attachedDocumentUrl = `${server.url}/media/attached.pdf`;
    const result = await collect(
      provider,
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "inspect" },
              documentUrlPart(documentUrl),
              imageUrlPart(imageUrl),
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
                attachments: [documentUrlPart(attachedDocumentUrl)],
              },
            ],
          },
        ],
      }),
    );
    expect(result.error).toBeUndefined();
    expect(server.requests.map((entry) => entry.path)).toEqual([
      "/v1/messages",
    ]);
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          {
            type: "document",
            source: { type: "url", url: documentUrl },
            citations: { enabled: true },
          },
          {
            type: "image",
            source: { type: "url", url: imageUrl },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: {},
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            is_error: false,
            content: [
              { type: "text", text: "result" },
              {
                type: "document",
                source: { type: "url", url: attachedDocumentUrl },
                citations: { enabled: true },
              },
            ],
          },
        ],
      },
    ]);
  });
});

describe("Anthropic citation normalization", () => {
  it("maps web, document, page, and content-block shapes without offsets", () => {
    const citations = normalizeAnthropicCitations([
      WEB_CITATION,
      {
        type: "search_result_location",
        url: "ftp://example.com/source",
        title: "Search",
        cited_text: "search quote",
        source: "internal-search",
      },
      CHAR_CITATION,
      PAGE_CITATION,
      BLOCK_CITATION,
      {
        type: "web_search_result_location",
        url: "urn:example:opaque",
        title: "Opaque",
        cited_text: "opaque quote",
      },
    ]);
    expect(citations).toEqual([
      { url: "https://example.com/web", title: "Web", quote: "web quote" },
      {
        url: "ftp://example.com/source",
        title: "Search",
        quote: "search quote",
      },
      { title: "Char Doc", quote: "char quote" },
      { title: "Page Doc", quote: "page quote" },
      { title: "Block Doc", quote: "block quote" },
      { url: "urn:example:opaque", title: "Opaque", quote: "opaque quote" },
    ]);
    for (const citation of citations) {
      expect(citation).not.toHaveProperty("startIndex");
      expect(citation).not.toHaveProperty("endIndex");
      expect(
        Object.keys(citation).every((key) =>
          ["url", "title", "quote"].includes(key),
        ),
      ).toBe(true);
    }
    expect(normalizeAnthropicCitation(WEB_CITATION)).toEqual({
      url: "https://example.com/web",
      title: "Web",
      quote: "web quote",
    });
    expect(normalizeAnthropicCitation(null)).toBeUndefined();
    expect(normalizeAnthropicCitation({ start_char_index: 0 })).toBeUndefined();
  });

  it("falls back to document_title and drops malformed or oversized entries", () => {
    expect(
      normalizeAnthropicCitations([
        { title: "", document_title: "Fallback", cited_text: "q" },
      ]),
    ).toEqual([{ title: "Fallback", quote: "q" }]);
    expect(normalizeAnthropicCitations("not-an-array")).toEqual([]);
    expect(
      normalizeAnthropicCitations([
        null,
        42,
        "citation",
        [],
        { url: 42 },
        { url: "" },
        { title: 5, quote: "q" },
        { title: "T", cited_text: 5 },
        { title: "T", quote: 5 },
        { type: "char_location", start_char_index: 0, end_char_index: 2 },
        { title: "x".repeat(1_025), quote: "q" },
        { title: "T", quote: "q".repeat(4_097) },
        { url: `https://example.com/${"a".repeat(4_097)}` },
        { title: "bad\ncontrol", quote: "q" },
      ]),
    ).toEqual([]);
    expect(
      normalizeAnthropicCitations([
        { url: null, title: "Only title", cited_text: "" },
      ]),
    ).toEqual([{ title: "Only title" }]);
  });

  it("dedupes by mapped fields within and across calls and enforces limits", () => {
    const first = {
      type: "web_search_result_location",
      url: "https://example.com/a",
      title: "A",
      cited_text: "quote A",
    };
    const second = {
      type: "char_location",
      document_title: "B",
      cited_text: "B",
    };
    const seen = new Set<string>();
    expect(
      normalizeAnthropicCitations(
        [first, { ...first, start_char_index: 3, end_char_index: 7 }, second],
        { seen },
      ),
    ).toEqual([
      { url: "https://example.com/a", title: "A", quote: "quote A" },
      { title: "B", quote: "B" },
    ]);
    expect(normalizeAnthropicCitations([first, second], { seen })).toEqual([]);
    expect(
      normalizeAnthropicCitations(
        [first, { url: "https://example.com/other" }],
        { limit: 1 },
      ),
    ).toEqual([{ url: "https://example.com/a", title: "A", quote: "quote A" }]);
    expect(
      normalizeAnthropicCitations([first, second], { limit: 1 }),
    ).toHaveLength(1);
    expect(normalizeAnthropicCitations([first], { limit: 0 })).toEqual([]);
  });
});

describe("Anthropic streaming citations", () => {
  it("emits streamed citation deltas in order with mapped fields only", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart(),
              blockStart(0, { type: "text", text: "" }),
              textDelta(0, "Answer "),
              citationDelta(0, WEB_CITATION),
              textDelta(0, "continues "),
              citationDelta(0, CHAR_CITATION),
              citationDelta(0, PAGE_CITATION),
              citationDelta(0, BLOCK_CITATION),
              textDelta(0, "end"),
              blockStop(0),
              messageDelta(),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Answer " },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/web",
            title: "Web",
            quote: "web quote",
          },
        ],
      },
      { type: "text_delta", text: "continues " },
      {
        type: "citations",
        citations: [{ title: "Char Doc", quote: "char quote" }],
      },
      {
        type: "citations",
        citations: [{ title: "Page Doc", quote: "page quote" }],
      },
      {
        type: "citations",
        citations: [{ title: "Block Doc", quote: "block quote" }],
      },
      { type: "text_delta", text: "end" },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
    expect(server.requests).toHaveLength(1);
  });

  it("drops malformed citation deltas without failing the stream protocol", async () => {
    const server = await startServer();
    const citationUrl = `${server.url}/citation-should-not-be-fetched`;
    server.defaultResponse = {
      sse: {
        events: [
          messageStart(),
          blockStart(0, { type: "text", text: "" }),
          textDelta(0, "safe"),
          citationDelta(0, null),
          citationDelta(0, 42),
          citationDelta(0, "https://example.com/string"),
          citationDelta(0, undefined),
          citationDelta(0, { url: 42 }),
          citationDelta(0, { title: "" }),
          citationDelta(0, { title: 5 }),
          citationDelta(0, { cited_text: 5 }),
          citationDelta(0, { quote: 5 }),
          citationDelta(0, {
            type: "char_location",
            start_char_index: 0,
            end_char_index: 2,
          }),
          citationDelta(0, {
            url: "https://example.com/malformed",
            title: 5,
          }),
          citationDelta(0, {
            url: citationUrl,
            title: "OK",
            cited_text: "valid",
            extra_field: "ignored",
          }),
          blockStop(0),
          messageDelta(),
          messageStop(),
        ],
      },
    };
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(server.requests.map((entry) => entry.path)).toEqual([
      "/v1/messages",
    ]);
    expect(result.events).toEqual([
      { type: "text_delta", text: "safe" },
      {
        type: "citations",
        citations: [
          {
            url: citationUrl,
            title: "OK",
            quote: "valid",
          },
        ],
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("normalizes initial text-block citation arrays and ignores non-arrays", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart(),
              blockStart(0, {
                type: "text",
                text: "Hi",
                citations: [WEB_CITATION, CHAR_CITATION],
              }),
              blockStop(0),
              blockStart(1, { type: "text", text: "A", citations: "bad" }),
              blockStop(1),
              blockStart(2, { type: "text", text: "B", citations: null }),
              blockStop(2),
              blockStart(3, {
                type: "text",
                text: "C",
                citations: [
                  MALFORMED_CITATION,
                  { ...WEB_CITATION, cited_text: "web quote" },
                  PAGE_CITATION,
                  PAGE_CITATION,
                ],
              }),
              blockStop(3),
              messageDelta(),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hi" },
      {
        type: "citations",
        citations: [
          {
            url: "https://example.com/web",
            title: "Web",
            quote: "web quote",
          },
          { title: "Char Doc", quote: "char quote" },
        ],
      },
      { type: "text_delta", text: "A" },
      { type: "text_delta", text: "B" },
      { type: "text_delta", text: "C" },
      {
        type: "citations",
        citations: [{ title: "Page Doc", quote: "page quote" }],
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("dedupes streamed deltas and initial/final citation arrays across text blocks", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart(),
              blockStart(0, { type: "text", text: "" }),
              citationDelta(0, WEB_CITATION),
              citationDelta(0, CHAR_CITATION),
              blockStop(0),
              blockStart(1, {
                type: "text",
                text: "",
                citations: [
                  { ...WEB_CITATION, start_char_index: 10, end_char_index: 12 },
                  CHAR_CITATION,
                  PAGE_CITATION,
                  {
                    ...PAGE_CITATION,
                    start_page_number: 5,
                    end_page_number: 9,
                  },
                ],
              }),
              blockStop(1),
              messageDelta(),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events.filter((event) => event.type === "citations")).toEqual(
      [
        {
          type: "citations",
          citations: [
            {
              url: "https://example.com/web",
              title: "Web",
              quote: "web quote",
            },
          ],
        },
        {
          type: "citations",
          citations: [{ title: "Char Doc", quote: "char quote" }],
        },
        {
          type: "citations",
          citations: [{ title: "Page Doc", quote: "page quote" }],
        },
      ],
    );
  });

  it("caps cumulative citations across text blocks and events", async () => {
    const firstBatch = Array.from({ length: 200 }, (_, index) => ({
      type: "web_search_result_location",
      url: `https://example.com/initial/${index}`,
      title: `Initial ${index}`,
      cited_text: `quote ${index}`,
    }));
    const secondBatch = [
      null,
      { url: 42 },
      ...Array.from({ length: 100 }, (_, index) => ({
        type: "web_search_result_location",
        url: `https://example.com/later/${index}`,
        title: `Later ${index}`,
        cited_text: `quote later ${index}`,
      })),
    ];
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart(),
              blockStart(0, { type: "text", text: "", citations: firstBatch }),
              blockStop(0),
              blockStart(1, { type: "text", text: "", citations: secondBatch }),
              citationDelta(1, {
                url: "https://example.com/after-cap",
                title: "After cap",
              }),
              blockStop(1),
              messageDelta(),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    const citationEvents = result.events.filter(
      (event): event is Extract<ProviderEvent, { type: "citations" }> =>
        event.type === "citations",
    );
    expect(citationEvents.map((event) => event.citations.length)).toEqual([
      200,
      MAX_CITATIONS_PER_MESSAGE - 200,
    ]);
    const total = citationEvents.reduce(
      (sum, event) => sum + event.citations.length,
      0,
    );
    expect(total).toBe(MAX_CITATIONS_PER_MESSAGE);
    expect(citationEvents.every((event) => event.citations.length > 0)).toBe(
      true,
    );
    expect(result.events.at(-1)).toEqual({
      type: "done",
      finishReason: "stop",
      rawFinishReason: "end_turn",
    });
  });

  it("composes streamed citations with cache usage normalization", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({
                input_tokens: 5,
                output_tokens: 0,
                cache_creation_input_tokens: 2,
                cache_read_input_tokens: 3,
              }),
              blockStart(0, { type: "text", text: "" }),
              textDelta(0, "Answer "),
              citationDelta(0, WEB_CITATION),
              blockStop(0),
              messageDelta(),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toContainEqual({
      type: "citations",
      citations: [
        { url: "https://example.com/web", title: "Web", quote: "web quote" },
      ],
    });
    expect(result.events).toContainEqual({
      type: "usage",
      usage: {
        inputTokens: 10,
        outputTokens: 0,
        totalTokens: 10,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 2,
        source: "provider",
      },
    });
  });

  it("rejects citations_delta on non-text content blocks", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart(),
              blockStart(0, {
                type: "tool_use",
                id: "tool_1",
                name: "read_file",
                input: {},
              }),
              citationDelta(0, WEB_CITATION),
              blockStop(0),
              messageDelta("tool_use"),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });
});

function succeededMessageLine(content: unknown[]): string {
  return JSON.stringify({
    custom_id: "req-1",
    result: {
      type: "succeeded",
      message: {
        type: "message",
        role: "assistant",
        content,
        stop_reason: "end_turn",
      },
    },
  });
}

describe("Anthropic batch citations", () => {
  const metadata = { provider: "anthropic" };

  it("normalizes web, document, page, and content-block citations across text blocks", () => {
    const text = succeededMessageLine([
      {
        type: "text",
        text: "Hello",
        citations: [
          WEB_CITATION,
          CHAR_CITATION,
          PAGE_CITATION,
          BLOCK_CITATION,
          { ...CHAR_CITATION, start_char_index: 20, end_char_index: 30 },
          MALFORMED_CITATION,
          { url: 42 },
          { title: "x".repeat(1_025), quote: "q" },
        ],
      },
      {
        type: "text",
        text: "World",
        citations: [
          CHAR_CITATION,
          {
            type: "search_result_location",
            url: "https://example.com/search",
            title: "Search",
            cited_text: "search quote",
            source: "internal",
          },
        ],
      },
    ]);
    const parsed = parseAnthropicBatchResults(text, metadata);
    expect(parsed.results).toEqual([
      {
        customId: "req-1",
        status: "succeeded",
        response: {
          text: "HelloWorld",
          citations: [
            {
              url: "https://example.com/web",
              title: "Web",
              quote: "web quote",
            },
            { title: "Char Doc", quote: "char quote" },
            { title: "Page Doc", quote: "page quote" },
            { title: "Block Doc", quote: "block quote" },
            {
              url: "https://example.com/search",
              title: "Search",
              quote: "search quote",
            },
          ],
          toolCalls: [],
          finishReason: "stop",
          rawFinishReason: "end_turn",
        },
      },
    ]);
  });

  it("dedupes and caps batch citations per message", () => {
    const unique = Array.from({ length: 300 }, (_, index) => ({
      type: "web_search_result_location",
      url: `https://example.com/${index}`,
      title: `T${index}`,
      cited_text: `Q${index}`,
    }));
    const parsed = parseAnthropicBatchResults(
      succeededMessageLine([
        { type: "text", text: "answer", citations: unique },
      ]),
      metadata,
    );
    const result = parsed.results[0];
    expect(result?.status).toBe("succeeded");
    if (result?.status === "succeeded") {
      expect(result.response.citations).toHaveLength(MAX_CITATIONS_PER_MESSAGE);
      expect(result.response.citations?.[0]).toEqual({
        url: "https://example.com/0",
        title: "T0",
        quote: "Q0",
      });
    }

    const repeated = parseAnthropicBatchResults(
      succeededMessageLine([
        {
          type: "text",
          text: "answer",
          citations: unique
            .slice(0, 150)
            .flatMap((citation) => [
              citation,
              { ...citation, start_char_index: 1, end_char_index: 2 },
            ]),
        },
      ]),
      metadata,
    );
    const repeatedResult = repeated.results[0];
    expect(repeatedResult?.status).toBe("succeeded");
    if (repeatedResult?.status === "succeeded") {
      expect(repeatedResult.response.citations).toHaveLength(150);
    }
  });

  it("drops malformed non-array batch citations without failing the item", () => {
    const parsed = parseAnthropicBatchResults(
      succeededMessageLine([
        { type: "text", text: "answer", citations: "not-an-array" },
      ]),
      metadata,
    );
    const result = parsed.results[0];
    expect(result?.status).toBe("succeeded");
    if (result?.status === "succeeded") {
      expect(result.response.text).toBe("answer");
      expect(result.response).not.toHaveProperty("citations");
    }
  });

  it("keeps errored batch entries redacted when citation URLs or secrets appear", () => {
    const secret = "sk-ant-citation-secret-123";
    const text = JSON.stringify({
      custom_id: "req-error",
      result: {
        type: "errored",
        error: {
          type: "invalid_request_error",
          message: `failed with ${secret} and https://citation.example/${secret}`,
        },
      },
    });
    const parsed = parseAnthropicBatchResults(text, {
      provider: "anthropic",
      knownSecrets: [secret],
    });
    const entry = parsed.results[0];
    expect(entry).toEqual({
      customId: "req-error",
      status: "error",
      error: {
        code: "invalid_request_error",
        message: expect.stringContaining("[REDACTED]"),
      },
    });
    expect(JSON.stringify(entry)).not.toContain(secret);
    expect(inspect(entry)).not.toContain(secret);
  });
});
