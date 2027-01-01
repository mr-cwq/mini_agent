import {
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGoogleGeminiRequestBody,
  GoogleGeminiProvider,
  mapGoogleGeminiMessages,
  preflightGoogleGeminiRequest,
  resolveGoogleGeminiFileUri,
} from "./google-gemini.js";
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

function sseChunk(data: Record<string, unknown>): MockSseEvent {
  return { data };
}

function textChunk(text: string): MockSseEvent {
  return sseChunk({
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
  });
}

function finishChunk(finishReason: string): MockSseEvent {
  return sseChunk({ candidates: [{ finishReason }] });
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gemini-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 128,
    ...overrides,
  };
}

async function collect(
  provider: GoogleGeminiProvider,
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

function preflightIssues(
  request: ProviderRequest,
): readonly { path: string; code: string; message: string }[] {
  try {
    preflightGoogleGeminiRequest(request);
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderRequestError);
    return (error as ProviderRequestError).issues;
  }
  return [];
}

function expectPreflightIssue(
  request: ProviderRequest,
  expected: { path: string; code?: string },
): void {
  expect(preflightIssues(request)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: expected.path,
        ...(expected.code !== undefined ? { code: expected.code } : {}),
      }),
    ]),
  );
}

function inline(
  mediaType: string,
  base64 = "AA==",
  bytes = 1,
): {
  type: "inline";
  base64: string;
  mediaType: string;
  bytes: number;
} {
  return { type: "inline", base64, mediaType, bytes };
}

function fileId(
  value: string,
  mediaType?: string,
): {
  type: "fileId";
  fileId: string;
  mediaType?: string;
} {
  return {
    type: "fileId",
    fileId: value,
    ...(mediaType !== undefined ? { mediaType } : {}),
  };
}

