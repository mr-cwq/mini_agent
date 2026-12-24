import {
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleGeminiProvider } from "./google-gemini/provider.js";
import {
  buildGoogleGeminiRequestBody,
  GOOGLE_GEMINI_CAPABILITIES,
  MAX_GOOGLE_GEMINI_CACHED_CONTENT_LENGTH,
  preflightGoogleGeminiRequest,
  resolveGoogleGeminiProviderOptions,
  validateGoogleGeminiCacheOptions,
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

function finishChunk(
  finishReason: string,
  usageMetadata?: Record<string, unknown>,
): MockSseEvent {
  return sseChunk({
    candidates: [{ finishReason }],
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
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

function toolDefinition(): ProviderRequest["tools"][number] {
  return {
    name: "lookup",
    description: "Tool lookup",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    readOnly: false,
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

function withCachedContent(value: unknown): ProviderRequest {
  return baseRequest({
    providerOptions: { "google-gemini": { cachedContent: value as never } },
  });
}

describe("google-gemini context cache references", () => {
  it("maps valid cachedContent requests and omits systemInstruction, tools, and toolConfig", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("ok"),
              finishChunk("STOP", {
                promptTokenCount: 10,
                candidatesTokenCount: 1,
                totalTokenCount: 11,
                cachedContentTokenCount: 4,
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
    const request = baseRequest({
      providerOptions: {
        "google-gemini": { cachedContent: "cachedContents/cache_123" },
      },
      cache: { mode: "auto" },
    });
    expect(preflightIssues(request)).toEqual([]);
    const result = await collect(provider, request);
    expect(result.error).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.json()).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      cachedContent: "cachedContents/cache_123",
      generationConfig: { maxOutputTokens: 128 },
    });
    expect(result.events).toEqual([
      { type: "text_delta", text: "ok" },
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          outputTokens: 1,
          totalTokens: 11,
          cacheReadInputTokens: 4,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
  });

  it("omits cached-content-incompatible protocol fields in direct body mapping", () => {
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        system: "",
        providerOptions: {
          "google-gemini": { cachedContent: "cachedContents/a" },
        },
      }),
    );
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      cachedContent: "cachedContents/a",
      generationConfig: { maxOutputTokens: 128 },
    });
    expect(Object.hasOwn(body, "systemInstruction")).toBe(false);
    expect(Object.hasOwn(body, "tools")).toBe(false);
    expect(Object.hasOwn(body, "toolConfig")).toBe(false);
  });

  it("rejects cachedContent conflicts with system, tools, toolChoice, and cache.mode off", () => {
    expectPreflightIssue(
      baseRequest({
        system: "Be concise.",
        providerOptions: {
          "google-gemini": { cachedContent: "cachedContents/a" },
        },
      }),
      { path: "system", code: "invalid_request" },
    );
    expectPreflightIssue(
      baseRequest({
        tools: [toolDefinition()],
        providerOptions: {
          "google-gemini": { cachedContent: "cachedContents/a" },
        },
      }),
      { path: "tools", code: "invalid_request" },
    );
    expectPreflightIssue(
      baseRequest({
        tools: [toolDefinition()],
        toolChoice: "auto",
        providerOptions: {
          "google-gemini": { cachedContent: "cachedContents/a" },
        },
      }),
      { path: "toolChoice", code: "invalid_request" },
    );
    expectPreflightIssue(
      baseRequest({
        cache: { mode: "off" },
        providerOptions: {
          "google-gemini": { cachedContent: "cachedContents/a" },
        },
      }),
      {
        path: "providerOptions.google-gemini.cachedContent",
        code: "invalid_cache",
      },
    );
    expect(
      preflightIssues(
        baseRequest({
          system: "",
          providerOptions: {
            "google-gemini": { cachedContent: "cachedContents/a" },
          },
        }),
      ),
    ).toEqual([]);
  });

  it("rejects malformed cachedContent resource names before I/O without echoing secrets", () => {
    const invalid = [
      5,
      null,
      [],
      "",
      "cachedContents/",
      "cachedContents/../escape",
      "cachedContents/a/b",
      "cachedContents/a b",
      " cachedContents/a",
      "cachedContents/a\n",
      "other/a",
      `cachedContents/${"a".repeat(MAX_GOOGLE_GEMINI_CACHED_CONTENT_LENGTH)}`,
    ];
    for (const cachedContent of invalid) {
      expectPreflightIssue(withCachedContent(cachedContent), {
        path: "providerOptions.google-gemini.cachedContent",
        code: "invalid_provider_options",
      });
    }
    expect(
      JSON.stringify(preflightIssues(withCachedContent("SECRET_CACHE"))),
    ).not.toContain("SECRET_CACHE");
    expect(() =>
      validateGoogleGeminiCacheOptions(withCachedContent("bad")),
    ).not.toThrow();
  });

  it("resolves cachedContent only when valid and advertises automatic caching only", () => {
    expect(
      resolveGoogleGeminiProviderOptions({
        "google-gemini": { cachedContent: "cachedContents/ok" },
      }),
    ).toEqual({ cachedContent: "cachedContents/ok" });
    expect(
      resolveGoogleGeminiProviderOptions({
        "google-gemini": { cachedContent: "bad" },
      }),
    ).toEqual({});
    expect(GOOGLE_GEMINI_CAPABILITIES.promptCaching).toEqual({
      auto: true,
      explicitBreakpoints: false,
    });
  });

  it("propagates malformed cache usage as a sanitized protocol error", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("ok"),
              finishChunk("STOP", {
                promptTokenCount: 5,
                cachedContentTokenCount: 6,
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
    const result = await collect(
      provider,
      baseRequest({
        providerOptions: {
          "google-gemini": { cachedContent: "cachedContents/a" },
        },
      }),
    );
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((result.error as Error).message).toMatch(
      /cachedContentTokenCount exceeded promptTokenCount/i,
    );
  });
});
