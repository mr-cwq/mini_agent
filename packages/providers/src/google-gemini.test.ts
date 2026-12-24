import { inspect } from "node:util";
import {
  ConfigError,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultProviderRegistry } from "./adapters/registry.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  buildGoogleGeminiRequestBody,
  createGoogleGeminiHttpClient,
  createGoogleGeminiRoutes,
  createGoogleGeminiTransportMetadata,
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_CAPABILITIES,
  GOOGLE_GEMINI_DEFAULT_API_VERSION,
  GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV,
  GOOGLE_GEMINI_RESERVED_HEADERS,
  GoogleGeminiProvider,
  MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES,
  MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK,
  MAX_GOOGLE_GEMINI_STREAM_PARTS,
  mapGoogleGeminiErrorCategory,
  mapGoogleGeminiFinishReason,
  normalizeGoogleGeminiModelId,
  parseGoogleGeminiErrorHint,
  parseGoogleGeminiRetryDelay,
  preflightGoogleGeminiRequest,
  resolveGoogleGeminiConfig,
  validateGoogleGeminiFields,
} from "./google-gemini.js";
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

function sseChunk(data: Record<string, unknown>): MockSseEvent {
  return { data };
}

function textChunk(
  text: string,
  overrides: Record<string, unknown> = {},
): MockSseEvent {
  return sseChunk({
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
    ...overrides,
  });
}

