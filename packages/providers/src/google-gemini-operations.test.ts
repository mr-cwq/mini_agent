import { inspect } from "node:util";
import {
  ConfigError,
  type ProviderEmbeddingRequest,
  ProviderError,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { googleGeminiAdapterDefinition } from "./adapters/google-gemini.js";
import { resolveProviderAuthStrategy } from "./adapters/security.js";
import type {
  ProviderAdapterOperationContext,
  ProviderAdapterTokenCountContext,
  ProviderAdapterTokenCountProviderContext,
  ProviderAuthStrategy,
} from "./adapters/types.js";
import type { ProviderAttemptContext } from "./attempt.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import type { ProviderCredentialResolver } from "./credentials/index.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./execution/index.js";
import {
  buildGoogleGeminiTokenCountRequestBody,
  createGoogleGeminiRoutes,
  createGoogleGeminiThoughtSignatureMetadataEntry,
  GOOGLE_GEMINI_CAPABILITIES,
  GOOGLE_GEMINI_MAX_EMBED_BATCH_SIZE,
  type GoogleGeminiFields,
  preflightGoogleGeminiEmbeddingRequest,
  preflightGoogleGeminiTokenCountRequest,
} from "./google-gemini.js";
import { ProviderFactory } from "./provider-factory.js";
import {
  type MockProviderServer,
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

function authStrategy(): ProviderAuthStrategy {
  const strategy = resolveProviderAuthStrategy("x-goog-api-key");
  if (strategy === undefined) {
    throw new Error("Missing x-goog-api-key strategy");
  }
  return strategy;
}

function embedHook() {
  const embed = googleGeminiAdapterDefinition.embed;
  if (embed === undefined) {
    throw new Error("Expected Gemini embed hook.");
  }
  return embed;
}

function countTokensHook() {
  const countTokens = googleGeminiAdapterDefinition.countTokens;
  if (countTokens === undefined) {
    throw new Error("Expected Gemini countTokens hook.");
  }
  return countTokens;
}

function createAttemptContext(
  signal: AbortSignal = new AbortController().signal,
): ProviderAttemptContext {
  return {
    attempt: 1,
    signal,
    reportResponseStart() {},
    reportActivity() {},
  };
}

function providerOperationContext(
  overrides: Partial<ProviderAdapterOperationContext<GoogleGeminiFields>> = {},
): ProviderAdapterOperationContext<GoogleGeminiFields> {
  return {
    connectionName: "primary",
    baseURL: "https://gemini.example",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "gemini-secret",
    attempt: createAttemptContext(),
    model: "gemini-embedding",
    capabilities: GOOGLE_GEMINI_CAPABILITIES,
    ...overrides,
  };
}

function providerTokenCountContext(
  overrides: Partial<
    ProviderAdapterTokenCountProviderContext<GoogleGeminiFields>
  > = {},
): ProviderAdapterTokenCountProviderContext<GoogleGeminiFields> {
  return {
    execution: "provider",
    connectionName: "primary",
    baseURL: "https://gemini.example",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "gemini-secret",
    attempt: createAttemptContext(),
    model: "gemini-test",
    capabilities: GOOGLE_GEMINI_CAPABILITIES,
    ...overrides,
  };
}

function captureError(run: () => unknown): Promise<unknown> {
  return Promise.resolve()
    .then(run)
    .then(
      () => {
        throw new Error("Expected operation to fail.");
      },
      (error: unknown) => error,
    );
}

function configFor(
  server: MockProviderServer,
  options: {
    connectionExtra?: Record<string, unknown>;
    embedProfileOverrides?: Record<string, unknown>;
    mainProfileOverrides?: Record<string, unknown>;
  } = {},
) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL: `${server.url}/proxy/`,
          headers: { "X-Custom": "yes" },
          ...options.connectionExtra,
        },
      },
      models: {
        embed: {
          connection: "primary",
          model: "gemini-embedding",
          ...options.embedProfileOverrides,
        },
        main: {
          connection: "primary",
          model: "gemini-test",
          ...options.mainProfileOverrides,
        },
      },
    },
    { env: { GEMINI_API_KEY: "factory-secret" } },
  ).config;
}

