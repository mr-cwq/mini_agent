import { inspect } from "node:util";
import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { ANTHROPIC_CAPABILITIES, AnthropicProvider } from "./anthropic.js";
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

function okEvents(): MockSseEvent[] {
  return [
    {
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
          usage: { input_tokens: 1, output_tokens: 0 },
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

function rawRequest(messages: unknown[]): ProviderRequest {
  return baseRequest({
    messages: messages as unknown as ProviderRequest["messages"],
  });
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

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const PDF_BASE64 = "JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PA==";
const TEXT_BASE64 = "aGVsbG8=";

function bytesOf(base64: string): number {
  return Buffer.from(base64, "base64").length;
}

describe("Anthropic multimodal input", () => {
  it("advertises image and document input while keeping audio false", () => {
    expect(ANTHROPIC_CAPABILITIES.inputModalities).toEqual({
      text: true,
      image: true,
      document: true,
      audio: false,
    });
  });

  it("maps user image and document sources in part order without reading local files or fetching URLs", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);
    const imageUrl = `${server.url}/media/cat.png`;
    const documentUrl = `${server.url}/media/doc.pdf`;
    const messages = [
      {
        role: "user" as const,
        parts: [
          { type: "text" as const, text: "inspect" },
          { type: "text" as const, text: "" },
          {
            type: "image" as const,
            source: {
              type: "inline" as const,
              mediaType: "IMAGE/PNG; charset=utf-8",
              base64: "AAAA",
              bytes: 3,
            },
          },
          {
            type: "image" as const,
            source: {
              type: "inline" as const,
              mediaType: "image/jpeg",
              base64: "BBBB",
              bytes: 3,
            },
          },
          {
            type: "image" as const,
            source: {
              type: "inline" as const,
              mediaType: "image/gif",
              base64: "CCCC",
              bytes: 3,
            },
          },
          {
            type: "image" as const,
            source: {
              type: "inline" as const,
              mediaType: "image/webp",
              base64: "DDDD",
              bytes: 3,
            },
          },
          {
            type: "image" as const,
            source: {
              type: "url" as const,
              url: imageUrl,
              mediaType: "image/webp",
            },
          },
          {
            type: "image" as const,
            source: { type: "fileId" as const, fileId: "file-img-1" },
          },
        ],
      },
      {
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "ok" }],
      },
      {
        role: "user" as const,
        parts: [
          { type: "text" as const, text: "documents" },
          {
            type: "document" as const,
            source: {
              type: "inline" as const,
              mediaType: "APPLICATION/PDF; name=report",
              base64: PDF_BASE64,
              bytes: bytesOf(PDF_BASE64),
            },
          },
          {
            type: "document" as const,
            source: {
              type: "url" as const,
              url: documentUrl,
            },
          },
          {
            type: "document" as const,
            source: {
              type: "fileId" as const,
              fileId: "file-doc-1",
              mediaType: "application/pdf",
            },
          },
          {
            type: "document" as const,
            source: {
              type: "inline" as const,
              mediaType: "text/plain; charset=utf-8",
              base64: TEXT_BASE64,
              bytes: bytesOf(TEXT_BASE64),
            },
          },
        ],
      },
      {
        role: "user" as const,
        parts: [
          { type: "text" as const, text: "" },
          {
            type: "image" as const,
            source: {
              type: "inline" as const,
              mediaType: "image/png",
              base64: PNG_BASE64,
              bytes: bytesOf(PNG_BASE64),
            },
          },
          { type: "text" as const, text: "   " },
        ],
      },
      {
        role: "user" as const,
        parts: [
          { type: "text" as const, text: "plain " },
          { type: "text" as const, text: "text" },
        ],
      },
    ];

    const result = await collect(provider, baseRequest({ messages }));
    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/messages");
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "AAAA",
            },
          },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/jpeg",
              data: "BBBB",
            },
          },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/gif",
              data: "CCCC",
            },
          },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/webp",
              data: "DDDD",
            },
          },
          {
            type: "image",
            source: { type: "url", url: imageUrl },
          },
          {
            type: "image",
            source: { type: "file", file_id: "file-img-1" },
          },
        ],
      },
      { role: "assistant", content: "ok" },
      {
        role: "user",
        content: [
          { type: "text", text: "documents" },
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: PDF_BASE64,
            },
            citations: { enabled: true },
          },
          {
            type: "document",
            source: { type: "url", url: documentUrl },
            citations: { enabled: true },
          },
          {
            type: "document",
            source: { type: "file", file_id: "file-doc-1" },
            citations: { enabled: true },
          },
          {
            type: "document",
            source: {
              type: "text",
              media_type: "text/plain",
              data: "hello",
            },
            citations: { enabled: true },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: PNG_BASE64,
            },
          },
          { type: "text", text: "   " },
        ],
      },
      { role: "user", content: "plain text" },
    ]);
  });

  it("maps tool-result text and attachments in order while preserving is_error", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);
    const result = await collect(
      provider,
      baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "go" }] },
          {
            role: "assistant",
            parts: [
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
                content: "  result  ",
                isError: true,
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
                    source: { type: "fileId", fileId: "file-doc-1" },
                  },
                  {
                    type: "document",
                    source: {
                      type: "inline",
                      mediaType: "text/plain",
                      base64: TEXT_BASE64,
                      bytes: bytesOf(TEXT_BASE64),
                    },
                  },
                  {
                    type: "image",
                    source: {
                      type: "inline",
                      mediaType: "image/png",
                      base64: PNG_BASE64,
                      bytes: bytesOf(PNG_BASE64),
                    },
                  },
                ],
              },
              {
                type: "tool_result",
                toolCallId: "call_2",
                content: "",
                isError: false,
                attachments: [
                  {
                    type: "document",
                    source: {
                      type: "url",
                      url: "https://documents.example/b.pdf",
                    },
                  },
                ],
              },
            ],
          },
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_2",
                content: "plain",
                isError: false,
              },
            ],
          },
        ],
      }),
    );
    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: { path: "a.txt" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            is_error: true,
            content: [
              { type: "text", text: "  result  " },
              {
                type: "image",
                source: {
                  type: "url",
                  url: "https://images.example/a.png",
                },
              },
              {
                type: "document",
                source: { type: "file", file_id: "file-doc-1" },
                citations: { enabled: true },
              },
              {
                type: "document",
                source: {
                  type: "text",
                  media_type: "text/plain",
                  data: "hello",
                },
                citations: { enabled: true },
              },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: PNG_BASE64,
                },
              },
            ],
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            is_error: false,
            content: [
              {
                type: "document",
                source: {
                  type: "url",
                  url: "https://documents.example/b.pdf",
                },
                citations: { enabled: true },
              },
            ],
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            is_error: false,
            content: "plain",
          },
        ],
      },
    ]);
  });

  it("rejects unsupported media sources, types, roles, and malformed shapes preflight", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);
    const artifact = {
      type: "artifact",
      sha256: "0".repeat(64),
      mediaType: "image/png",
      bytes: 3,
    };
    const toolResult = {
      type: "tool_result",
      toolCallId: "call_1",
      content: "result",
      isError: false,
    };
    const toolRequest = (attachments: unknown) =>
      rawRequest([
        {
          role: "tool",
          parts: [{ ...toolResult, attachments }],
        },
      ]);

    const cases: Array<{
      name: string;
      request: ProviderRequest;
      expectedPath: string;
      expectedCode: string;
    }> = [
      {
        name: "artifact image",
        request: rawRequest([
          {
            role: "user",
            parts: [{ type: "image", source: artifact }],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "audio user part",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "audio",
                source: {
                  type: "inline",
                  mediaType: "audio/wav",
                  base64: "AAAA",
                  bytes: 3,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unsupported inline image media type",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/svg+xml",
                  base64: "AAAA",
                  bytes: 3,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.mediaType",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unsupported URL image media type",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "url",
                  url: "https://example.com/a.bmp",
                  mediaType: "image/bmp",
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.mediaType",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unsupported inline document media type",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "document",
                source: {
                  type: "inline",
                  mediaType: "application/msword",
                  base64: "AAAA",
                  bytes: 3,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.mediaType",
        expectedCode: "unsupported_capability",
      },
      {
        name: "text/plain document URL",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "document",
                source: {
                  type: "url",
                  url: "https://example.com/a.txt",
                  mediaType: "text/plain",
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "text/plain document fileId",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "document",
                source: {
                  type: "fileId",
                  fileId: "file-1",
                  mediaType: "text/plain",
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "inline text/plain document with invalid UTF-8 payload",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "document",
                source: {
                  type: "inline",
                  mediaType: "text/plain",
                  base64: "//8=",
                  bytes: 2,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.data",
        expectedCode: "invalid_request",
      },
      {
        name: "image in assistant message",
        request: rawRequest([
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
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "document in assistant message",
        request: rawRequest([
          {
            role: "assistant",
            parts: [
              {
                type: "document",
                source: {
                  type: "url",
                  url: "https://example.com/a.pdf",
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "image in tool message",
        request: rawRequest([
          {
            role: "tool",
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
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "missing media source",
        request: rawRequest([
          {
            role: "user",
            parts: [{ type: "image" }],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "invalid_request",
      },
      {
        name: "unknown media source type",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: { type: "local", path: "/etc/passwd" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.type",
        expectedCode: "invalid_request",
      },
      {
        name: "inline media without base64 payload",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/png",
                  bytes: 3,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.base64",
        expectedCode: "invalid_request",
      },
      {
        name: "inline media with invalid base64",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/png",
                  base64: "not-base64",
                  bytes: 3,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.base64",
        expectedCode: "invalid_request",
      },
      {
        name: "inline media bytes mismatch",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/png",
                  base64: "AAAA",
                  bytes: 4,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.bytes",
        expectedCode: "invalid_request",
      },
      {
        name: "inline media missing mediaType",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  base64: "AAAA",
                  bytes: 3,
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.mediaType",
        expectedCode: "invalid_request",
      },
      {
        name: "inline media missing bytes",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/png",
                  base64: "AAAA",
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.bytes",
        expectedCode: "invalid_request",
      },
      {
        name: "URL media missing url",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: { type: "url" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.url",
        expectedCode: "invalid_request",
      },
      {
        name: "fileId media missing fileId",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "document",
                source: { type: "fileId" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.fileId",
        expectedCode: "invalid_request",
      },
      {
        name: "non-array attachments",
        request: toolRequest("not-an-array"),
        expectedPath: "messages.0.parts.0.attachments",
        expectedCode: "invalid_request",
      },
      {
        name: "non-object attachment",
        request: toolRequest([null]),
        expectedPath: "messages.0.parts.0.attachments.0",
        expectedCode: "invalid_request",
      },
      {
        name: "attachment missing type",
        request: toolRequest([
          {
            source: {
              type: "inline",
              mediaType: "image/png",
              base64: "AAAA",
              bytes: 3,
            },
          },
        ]),
        expectedPath: "messages.0.parts.0.attachments.0.type",
        expectedCode: "invalid_request",
      },
      {
        name: "audio tool-result attachment",
        request: toolRequest([
          {
            type: "audio",
            source: {
              type: "inline",
              mediaType: "audio/wav",
              base64: "AAAA",
              bytes: 3,
            },
          },
        ]),
        expectedPath: "messages.0.parts.0.attachments.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unknown tool-result attachment type",
        request: toolRequest([
          {
            type: "text",
            text: "not media",
          },
        ]),
        expectedPath: "messages.0.parts.0.attachments.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "artifact tool-result attachment",
        request: toolRequest([{ type: "image", source: artifact }]),
        expectedPath: "messages.0.parts.0.attachments.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unsupported attachment media type",
        request: toolRequest([
          {
            type: "document",
            source: {
              type: "inline",
              mediaType: "application/msword",
              base64: "AAAA",
              bytes: 3,
            },
          },
        ]),
        expectedPath: "messages.0.parts.0.attachments.0.source.mediaType",
        expectedCode: "unsupported_capability",
      },
      {
        name: "text/plain document attachment URL",
        request: toolRequest([
          {
            type: "document",
            source: {
              type: "url",
              url: "https://example.com/a.txt",
              mediaType: "text/plain",
            },
          },
        ]),
        expectedPath: "messages.0.parts.0.attachments.0.source",
        expectedCode: "unsupported_capability",
      },
    ];

    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      const issues = (result.error as ProviderRequestError).issues;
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

  it("keeps media URLs and payloads out of validation errors and never fetches URLs", async () => {
    const secretUrl = "SECRET_MEDIA_URL_MARKER";
    const secretData = "SECRET_MEDIA_DATA_MARKER";
    const secretFileId = "SECRET_FILE_ID_MARKER";
    const apiKey = "sk-ant-media-secret-123456";
    const server = await startServer({
      responses: [
        { sse: { events: okEvents() } },
        {
          status: 500,
          json: { error: { message: "SECRET_RESPONSE_BODY_MARKER" } },
        },
      ],
    });
    const provider = new AnthropicProvider({
      baseURL: server.url,
      apiKey,
    });

    const invalid = await collect(
      provider,
      rawRequest([
        {
          role: "user",
          parts: [
            {
              type: "image",
              source: {
                type: "url",
                url: `https://images.example/${secretUrl}.png`,
                mediaType: "image/bmp",
              },
            },
            {
              type: "document",
              source: {
                type: "inline",
                mediaType: "application/pdf",
                base64: "AAAA",
                data: secretData,
                bytes: 3,
              },
            },
            {
              type: "document",
              source: {
                type: "fileId",
                fileId: secretFileId,
                mediaType: "application/msword",
              },
            },
          ],
        },
      ]),
    );
    expect(invalid.error).toBeInstanceOf(ProviderRequestError);
    const validationText = JSON.stringify({
      message: (invalid.error as Error).message,
      issues: (invalid.error as ProviderRequestError).issues,
      inspected: inspect(invalid.error),
    });
    for (const marker of [secretUrl, secretData, secretFileId, apiKey]) {
      expect(validationText).not.toContain(marker);
    }

    const mediaUrl = `${server.url}/media/${secretUrl}.png`;
    const validRequest = rawRequest([
      {
        role: "user",
        parts: [
          { type: "text", text: "hi" },
          {
            type: "image",
            source: { type: "url", url: mediaUrl },
          },
          {
            type: "image",
            source: {
              type: "inline",
              mediaType: "image/png",
              base64: PNG_BASE64,
              bytes: bytesOf(PNG_BASE64),
            },
          },
        ],
      },
    ]);
    const success = await collect(provider, validRequest);
    expect(success.error).toBeUndefined();
    expect(server.requests.map((request) => request.path)).toEqual([
      "/v1/messages",
    ]);
    expect(JSON.stringify(server.requests[0]?.json())).toContain(mediaUrl);

    const failed = await collect(provider, validRequest);
    expect(failed.error).toBeInstanceOf(ProviderError);
    expect(server.requests.map((request) => request.path)).toEqual([
      "/v1/messages",
      "/v1/messages",
    ]);
    const error = failed.error as ProviderError;
    const serialized = JSON.stringify({
      message: error.message,
      detail: error.detail,
      cause: error.cause instanceof Error ? error.cause.message : error.cause,
      inspected: inspect(error),
    });
    for (const marker of [
      apiKey,
      secretUrl,
      "SECRET_RESPONSE_BODY_MARKER",
      PNG_BASE64,
    ]) {
      expect(serialized).not.toContain(marker);
    }
  });
});