function finishChunk(
  finishReason: string,
  options: {
    text?: string;
    usageMetadata?: Record<string, unknown>;
    extraCandidate?: Record<string, unknown>;
  } = {},
): MockSseEvent {
  return sseChunk({
    candidates: [
      {
        ...(options.text !== undefined
          ? { content: { role: "model", parts: [{ text: options.text }] } }
          : {}),
        finishReason,
        ...options.extraCandidate,
      },
    ],
    ...(options.usageMetadata !== undefined
      ? { usageMetadata: options.usageMetadata }
      : {}),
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

function createProvider(
  server: MockProviderServer,
  options: {
    apiKey?: string;
    baseURL?: string;
    apiVersion?: string;
    headers?: Record<string, string>;
    fetchImpl?: typeof fetch;
  } = {},
): GoogleGeminiProvider {
  return new GoogleGeminiProvider({
    baseURL: options.baseURL ?? server.url,
    apiKey: options.apiKey ?? "test-api-key",
    ...(options.apiVersion !== undefined
      ? { apiVersion: options.apiVersion }
      : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
}

async function createFactoryProvider(
  server: MockProviderServer,
  options: {
    readonly apiKey?: string;
    readonly retryMaxAttempts?: number;
  } = {},
): Promise<ReturnType<ProviderFactory["createProvider"]>> {
  const apiKey = options.apiKey ?? "test-api-key";
  const { config } = normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL: server.url,
          retry: {
            maxAttempts: options.retryMaxAttempts ?? 1,
            baseDelayMs: 0,
          },
          limits: { rateLimit: null },
        },
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
    },
    {
      registry: createDefaultProviderRegistry(),
      env: { GEMINI_API_KEY: apiKey },
    },
  );
  const factory = new ProviderFactory({
    config,
    env: { GEMINI_API_KEY: apiKey },
  });
  return factory.createProvider("main");
}

async function collect(
  provider: Pick<GoogleGeminiProvider, "stream">,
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

function googleGeminiConfig(
  connection: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    providers: {
      primary: {
        adapter: "google-gemini",
        baseURL: "https://generativelanguage.googleapis.com",
        ...connection,
      },
    },
    models: {
      main: { connection: "primary", model: "gemini-test" },
    },
  };
}

function configErrorFor(input: Record<string, unknown>): ConfigError {
  try {
    normalizeProviderConfig(input, {
      registry: createDefaultProviderRegistry(),
      env: { GEMINI_API_KEY: "config-secret" },
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected normalizeProviderConfig to reject.");
}

describe("google-gemini routes and configuration", () => {
  it("validates and normalizes model ids", () => {
    expect(normalizeGoogleGeminiModelId("gemini-2.5-flash")).toBe(
      "gemini-2.5-flash",
    );
    expect(normalizeGoogleGeminiModelId("models/gemini-2.5-flash")).toBe(
      "gemini-2.5-flash",
    );
    for (const invalid of [
      "",
      " ",
      "models/",
      "models/models/gemini",
      "models/gemini/path",
      "gemini?key=secret",
      "gemini#frag",
      "gemini\nx",
      "x".repeat(257),
      null,
      42,
    ]) {
      expect(normalizeGoogleGeminiModelId(invalid), String(invalid)).toBe(
        undefined,
      );
    }
  });

  it("builds service-root routes with apiVersion, proxy prefix, and SSE query", () => {
    const routes = createGoogleGeminiRoutes(
      "https://generativelanguage.googleapis.com/",
      "v1beta",
    );
    expect(routes.streamGenerateContent("gemini-2.5-flash")).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    expect(routes.generateContent("models/gemini-2.5-flash")).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(routes.models()).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models",
    );

    const proxyRoutes = createGoogleGeminiRoutes(
      "https://proxy.example/gemini/",
    );
    expect(proxyRoutes.streamGenerateContent("gemini-2.5-flash")).toBe(
      "https://proxy.example/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    expect(() => proxyRoutes.streamGenerateContent("../escape")).toThrow(
      ConfigError,
    );
    expect(() => createGoogleGeminiRoutes("https://example.com", "v1")).toThrow(
      ConfigError,
    );
  });

  it("defaults to v1beta and rejects unsupported apiVersion and unknown fields", () => {
    const context = { connectionName: "primary", path: "providers.primary" };
    expect(validateGoogleGeminiFields({}, context)).toEqual({
      ok: true,
      value: {},
    });
    expect(
      validateGoogleGeminiFields({ apiVersion: "v1beta" }, context),
    ).toEqual({ ok: true, value: { apiVersion: "v1beta" } });
    expect(resolveGoogleGeminiConfig({})).toMatchObject({
      apiVersion: "v1beta",
    });
    expect(resolveGoogleGeminiConfig({ apiVersion: "v1beta" }).apiVersion).toBe(
      "v1beta",
    );
    expect(() => resolveGoogleGeminiConfig({ apiVersion: "v1" })).toThrow(
      ConfigError,
    );

    const unsupported = validateGoogleGeminiFields(
      { apiVersion: "v1alpha" },
      context,
    );
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(unsupported.issues).toEqual([
        expect.objectContaining({
          path: "providers.primary.apiVersion",
        }),
      ]);
    }
    const unknown = validateGoogleGeminiFields({ region: "us" }, context);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.issues).toEqual([
        expect.objectContaining({ path: "providers.primary.region" }),
      ]);
    }
    for (const invalid of ["", "v1 beta", "v1\nbeta", 42]) {
      const result = validateGoogleGeminiFields(
        { apiVersion: invalid },
        context,
      );
      expect(result.ok, String(invalid)).toBe(false);
    }
  });

  it("registers the adapter and validates config before credentials or I/O", () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.ids()).toContain(GOOGLE_GEMINI_ADAPTER_ID);
    const adapter = registry.require(GOOGLE_GEMINI_ADAPTER_ID);
    expect(adapter.id).toBe(GOOGLE_GEMINI_ADAPTER_ID);
    expect(adapter.defaultCredentialEnv).toBe(
      GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV,
    );
    expect(adapter.defaultCapabilities).toBe(GOOGLE_GEMINI_CAPABILITIES);
    expect(GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV).toBe("GEMINI_API_KEY");
    expect(GOOGLE_GEMINI_DEFAULT_API_VERSION).toBe("v1beta");
    expect(GOOGLE_GEMINI_RESERVED_HEADERS).toEqual(["x-goog-api-key"]);

    const { config } = normalizeProviderConfig(googleGeminiConfig(), {
      registry,
      env: { GEMINI_API_KEY: "config-secret" },
    });
    expect(config.providers.primary?.adapter).toBe("google-gemini");
    expect(config.providers.primary?.fields).toEqual({});

    const errorCases: Array<[Record<string, unknown>, string]> = [
      [{ apiVersion: "v1" }, "providers.primary.apiVersion"],
      [{ apiVersion: 12 }, "providers.primary.apiVersion"],
      [{ extra: true }, "providers.primary.extra"],
      [{ auth: { strategy: "bearer" } }, "providers.primary.auth.strategy"],
      [
        { headers: { "x-goog-api-key": "smuggled" } },
        "providers.primary.headers.x-goog-api-key",
      ],
      [
        { headers: { "X-Goog-Api-Key": "smuggled" } },
        "providers.primary.headers.X-Goog-Api-Key",
      ],
      [{ baseURL: "http://example.com" }, "providers.primary.baseURL"],
    ];
    for (const [connection, path] of errorCases) {
      const error = configErrorFor(googleGeminiConfig(connection));
      expect(error.message, path).toContain(path);
    }
  });

  it("exposes only implemented foundation capabilities", () => {
    expect(GOOGLE_GEMINI_CAPABILITIES).toMatchObject({
      streaming: true,
      tools: false,
      toolChoice: false,
      parallelToolCalls: false,
      structuredOutput: false,
      reasoning: { blocks: false, signatures: false, summaries: false },
      inputModalities: {
        text: true,
        image: false,
        document: false,
        audio: false,
      },
      citations: false,
      promptCaching: { auto: false, explicitBreakpoints: false },
      embeddings: false,
      batch: false,
      modelListing: false,
      tokenCounting: { provider: false, estimated: false },
      usageDetails: {
        cacheRead: true,
        cacheWrite: false,
        reasoningTokens: true,
      },
    });
  });

  it("builds the shared operation client with validated auth, secrets, and metadata", () => {
    const auth = {
      id: "x-goog-api-key" as const,
      headerName: "x-goog-api-key",
      reservedHeaders: ["x-goog-api-key"],
      createHeaders: (credential: string) => ({
        "x-goog-api-key": credential,
      }),
    };
    const client = createGoogleGeminiHttpClient({
      connectionName: "primary",
      baseURL: "https://proxy.example/gemini/",
      headers: { "x-custom": "yes" },
      auth,
      credential: "client-secret",
      apiVersion: "v1beta",
    });
    expect(client.routes.streamGenerateContent("gemini-test")).toBe(
      "https://proxy.example/gemini/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
    );
    expect(client.headers).toMatchObject({
      "x-custom": "yes",
      "x-goog-api-key": "client-secret",
      accept: "application/json",
    });
    expect(client.knownSecrets).toEqual(["client-secret", "yes"]);
    expect(
      createGoogleGeminiTransportMetadata({
        connectionName: "primary",
        attempt: 2,
        knownSecrets: ["client-secret"],
        model: "gemini-test",
        requestId: "req_1",
      }),
    ).toEqual({
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 2,
      requestId: "req_1",
      knownSecrets: ["client-secret"],
    });

    expect(() =>
      createGoogleGeminiHttpClient({
        connectionName: "primary",
        baseURL: "https://example.com",
        headers: {},
        auth: {
          id: "bearer",
          headerName: "authorization",
          reservedHeaders: ["authorization"],
          createHeaders: (credential) => ({
            authorization: `Bearer ${credential}`,
          }),
        },
        credential: "secret",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createGoogleGeminiHttpClient({
        connectionName: "primary",
        baseURL: "https://example.com",
        headers: { "x-goog-api-key": "smuggled" },
        auth,
        credential: "secret",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createGoogleGeminiHttpClient({
        connectionName: "primary",
        baseURL: "https://example.com",
        headers: {},
        auth,
        credential: "  ",
      }),
    ).toThrow(ConfigError);
  });
});

describe("google-gemini request mapping and preflight", () => {
  it("maps text history, systemInstruction, and maxOutputTokens", () => {
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        system: "Be concise.",
        messages: [
          { role: "user", parts: [{ type: "text", text: "hi" }] },
          { role: "assistant", parts: [{ type: "text", text: "hello" }] },
          {
            role: "user",
            parts: [
              { type: "text", text: "part one " },
              { type: "text", text: "part two" },
            ],
          },
        ],
      }),
    );
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: "Be concise." }] },
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "hello" }] },
        {
          role: "user",
          parts: [{ text: "part one " }, { text: "part two" }],
        },
      ],
      generationConfig: { maxOutputTokens: 128 },
    });
    expect(
      buildGoogleGeminiRequestBody(
        baseRequest({ system: "", maxOutputTokens: undefined }),
      ),
    ).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
  });

  it("fails closed preflight for unsupported parts, roles, tools, and options", () => {
    const cases: Array<{ request: ProviderRequest; path: string }> = [
      { request: baseRequest({ model: "../escape" }), path: "model" },
      {
        request: baseRequest({
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: {},
                  providerMetadata: undefined,
                } as never,
              ],
            },
          ],
        }),
        path: "messages.0.parts.0",
      },
      {
        request: baseRequest({
          messages: [{ role: "tool", parts: [] }],
        }),
        path: "messages.0.role",
      },
      {
        request: baseRequest({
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
          ],
        }),
        path: "messages.0.parts.0",
      },
      {
        request: baseRequest({
          tools: [
            {
              name: "lookup",
              description: "Lookup",
              parameters: { type: "object" },
              readOnly: false,
            },
          ],
        }),
        path: "tools",
      },
      {
        request: baseRequest({ toolChoice: "auto", tools: [] }),
        path: "toolChoice",
      },
      {
        request: baseRequest({ parallelToolCalls: true }),
        path: "parallelToolCalls",
      },
      {
        request: baseRequest({ responseFormat: "json_object" }),
        path: "responseFormat",
      },
      {
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "x",
            schema: { type: "object" },
          },
        }),
        path: "responseFormat",
      },
      {
        request: baseRequest({
          generation: { reasoning: { budgetTokens: 10 } },
        }),
        path: "generation",
      },
      { request: baseRequest({ temperature: 0.5 }), path: "temperature" },
      { request: baseRequest({ n: 1 }), path: "n" },
      {
        request: baseRequest({
          providerOptions: { "google-gemini": { unknown: true } },
        }),
        path: "providerOptions.google-gemini.unknown",
      },
    ];
    for (const scenario of cases) {
      let error: unknown;
      try {
        preflightGoogleGeminiRequest(scenario.request);
      } catch (caught) {
        error = caught;
      }
      expect(error, scenario.path).toBeInstanceOf(ProviderRequestError);
      expect(
        (error as ProviderRequestError).issues.some(
          (issue) => issue.path === scenario.path,
        ),
        scenario.path,
      ).toBe(true);
    }
  });
});

