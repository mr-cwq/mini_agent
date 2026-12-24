import { inspect } from "node:util";
import {
  type Message,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  mapOpenAIResponsesMessages,
  normalizeOpenAIResponsesMediaType,
  OPENAI_RESPONSES_CAPABILITIES,
  OpenAIResponsesProvider,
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

function okEvents(): MockSseEvent[] {
  return [
    sse("response.created", {
      response: { id: "resp_1", status: "in_progress", output: [] },
    }),
    sse("response.completed", {
      response: {
        id: "resp_1",
        status: "completed",
        output: [
          {
            id: "msg_1",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    }),
  ];
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gpt-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

function rawRequest(messages: unknown[]): ProviderRequest {
  return baseRequest({
    messages: messages as unknown as ProviderRequest["messages"],
  });
}

function createProvider(server: MockProviderServer): OpenAIResponsesProvider {
  return new OpenAIResponsesProvider({
    baseURL: `${server.url}/v1`,
    apiKey: "test-api-key",
  });
}

async function collect(
  provider: OpenAIResponsesProvider,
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
const WAV_BASE64 = "UklGRg==";

function bytesOf(base64: string): number {
  return Buffer.from(base64, "base64").length;
}

const toolCall = {
  type: "tool_call",
  id: "call_1",
  name: "read_file",
  arguments: "{}",
} as const;

const toolResult = {
  type: "tool_result",
  toolCallId: "call_1",
  content: "result",
  isError: false,
} as const;

function toolRequest(attachments: unknown): ProviderRequest {
  return rawRequest([
    {
      role: "assistant",
      parts: [toolCall],
    },
    {
      role: "tool",
      parts: [{ ...toolResult, attachments }],
    },
  ]);
}

describe("OpenAI Responses multimodal input", () => {
  it("advertises image, document, and audio input modalities", () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.inputModalities).toEqual({
      text: true,
      image: true,
      document: true,
      audio: true,
    });
  });

  it("maps user image, document, and audio sources in part order without fetching URLs", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);
    const imageUrl = `${server.url}/media/cat.png`;
    const documentUrl = `${server.url}/media/doc.pdf`;
    const plainDocumentUrl = `${server.url}/media/notes.txt`;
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
              mediaType: "IMAGE/WEBP; charset=utf-8",
            },
          },
          {
            type: "image" as const,
            source: {
              type: "fileId" as const,
              fileId: "file-img-1",
              mediaType: "image/gif",
            },
          },
          { type: "text" as const, text: "between" },
          {
            type: "audio" as const,
            source: {
              type: "inline" as const,
              mediaType: "AUDIO/WAV; codec=pcm",
              base64: WAV_BASE64,
              bytes: bytesOf(WAV_BASE64),
            },
          },
          {
            type: "audio" as const,
            source: {
              type: "inline" as const,
              mediaType: "audio/x-wav",
              base64: "AAAA",
              bytes: 3,
            },
          },
          {
            type: "audio" as const,
            source: {
              type: "inline" as const,
              mediaType: "audio/wave",
              base64: "BBBB",
              bytes: 3,
            },
          },
          {
            type: "audio" as const,
            source: {
              type: "inline" as const,
              mediaType: "audio/mpeg; charset=binary",
              base64: "CCCC",
              bytes: 3,
            },
          },
          {
            type: "audio" as const,
            source: {
              type: "inline" as const,
              mediaType: "audio/mp3",
              base64: "DDDD",
              bytes: 3,
            },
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
            source: { type: "url" as const, url: documentUrl },
          },
          {
            type: "document" as const,
            source: {
              type: "url" as const,
              url: plainDocumentUrl,
              mediaType: "TEXT/PLAIN; charset=utf-8",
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
          { type: "text" as const, text: "plain " },
          { type: "text" as const, text: "text" },
        ],
      },
    ];

    const result = await collect(provider, baseRequest({ messages }));
    expect(result.error).toBeUndefined();
    expect(server.requests.map((request) => request.path)).toEqual([
      "/v1/responses",
    ]);
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "inspect" },
          {
            type: "input_image",
            image_url: "data:image/png;base64,AAAA",
          },
          {
            type: "input_image",
            image_url: "data:image/jpeg;base64,BBBB",
          },
          {
            type: "input_image",
            image_url: "data:image/gif;base64,CCCC",
          },
          {
            type: "input_image",
            image_url: "data:image/webp;base64,DDDD",
          },
          { type: "input_image", image_url: imageUrl },
          { type: "input_image", file_id: "file-img-1" },
          { type: "input_text", text: "between" },
          {
            type: "input_audio",
            input_audio: { data: WAV_BASE64, format: "wav" },
          },
          {
            type: "input_audio",
            input_audio: { data: "AAAA", format: "wav" },
          },
          {
            type: "input_audio",
            input_audio: { data: "BBBB", format: "wav" },
          },
          {
            type: "input_audio",
            input_audio: { data: "CCCC", format: "mp3" },
          },
          {
            type: "input_audio",
            input_audio: { data: "DDDD", format: "mp3" },
          },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      },
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "documents" },
          {
            type: "input_file",
            filename: "document.pdf",
            file_data: `data:application/pdf;base64,${PDF_BASE64}`,
          },
          { type: "input_file", file_url: documentUrl },
          { type: "input_file", file_url: plainDocumentUrl },
          { type: "input_file", file_id: "file-doc-1" },
          {
            type: "input_file",
            filename: "document.txt",
            file_data: `data:text/plain;base64,${TEXT_BASE64}`,
          },
        ],
      },
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "plain " },
          { type: "input_text", text: "text" },
        ],
      },
    ]);
  });

  it("maps tool-result text and attachments in order and keeps string output without attachments", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);
    const imageUrl = "https://images.example/a.png";
    const documentUrl = "https://documents.example/b.pdf";
    const messages = [
      { role: "user" as const, parts: [{ type: "text" as const, text: "go" }] },
      {
        role: "assistant" as const,
        parts: [
          { ...toolCall, id: "call_1" },
          { ...toolCall, id: "call_2" },
          { ...toolCall, id: "call_3" },
          { ...toolCall, id: "call_4" },
        ],
      },
      {
        role: "tool" as const,
        parts: [
          {
            ...toolResult,
            toolCallId: "call_1",
            content: "  result  ",
            isError: true,
            attachments: [
              {
                type: "image" as const,
                source: { type: "url" as const, url: imageUrl },
              },
              {
                type: "document" as const,
                source: {
                  type: "inline" as const,
                  mediaType: "application/pdf",
                  base64: PDF_BASE64,
                  bytes: bytesOf(PDF_BASE64),
                },
              },
              {
                type: "document" as const,
                source: { type: "fileId" as const, fileId: "file-doc-1" },
              },
              {
                type: "image" as const,
                source: {
                  type: "inline" as const,
                  mediaType: "image/png",
                  base64: PNG_BASE64,
                  bytes: bytesOf(PNG_BASE64),
                },
              },
              {
                type: "document" as const,
                source: { type: "url" as const, url: documentUrl },
              },
            ],
          },
          {
            ...toolResult,
            toolCallId: "call_2",
            content: "",
            isError: false,
            attachments: [
              {
                type: "document" as const,
                source: { type: "url" as const, url: documentUrl },
              },
            ],
          },
          {
            ...toolResult,
            toolCallId: "call_3",
            content: "plain",
            isError: false,
          },
          {
            ...toolResult,
            toolCallId: "call_4",
            content: "",
            isError: false,
            attachments: [],
          },
        ],
      },
    ];

    const result = await collect(provider, baseRequest({ messages }));
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "go" }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "read_file",
        arguments: "{}",
      },
      {
        type: "function_call",
        call_id: "call_2",
        name: "read_file",
        arguments: "{}",
      },
      {
        type: "function_call",
        call_id: "call_3",
        name: "read_file",
        arguments: "{}",
      },
      {
        type: "function_call",
        call_id: "call_4",
        name: "read_file",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "  result  " },
          { type: "input_image", image_url: imageUrl },
          {
            type: "input_file",
            filename: "document.pdf",
            file_data: `data:application/pdf;base64,${PDF_BASE64}`,
          },
          { type: "input_file", file_id: "file-doc-1" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${PNG_BASE64}`,
          },
          { type: "input_file", file_url: documentUrl },
        ],
      },
      {
        type: "function_call_output",
        call_id: "call_2",
        output: [{ type: "input_file", file_url: documentUrl }],
      },
      { type: "function_call_output", call_id: "call_3", output: "plain" },
      { type: "function_call_output", call_id: "call_4", output: "" },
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
    const audioIn = (mediaType: string) => ({
      type: "audio",
      source: {
        type: "inline",
        mediaType,
        base64: "AAAA",
        bytes: 3,
      },
    });
    const imageIn = (mediaType: string) => ({
      type: "image",
      source: {
        type: "inline",
        mediaType,
        base64: "AAAA",
        bytes: 3,
      },
    });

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
        name: "artifact tool-result attachment",
        request: toolRequest([{ type: "image", source: artifact }]),
        expectedPath: "messages.1.parts.0.attachments.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "audio URL source",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "audio",
                source: {
                  type: "url",
                  url: "https://example.com/a.wav",
                  mediaType: "audio/wav",
                },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "audio fileId source",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "audio",
                source: { type: "fileId", fileId: "file-audio-1" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "audio artifact source",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "audio",
                source: { ...artifact, mediaType: "audio/wav" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unsupported inline image media type",
        request: rawRequest([
          {
            role: "user",
            parts: [imageIn("image/svg+xml")],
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
        name: "unsupported inline audio media type",
        request: rawRequest([
          {
            role: "user",
            parts: [audioIn("audio/ogg")],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.mediaType",
        expectedCode: "unsupported_capability",
      },
      {
        name: "audio tool-result attachment",
        request: toolRequest([audioIn("audio/wav")]),
        expectedPath: "messages.1.parts.0.attachments.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "image in assistant message",
        request: rawRequest([
          {
            role: "assistant",
            parts: [
              {
                type: "image",
                source: { type: "url", url: "https://example.com/a.png" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "document in tool message",
        request: rawRequest([
          {
            role: "tool",
            parts: [
              {
                type: "document",
                source: { type: "url", url: "https://example.com/a.pdf" },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "audio in assistant message",
        request: rawRequest([
          {
            role: "assistant",
            parts: [audioIn("audio/wav")],
          },
        ]),
        expectedPath: "messages.0.parts.0",
        expectedCode: "unsupported_capability",
      },
      {
        name: "non-array attachments",
        request: toolRequest("not-an-array"),
        expectedPath: "messages.1.parts.0.attachments",
        expectedCode: "invalid_request",
      },
      {
        name: "non-object attachment",
        request: toolRequest([null]),
        expectedPath: "messages.1.parts.0.attachments.0",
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
        expectedPath: "messages.1.parts.0.attachments.0.type",
        expectedCode: "invalid_request",
      },
      {
        name: "attachment non-string type",
        request: toolRequest([
          {
            type: 42,
            source: {
              type: "inline",
              mediaType: "image/png",
              base64: "AAAA",
              bytes: 3,
            },
          },
        ]),
        expectedPath: "messages.1.parts.0.attachments.0.type",
        expectedCode: "invalid_request",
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
                source: { type: "inline", base64: "AAAA", bytes: 3 },
              },
            ],
          },
        ]),
        expectedPath: "messages.0.parts.0.source.mediaType",
        expectedCode: "invalid_request",
      },
      {
        name: "URL media missing url",
        request: rawRequest([
          {
            role: "user",
            parts: [
              {
                type: "document",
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
    const apiKey = "sk-responses-media-secret-123456";
    const server = await startServer({
      responses: [
        { sse: { events: okEvents() } },
        {
          status: 500,
          json: { error: { message: "SECRET_RESPONSE_BODY_MARKER" } },
        },
      ],
    });
    const provider = new OpenAIResponsesProvider({
      baseURL: `${server.url}/v1`,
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
                base64: secretData,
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
    expect(server.requests).toHaveLength(0);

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
      "/v1/responses",
    ]);
    expect(JSON.stringify(server.requests[0]?.json())).toContain(mediaUrl);

    const failed = await collect(provider, validRequest);
    expect(failed.error).toBeInstanceOf(ProviderError);
    expect(server.requests.map((request) => request.path)).toEqual([
      "/v1/responses",
      "/v1/responses",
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

  it("normalizes MIME types deterministically and fails closed on direct mapping", () => {
    expect(
      normalizeOpenAIResponsesMediaType(" IMAGE/PNG ; charset=utf-8 "),
    ).toBe("image/png");
    expect(
      normalizeOpenAIResponsesMediaType("APPLICATION/PDF;name=report"),
    ).toBe("application/pdf");
    expect(normalizeOpenAIResponsesMediaType("audio/MPEG; foo=bar")).toBe(
      "audio/mpeg",
    );

    const audioAttachmentMessage = {
      role: "tool",
      parts: [
        {
          type: "tool_result",
          toolCallId: "call_1",
          content: "result",
          isError: false,
          attachments: [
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
      ],
    } as Message;
    expect(() => mapOpenAIResponsesMessages([audioAttachmentMessage])).toThrow(
      /audio tool-result attachments/,
    );

    const artifactMessage = {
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
    } as Message;
    expect(() => mapOpenAIResponsesMessages([artifactMessage])).toThrow(
      /Artifact media sources/,
    );

    expect(
      mapOpenAIResponsesMessages([
        {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "plain",
              isError: false,
              attachments: [],
            },
          ],
        } as Message,
      ]),
    ).toEqual([
      { type: "function_call_output", call_id: "call_1", output: "plain" },
    ]);
  });
});