describe("google-gemini multimodal inputs", () => {
  it("maps ordered user media to inlineData and fileData with normalized MIME types", async () => {
    const server = await startServer({
      responses: [
        {
          sse: { events: [textChunk("ok"), finishChunk("STOP")] },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: `${server.url}/gemini/`,
      apiKey: "test-api-key",
    });
    const request = baseRequest({
      messages: [
        {
          role: "user",
          parts: [
            { type: "text", text: "look" },
            {
              type: "image",
              source: inline(" Image/PNG; charset=utf-8 "),
            },
            {
              type: "document",
              source: inline("application/pdf; version=1", "AQ==", 1),
            },
            {
              type: "audio",
              source: inline("Audio/MPEG; codecs=mp3", "Ag==", 1),
            },
            {
              type: "image",
              source: fileId("files/abc_123", "IMAGE/JPEG"),
            },
            {
              type: "document",
              source: fileId("gs://bucket/docs/report.pdf", "application/pdf"),
            },
            {
              type: "audio",
              source: fileId("files/audio1", "audio/x-wav"),
            },
          ],
        },
      ],
    });

    expect(preflightIssues(request)).toEqual([]);
    const result = await collect(provider, request);
    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe(
      "/gemini/v1beta/models/gemini-test:streamGenerateContent",
    );
    expect(server.requests[0]?.json()).toEqual({
      contents: [
        {
          role: "user",
          parts: [
            { text: "look" },
            { inlineData: { mimeType: "image/png", data: "AA==" } },
            { inlineData: { mimeType: "application/pdf", data: "AQ==" } },
            { inlineData: { mimeType: "audio/mp3", data: "Ag==" } },
            {
              fileData: {
                mimeType: "image/jpeg",
                fileUri: `${server.url}/gemini/v1beta/files/abc_123`,
              },
            },
            {
              fileData: {
                mimeType: "application/pdf",
                fileUri: "gs://bucket/docs/report.pdf",
              },
            },
            {
              fileData: {
                mimeType: "audio/wav",
                fileUri: `${server.url}/gemini/v1beta/files/audio1`,
              },
            },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 128 },
    });
  });

  it("normalizes the core inline data alias and expands file URIs deterministically", () => {
    const messages = [
      {
        role: "user",
        parts: [
          {
            type: "image",
            source: {
              type: "inline",
              data: "AA==",
              mediaType: "image/webp",
              bytes: 1,
            },
          },
        ],
      },
    ] as unknown as ProviderRequest["messages"];
    expect(preflightIssues(baseRequest({ messages }))).toEqual([]);
    expect(
      mapGoogleGeminiMessages(messages, {
        baseURL: "https://proxy.example/gemini/",
        target: {
          adapter: "google-gemini",
          model: "gemini-test",
          connection: "google-gemini",
          apiVersion: "v1beta",
        },
      }),
    ).toEqual([
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/webp", data: "AA==" } }],
      },
    ]);
    expect(
      resolveGoogleGeminiFileUri("files/doc_1", {
        baseURL: "https://proxy.example/gemini/",
      }),
    ).toBe("https://proxy.example/gemini/v1beta/files/doc_1");
    expect(
      resolveGoogleGeminiFileUri("gs://bucket/object", {
        baseURL: "https://ignored.example",
      }),
    ).toBe("gs://bucket/object");
  });

  it("maps tool-result attachments into ordered functionResponse parts", () => {
    const serverUrl = "https://gemini.example/prefix/";
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "run" }] },
          {
            role: "assistant",
            parts: [
              {
                type: "tool_call",
                id: "call_1",
                name: "lookup",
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
                content: "see attachments",
                isError: false,
                attachments: [
                  {
                    type: "image",
                    source: inline("image/png"),
                  },
                  {
                    type: "document",
                    source: fileId("files/doc", "application/pdf"),
                  },
                  {
                    type: "audio",
                    source: inline("audio/ogg", "Ag==", 1),
                  },
                ],
              },
            ],
          },
        ],
      }),
      { baseURL: serverUrl, apiVersion: "v1beta" },
    );
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "run" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "lookup", args: {} } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "lookup",
              response: { output: "see attachments" },
              parts: [
                { inlineData: { mimeType: "image/png", data: "AA==" } },
                {
                  fileData: {
                    mimeType: "application/pdf",
                    fileUri: "https://gemini.example/prefix/v1beta/files/doc",
                  },
                },
                { inlineData: { mimeType: "audio/ogg", data: "Ag==" } },
              ],
            },
          },
        ],
      },
    ]);
  });

  it("fails closed with path-named preflight issues for invalid media", () => {
    const mediaCase = (part: unknown): ProviderRequest =>
      baseRequest({
        messages: [{ role: "user", parts: [part as never] }],
      });
    const toolAttachmentCase = (attachments: unknown): ProviderRequest =>
      baseRequest({
        messages: [
          {
            role: "assistant",
            parts: [
              {
                type: "tool_call",
                id: "call_1",
                name: "lookup",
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
                content: "x",
                isError: false,
                attachments: attachments as never,
              },
            ],
          },
        ],
      });

    const cases: Array<{
      name: string;
      request: ProviderRequest;
      path: string;
      code: string;
    }> = [
      {
        name: "artifact source",
        request: mediaCase({
          type: "image",
          source: {
            type: "artifact",
            sha256: "a".repeat(64),
            mediaType: "image/png",
            bytes: 1,
          },
        }),
        path: "messages.0.parts.0.source",
        code: "unsupported_capability",
      },
      {
        name: "arbitrary URL source",
        request: mediaCase({
          type: "image",
          source: {
            type: "url",
            url: "https://example.com/a.png?token=SECRET_URL",
            mediaType: "image/png",
          },
        }),
        path: "messages.0.parts.0.source",
        code: "unsupported_capability",
      },
      {
        name: "unsupported image MIME",
        request: mediaCase({
          type: "image",
          source: inline("image/gif"),
        }),
        path: "messages.0.parts.0.source.mediaType",
        code: "unsupported_capability",
      },
      {
        name: "wrong MIME for document",
        request: mediaCase({
          type: "document",
          source: inline("image/png"),
        }),
        path: "messages.0.parts.0.source.mediaType",
        code: "unsupported_capability",
      },
      {
        name: "fileId without mediaType",
        request: mediaCase({
          type: "image",
          source: fileId("files/abc"),
        }),
        path: "messages.0.parts.0.source.mediaType",
        code: "invalid_request",
      },
      {
        name: "fileId traversal",
        request: mediaCase({
          type: "image",
          source: fileId("files/../secret", "image/png"),
        }),
        path: "messages.0.parts.0.source.fileId",
        code: "invalid_request",
      },
      {
        name: "fileId arbitrary URL",
        request: mediaCase({
          type: "image",
          source: fileId("https://evil.example/a.png", "image/png"),
        }),
        path: "messages.0.parts.0.source.fileId",
        code: "invalid_request",
      },
      {
        name: "GCS URI with traversal",
        request: mediaCase({
          type: "image",
          source: fileId("gs://bucket/../secret.png", "image/png"),
        }),
        path: "messages.0.parts.0.source.fileId",
        code: "invalid_request",
      },
      {
        name: "GCS URI with encoded traversal",
        request: mediaCase({
          type: "image",
          source: fileId("gs://bucket/%2e%2e/secret.png", "image/png"),
        }),
        path: "messages.0.parts.0.source.fileId",
        code: "invalid_request",
      },
      {
        name: "oversized fileId",
        request: mediaCase({
          type: "image",
          source: fileId(`files/${"a".repeat(600)}`, "image/png"),
        }),
        path: "messages.0.parts.0.source.fileId",
        code: "invalid_request",
      },
      {
        name: "fileId unsupported MIME",
        request: mediaCase({
          type: "audio",
          source: fileId("files/audio", "video/mp4"),
        }),
        path: "messages.0.parts.0.source.mediaType",
        code: "unsupported_capability",
      },
      {
        name: "media in assistant role",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [
                {
                  type: "image",
                  source: inline("image/png"),
                },
              ],
            },
          ],
        }),
        path: "messages.0.parts.0",
        code: "unsupported_capability",
      },
      {
        name: "reasoning in user role",
        request: mediaCase({ type: "reasoning", text: "x" }),
        path: "messages.0.parts.0",
        code: "unsupported_capability",
      },
      {
        name: "tool attachments non-array",
        request: toolAttachmentCase("not-an-array"),
        path: "messages.1.parts.0.attachments",
        code: "invalid_request",
      },
      {
        name: "tool attachment unsupported type",
        request: toolAttachmentCase([
          { type: "video", source: inline("video/mp4") },
        ]),
        path: "messages.1.parts.0.attachments.0.type",
        code: "unsupported_capability",
      },
      {
        name: "tool attachment artifact source",
        request: toolAttachmentCase([
          {
            type: "image",
            source: {
              type: "artifact",
              sha256: "a".repeat(64),
              mediaType: "image/png",
              bytes: 1,
            },
          },
        ]),
        path: "messages.1.parts.0.attachments.0.source",
        code: "unsupported_capability",
      },
      {
        name: "tool attachment URL source",
        request: toolAttachmentCase([
          {
            type: "audio",
            source: {
              type: "url",
              url: "https://example.com/a.mp3",
              mediaType: "audio/mp3",
            },
          },
        ]),
        path: "messages.1.parts.0.attachments.0.source",
        code: "unsupported_capability",
      },
    ];

    for (const scenario of cases) {
      expectPreflightIssue(scenario.request, {
        path: scenario.path,
        code: scenario.code,
      });
    }
    const issues = preflightIssues(cases[1]?.request as ProviderRequest);
    expect(JSON.stringify(issues)).not.toContain("SECRET_URL");
  });

  it("rejects media preflight before network I/O and never fetches URLs or file resources", async () => {
    const server = await startServer({
      responses: [{ sse: { events: [textChunk("ok"), finishChunk("STOP")] } }],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-api-key",
    });
    const invalid = await collect(
      provider,
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "url",
                  url: `https://example.com/secret.png?token=URL_SECRET`,
                  mediaType: "image/png",
                },
              },
            ],
          },
        ],
      }),
    );
    expect(invalid.error).toBeInstanceOf(ProviderRequestError);
    expect(server.requests).toHaveLength(0);
    expect(JSON.stringify(invalid)).not.toContain("URL_SECRET");

    const valid = await collect(
      provider,
      baseRequest({
        messages: [
          {
            role: "user",
            parts: [
              {
                type: "document",
                source: fileId("files/doc_1", "application/pdf"),
              },
            ],
          },
        ],
      }),
    );
    expect(valid.error).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.method).toBe("POST");
    expect(server.requests[0]?.path).toBe(
      "/v1beta/models/gemini-test:streamGenerateContent",
    );
    expect(server.requests[0]?.json()).toMatchObject({
      contents: [
        {
          role: "user",
          parts: [
            {
              fileData: {
                mimeType: "application/pdf",
                fileUri: `${server.url.replace(/\/+$/, "")}/v1beta/files/doc_1`,
              },
            },
          ],
        },
      ],
    });
  });
});