describe("google-gemini error and finish mapping", () => {
  it("parses bounded Google RPC RetryInfo delays", () => {
    expect(parseGoogleGeminiRetryDelay("4s")).toBe(4_000);
    expect(parseGoogleGeminiRetryDelay("1.5s")).toBe(1_500);
    expect(parseGoogleGeminiRetryDelay("0.0009s")).toBe(0);
    expect(parseGoogleGeminiRetryDelay("0s")).toBe(0);
    expect(parseGoogleGeminiRetryDelay("999999999999999999999s")).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    for (const invalid of [
      "-1s",
      "1",
      "1ms",
      "1e3s",
      "1.s",
      "1.1234567890s",
      "",
      " ".repeat(100),
      null,
      4,
    ]) {
      expect(parseGoogleGeminiRetryDelay(invalid), String(invalid)).toBe(
        undefined,
      );
    }
  });

  it("maps Google RPC statuses and HTTP fallbacks to shared categories", () => {
    const cases: Array<[number, string, string, string]> = [
      [401, "UNAUTHENTICATED", "bad key", "authentication"],
      [403, "PERMISSION_DENIED", "denied", "authentication"],
      [429, "RESOURCE_EXHAUSTED", "rate limited", "rate_limit"],
      [429, "RESOURCE_EXHAUSTED", "quota exceeded", "quota"],
      [400, "INVALID_ARGUMENT", "API key not valid", "authentication"],
      [
        400,
        "INVALID_ARGUMENT",
        "request exceeds context length",
        "context_length",
      ],
      [400, "INVALID_ARGUMENT", "blocked due to safety", "content_filter"],
      [400, "INVALID_ARGUMENT", "bad field", "invalid_request"],
      [400, "FAILED_PRECONDITION", "bad state", "invalid_request"],
      [404, "NOT_FOUND", "missing", "invalid_request"],
      [409, "ALREADY_EXISTS", "exists", "invalid_request"],
      [501, "UNIMPLEMENTED", "not implemented", "unsupported_capability"],
      [500, "INTERNAL", "internal", "server"],
      [503, "UNAVAILABLE", "overloaded", "overloaded"],
      [504, "DEADLINE_EXCEEDED", "deadline", "timeout"],
      [499, "CANCELLED", "cancelled", "cancelled"],
      [429, "", "quota exceeded", "quota"],
      [429, "", "slow down", "rate_limit"],
      [400, "", "context window exceeded", "context_length"],
      [400, "", "safety blocked", "content_filter"],
      [400, "", "bad request", "invalid_request"],
      [503, "", "unavailable", "overloaded"],
      [500, "", "internal", "server"],
      [302, "", "redirect", "protocol"],
    ];
    for (const [status, rpcStatus, message, expected] of cases) {
      expect(
        mapGoogleGeminiErrorCategory(status, rpcStatus, message),
        `${status} ${rpcStatus} ${message}`,
      ).toBe(expected);
    }
  });

  it("extracts bounded HTTP error hints from Google RPC bodies", () => {
    const retryInfo = {
      "@type": "type.googleapis.com/google.rpc.RetryInfo",
      retryDelay: "1.5s",
    };
    const hint = parseGoogleGeminiErrorHint({
      status: 429,
      errorText: JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "quota exceeded BODY_SECRET",
          details: [retryInfo],
        },
      }),
    });
    expect(hint).toEqual({ category: "quota", retryAfterMs: 1_500 });
    expect(
      parseGoogleGeminiErrorHint({
        status: 503,
        errorText: "not-json SECRET_BODY",
      }),
    ).toBeUndefined();
    expect(
      parseGoogleGeminiErrorHint({
        status: 503,
        errorText: JSON.stringify({
          error: {
            status: "UNAVAILABLE",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.RetryInfo",
                retryDelay: "-2s",
              },
            ],
          },
        }),
      }),
    ).toEqual({ category: "overloaded" });
  });

  it.each<[string, string]>([
    ["STOP", "stop"],
    ["MAX_TOKENS", "length"],
    ["SAFETY", "content_filter"],
    ["RECITATION", "content_filter"],
    ["BLOCKLIST", "content_filter"],
    ["PROHIBITED_CONTENT", "content_filter"],
    ["SPII", "content_filter"],
    ["IMAGE_SAFETY", "content_filter"],
    ["LANGUAGE", "incomplete"],
    ["OTHER", "incomplete"],
    ["IMAGE_OTHER", "incomplete"],
    ["NO_IMAGE", "incomplete"],
    ["MALFORMED_FUNCTION_CALL", "error"],
    ["UNEXPECTED_TOOL_CALL", "error"],
    ["TOO_MANY_TOOL_CALLS", "error"],
    ["MALFORMED_RESPONSE", "error"],
    ["MISSING_THOUGHT_SIGNATURE", "error"],
  ])("maps finish reason %s to %s", (raw, expected) => {
    expect(mapGoogleGeminiFinishReason(raw)).toBe(expected);
  });

  it("maps tool-call STOP and rejects unknown finish reasons", () => {
    expect(mapGoogleGeminiFinishReason("STOP", { hasToolCalls: true })).toBe(
      "tool_calls",
    );
    expect(mapGoogleGeminiFinishReason("FUTURE_REASON")).toBeUndefined();
    expect(mapGoogleGeminiFinishReason("")).toBeUndefined();
  });
});