function createFactory(
  server: MockProviderServer,
  options: {
    config?: ReturnType<typeof configFor>;
    connectionExtra?: Record<string, unknown>;
    embedProfileOverrides?: Record<string, unknown>;
    mainProfileOverrides?: Record<string, unknown>;
    credentialResolver?: ProviderCredentialResolver;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  } = {},
): {
  factory: ProviderFactory;
  observations: ProviderAttemptObservation[];
} {
  const observations: ProviderAttemptObservation[] = [];
  const runtime = new ProviderExecutionRuntime({
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
    },
  });
  const factory = new ProviderFactory({
    config:
      options.config ??
      configFor(server, {
        ...(options.connectionExtra !== undefined
          ? { connectionExtra: options.connectionExtra }
          : {}),
        ...(options.embedProfileOverrides !== undefined
          ? { embedProfileOverrides: options.embedProfileOverrides }
          : {}),
        ...(options.mainProfileOverrides !== undefined
          ? { mainProfileOverrides: options.mainProfileOverrides }
          : {}),
      }),
    executionRuntime: runtime,
    env: options.env ?? { GEMINI_API_KEY: "factory-secret" },
    ...(options.credentialResolver !== undefined
      ? { credentialResolver: options.credentialResolver }
      : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  return { factory, observations };
}

const tools: ToolDefinition[] = [
  {
    name: "echo",
    description: "Echo text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    readOnly: true,
  },
];

describe("google-gemini embeddings operations", () => {
  it("advertises operations and exposes Gemini operation routes", () => {
    expect(GOOGLE_GEMINI_CAPABILITIES.embeddings).toBe(true);
    expect(GOOGLE_GEMINI_CAPABILITIES.tokenCounting).toEqual({
      provider: true,
      estimated: false,
    });
    expect(GOOGLE_GEMINI_MAX_EMBED_BATCH_SIZE).toBe(100);
    const routes = createGoogleGeminiRoutes("https://proxy.example/gemini/");
    expect(routes.embedContent("gemini-embedding")).toBe(
      "https://proxy.example/gemini/v1beta/models/gemini-embedding:embedContent",
    );
    expect(routes.batchEmbedContents("gemini-embedding")).toBe(
      "https://proxy.example/gemini/v1beta/models/gemini-embedding:batchEmbedContents",
    );
    expect(routes.countTokens("gemini-test")).toBe(
      "https://proxy.example/gemini/v1beta/models/gemini-test:countTokens",
    );
  });

  it("maps a single string to embedContent with normalized dimensions and usage", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_embed_1" },
          json: {
            embedding: { values: [0.1, 0.2, 0.3, 0.4] },
            usageMetadata: {
              promptTokenCount: 2,
              totalTokenCount: 2,
              extra: true,
            },
            unknown: "ignored",
          },
        },
      ],
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: { limits: { rateLimit: null } },
    });
    const result = await factory.embed("embed", {
      input: "alpha",
      dimensions: 4,
    });
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe(
      "/proxy/v1beta/models/gemini-embedding:embedContent",
    );
    expect(request?.header("x-goog-api-key")).toBe("factory-secret");
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("accept")).toBe("application/json");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.json()).toEqual({
      model: "models/gemini-embedding",
      content: { parts: [{ text: "alpha" }] },
      outputDimensionality: 4,
    });
    expect(result).toEqual({
      embeddings: [{ index: 0, vector: [0.1, 0.2, 0.3, 0.4] }],
      usage: {
        inputTokens: 2,
        outputTokens: 0,
        totalTokens: 2,
        source: "provider",
      },
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      adapter: "google-gemini",
      connection: "primary",
      model: "gemini-embedding",
      operation: "embed",
      outcome: "success",
      decision: "completed",
    });
  });

  it("chunks array inputs at 100, preserves order, and aggregates optional usage", async () => {
    const input = Array.from({ length: 205 }, (_, index) => `text-${index}`);
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            embeddings: Array.from({ length: 100 }, (_, index) => ({
              values: [index, index + 0.5],
            })),
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
          },
        },
        {
          status: 200,
          json: {
            embeddings: Array.from({ length: 100 }, (_, index) => ({
              values: [100 + index, 100 + index + 0.5],
            })),
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
          },
        },
        {
          status: 200,
          json: {
            embeddings: Array.from({ length: 5 }, (_, index) => ({
              values: [200 + index, 200 + index + 0.5],
            })),
            usageMetadata: { promptTokenCount: 5, totalTokenCount: 5 },
          },
        },
      ],
    });
    const { factory } = createFactory(server, {
      connectionExtra: { limits: { rateLimit: null } },
    });
    const result = await factory.embed("embed", {
      input,
      dimensions: 2,
    });
    expect(server.requests).toHaveLength(3);
    const bodies = server.requests.map(
      (request) =>
        request?.json() as {
          requests: Array<{ content: { parts: Array<{ text: string }> } }>;
        },
    );
    expect(bodies.map((body) => body.requests.length)).toEqual([100, 100, 5]);
    expect(bodies[0]?.requests[0]).toEqual({
      model: "models/gemini-embedding",
      content: { parts: [{ text: "text-0" }] },
      outputDimensionality: 2,
    });
    expect(bodies[0]?.requests[99]).toEqual({
      model: "models/gemini-embedding",
      content: { parts: [{ text: "text-99" }] },
      outputDimensionality: 2,
    });
    expect(bodies[1]?.requests[0]?.content).toEqual({
      parts: [{ text: "text-100" }],
    });
    expect(bodies[2]?.requests[4]?.content).toEqual({
      parts: [{ text: "text-204" }],
    });
    expect(result.embeddings).toHaveLength(205);
    expect(result.embeddings[0]).toEqual({ index: 0, vector: [0, 0.5] });
    expect(result.embeddings[100]).toEqual({
      index: 100,
      vector: [100, 100.5],
    });
    expect(result.embeddings[204]).toEqual({
      index: 204,
      vector: [204, 204.5],
    });
    expect(result.usage).toEqual({
      inputTokens: 25,
      outputTokens: 0,
      totalTokens: 25,
      source: "provider",
    });
  });

  it("rejects user, invalid requests, and disabled capabilities before network", async () => {
    const server = await startServer();
    let resolutions = 0;
    let fetchCalls = 0;
    const credentialResolver: ProviderCredentialResolver = {
      async resolve() {
        resolutions += 1;
        return "factory-secret";
      },
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      fetchCalls += 1;
      return fetch(input, init);
    };
    const { factory } = createFactory(server, {
      credentialResolver,
      fetchImpl,
    });
    const invalid: Array<{ request: unknown; path: string; code?: string }> = [
      { request: { input: "" }, path: "input" },
      {
        request: { input: "x", user: "user-1" },
        path: "user",
        code: "unsupported_capability",
      },
      { request: { input: "x", dimensions: 0 }, path: "dimensions" },
      { request: { input: "x", extra: true }, path: "extra" },
    ];
    for (const scenario of invalid) {
      const caught = await captureError(() =>
        factory.embed("embed", scenario.request as ProviderEmbeddingRequest),
      );
      expect(caught, scenario.path).toBeInstanceOf(ProviderRequestError);
      const issues = (caught as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path &&
            (scenario.code === undefined || issue.code === scenario.code),
        ),
        scenario.path,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
    expect(server.requests).toHaveLength(0);

    const direct = await captureError(() =>
      embedHook()(
        providerOperationContext({
          credential: "",
          fetchImpl: async () => {
            fetchCalls += 1;
            throw new Error("network must not be reached");
          },
        }),
        {
          input: "x",
          user: "u",
          signal: undefined,
        } as ProviderEmbeddingRequest,
      ),
    );
    expect(direct).toBeInstanceOf(ProviderRequestError);
    expect((direct as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "user",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);

    const disabled = createFactory(server, {
      embedProfileOverrides: {
        capabilityOverrides: { embeddings: false },
      },
      credentialResolver,
      fetchImpl,
    });
    const disabledCaught = await captureError(() =>
      disabled.factory.embed("embed", { input: "x" }),
    );
    expect(disabledCaught).toBeInstanceOf(ProviderRequestError);
    expect((disabledCaught as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);
    expect(disabled.observations).toEqual([]);

    const narrowedCaught = await captureError(() =>
      embedHook()(
        providerOperationContext({
          capabilities: { ...GOOGLE_GEMINI_CAPABILITIES, embeddings: false },
          credential: "",
          fetchImpl,
        }),
        { input: "x" },
      ),
    );
    expect(narrowedCaught).toBeInstanceOf(ProviderRequestError);
    expect((narrowedCaught as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    );
    const emptyCredential = await captureError(() =>
      embedHook()(providerOperationContext({ credential: "", fetchImpl }), {
        input: "x",
      }),
    );
    expect(emptyCredential).toBeInstanceOf(ConfigError);
    const reservedHeader = await captureError(() =>
      embedHook()(
        providerOperationContext({
          headers: { "x-goog-api-key": "smuggled" },
          fetchImpl,
        }),
        { input: "x" },
      ),
    );
    expect(reservedHeader).toBeInstanceOf(ConfigError);
    expect(fetchCalls).toBe(0);
    expect(resolutions).toBe(0);
  });

  it("omits batch usage when any chunk omits usage metadata", async () => {
    const input = Array.from({ length: 101 }, (_, index) => `u${index}`);
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            embeddings: Array.from({ length: 100 }, () => ({ values: [1] })),
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
          },
        },
        {
          status: 200,
          json: {
            embeddings: [{ values: [1] }],
          },
        },
      ],
    });
    const { factory } = createFactory(server, {
      connectionExtra: { limits: { rateLimit: null } },
    });
    const result = await factory.embed("embed", { input });
    expect(result.embeddings).toHaveLength(101);
    expect(result.usage).toBeUndefined();
    expect(server.requests).toHaveLength(2);
  });

  it("times out embedding attempts through the shared operation pipeline", async () => {
    const server = await startServer({
      responses: [
        {
          delayMs: 200,
          json: { embedding: { values: [1] } },
        },
      ],
    });
    const { factory } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1, baseDelayMs: 0 },
        timeouts: { headersTimeoutMs: 25 },
      },
    });
    const caught = await captureError(() =>
      factory.embed("embed", { input: "late" }),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-embedding",
    });
    expect(server.requests).toHaveLength(1);
  });

  it("retries retryable embedding failures through the shared operation engine", async () => {
    const server = await startServer({
      responses: [
        {
          status: 503,
          headers: { "x-request-id": "req_retry_embed" },
          body: "overloaded BODY_SECRET_MARKER",
        },
        {
          status: 200,
          json: { embedding: { values: [0.5] } },
        },
      ],
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
    });
    const result = await factory.embed("embed", { input: "retry" });
    expect(result.embeddings).toEqual([{ index: 0, vector: [0.5] }]);
    expect(server.requests).toHaveLength(2);
    expect(observations.map((entry) => entry.operation)).toEqual([
      "embed",
      "embed",
    ]);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
  });

  it("cancels embeddings before dispatch and stops batch chunks on cancellation", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            embeddings: Array.from({ length: 100 }, () => ({ values: [1] })),
          },
        },
      ],
    });
    let fetchCalls = 0;
    const { factory } = createFactory(server, {
      fetchImpl: async (input, init) => {
        fetchCalls += 1;
        return fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);
    await expect(
      factory.embed("embed", { input: "cancelled", signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(fetchCalls).toBe(0);
    expect(server.requests).toHaveLength(0);

    const chunkController = new AbortController();
    const chunkReason = new Error("stop after first chunk");
    let chunkCalls = 0;
    const chunkFetch: typeof fetch = async () => {
      chunkCalls += 1;
      if (chunkCalls === 1) {
        queueMicrotask(() => chunkController.abort(chunkReason));
        return new Response(
          JSON.stringify({
            embeddings: Array.from({ length: 100 }, () => ({ values: [1] })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("second chunk must not be dispatched");
    };
    const input = Array.from({ length: 150 }, (_, index) => `t${index}`);
    await expect(
      embedHook()(
        providerOperationContext({
          fetchImpl: chunkFetch,
          attempt: createAttemptContext(chunkController.signal),
        }),
        { input, signal: chunkController.signal },
      ),
    ).rejects.toBe(chunkReason);
    expect(chunkCalls).toBe(1);
  });

  it("fails closed with sanitized protocol errors for malformed embedding responses", async () => {
    const credential = "EMBED_CREDENTIAL_SECRET";
    const marker = "EMBED_RESPONSE_SECRET";
    const cases: Array<{
      name: string;
      request: ProviderEmbeddingRequest;
      payload?: unknown;
      body?: string;
    }> = [
      {
        name: "non-object response",
        request: { input: "one" },
        payload: marker,
      },
      {
        name: "missing embedding",
        request: { input: "one" },
        payload: {},
      },
      {
        name: "malformed vector values",
        request: { input: "one" },
        payload: { embedding: { values: marker } },
      },
      {
        name: "empty vector",
        request: { input: "one" },
        payload: { embedding: { values: [] } },
      },
      {
        name: "non-finite vector value",
        request: { input: "one" },
        payload: { embedding: { values: [0.1, "nan"] } },
      },
      {
        name: "dimensions mismatch",
        request: { input: "one", dimensions: 3 },
        payload: { embedding: { values: [0.1, 0.2] } },
      },
      {
        name: "batch shape in single response",
        request: { input: "one" },
        payload: { embeddings: [{ values: [0.1] }] },
      },
      {
        name: "batch missing embeddings",
        request: { input: ["a", "b"] },
        payload: { embedding: { values: [0.1] } },
      },
      {
        name: "batch count mismatch",
        request: { input: ["a", "b"] },
        payload: { embeddings: [{ values: [0.1] }] },
      },
      {
        name: "batch inconsistent lengths",
        request: { input: ["a", "b"] },
        payload: {
          embeddings: [{ values: [0.1] }, { values: [0.1, 0.2] }],
        },
      },
      {
        name: "malformed usage metadata",
        request: { input: "one" },
        payload: {
          embedding: { values: [0.1] },
          usageMetadata: marker,
        },
      },
      {
        name: "missing prompt token count",
        request: { input: "one" },
        payload: {
          embedding: { values: [0.1] },
          usageMetadata: { totalTokenCount: 1 },
        },
      },
      {
        name: "missing total token count",
        request: { input: "one" },
        payload: {
          embedding: { values: [0.1] },
          usageMetadata: { promptTokenCount: 1 },
        },
      },
      {
        name: "negative prompt token count",
        request: { input: "one" },
        payload: {
          embedding: { values: [0.1] },
          usageMetadata: { promptTokenCount: -1 },
        },
      },
      {
        name: "invalid total token count",
        request: { input: "one" },
        payload: {
          embedding: { values: [0.1] },
          usageMetadata: { promptTokenCount: 1, totalTokenCount: "2" },
        },
      },
      {
        name: "malformed JSON",
        request: { input: "one" },
        body: `{"embedding": {"values": [1]}, "secret": "${marker} ${credential}"`,
      },
      {
        name: "empty body",
        request: { input: "one" },
        body: "",
      },
    ];
    const server = await startServer({
      responses: cases.map((testCase, index) => ({
        status: 200,
        headers: { "x-request-id": `req_bad_embed_${index}` },
        ...(testCase.body !== undefined
          ? { body: testCase.body }
          : { json: testCase.payload }),
      })),
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1, baseDelayMs: 0 },
      },
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });
    for (const [index, testCase] of cases.entries()) {
      const caught = await captureError(() =>
        factory.embed("embed", testCase.request),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error, testCase.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "google-gemini",
        connection: "primary",
        model: "gemini-embedding",
        attempt: 1,
        requestId: `req_bad_embed_${index}`,
      });
      const inspected = inspect(error);
      for (const leaked of [marker, credential]) {
        expect(error.message, testCase.name).not.toContain(leaked);
        expect(inspected, testCase.name).not.toContain(leaked);
      }
      expect(server.requests, testCase.name).toHaveLength(index + 1);
    }
    expect(observations).toHaveLength(cases.length);
    for (const observation of observations) {
      expect(observation).toMatchObject({
        operation: "embed",
        outcome: "error",
        category: "protocol",
        retryable: false,
        decision: "fail",
      });
    }
  });

  it("sanitizes HTTP and credential failures and refuses embedding redirects", async () => {
    const credential = "EMBED_HTTP_SECRET";
    const headerSecret = "EMBED_HEADER_SECRET";
    const bodySecret = "EMBED_BODY_SECRET";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_embed_401" },
          body: `${bodySecret} ${credential} ${headerSecret}`,
        },
        {
          status: 500,
          body: `${bodySecret} ${credential}`,
        },
        {
          status: 302,
          headers: {
            location: `https://evil.example/steal?api_key=${credential}`,
          },
          body: `${bodySecret} ${credential}`,
        },
      ],
    });
    const { factory } = createFactory(server, {
      config: configFor(server, {
        connectionExtra: {
          headers: { "X-Trace": "yes", "x-trace-secret": headerSecret },
          limits: { rateLimit: null },
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        },
      }),
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });
    for (const [index, category] of (
      [
        ["authentication", 401],
        ["server", 500],
        ["protocol", 302],
      ] as const
    ).entries()) {
      const caught = await captureError(() =>
        factory.embed("embed", { input: "http" }),
      );
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({
        category: category[0],
        retryable: category[1] === 500,
        status: category[1],
        provider: "google-gemini",
        connection: "primary",
        model: "gemini-embedding",
        attempt: 1,
        ...(index === 0 ? { requestId: "req_embed_401" } : {}),
      });
      const inspected = inspect(caught);
      for (const leaked of [
        bodySecret,
        credential,
        headerSecret,
        "evil.example",
        "api_key=",
      ]) {
        expect((caught as Error).message).not.toContain(leaked);
        expect(inspected).not.toContain(leaked);
      }
    }
    expect(server.requests).toHaveLength(3);
  });
});

