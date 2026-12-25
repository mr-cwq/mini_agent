import type { ProviderEvent, ProviderRequest } from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  accumulateGoogleGeminiCitationMetadata,
  convertGoogleGeminiByteOffsetToCodePointIndex,
  createGoogleGeminiCitationState,
  finalizeGoogleGeminiCitations,
  GOOGLE_GEMINI_CAPABILITIES,
  GoogleGeminiProvider,
  recordGoogleGeminiCitationResponsePart,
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

function candidateChunk(
  text: string,
  extra: Record<string, unknown> = {},
): MockSseEvent {
  return sseChunk({
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        ...extra,
      },
    ],
  });
}

function finishChunk(
  finishReason: string,
  extra: Record<string, unknown> = {},
): MockSseEvent {
  return sseChunk({
    candidates: [{ finishReason, ...extra }],
  });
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

describe("google-gemini grounding and citation normalization", () => {
  it("converts UTF-8 byte offsets to code-point offsets strictly", () => {
    expect(convertGoogleGeminiByteOffsetToCodePointIndex("Héllo", 0)).toBe(0);
    expect(convertGoogleGeminiByteOffsetToCodePointIndex("Héllo", 1)).toBe(1);
    expect(convertGoogleGeminiByteOffsetToCodePointIndex("Héllo", 3)).toBe(2);
    expect(convertGoogleGeminiByteOffsetToCodePointIndex("Héllo", 6)).toBe(5);
    expect(
      convertGoogleGeminiByteOffsetToCodePointIndex("Héllo", 2),
    ).toBeUndefined();
    expect(
      convertGoogleGeminiByteOffsetToCodePointIndex("Héllo", 7),
    ).toBeUndefined();
    expect(convertGoogleGeminiByteOffsetToCodePointIndex("🌍", 4)).toBe(1);
    expect(
      convertGoogleGeminiByteOffsetToCodePointIndex("🌍", 2),
    ).toBeUndefined();
  });

  it("accumulates grounding chunks and supports across streamed chunks with converted offsets", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              candidateChunk("Héllo ", {
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: "https://a.example", title: "A" } },
                  ],
                  groundingSupports: [
                    {
                      segment: { partIndex: 0, startIndex: 0, endIndex: 3 },
                      groundingChunkIndices: [0],
                    },
                  ],
                },
              }),
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "世界" }, { text: "🌍" }],
                    },
                    groundingMetadata: {
                      groundingChunks: [
                        { web: { uri: "https://b.example" } },
                        { web: { uri: "https://c.example", title: "C" } },
                      ],
                      groundingSupports: [
                        {
                          segment: {
                            partIndex: 0,
                            startIndex: 7,
                            endIndex: 13,
                          },
                          groundingChunkIndices: [1, 2],
                        },
                        {
                          segment: {
                            partIndex: 0,
                            startIndex: 13,
                            endIndex: 17,
                          },
                          groundingChunkIndices: [2],
                        },
                        {
                          segment: {
                            partIndex: 0,
                            startIndex: 14,
                            endIndex: 17,
                          },
                          groundingChunkIndices: [1],
                        },
                        {
                          segment: {
                            partIndex: 0,
                            startIndex: 0,
                            endIndex: 99,
                          },
                          groundingChunkIndices: [2],
                        },
                      ],
                    },
                  },
                ],
              }),
              sseChunk({
                candidates: [
                  {
                    finishReason: "STOP",
                    groundingMetadata: {
                      groundingSupports: [
                        {
                          segment: { partIndex: 0, startIndex: 0, endIndex: 3 },
                          groundingChunkIndices: [0],
                        },
                        {
                          segment: { partIndex: 0, startIndex: 0, endIndex: 3 },
                          groundingChunkIndices: [0],
                        },
                      ],
                    },
                  },
                ],
              }),
            ],
          },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-api-key",
    });
    const result = await collect(provider);
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Héllo " },
      { type: "text_delta", text: "世界" },
      { type: "text_delta", text: "🌍" },
      {
        type: "citations",
        citations: [
          {
            url: "https://a.example",
            title: "A",
            startIndex: 0,
            endIndex: 2,
          },
          { url: "https://b.example", startIndex: 6, endIndex: 8 },
          {
            url: "https://c.example",
            title: "C",
            startIndex: 6,
            endIndex: 8,
          },
          {
            url: "https://c.example",
            title: "C",
            startIndex: 8,
            endIndex: 9,
          },
          { url: "https://b.example" },
          { url: "https://c.example", title: "C" },
        ],
      },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe(
      "/v1beta/models/gemini-test:streamGenerateContent",
    );
  });

  it("omits offsets for non-text parts and keeps url/title citations", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "plan", thought: true }, { text: "B" }],
                    },
                    groundingMetadata: {
                      groundingChunks: [
                        { web: { uri: "https://ground.example", title: "G" } },
                      ],
                      groundingSupports: [
                        {
                          segment: { partIndex: 0, startIndex: 0, endIndex: 1 },
                          groundingChunkIndices: [0],
                        },
                        {
                          segment: {
                            partIndex: 99,
                            startIndex: 0,
                            endIndex: 1,
                          },
                          groundingChunkIndices: [0],
                        },
                      ],
                    },
                  },
                ],
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-api-key",
    });
    const result = await collect(provider);
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "plan" },
      { type: "reasoning_end" },
      { type: "text_delta", text: "B" },
      {
        type: "citations",
        citations: [{ url: "https://ground.example", title: "G" }],
      },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
  });

  it("falls back to legacy citationSources only when grounding yields no valid citations", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              candidateChunk("café "),
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "世界" }],
                    },
                    groundingMetadata: {
                      groundingChunks: [{ web: { uri: "", title: "invalid" } }],
                      groundingSupports: [
                        {
                          segment: {
                            partIndex: 0,
                            startIndex: 0,
                            endIndex: 1,
                          },
                          groundingChunkIndices: [0],
                        },
                      ],
                    },
                    citationMetadata: {
                      citationSources: [
                        {
                          uri: "https://legacy.example",
                          title: "Legacy",
                          startIndex: 0,
                          endIndex: 5,
                        },
                        { uri: "", title: "bad" },
                        {
                          uri: "https://legacy.example",
                          title: "Legacy",
                          startIndex: 0,
                          endIndex: 5,
                        },
                        {
                          uri: "https://second.example",
                          startIndex: 5,
                          endIndex: 12,
                        },
                      ],
                    },
                  },
                ],
              }),
              sseChunk({
                candidates: [{ finishReason: "STOP" }],
                usageMetadata: {
                  promptTokenCount: 3,
                  candidatesTokenCount: 2,
                  totalTokenCount: 5,
                },
              }),
            ],
          },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-api-key",
    });
    const result = await collect(provider);
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "café " },
      { type: "text_delta", text: "世界" },
      {
        type: "citations",
        citations: [
          {
            url: "https://legacy.example",
            title: "Legacy",
            startIndex: 0,
            endIndex: 4,
          },
          {
            url: "https://second.example",
            startIndex: 4,
            endIndex: 7,
          },
        ],
      },
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
  });

  it("omits legacy offsets when the response has multiple text parts and skips fallback when grounding is valid", async () => {
    const multiPart = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [
                        { text: "one" },
                        { text: "two", thought: true },
                        { text: "three" },
                      ],
                    },
                    citationMetadata: {
                      citationSources: [
                        {
                          uri: "https://legacy.example",
                          title: "Legacy",
                          startIndex: 0,
                          endIndex: 2,
                        },
                      ],
                    },
                  },
                ],
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const multiProvider = new GoogleGeminiProvider({
      baseURL: multiPart.url,
      apiKey: "test-api-key",
    });
    const multi = await collect(multiProvider);
    expect(multi.error).toBeUndefined();
    expect(multi.events.find((event) => event.type === "citations")).toEqual({
      type: "citations",
      citations: [{ url: "https://legacy.example", title: "Legacy" }],
    });

    const primary = await startServer({
      responses: [
        {
          sse: {
            events: [
              candidateChunk("grounded", {
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: "https://primary.example" } },
                  ],
                  groundingSupports: [{ groundingChunkIndices: [0] }],
                },
                citationMetadata: {
                  citationSources: [
                    {
                      uri: "https://legacy.example",
                      startIndex: 0,
                      endIndex: 1,
                    },
                  ],
                },
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const primaryProvider = new GoogleGeminiProvider({
      baseURL: primary.url,
      apiKey: "test-api-key",
    });
    const primaryResult = await collect(primaryProvider);
    expect(primaryResult.error).toBeUndefined();
    expect(
      primaryResult.events.find((event) => event.type === "citations"),
    ).toEqual({
      type: "citations",
      citations: [{ url: "https://primary.example" }],
    });
  });

  it("handles repeated accumulated groundingChunks arrays without shifting indices", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              candidateChunk("A", {
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: "https://a.example", title: "A" } },
                  ],
                  groundingSupports: [
                    {
                      segment: { partIndex: 0, startIndex: 0, endIndex: 1 },
                      groundingChunkIndices: [0],
                    },
                  ],
                },
              }),
              candidateChunk("B", {
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: "https://a.example", title: "A" } },
                    { web: { uri: "https://b.example", title: "B" } },
                  ],
                  groundingSupports: [
                    {
                      segment: { partIndex: 0, startIndex: 1, endIndex: 2 },
                      groundingChunkIndices: [1],
                    },
                  ],
                },
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-api-key",
    });
    const result = await collect(provider);
    expect(result.error).toBeUndefined();
    expect(result.events.find((event) => event.type === "citations")).toEqual({
      type: "citations",
      citations: [
        {
          url: "https://a.example",
          title: "A",
          startIndex: 0,
          endIndex: 1,
        },
        {
          url: "https://b.example",
          title: "B",
          startIndex: 1,
          endIndex: 2,
        },
      ],
    });
  });

  it("caps citations at 256, preserves order, and dedupes mapped fields", () => {
    expect(GOOGLE_GEMINI_CAPABILITIES.citations).toBe(true);
    const state = createGoogleGeminiCitationState();
    recordGoogleGeminiCitationResponsePart(state, { kind: "text", text: "x" });
    const chunks = Array.from({ length: 300 }, (_, index) => ({
      web: { uri: `https://example/${index}`, title: `T${index}` },
    }));
    const supports = Array.from({ length: 300 }, (_, index) => ({
      segment: { partIndex: 0, startIndex: 0, endIndex: 1 },
      groundingChunkIndices: [index],
    }));
    accumulateGoogleGeminiCitationMetadata(state, {
      groundingMetadata: {
        groundingChunks: chunks,
        groundingSupports: supports,
      },
    });
    const first = finalizeGoogleGeminiCitations(state);
    expect(first).toHaveLength(256);
    expect(first[0]).toEqual({
      url: "https://example/0",
      title: "T0",
      startIndex: 0,
      endIndex: 1,
    });
    expect(first[255]).toEqual({
      url: "https://example/255",
      title: "T255",
      startIndex: 0,
      endIndex: 1,
    });

    const duplicateState = createGoogleGeminiCitationState();
    recordGoogleGeminiCitationResponsePart(duplicateState, {
      kind: "text",
      text: "x",
    });
    accumulateGoogleGeminiCitationMetadata(duplicateState, {
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: "https://example/same", title: "Same" } },
        ],
        groundingSupports: [
          {
            segment: { partIndex: 0, startIndex: 0, endIndex: 1 },
            groundingChunkIndices: [0, 0],
          },
          {
            segment: { partIndex: 0, startIndex: 0, endIndex: 1 },
            groundingChunkIndices: [0],
          },
        ],
      },
    });
    expect(finalizeGoogleGeminiCitations(duplicateState)).toEqual([
      {
        url: "https://example/same",
        title: "Same",
        startIndex: 0,
        endIndex: 1,
      },
    ]);
  });

  it("never fetches citation URLs and ignores malformed metadata without leaking secrets", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              candidateChunk("safe", {
                groundingMetadata: {
                  groundingChunks: [
                    {
                      web: {
                        uri: "https://citation.invalid/citation-must-not-fetch",
                        title: "Opaque",
                      },
                    },
                  ],
                  groundingSupports: [
                    {
                      segment: { partIndex: 0, startIndex: 0, endIndex: 4 },
                      groundingChunkIndices: [0],
                    },
                  ],
                },
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = new GoogleGeminiProvider({
      baseURL: server.url,
      apiKey: "test-api-key",
    });
    const request = baseRequest();
    const result = await collect(provider, request);
    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe(
      "/v1beta/models/gemini-test:streamGenerateContent",
    );
    const malformed = await startServer({
      responses: [
        {
          sse: {
            events: [
              candidateChunk("safe", {
                groundingMetadata: {
                  groundingChunks: [
                    "SECRET_MALFORMED_CHUNK",
                    { web: { uri: 42, title: "SECRET_TITLE" } },
                  ],
                  groundingSupports: [
                    { groundingChunkIndices: "not-array" },
                    {
                      groundingChunkIndices: [0, 1],
                      segment: { partIndex: 0, startIndex: 0, endIndex: 4 },
                    },
                  ],
                },
                citationMetadata: "SECRET_CITATION_METADATA",
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const malformedProvider = new GoogleGeminiProvider({
      baseURL: malformed.url,
      apiKey: "test-api-key",
    });
    const malformedResult = await collect(malformedProvider);
    expect(malformedResult.error).toBeUndefined();
    for (const event of malformedResult.events) {
      expect(JSON.stringify(event)).not.toContain("SECRET_");
    }
    expect(
      malformedResult.events.some((event) => event.type === "citations"),
    ).toBe(false);
  });
});