describe("google-gemini streaming foundation", () => {
  it("streams text end to end through ProviderFactory with auth and request mapping", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("Hel"),
              textChunk("lo"),
              finishChunk("STOP", {
                usageMetadata: {
                  promptTokenCount: 10,
                  toolUsePromptTokenCount: 3,
                  candidatesTokenCount: 5,
                  thoughtsTokenCount: 2,
                  cachedContentTokenCount: 4,
                  totalTokenCount: 20,
                },
              }),
            ],
          },
        },
      ],
    });
    const { config } = normalizeProviderConfig(
      {
        providers: {
          primary: {
            adapter: "google-gemini",
            baseURL: `${server.url}/gemini/`,
            headers: { "X-Custom": "yes" },
            retry: { maxAttempts: 1 },
            limits: { rateLimit: null },
          },
        },
        models: {
          main: { connection: "primary", model: "gemini-test" },
        },
      },
      {
        env: { GEMINI_API_KEY: "factory-secret" },
        registry: createDefaultProviderRegistry(),
      },
    );
    const factory = new ProviderFactory({
      config,
      env: { GEMINI_API_KEY: "factory-secret" },
    });
    const provider = await factory.createProvider("main");
    const result = await collect(provider);

    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      {
        type: "usage",
        usage: {
          inputTokens: 13,
          outputTokens: 7,
          totalTokens: 20,
          cacheReadInputTokens: 4,
          reasoningTokens: 2,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe(
      "/gemini/v1beta/models/gemini-test:streamGenerateContent",
    );
    expect(request?.query).toBe("alt=sse");
    expect(request?.header("x-goog-api-key")).toBe("factory-secret");
    expect(request?.header("authorization")).toBeUndefined();
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("accept")).toBe("text/event-stream");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.json()).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: { maxOutputTokens: 128 },
    });
  });

  it("maps cumulative usage snapshots and rejects invalid usage invariants", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              textChunk("a", {
                usageMetadata: {
                  promptTokenCount: 10,
                  candidatesTokenCount: 1,
                },
              }),
              textChunk("b", {
                usageMetadata: {
                  promptTokenCount: 10,
                  candidatesTokenCount: 4,
                  thoughtsTokenCount: 2,
                  cachedContentTokenCount: 6,
                  totalTokenCount: 16,
                },
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "a" },
      { type: "text_delta", text: "b" },
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          outputTokens: 6,
          totalTokens: 16,
          cacheReadInputTokens: 6,
          reasoningTokens: 2,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);

    const invalidUsageCases: Array<Record<string, unknown>> = [
      { promptTokenCount: -1 },
      { promptTokenCount: 1.5 },
      { promptTokenCount: "10" },
      { promptTokenCount: null },
      {
        promptTokenCount: 5,
        cachedContentTokenCount: 6,
      },
      { cachedContentTokenCount: 5 },
    ];
    for (const usageMetadata of invalidUsageCases) {
      const invalidServer = await startServer({
        responses: [
          {
            sse: {
              events: [finishChunk("STOP", { usageMetadata })],
            },
          },
        ],
      });
      const invalid = await collect(createProvider(invalidServer));
      expect(invalid.events, JSON.stringify(usageMetadata)).toEqual([]);
      expect(invalid.error, JSON.stringify(usageMetadata)).toMatchObject({
        category: "protocol",
        retryable: false,
      });
    }
  });

  it("streams thought summaries in order before text", async () => {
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
                      parts: [{ text: "think ", thought: true }],
                    },
                  },
                ],
              }),
              sseChunk({
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "more", thought: true }],
                    },
                  },
                ],
              }),
              textChunk("answer"),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "think " },
      { type: "reasoning_delta", text: "more" },
      { type: "reasoning_end" },
      { type: "text_delta", text: "answer" },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
  });

  it("does not open reasoning for empty thought parts", async () => {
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
                      parts: [{ text: "", thought: true }, { text: "answer" }],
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
    const result = await collect(createProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "answer" },
      { type: "done", finishReason: "stop", rawFinishReason: "STOP" },
    ]);
  });

  it("normalizes promptFeedback blocks as content_filter with raw reason", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                promptFeedback: { blockReason: "SAFETY" },
                usageMetadata: { promptTokenCount: 3 },
              }),
            ],
          },
        },
      ],
    });
    const result = await collect(await createFactoryProvider(server));
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 0,
          totalTokens: 3,
          source: "provider",
        },
      },
      {
        type: "done",
        finishReason: "content_filter",
        rawFinishReason: "SAFETY",
      },
    ]);
  });

  it.each<{
    name: string;
    events: MockSseEvent[];
    rawSse?: string;
    message: RegExp;
  }>([
    {
      name: "empty stream",
      events: [],
      message: /without any SSE data/i,
    },
    {
      name: "SSE event name",
      events: [{ event: "message", data: { candidates: [] } }],
      message: /event name/i,
    },
    {
      name: "[DONE] marker",
      rawSse: "data: [DONE]\n\n",
      events: [],
      message: /\[DONE\]/,
    },
    {
      name: "malformed JSON",
      rawSse: "data: {nope\n\n",
      events: [],
      message: /malformed JSON/i,
    },
    {
      name: "non-object JSON",
      rawSse: "data: []\n\n",
      events: [],
      message: /JSON object/i,
    },
    {
      name: "empty chunk object",
      rawSse: "data: {}\n\n",
      events: [],
      message: /candidates|promptFeedback|usage/i,
    },
    {
      name: "EOF without terminal",
      events: [textChunk("partial")],
      message: /terminal/i,
    },
    {
      name: "multiple candidates",
      events: [
        sseChunk({
          candidates: [
            { content: { parts: [{ text: "a" }] } },
            { content: { parts: [{ text: "b" }] } },
          ],
        }),
      ],
      message: /multiple candidates/i,
    },
    {
      name: "non-zero candidate index",
      events: [
        sseChunk({
          candidates: [
            {
              index: 1,
              content: { parts: [{ text: "a" }] },
              finishReason: "STOP",
            },
          ],
        }),
      ],
      message: /index/i,
    },
    {
      name: "malformed candidate index",
      events: [
        sseChunk({
          candidates: [{ index: "0", finishReason: "STOP" }],
        }),
      ],
      message: /index/i,
    },
    {
      name: "candidate content without parts",
      events: [sseChunk({ candidates: [{ content: { role: "model" } }] })],
      message: /parts/i,
    },
    {
      name: "unexpected content role",
      events: [
        sseChunk({
          candidates: [{ content: { role: "user", parts: [{ text: "x" }] } }],
        }),
      ],
      message: /role/i,
    },
    {
      name: "unknown part type",
      events: [
        sseChunk({
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "lookup", args: {} } }],
              },
            },
          ],
        }),
      ],
      message: /part/i,
    },
    {
      name: "malformed text part",
      events: [
        sseChunk({
          candidates: [{ content: { parts: [{ text: 42 }] } }],
        }),
      ],
      message: /part/i,
    },
    {
      name: "malformed thought flag",
      events: [
        sseChunk({
          candidates: [{ content: { parts: [{ text: "x", thought: "yes" }] } }],
        }),
      ],
      message: /thought/i,
    },
    {
      name: "unknown finish reason",
      events: [finishChunk("FUTURE_REASON")],
      message: /finishReason/i,
    },
    {
      name: "duplicate finish reason",
      events: [finishChunk("STOP"), finishChunk("STOP")],
      message: /terminal|finishReason/i,
    },
    {
      name: "conflicting finish reason",
      events: [finishChunk("STOP"), finishChunk("MAX_TOKENS")],
      message: /terminal|finishReason/i,
    },
    {
      name: "content after finish",
      events: [finishChunk("STOP"), textChunk("late")],
      message: /terminal|finish/i,
    },
    {
      name: "prompt block plus finish in one chunk",
      events: [
        sseChunk({
          candidates: [{ finishReason: "STOP" }],
          promptFeedback: { blockReason: "SAFETY" },
        }),
      ],
      message: /promptFeedback|terminal|conflict/i,
    },
    {
      name: "prompt block after finish",
      events: [
        finishChunk("STOP"),
        sseChunk({ promptFeedback: { blockReason: "SAFETY" } }),
      ],
      message: /terminal|promptFeedback/i,
    },
    {
      name: "malformed promptFeedback",
      events: [sseChunk({ promptFeedback: "SAFETY" })],
      message: /promptFeedback/i,
    },
    {
      name: "empty prompt block reason",
      events: [sseChunk({ promptFeedback: { blockReason: "" } })],
      message: /blockReason/i,
    },
    {
      name: "malformed usageMetadata",
      events: [
        finishChunk("STOP", { usageMetadata: { promptTokenCount: -1 } }),
      ],
      message: /promptTokenCount/i,
    },
  ])(
    "rejects $name as a non-retryable protocol error",
    async ({ events, rawSse, message }) => {
      const server = await startServer({
        responses: [
          rawSse !== undefined
            ? { body: rawSse, headers: { "content-type": "text/event-stream" } }
            : { sse: { events } },
        ],
      });
      const result = await collect(createProvider(server));
      expect(result.error).toBeInstanceOf(ProviderError);
      const error = result.error as ProviderError;
      expect(error.message).toMatch(message);
      expect(error.retryable).toBe(false);
      expect(error.provider).toBe("google-gemini");
      expect(error.model).toBe("gemini-test");
      expect(error.attempt).toBe(1);
      expect(error.message).not.toContain("UPSTREAM_BODY_MARKER");
      expect(inspect(error)).not.toContain("UPSTREAM_BODY_MARKER");
    },
  );

  it("maps in-stream error payloads with retry metadata and no body leak", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                error: {
                  code: 503,
                  status: "UNAVAILABLE",
                  message: "UPSTREAM_BODY_MARKER overloaded",
                  details: [
                    {
                      "@type": "type.googleapis.com/google.rpc.RetryInfo",
                      retryDelay: "2s",
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    });
    const result = await collect(await createFactoryProvider(server));
    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error).toMatchObject({
      category: "overloaded",
      retryable: true,
      status: 503,
      retryAfterMs: 2_000,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 1,
    });
    expect(error.message).toContain("UNAVAILABLE");
    expect(error.message).not.toContain("UPSTREAM_BODY_MARKER");
    expect(inspect(error)).not.toContain("UPSTREAM_BODY_MARKER");
  });

  it("fails closed on malformed extra candidates and non-retryable protocol state", async () => {
    const cases: Array<{ payload: Record<string, unknown>; message: RegExp }> =
      [
        { payload: { candidates: "bad" }, message: /candidates/i },
        { payload: { candidates: [42] }, message: /candidate/i },
        {
          payload: { candidates: [{ finishReason: 42 }] },
          message: /finishReason/i,
        },
        {
          payload: {
            candidates: [
              { content: { parts: [{ text: "x", thoughtSignature: 42 }] } },
            ],
          },
          message: /thoughtSignature|part/i,
        },
        {
          payload: { usageMetadata: "bad" },
          message: /usage/i,
        },
      ];
    for (const { payload, message } of cases) {
      const server = await startServer({
        responses: [{ sse: { events: [sseChunk(payload)] } }],
      });
      const result = await collect(createProvider(server));
      expect(result.error).toBeInstanceOf(ProviderError);
      expect((result.error as ProviderError).category).toBe("protocol");
      expect((result.error as ProviderError).message).toMatch(message);
    }
  });

  it("fails preflight before any network I/O", async () => {
    let fetchCalls = 0;
    const provider = new GoogleGeminiProvider({
      baseURL: "https://example.com",
      apiKey: "secret",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    const result = await collect(provider, baseRequest({ model: "../escape" }));
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    expect(fetchCalls).toBe(0);
  });

  it("rejects oversized SSE input frames as protocol errors", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              sseChunk({
                candidates: [
                  {
                    content: {
                      parts: [{ text: "x".repeat(1_100_000) }],
                    },
                  },
                ],
              }),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server));
    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((result.error as ProviderError).message).toMatch(
      /SSE line exceeded/i,
    );
  });

  it("rejects oversized accumulated output, reasoning, and part counts as protocol errors", async () => {
    const chunkCountForCap = Math.floor(
      MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES / 900_000,
    );
    const cases: Array<{
      name: string;
      events: MockSseEvent[];
      message: RegExp;
    }> = [
      {
        name: "accumulated text",
        events: Array.from({ length: chunkCountForCap + 1 }, () =>
          textChunk("x".repeat(900_000)),
        ),
        message: /maximum accumulated output text/i,
      },
      {
        name: "accumulated reasoning",
        events: [
          sseChunk({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "t".repeat(600_000), thought: true }],
                },
              },
            ],
          }),
          sseChunk({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "t".repeat(600_000), thought: true }],
                },
              },
            ],
          }),
        ],
        message: /maximum accumulated reasoning content/i,
      },
      {
        name: "parts per chunk",
        events: [
          sseChunk({
            candidates: [
              {
                content: {
                  parts: Array.from(
                    { length: MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK + 1 },
                    () => ({ text: "a" }),
                  ),
                },
              },
            ],
          }),
        ],
        message: /content parts/i,
      },
      {
        name: "total stream parts",
        events: Array.from(
          {
            length:
              Math.floor(
                MAX_GOOGLE_GEMINI_STREAM_PARTS /
                  MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK,
              ) + 2,
          },
          () =>
            sseChunk({
              candidates: [
                {
                  content: {
                    parts: Array.from(
                      { length: MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK },
                      () => ({ text: "" }),
                    ),
                  },
                },
              ],
            }),
        ),
        message: /content parts/i,
      },
    ];

    for (const scenario of cases) {
      const server = await startServer({
        responses: [{ sse: { events: scenario.events } }],
      });
      const result = await collect(createProvider(server));
      expect(result.error, scenario.name).toBeInstanceOf(ProviderError);
      expect(result.error, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
      });
      expect((result.error as ProviderError).message, scenario.name).toMatch(
        scenario.message,
      );
    }
  });
});