describe("google-gemini provider token counting", () => {
  const signedTarget = {
    adapter: "google-gemini",
    model: "gemini-test",
    connection: "google-gemini",
    apiVersion: "v1beta",
  };
  const baseTokenRequest: ProviderTokenCountRequest = {
    model: "gemini-test",
    system: "Be concise.",
    messages: [
      {
        role: "user",
        parts: [
          { type: "text", text: "inspect" },
          {
            type: "image",
            source: {
              type: "inline",
              base64: "AA==",
              mediaType: "image/png",
              bytes: 1,
            },
          },
          {
            type: "document",
            source: {
              type: "fileId",
              fileId: "files/doc_1",
              mediaType: "application/pdf",
            },
          },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [
          createGoogleGeminiThoughtSignatureMetadataEntry(signedTarget, {
            partIndex: 0,
            partKind: "thought",
            signature: "sig_plan",
          }),
          createGoogleGeminiThoughtSignatureMetadataEntry(signedTarget, {
            partIndex: 1,
            partKind: "text",
            signature: "sig_text",
          }),
          createGoogleGeminiThoughtSignatureMetadataEntry(signedTarget, {
            partIndex: 2,
            partKind: "functionCall",
            signature: "sig_call",
          }),
        ],
        parts: [
          { type: "reasoning", text: "plan" },
          { type: "text", text: "calling" },
          {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            arguments: '{"text":"hi"}',
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "done",
            isError: false,
          },
        ],
      },
    ],
    tools,
  };

  const expectedTokenCountBody = {
    generateContentRequest: {
      contents: [
        {
          role: "user",
          parts: [
            { text: "inspect" },
            { inlineData: { mimeType: "image/png", data: "AA==" } },
            {
              fileData: {
                mimeType: "application/pdf",
                fileUri: "https://proxy.example/gemini/v1beta/files/doc_1",
              },
            },
          ],
        },
        {
          role: "model",
          parts: [
            {
              text: "plan",
              thought: true,
              thoughtSignature: "sig_plan",
            },
            { text: "calling", thoughtSignature: "sig_text" },
            {
              functionCall: { name: "echo", args: { text: "hi" } },
              thoughtSignature: "sig_call",
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "echo",
                response: { output: "done" },
              },
            },
          ],
        },
      ],
      systemInstruction: { parts: [{ text: "Be concise." }] },
      tools: [
        {
          functionDeclarations: [
            {
              name: "echo",
              description: "Echo text.",
              parametersJsonSchema: {
                type: "object",
                properties: { text: { type: "string" } },
              },
            },
          ],
        },
      ],
    },
  };

  it("maps shared history, media, signatures, system, and tools to a minimal count body", () => {
    expect(
      preflightGoogleGeminiTokenCountRequest(baseTokenRequest, {
        baseURL: "https://proxy.example/gemini",
        apiVersion: "v1beta",
      }),
    ).toBeUndefined();
    expect(
      buildGoogleGeminiTokenCountRequestBody(baseTokenRequest, {
        baseURL: "https://proxy.example/gemini",
        apiVersion: "v1beta",
      }),
    ).toEqual(expectedTokenCountBody);
  });

  it("counts tokens through the provider factory with exact provider usage", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_count_1" },
          json: { totalTokens: 42, cachedContentTokenCount: 3, extra: true },
        },
      ],
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: { limits: { rateLimit: null } },
    });
    const request: ProviderTokenCountRequest = {
      model: "gemini-test",
      system: "Be concise.",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools,
    };
    const result = await factory.countTokens("main", request);
    expect(result).toEqual({ inputTokens: 42, source: "provider" });
    expect(server.requests).toHaveLength(1);
    const sent = server.requests[0];
    expect(sent?.method).toBe("POST");
    expect(sent?.path).toBe("/proxy/v1beta/models/gemini-test:countTokens");
    expect(sent?.header("x-goog-api-key")).toBe("factory-secret");
    expect(sent?.header("content-type")).toBe("application/json");
    expect(sent?.header("accept")).toBe("application/json");
    expect(sent?.json()).toEqual({
      generateContentRequest: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        systemInstruction: { parts: [{ text: "Be concise." }] },
        tools: [
          {
            functionDeclarations: [
              {
                name: "echo",
                description: "Echo text.",
                parametersJsonSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                },
              },
            ],
          },
        ],
      },
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      adapter: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      operation: "count_tokens",
      outcome: "success",
      decision: "completed",
    });
  });

  it("rejects offline and narrowed token-counting contexts before credentials or network", async () => {
    const server = await startServer();
    let fetchCalls = 0;
    let resolutions = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      fetchCalls += 1;
      return fetch(input, init);
    };
    const credentialResolver: ProviderCredentialResolver = {
      async resolve() {
        resolutions += 1;
        return "factory-secret";
      },
    };
    const offlineContext: ProviderAdapterTokenCountContext<GoogleGeminiFields> =
      {
        execution: "offline",
        connectionName: "primary",
        baseURL: server.url,
        fields: {},
        headers: {},
        model: "gemini-test",
      };
    const offline = await captureError(() =>
      countTokensHook()(offlineContext, baseTokenRequest),
    );
    expect(offline).toBeInstanceOf(ProviderError);
    expect(offline).toMatchObject({
      category: "unsupported_capability",
      retryable: false,
      provider: "google-gemini",
    });
    expect(fetchCalls).toBe(0);

    const missingProvider = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({
          capabilities: {
            ...GOOGLE_GEMINI_CAPABILITIES,
            tokenCounting: { provider: false, estimated: false },
          },
          credential: "",
          fetchImpl,
        }),
        baseTokenRequest,
      ),
    );
    expect(missingProvider).toBeInstanceOf(ProviderRequestError);
    expect((missingProvider as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "tokenCounting.provider",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);

    const narrowedMedia = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({
          capabilities: {
            ...GOOGLE_GEMINI_CAPABILITIES,
            inputModalities: {
              ...GOOGLE_GEMINI_CAPABILITIES.inputModalities,
              image: false,
            },
          },
          credential: "",
          fetchImpl,
        }),
        baseTokenRequest,
      ),
    );
    expect(narrowedMedia).toBeInstanceOf(ProviderRequestError);
    expect((narrowedMedia as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "inputModalities.image",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);

    const invalidRequest = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({ credential: "", fetchImpl }),
        {
          ...baseTokenRequest,
          extra: true,
        } as ProviderTokenCountRequest,
      ),
    );
    expect(invalidRequest).toBeInstanceOf(ProviderRequestError);
    expect((invalidRequest as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({ path: "extra", code: "invalid_request" }),
    );
    expect(fetchCalls).toBe(0);

    const offlineProfile = createFactory(server, {
      mainProfileOverrides: {
        capabilityOverrides: {
          tokenCounting: { provider: false, estimated: true },
        },
      },
      credentialResolver,
      fetchImpl,
    });
    const offlineCaught = await captureError(() =>
      offlineProfile.factory.countTokens("main", baseTokenRequest),
    );
    expect(offlineCaught).toBeInstanceOf(ProviderError);
    expect(offlineCaught).toMatchObject({
      category: "unsupported_capability",
      retryable: false,
      provider: "google-gemini",
    });
    expect(resolutions).toBe(0);
    expect(fetchCalls).toBe(0);

    const noCountingProfile = createFactory(server, {
      mainProfileOverrides: {
        capabilityOverrides: {
          tokenCounting: { provider: false, estimated: false },
        },
      },
      credentialResolver,
      fetchImpl,
    });
    const noCountingCaught = await captureError(() =>
      noCountingProfile.factory.countTokens("main", baseTokenRequest),
    );
    expect(noCountingCaught).toBeInstanceOf(ProviderError);
    expect(noCountingCaught).toMatchObject({
      category: "unsupported_capability",
      retryable: false,
    });
    expect(resolutions).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("retries, times out, cancels, and sanitizes token-count failures through the shared pipeline", async () => {
    const credential = "COUNT_CREDENTIAL_SECRET";
    const headerSecret = "COUNT_HEADER_SECRET";
    const marker = "COUNT_BODY_SECRET";
    const server = await startServer({
      responses: [
        {
          status: 503,
          headers: {
            "x-request-id": "req_count_retry",
            "x-trace-secret": headerSecret,
          },
          body: `${marker} ${credential} ${headerSecret}`,
        },
        {
          status: 200,
          json: { totalTokens: 7 },
        },
        {
          status: 401,
          headers: {
            "x-request-id": "req_count_auth",
            "x-trace-secret": headerSecret,
          },
          body: `${marker} ${credential} ${headerSecret}`,
        },
        {
          delayMs: 200,
          json: { totalTokens: 8 },
        },
      ],
    });
    const retryFactory = createFactory(server, {
      connectionExtra: {
        headers: { "X-Trace": "yes", "x-trace-secret": headerSecret },
        limits: { rateLimit: null },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });
    const counted = await retryFactory.factory.countTokens("main", {
      model: "gemini-test",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
    });
    expect(counted).toEqual({ inputTokens: 7, source: "provider" });
    expect(server.requests).toHaveLength(2);
    expect(retryFactory.observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);

    const authCaught = await captureError(() =>
      retryFactory.factory.countTokens("main", {
        model: "gemini-test",
        messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
        tools: [],
      }),
    );
    expect(authCaught).toBeInstanceOf(ProviderError);
    expect(authCaught).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "google-gemini",
      connection: "primary",
      model: "gemini-test",
      requestId: "req_count_auth",
    });
    for (const leaked of [marker, credential, headerSecret]) {
      expect((authCaught as Error).message).not.toContain(leaked);
      expect(inspect(authCaught)).not.toContain(leaked);
    }

    const timeoutFactory = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1, baseDelayMs: 0 },
        timeouts: { headersTimeoutMs: 25 },
      },
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });
    const timeoutCaught = await captureError(() =>
      timeoutFactory.factory.countTokens("main", {
        model: "gemini-test",
        messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
        tools: [],
      }),
    );
    expect(timeoutCaught).toBeInstanceOf(ProviderError);
    expect(timeoutCaught).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "google-gemini",
    });
    expect(server.requests).toHaveLength(4);

    const abortServer = await startServer({
      responses: [
        {
          delayMs: 60_000,
          json: { totalTokens: 9 },
        },
      ],
    });
    const abortFactory = createFactory(abortServer, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });
    const controller = new AbortController();
    const reason = new Error("stop counting");
    const pending = abortFactory.factory.countTokens("main", {
      model: "gemini-test",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
      signal: controller.signal,
    });
    const outcome = pending.then(
      () => {
        throw new Error("Expected token counting to be cancelled.");
      },
      (error: unknown) => error,
    );
    while (abortServer.requests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort(reason);
    await expect(outcome).resolves.toBe(reason);
    expect(abortServer.requests).toHaveLength(1);
  });

  it("fails closed with sanitized errors for malformed token count responses", async () => {
    const credential = "COUNT_MALFORMED_SECRET";
    const marker = "COUNT_RESPONSE_SECRET";
    const cases: Array<{ name: string; payload?: unknown; body?: string }> = [
      { name: "non-object", payload: marker },
      { name: "missing totalTokens", payload: { input_tokens: 1 } },
      { name: "negative totalTokens", payload: { totalTokens: -1 } },
      { name: "fractional totalTokens", payload: { totalTokens: 1.5 } },
      { name: "string totalTokens", payload: { totalTokens: "1" } },
      { name: "null totalTokens", payload: { totalTokens: null } },
      {
        name: "malformed JSON",
        body: `{"totalTokens": 1, "secret": "${marker} ${credential}"`,
      },
      { name: "empty body", body: "" },
    ];
    const server = await startServer({
      responses: cases.map((testCase, index) => ({
        status: 200,
        headers: { "x-request-id": `req_bad_count_${index}` },
        ...(testCase.body !== undefined
          ? { body: testCase.body }
          : { json: testCase.payload }),
      })),
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1, baseDelayMs: 0 },
      },
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });
    for (const [index, testCase] of cases.entries()) {
      const caught = await captureError(() =>
        factory.countTokens("main", {
          model: "gemini-test",
          messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
          tools: [],
        }),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      expect(caught, testCase.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "google-gemini",
        connection: "primary",
        model: "gemini-test",
        attempt: 1,
        requestId: `req_bad_count_${index}`,
      });
      const inspected = inspect(caught);
      for (const leaked of [marker, credential]) {
        expect((caught as Error).message, testCase.name).not.toContain(leaked);
        expect(inspected, testCase.name).not.toContain(leaked);
      }
      expect(server.requests, testCase.name).toHaveLength(index + 1);
    }
    expect(observations).toHaveLength(cases.length);
    for (const observation of observations) {
      expect(observation).toMatchObject({
        operation: "count_tokens",
        outcome: "error",
        category: "protocol",
        retryable: false,
        decision: "fail",
      });
    }
  });

  it("preflights embedding and token-count requests with path-named issues", async () => {
    const invalidEmbedding = await captureError(() =>
      preflightGoogleGeminiEmbeddingRequest({
        input: "x",
        dimensions: 0,
        user: "user-1",
      }),
    );
    expect(invalidEmbedding).toBeInstanceOf(ProviderRequestError);
    const embeddingIssues = (invalidEmbedding as ProviderRequestError).issues;
    expect(embeddingIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "dimensions" }),
        expect.objectContaining({
          path: "user",
          code: "unsupported_capability",
        }),
      ]),
    );

    const invalidTokenCases: Array<{
      request: unknown;
      path: string;
      code?: string;
    }> = [
      { request: null, path: "request" },
      {
        request: { ...baseTokenRequest, extra: true },
        path: "extra",
      },
      {
        request: { ...baseTokenRequest, model: "../bad" },
        path: "model",
      },
      {
        request: {
          ...baseTokenRequest,
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    url: "https://example.com/image.png",
                    mediaType: "image/png",
                  },
                },
              ],
            },
          ],
        },
        path: "messages.0.parts.0.source",
        code: "unsupported_capability",
      },
      {
        request: {
          ...baseTokenRequest,
          tools: [
            {
              ...tools[0],
              parameters: { type: "string" },
            },
          ],
        },
        path: "tools.0.parameters.type",
      },
    ];
    for (const scenario of invalidTokenCases) {
      const caught = await captureError(() =>
        preflightGoogleGeminiTokenCountRequest(
          scenario.request as ProviderTokenCountRequest,
        ),
      );
      expect(caught, scenario.path).toBeInstanceOf(ProviderRequestError);
      expect(
        (caught as ProviderRequestError).issues.some(
          (issue) =>
            issue.path === scenario.path &&
            (scenario.code === undefined || issue.code === scenario.code),
        ),
        scenario.path,
      ).toBe(true);
    }
  });
});