describe("google-gemini HTTP error mapping and redaction", () => {
  it("maps RPC errors, applies RetryInfo hints, and redacts secrets", async () => {
    const apiKey = "sk-gemini-secret-123";
    const bodySecret = "BODY_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 429,
          headers: {
            "x-request-id": `req_${apiKey}`,
            "retry-after": "9",
          },
          body: JSON.stringify({
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              message: `quota exceeded ${bodySecret} ${apiKey}`,
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.RetryInfo",
                  retryDelay: "1.5s",
                },
              ],
            },
          }),
        },
      ],
    });
    const provider = await createFactoryProvider(server, {
      apiKey: "sk-gemini-secret-123",
    });
    const result = await collect(provider);
    expect(result.events).toEqual([]);
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error).toMatchObject({
      category: "quota",
      retryable: false,
      status: 429,
      retryAfterMs: 1_500,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 1,
      requestId: "req_[REDACTED]",
    });
    for (const forbidden of [apiKey, bodySecret]) {
      expect(error.message).not.toContain(forbidden);
      expect(inspect(error)).not.toContain(forbidden);
    }
    expect(error.detail).toBeUndefined();
    expect(inspect(error)).not.toContain("RESOURCE_EXHAUSTED");
  });

  it("falls back to the Retry-After header and status classification when hints omit fields", async () => {
    const server = await startServer({
      responses: [
        {
          status: 503,
          headers: { "retry-after": "2" },
          body: JSON.stringify({
            error: {
              status: "UNAVAILABLE",
              message: "temporarily busy",
            },
          }),
        },
      ],
    });
    const provider = await createFactoryProvider(server, {
      apiKey: "sk-gemini-secret-123",
    });
    const result = await collect(provider);
    expect(result.error).toMatchObject({
      category: "overloaded",
      retryable: true,
      status: 503,
      retryAfterMs: 2_000,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      attempt: 1,
    });
  });

  it("classifies context errors without retrying or leaking the body", async () => {
    const server = await startServer({
      responses: [
        {
          status: 400,
          body: JSON.stringify({
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: "request exceeds context window BODY_SECRET",
            },
          }),
        },
      ],
    });
    const provider = await createFactoryProvider(server, {
      apiKey: "sk-gemini-secret-123",
    });
    const result = await collect(provider);
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error).toMatchObject({
      category: "context_length",
      retryable: false,
      status: 400,
      provider: "google-gemini",
      attempt: 1,
    });
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.message).not.toContain("BODY_SECRET");
    expect(inspect(error)).not.toContain("BODY_SECRET");
  });
});
