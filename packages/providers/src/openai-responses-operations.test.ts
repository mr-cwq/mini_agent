import { inspect } from "node:util";
import {
  ConfigError,
  MAX_PROVIDER_EMBEDDING_INPUTS,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
  type ProviderEmbeddingRequest,
  ProviderError,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { openAIResponsesAdapterDefinition } from "./adapters/openai-responses.js";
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
  type ProviderExecutionPorts,
  ProviderExecutionRuntime,
} from "./execution/index.js";
import {
  buildOpenAIResponsesRequestBody,
  buildOpenAIResponsesTokenCountRequestBody,
  createOpenAIResponsesReasoningMetadata,
  createOpenAIResponsesRoutes,
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_CAPABILITIES,
  OPENAI_RESPONSES_EMBEDDINGS_PATH,
  OPENAI_RESPONSES_INPUT_TOKENS_PATH,
  type OpenAIResponsesFields,
} from "./openai-responses.js";
import { ProviderFactory } from "./provider-factory.js";
import { ManualProviderClock } from "./testing/manual-clock.js";
import {
  type MockProviderServer,
  type MockResponseScript,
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

function authStrategy(id: "bearer" | "api-key" = "bearer") {
  const strategy = resolveProviderAuthStrategy(id);
  if (strategy === undefined) {
    throw new Error(`Missing auth strategy ${id}`);
  }
  return strategy;
}

function embedHook() {
  const embed = openAIResponsesAdapterDefinition.embed;
  if (embed === undefined) {
    throw new Error("Expected OpenAI Responses embed hook.");
  }
  return embed;
}

function countTokensHook() {
  const countTokens = openAIResponsesAdapterDefinition.countTokens;
  if (countTokens === undefined) {
    throw new Error("Expected OpenAI Responses countTokens hook.");
  }
  return countTokens;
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

function delay(ms = 0): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 1_000,
): Promise<boolean> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      return false;
    }
    await delay(5);
  }
  return true;
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await delay(0);
  }
}

function createAttemptContext(): {
  context: ProviderAttemptContext;
  counts: { responseStarts: number; activity: number };
} {
  const counts = { responseStarts: 0, activity: 0 };
  const signal = new AbortController().signal;
  return {
    counts,
    context: {
      attempt: 1,
      signal,
      reportResponseStart() {
        counts.responseStarts += 1;
      },
      reportActivity() {
        counts.activity += 1;
      },
    },
  };
}

function providerOperationContext(
  overrides: Partial<
    ProviderAdapterOperationContext<OpenAIResponsesFields>
  > = {},
): ProviderAdapterOperationContext<OpenAIResponsesFields> {
  return {
    connectionName: "primary",
    baseURL: "https://api.openai.com/v1",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "sk-secret-123",
    attempt: createAttemptContext().context,
    model: "text-embedding-3-small",
    capabilities: OPENAI_RESPONSES_CAPABILITIES,
    ...overrides,
  };
}

function providerTokenCountContext(
  overrides: Partial<
    ProviderAdapterTokenCountProviderContext<OpenAIResponsesFields>
  > = {},
): ProviderAdapterTokenCountProviderContext<OpenAIResponsesFields> {
  return {
    execution: "provider",
    connectionName: "primary",
    baseURL: "https://api.openai.com/v1",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "sk-secret-123",
    attempt: createAttemptContext().context,
    model: "gpt-test",
    capabilities: OPENAI_RESPONSES_CAPABILITIES,
    ...overrides,
  };
}

const IMAGE_URL = "https://images.example/cat.png";

const matchingReasoningMetadata = createOpenAIResponsesReasoningMetadata(
  {
    adapter: OPENAI_RESPONSES_ADAPTER_ID,
    model: "gpt-test",
    connection: "primary",
  },
  { itemId: "rs_match", encryptedContent: "enc_match" },
);
const foreignReasoningMetadata = createOpenAIResponsesReasoningMetadata(
  { adapter: "other-adapter", model: "gpt-test", connection: "primary" },
  { itemId: "rs_foreign", encryptedContent: "enc_foreign" },
);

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

const baseTokenRequest: ProviderTokenCountRequest = {
  model: "gpt-test",
  system: "You are helpful.",
  messages: [
    {
      role: "user",
      parts: [
        { type: "text", text: "inspect" },
        {
          type: "image",
          source: { type: "url", url: IMAGE_URL },
        },
      ],
    },
    {
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "matching thought",
          providerMetadata: matchingReasoningMetadata,
        },
        {
          type: "reasoning",
          text: "foreign thought",
          providerMetadata: foreignReasoningMetadata,
        },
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

const expectedTokenCountInput = [
  {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "inspect" },
      { type: "input_image", image_url: IMAGE_URL },
    ],
  },
  {
    type: "reasoning",
    id: "rs_match",
    summary: [],
    encrypted_content: "enc_match",
  },
  {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "calling" }],
  },
  {
    type: "function_call",
    call_id: "call_1",
    name: "echo",
    arguments: '{"text":"hi"}',
  },
  {
    type: "function_call_output",
    call_id: "call_1",
    output: "done",
  },
];

const expectedTokenCountBody = {
  model: "gpt-test",
  input: expectedTokenCountInput,
  instructions: "You are helpful.",
  tools: [
    {
      type: "function",
      name: "echo",
      description: "Echo text.",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
      },
    },
  ],
};

const baseEmbeddingRequest: ProviderEmbeddingRequest = {
  input: ["alpha", "beta"],
};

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
          adapter: "openai-responses",
          baseURL: `${server.url}/proxy/v1/`,
          headers: { "X-Custom": "yes" },
          ...options.connectionExtra,
        },
      },
      models: {
        embed: {
          connection: "primary",
          model: "text-embedding-3-small",
          ...options.embedProfileOverrides,
        },
        main: {
          connection: "primary",
          model: "gpt-test",
          ...options.mainProfileOverrides,
        },
      },
    },
    { env: {} },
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
    ports?: ProviderExecutionPorts;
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
    ...(options.ports !== undefined ? { ports: options.ports } : {}),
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
    env: options.env ?? { OPENAI_API_KEY: "factory-secret" },
    ...(options.credentialResolver !== undefined
      ? { credentialResolver: options.credentialResolver }
      : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  return { factory, observations };
}

describe("OpenAI Responses embeddings operations", () => {
  it("advertises embeddings and exposes the embeddings route", () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.embeddings).toBe(true);
    expect(OPENAI_RESPONSES_EMBEDDINGS_PATH).toBe("/embeddings");
    expect(
      createOpenAIResponsesRoutes("https://api.openai.com/v1/").embeddings(),
    ).toBe("https://api.openai.com/v1/embeddings");
    expect(
      createOpenAIResponsesRoutes(
        "https://proxy.example/openai/v1/",
      ).embeddings(),
    ).toBe("https://proxy.example/openai/v1/embeddings");
  });

  it("maps requests and normalizes vectors and provider usage through ProviderFactory", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_embed_1" },
          json: {
            object: "list",
            model: "text-embedding-3-small-v1",
            data: [
              { object: "embedding", index: 1, embedding: [0.3, 0.4] },
              {
                object: "embedding",
                index: 0,
                embedding: [0.1, 0.2],
                extra: 1,
              },
            ],
            usage: { prompt_tokens: 5, total_tokens: 5, extra: true },
            unknown: "ignored",
          },
        },
      ],
    });
    const resolutions: Array<{ name: string; adapter: string }> = [];
    const { factory, observations } = createFactory(server, {
      connectionExtra: { limits: { rateLimit: null } },
      credentialResolver: {
        async resolve(connectionName, connection) {
          resolutions.push({
            name: connectionName,
            adapter: connection.adapter,
          });
          return "factory-secret";
        },
      },
    });

    const result = await factory.embed("embed", {
      input: ["alpha", "beta"],
      dimensions: 2,
      user: "user-1",
    });

    expect(resolutions).toEqual([
      { name: "primary", adapter: "openai-responses" },
    ]);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/proxy/v1/embeddings");
    expect(request?.query).toBe("");
    expect(request?.header("authorization")).toBe("Bearer factory-secret");
    expect(request?.header("x-api-key")).toBeUndefined();
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("accept")).toBe("application/json");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.json()).toEqual({
      model: "text-embedding-3-small",
      input: ["alpha", "beta"],
      encoding_format: "float",
      dimensions: 2,
      user: "user-1",
    });
    expect(result).toEqual({
      model: "text-embedding-3-small-v1",
      embeddings: [
        { index: 0, vector: [0.1, 0.2] },
        { index: 1, vector: [0.3, 0.4] },
      ],
      usage: {
        inputTokens: 5,
        outputTokens: 0,
        totalTokens: 5,
        source: "provider",
      },
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      adapter: "openai-responses",
      connection: "primary",
      model: "text-embedding-3-small",
      operation: "embed",
      outcome: "success",
      decision: "completed",
    });
  });

  it("preserves a string input and accepts an omitted usage object", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: { data: [{ index: 0, embedding: [1, 2, 3] }] },
        },
      ],
    });
    const { factory } = createFactory(server);

    const result = await factory.embed("embed", { input: "single" });

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.json()).toEqual({
      model: "text-embedding-3-small",
      input: "single",
      encoding_format: "float",
    });
    expect(result).toEqual({
      model: "text-embedding-3-small",
      embeddings: [{ index: 0, vector: [1, 2, 3] }],
    });
    expect(result.usage).toBeUndefined();
  });

  it("retries retryable embedding failures through the shared operation engine", async () => {
    const server = await startServer({
      responses: [
        {
          status: 503,
          headers: { "x-request-id": "req_retry_1" },
          body: "overloaded BODY_SECRET_MARKER",
        },
        {
          status: 200,
          json: { data: [{ index: 0, embedding: [0.5] }] },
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
    expect(server.requests.map((request) => request.path)).toEqual([
      "/proxy/v1/embeddings",
      "/proxy/v1/embeddings",
    ]);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations.map((entry) => entry.operation)).toEqual([
      "embed",
      "embed",
    ]);
    expect(observations[0]).toMatchObject({
      operation: "embed",
      category: "overloaded",
      status: 503,
      retryable: true,
      attempt: 1,
    });
  });

  it("cancels embeddings before dispatch on an aborted signal", async () => {
    let calls = 0;
    const server = await startServer();
    const { factory } = createFactory(server, {
      fetchImpl: async (input, init) => {
        calls += 1;
        return fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);

    await expect(
      factory.embed("embed", {
        input: "cancelled",
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("propagates caller cancellation to abort an in-flight embedding attempt", async () => {
    const server = await startServer({
      responses: [
        {
          delayMs: 60_000,
          json: { data: [{ index: 0, embedding: [1] }] },
        },
      ],
    });
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    let attemptSignal: AbortSignal | undefined;
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
      fetchImpl: (input, init) => {
        attemptSignal = init?.signal ?? undefined;
        fetchStartedResolve();
        return fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new Error("stop embeddings");
    const pending = factory.embed("embed", {
      input: "cancel",
      signal: controller.signal,
    });
    const outcome = pending.then(
      () => {
        throw new Error("Expected embedding operation to be cancelled.");
      },
      (error: unknown) => error,
    );
    await fetchStarted;
    expect(await waitUntil(() => server.requests.length === 1)).toBe(true);
    expect(attemptSignal?.aborted).toBe(false);

    controller.abort(reason);
    await expect(outcome).resolves.toBe(reason);
    expect(attemptSignal?.aborted).toBe(true);
    expect(server.requests).toHaveLength(1);
    expect(observations.at(-1)).toMatchObject({
      operation: "embed",
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });
  });

  it("fails closed with sanitized non-retryable protocol errors for malformed embedding responses", async () => {
    const credential = "MALFORMED_EMBED_SECRET";
    const marker = "SECRET_EMBEDDING_MARKER";
    const cases: Array<{
      name: string;
      request: ProviderEmbeddingRequest;
      payload?: unknown;
      body?: string;
    }> = [
      {
        name: "non-object response",
        request: baseEmbeddingRequest,
        payload: marker,
      },
      {
        name: "missing data",
        request: baseEmbeddingRequest,
        payload: { model: "m", object: "list" },
      },
      {
        name: "count mismatch",
        request: baseEmbeddingRequest,
        payload: { data: [{ index: 0, embedding: [0.1] }] },
      },
      {
        name: "base64 embedding",
        request: { input: "one" },
        payload: { data: [{ index: 0, embedding: marker }] },
      },
      {
        name: "non-finite vector value",
        request: { input: "one" },
        payload: { data: [{ index: 0, embedding: [0.1, "nan"] }] },
      },
      {
        name: "empty vector",
        request: { input: "one" },
        payload: { data: [{ index: 0, embedding: [] }] },
      },
      {
        name: "inconsistent lengths",
        request: baseEmbeddingRequest,
        payload: {
          data: [
            { index: 0, embedding: [0.1] },
            { index: 1, embedding: [0.1, 0.2] },
          ],
        },
      },
      {
        name: "dimensions mismatch",
        request: { input: "one", dimensions: 3 },
        payload: { data: [{ index: 0, embedding: [0.1, 0.2] }] },
      },
      {
        name: "index out of range",
        request: baseEmbeddingRequest,
        payload: {
          data: [
            { index: 0, embedding: [0.1] },
            { index: 2, embedding: [0.1] },
          ],
        },
      },
      {
        name: "duplicate index",
        request: baseEmbeddingRequest,
        payload: {
          data: [
            { index: 0, embedding: [0.1] },
            { index: 0, embedding: [0.1] },
          ],
        },
      },
      {
        name: "negative index",
        request: { input: "one" },
        payload: { data: [{ index: -1, embedding: [0.1] }] },
      },
      {
        name: "malformed usage",
        request: { input: "one" },
        payload: {
          data: [{ index: 0, embedding: [0.1] }],
          usage: { prompt_tokens: -1 },
        },
      },
      {
        name: "missing usage prompt tokens",
        request: { input: "one" },
        payload: {
          data: [{ index: 0, embedding: [0.1] }],
          usage: { total_tokens: 1 },
        },
      },
      {
        name: "invalid usage total",
        request: { input: "one" },
        payload: {
          data: [{ index: 0, embedding: [0.1] }],
          usage: { prompt_tokens: 1, total_tokens: "2" },
        },
      },
      {
        name: "invalid model field",
        request: { input: "one" },
        payload: {
          data: [{ index: 0, embedding: [0.1] }],
          model: 42,
        },
      },
      {
        name: "malformed JSON",
        request: baseEmbeddingRequest,
        body: `{"data": [{"index": 0, "embedding": [1]}], "secret": "${marker} ${credential}"`,
      },
      {
        name: "empty body",
        request: baseEmbeddingRequest,
        body: "",
      },
    ];
    const server = await startServer({
      responses: cases.map((testCase, index) => ({
        status: 200,
        headers: { "x-request-id": `req_bad_${index}` },
        ...(testCase.body !== undefined
          ? { body: testCase.body }
          : { json: testCase.payload }),
      })),
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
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
        provider: "openai-responses",
        connection: "primary",
        model: "text-embedding-3-small",
        attempt: 1,
        requestId: `req_bad_${index}`,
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
    const credential = "HTTP_EMBED_SECRET_TOKEN";
    const headerSecret = "HTTP_EMBED_HEADER_SECRET";
    const bodySecret = "BODY_EMBED_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_401" },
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
          retry: { maxAttempts: 1 },
        },
      }),
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });

    const authCaught = await captureError(() =>
      factory.embed("embed", baseEmbeddingRequest),
    );
    expect(authCaught).toBeInstanceOf(ProviderError);
    expect(authCaught).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "openai-responses",
      connection: "primary",
      model: "text-embedding-3-small",
      attempt: 1,
      requestId: "req_401",
    });

    const serverCaught = await captureError(() =>
      factory.embed("embed", baseEmbeddingRequest),
    );
    expect(serverCaught).toBeInstanceOf(ProviderError);
    expect(serverCaught).toMatchObject({
      category: "server",
      retryable: true,
      status: 500,
      provider: "openai-responses",
      connection: "primary",
      model: "text-embedding-3-small",
      attempt: 1,
    });

    const redirectCaught = await captureError(() =>
      factory.embed("embed", baseEmbeddingRequest),
    );
    expect(redirectCaught).toBeInstanceOf(ProviderError);
    expect(redirectCaught).toMatchObject({
      category: "protocol",
      retryable: false,
      status: 302,
      provider: "openai-responses",
      connection: "primary",
      model: "text-embedding-3-small",
      attempt: 1,
    });

    expect(server.requests).toHaveLength(3);
    for (const caught of [authCaught, serverCaught, redirectCaught]) {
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
  });

  it("rejects invalid embedding requests and disabled capabilities before fetch or credentials", async () => {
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
    const invalid: Array<{ request: unknown; path: string }> = [
      { request: { input: "" }, path: "input" },
      { request: { input: [] }, path: "input" },
      {
        request: {
          input: Array.from(
            { length: MAX_PROVIDER_EMBEDDING_INPUTS + 1 },
            () => "x",
          ),
        },
        path: "input",
      },
      {
        request: {
          input: "x".repeat(MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES + 1),
        },
        path: "input",
      },
      { request: { input: "x", dimensions: 0 }, path: "dimensions" },
      { request: { input: "x", dimensions: 1.5 }, path: "dimensions" },
      { request: { input: "x", user: "" }, path: "user" },
      { request: { input: "x", user: "bad\nuser" }, path: "user" },
      { request: { input: "x", user: "u".repeat(257) }, path: "user" },
      { request: { input: "x", extra: true }, path: "extra" },
    ];
    for (const scenario of invalid) {
      const caught = await captureError(() =>
        factory.embed("embed", scenario.request as ProviderEmbeddingRequest),
      );
      expect(caught, scenario.path).toBeInstanceOf(ProviderRequestError);
      expect(
        (caught as ProviderRequestError).issues.some(
          (issue) => issue.path === scenario.path,
        ),
        scenario.path,
      ).toBe(true);
    }
    expect(fetchCalls).toBe(0);
    expect(resolutions).toBe(0);

    const disabled = createFactory(server, {
      embedProfileOverrides: {
        capabilityOverrides: { embeddings: false },
      },
      credentialResolver,
      fetchImpl,
    });
    const caught = await captureError(() =>
      disabled.factory.embed("embed", baseEmbeddingRequest),
    );
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect((caught as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);
    expect(resolutions).toBe(0);
    expect(disabled.observations).toEqual([]);
  });

  it("preflights narrowed embeddings capabilities before credential or network access", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };
    const narrowedCapabilities = {
      ...OPENAI_RESPONSES_CAPABILITIES,
      embeddings: false,
    };
    const caught = await captureError(() =>
      embedHook()(
        providerOperationContext({
          capabilities: narrowedCapabilities,
          credential: "",
          fetchImpl,
        }),
        baseEmbeddingRequest,
      ),
    );
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect((caught as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);
  });

  it("rejects invalid credentials, unsupported auth, and reserved headers before embedding network I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "bad\r\nvalue"]) {
      const caught = await captureError(() =>
        embedHook()(
          providerOperationContext({ credential, fetchImpl }),
          baseEmbeddingRequest,
        ),
      );
      expect(caught, JSON.stringify(credential)).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toMatch(/credential/i);
      if (credential.length > 0 && !credential.includes("\r")) {
        expect(message).not.toContain(credential);
      }
    }

    const unsupportedAuth: ProviderAuthStrategy = {
      id: "api-key",
      headerName: "api-key",
      reservedHeaders: ["api-key"],
      createHeaders: (credential: string) => ({ "api-key": credential }),
    };
    const authCaught = await captureError(() =>
      embedHook()(
        providerOperationContext({ auth: unsupportedAuth, fetchImpl }),
        baseEmbeddingRequest,
      ),
    );
    expect(authCaught).toBeInstanceOf(ConfigError);
    expect((authCaught as Error).message).toMatch(/auth/i);

    const reservedHeaderCases: ReadonlyArray<Record<string, string>> = [
      { "openai-beta": "assistants=v2" },
      { "OpenAI-Beta": "assistants=v2" },
      { authorization: "Bearer attacker-secret" },
      { "content-type": "text/plain" },
    ];
    for (const headers of reservedHeaderCases) {
      const caught = await captureError(() =>
        embedHook()(
          providerOperationContext({ headers, fetchImpl }),
          baseEmbeddingRequest,
        ),
      );
      expect(caught, JSON.stringify(headers)).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toMatch(/headers/i);
      expect(message).not.toContain("attacker-secret");
    }

    expect(fetchCalls).toBe(0);
  });

  it("sends bearer auth, JSON headers, manual redirects, and injected fetch/now for embeddings", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const retryAt = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        init: init ?? {},
      });
      return new Response("rate limited BODY_SECRET_MARKER", {
        status: 429,
        headers: {
          "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT",
          "x-request-id": "req_429",
        },
      });
    };
    const attempt = createAttemptContext();
    const context = providerOperationContext({
      baseURL: "https://api.openai.com/proxy/v1",
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      attempt: attempt.context,
      fetchImpl,
      now: () => retryAt - 1_000,
    });

    const caught = await captureError(() =>
      embedHook()(context, {
        input: ["alpha", "beta"],
        dimensions: 2,
        user: "user-1",
      }),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 429,
      retryAfterMs: 1_000,
      provider: "openai-responses",
      connection: "primary",
      model: "text-embedding-3-small",
      attempt: 1,
      requestId: "req_429",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.openai.com/proxy/v1/embeddings");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      authorization: "Bearer sk-secret-123",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      model: "text-embedding-3-small",
      input: ["alpha", "beta"],
      encoding_format: "float",
      dimensions: 2,
      user: "user-1",
    });
    expect(attempt.counts.responseStarts).toBe(1);
    expect(error.message).not.toContain("BODY_SECRET_MARKER");
    expect(error.message).not.toContain("sk-secret-123");
  });

  it("redacts credentials, auth headers, and connection headers from embedding network errors", async () => {
    const credential = "EMBED_NETWORK_SECRET";
    const headerSecret = "EMBED_CONNECTION_HEADER_SECRET";
    const authHeader = `Bearer ${credential}`;
    const fetchImpl: typeof fetch = async () => {
      throw new Error(
        `connect failed ${credential} ${authHeader} ${headerSecret}`,
      );
    };
    const context = providerOperationContext({
      credential,
      headers: { "x-trace-secret": headerSecret },
      fetchImpl,
    });

    const caught = await captureError(() =>
      embedHook()(context, baseEmbeddingRequest),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "network",
      retryable: true,
      provider: "openai-responses",
      connection: "primary",
      model: "text-embedding-3-small",
      attempt: 1,
    });
    const inspected = inspect(caught);
    for (const leaked of [credential, authHeader, headerSecret]) {
      expect((caught as Error).message).not.toContain(leaked);
      expect(inspected).not.toContain(leaked);
    }
  });
});

describe("OpenAI Responses provider token counting", () => {
  it("advertises provider counting without estimated fallback and exposes the input_tokens route", () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.tokenCounting).toEqual({
      provider: true,
      estimated: false,
    });
    expect(OPENAI_RESPONSES_INPUT_TOKENS_PATH).toBe("/responses/input_tokens");
    expect(
      createOpenAIResponsesRoutes("https://api.openai.com/v1/").inputTokens(),
    ).toBe("https://api.openai.com/v1/responses/input_tokens");
    expect(
      createOpenAIResponsesRoutes(
        "https://proxy.example/openai/v1/",
      ).inputTokens(),
    ).toBe("https://proxy.example/openai/v1/responses/input_tokens");
  });

  it("builds count bodies from the shared Responses input and tools mapper", () => {
    const body = buildOpenAIResponsesTokenCountRequestBody(baseTokenRequest, {
      connection: "primary",
    });
    expect(body).toEqual(expectedTokenCountBody);
    expect(body).not.toHaveProperty("stream");
    expect(body).not.toHaveProperty("store");
    expect(body).not.toHaveProperty("include");

    const fullBody = buildOpenAIResponsesRequestBody(
      { ...baseTokenRequest },
      { connection: "primary" },
    );
    expect(fullBody).toMatchObject({ stream: true, store: false });
    const fullBodyWithoutStreamFields: Record<string, unknown> = {
      ...fullBody,
    };
    delete fullBodyWithoutStreamFields.stream;
    delete fullBodyWithoutStreamFields.store;
    delete fullBodyWithoutStreamFields.include;
    expect(fullBodyWithoutStreamFields).toEqual(expectedTokenCountBody);

    const withoutOptionalFields = buildOpenAIResponsesTokenCountRequestBody(
      {
        ...baseTokenRequest,
        system: "",
        tools: [],
      },
      { connection: "primary" },
    );
    expect(withoutOptionalFields).toEqual({
      model: "gpt-test",
      input: expectedTokenCountInput,
    });
  });

  it("binds reasoning replay to the selected adapter name and request model", () => {
    const body = buildOpenAIResponsesTokenCountRequestBody(baseTokenRequest, {
      adapterName: "other-adapter",
      connection: "primary",
    });
    expect(body.input).toEqual([
      expectedTokenCountInput[0],
      {
        type: "reasoning",
        id: "rs_foreign",
        summary: [],
        encrypted_content: "enc_foreign",
      },
      expectedTokenCountInput[2],
      expectedTokenCountInput[3],
      expectedTokenCountInput[4],
    ]);

    const wrongModel = buildOpenAIResponsesTokenCountRequestBody(
      {
        ...baseTokenRequest,
        model: "gpt-other",
      },
      { connection: "primary" },
    );
    expect(wrongModel.input).toEqual([
      expectedTokenCountInput[0],
      expectedTokenCountInput[2],
      expectedTokenCountInput[3],
      expectedTokenCountInput[4],
    ]);
  });

  it("counts tokens through ProviderFactory with mapped payload, resolved credential, and headers", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_count_1" },
          json: {
            input_tokens: 4_321,
            additive_field: { ignored: true },
          },
        },
      ],
    });
    const resolutions: Array<{ name: string; adapter: string }> = [];
    const { factory, observations } = createFactory(server, {
      connectionExtra: { limits: { rateLimit: null } },
      credentialResolver: {
        async resolve(connectionName, connection) {
          resolutions.push({
            name: connectionName,
            adapter: connection.adapter,
          });
          return "factory-secret";
        },
      },
    });

    const result = await factory.countTokens("main", baseTokenRequest);

    expect(result).toEqual({ inputTokens: 4_321, source: "provider" });
    expect(resolutions).toEqual([
      { name: "primary", adapter: "openai-responses" },
    ]);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/proxy/v1/responses/input_tokens");
    expect(request?.query).toBe("");
    expect(request?.header("authorization")).toBe("Bearer factory-secret");
    expect(request?.header("x-api-key")).toBeUndefined();
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("accept")).toBe("application/json");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.json()).toEqual(expectedTokenCountBody);
    expect(request?.body).not.toContain('"stream"');
    expect(request?.body).not.toContain('"store"');
    expect(request?.body).not.toContain('"include"');
    expect(observations).toEqual([
      expect.objectContaining({
        adapter: "openai-responses",
        connection: "primary",
        model: "gpt-test",
        operation: "count_tokens",
        attempt: 1,
        outcome: "success",
        decision: "completed",
      }),
    ]);
  });

  it("fails closed on offline contexts and narrowed capability profiles without network or credential resolution", async () => {
    const server = await startServer();
    const offlineContexts: ProviderAdapterTokenCountContext<OpenAIResponsesFields>[] =
      [
        {
          execution: "offline",
          connectionName: "primary",
          baseURL: "https://api.example.com/v1",
          fields: {},
          headers: {},
          model: "gpt-test",
        },
        {
          connectionName: "primary",
          baseURL: "https://api.example.com/v1",
          fields: {},
          headers: {},
          model: "gpt-test",
        },
      ];
    for (const context of offlineContexts) {
      const caught = await captureError(() =>
        countTokensHook()(context, baseTokenRequest),
      );
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({
        category: "unsupported_capability",
        retryable: false,
        provider: "openai-responses",
        connection: "primary",
        model: "gpt-test",
      });
      expect((caught as Error).message).toBe(
        "openai-responses requires provider-backed token counting; estimated token counting is not supported.",
      );
    }

    let credentialResolutions = 0;
    const credentialResolver: ProviderCredentialResolver = {
      async resolve() {
        credentialResolutions += 1;
        return "factory-secret";
      },
    };

    const disabled = createFactory(server, {
      mainProfileOverrides: {
        capabilityOverrides: {
          tokenCounting: { provider: false, estimated: false },
        },
      },
      credentialResolver,
    });
    await expect(
      disabled.factory.countTokens("main", baseTokenRequest),
    ).rejects.toMatchObject({
      category: "unsupported_capability",
      retryable: false,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
    });
    expect(credentialResolutions).toBe(0);
    expect(disabled.observations).toEqual([]);

    const estimatedOverride = createFactory(server, {
      mainProfileOverrides: {
        capabilityOverrides: {
          tokenCounting: { provider: false, estimated: true },
        },
      },
      credentialResolver,
    });
    expect(
      estimatedOverride.factory.resolveProfile("main").capabilities
        .tokenCounting,
    ).toEqual({ provider: false, estimated: false });
    await expect(
      estimatedOverride.factory.countTokens("main", baseTokenRequest),
    ).rejects.toMatchObject({
      category: "unsupported_capability",
      retryable: false,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
    });
    expect(credentialResolutions).toBe(0);
    expect(estimatedOverride.observations).toEqual([]);
    expect(server.requests).toHaveLength(0);

    const defaults = createFactory(server).factory.resolveProfile("main");
    expect(defaults.capabilities.tokenCounting).toEqual({
      provider: true,
      estimated: false,
    });
  });

  it("enforces profile capability narrowing before credential resolution or network for token counting", async () => {
    const server = await startServer();
    const credentialResolver: ProviderCredentialResolver = {
      async resolve() {
        throw new Error("credential resolution must not run");
      },
    };
    const imageRequest: ProviderTokenCountRequest = {
      ...baseTokenRequest,
      tools: [],
      messages: [
        {
          role: "user",
          parts: [
            {
              type: "image",
              source: {
                type: "url",
                url: "https://example.com/secret-image.png",
              },
            },
          ],
        },
      ],
    };
    const narrowedImage = createFactory(server, {
      mainProfileOverrides: {
        capabilityOverrides: { inputModalities: { image: false } },
      },
      credentialResolver,
    });
    const imageError = await captureError(() =>
      narrowedImage.factory.countTokens("main", imageRequest),
    );
    expect(imageError).toBeInstanceOf(ProviderRequestError);
    expect((imageError as ProviderRequestError).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "inputModalities.image",
          code: "unsupported_capability",
        }),
      ]),
    );

    const narrowedTools = createFactory(server, {
      mainProfileOverrides: { capabilityOverrides: { tools: false } },
      credentialResolver,
    });
    const toolsError = await captureError(() =>
      narrowedTools.factory.countTokens("main", baseTokenRequest),
    );
    expect(toolsError).toBeInstanceOf(ProviderRequestError);
    expect((toolsError as ProviderRequestError).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "tools",
          code: "unsupported_capability",
        }),
      ]),
    );
    expect(server.requests).toHaveLength(0);
    expect(narrowedImage.observations).toEqual([]);
    expect(narrowedTools.observations).toEqual([]);
  });

  it("preflights token-count requests and narrowed capabilities before credentials or network", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };
    const narrowedImageCapabilities = {
      ...OPENAI_RESPONSES_CAPABILITIES,
      inputModalities: {
        ...OPENAI_RESPONSES_CAPABILITIES.inputModalities,
        image: false,
      },
    };
    const imageError = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({
          capabilities: narrowedImageCapabilities,
          credential: "",
          fetchImpl,
        }),
        baseTokenRequest,
      ),
    );
    expect(imageError).toBeInstanceOf(ProviderRequestError);
    expect((imageError as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "inputModalities.image",
        code: "unsupported_capability",
      }),
    );

    const narrowedToolsCapabilities = {
      ...OPENAI_RESPONSES_CAPABILITIES,
      tools: false,
    };
    const toolsError = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({
          capabilities: narrowedToolsCapabilities,
          credential: "",
          fetchImpl,
        }),
        baseTokenRequest,
      ),
    );
    expect(toolsError).toBeInstanceOf(ProviderRequestError);
    expect((toolsError as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "tools",
        code: "unsupported_capability",
      }),
    );

    const narrowedProviderCapabilities = {
      ...OPENAI_RESPONSES_CAPABILITIES,
      tokenCounting: { provider: false, estimated: false },
    };
    const providerCapabilityError = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({
          capabilities: narrowedProviderCapabilities,
          credential: "",
          fetchImpl,
        }),
        baseTokenRequest,
      ),
    );
    expect(providerCapabilityError).toBeInstanceOf(ProviderRequestError);
    expect(
      (providerCapabilityError as ProviderRequestError).issues,
    ).toContainEqual(
      expect.objectContaining({
        path: "tokenCounting.provider",
        code: "unsupported_capability",
      }),
    );
    expect(fetchCalls).toBe(0);
  });

  it("rejects unsupported request shapes path-named before network I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };
    const context = providerTokenCountContext({ fetchImpl });
    const cases: Array<[string, unknown, string]> = [
      ["non-object request", null, "request"],
      ["array request", [], "request"],
      ["string request", "request", "request"],
      ["empty model", { ...baseTokenRequest, model: "" }, "model"],
      [
        "missing model",
        { messages: baseTokenRequest.messages, tools: baseTokenRequest.tools },
        "model",
      ],
      ["non-string model", { ...baseTokenRequest, model: 42 }, "model"],
      ["non-string system", { ...baseTokenRequest, system: 42 }, "system"],
      ["empty messages", { ...baseTokenRequest, messages: [] }, "messages"],
      [
        "missing messages",
        { model: baseTokenRequest.model, tools: baseTokenRequest.tools },
        "messages",
      ],
      [
        "non-object message",
        { ...baseTokenRequest, messages: [null] },
        "messages.0",
      ],
      [
        "non-object message part",
        {
          ...baseTokenRequest,
          messages: [{ role: "user", parts: [null] }],
        },
        "messages.0.parts.0",
      ],
      [
        "message without parts",
        {
          ...baseTokenRequest,
          messages: [{ role: "user", content: "hello" }],
        },
        "messages.0",
      ],
      [
        "unsupported role",
        {
          ...baseTokenRequest,
          messages: [
            { role: "system", parts: [{ type: "text", text: "nope" }] },
          ],
        },
        "messages.0.role",
      ],
      [
        "unsupported content part",
        {
          ...baseTokenRequest,
          messages: [
            {
              role: "user",
              parts: [{ type: "unsupported", text: "nope" }],
            },
          ],
        },
        "messages.0.parts.0",
      ],
      [
        "unsupported media type",
        {
          ...baseTokenRequest,
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: {
                    type: "inline",
                    mediaType: "image/bmp",
                    base64: "AAAA",
                    bytes: 3,
                  },
                },
              ],
            },
          ],
        },
        "messages.0.parts.0.source.mediaType",
      ],
      [
        "artifact media source",
        {
          ...baseTokenRequest,
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "image",
                  source: { type: "artifact", artifactId: "artifact-1" },
                },
              ],
            },
          ],
        },
        "messages.0.parts.0.source",
      ],
      [
        "invalid tool name",
        {
          ...baseTokenRequest,
          tools: [{ ...tools[0], name: "" }],
        },
        "tools.0.name",
      ],
      [
        "duplicate tool names",
        {
          ...baseTokenRequest,
          tools: [tools[0], tools[0]],
        },
        "tools.1.name",
      ],
      [
        "invalid tool parameters",
        {
          ...baseTokenRequest,
          tools: [{ ...tools[0], parameters: { type: "string" } }],
        },
        "tools.0.parameters.type",
      ],
      [
        "missing tools",
        { model: baseTokenRequest.model, messages: baseTokenRequest.messages },
        "tools",
      ],
      [
        "unsupported token request option",
        { ...baseTokenRequest, maxOutputTokens: 128 },
        "maxOutputTokens",
      ],
      [
        "unsupported provider options key",
        { ...baseTokenRequest, providerOptions: {} },
        "providerOptions",
      ],
    ];

    for (const [name, request, expectedPath] of cases) {
      const caught = await captureError(() =>
        countTokensHook()(context, request as ProviderTokenCountRequest),
      );
      expect(caught, name).toBeInstanceOf(ProviderRequestError);
      if (caught instanceof ProviderRequestError) {
        expect(
          caught.issues.map((issue) => issue.path),
          name,
        ).toContain(expectedPath);
      }
    }
    expect(fetchCalls).toBe(0);
  });

  it("rejects invalid credentials, unsupported auth, and reserved headers before count network I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "bad\r\nvalue"]) {
      const caught = await captureError(() =>
        countTokensHook()(
          providerTokenCountContext({ credential, fetchImpl }),
          baseTokenRequest,
        ),
      );
      expect(caught, JSON.stringify(credential)).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toMatch(/credential/i);
      if (credential.length > 0 && !credential.includes("\r")) {
        expect(message).not.toContain(credential);
      }
    }

    const unsupportedAuth: ProviderAuthStrategy = {
      id: "api-key",
      headerName: "api-key",
      reservedHeaders: ["api-key"],
      createHeaders: (credential: string) => ({ "api-key": credential }),
    };
    const authCaught = await captureError(() =>
      countTokensHook()(
        providerTokenCountContext({ auth: unsupportedAuth, fetchImpl }),
        baseTokenRequest,
      ),
    );
    expect(authCaught).toBeInstanceOf(ConfigError);
    expect((authCaught as Error).message).toMatch(/auth/i);

    const reservedHeaderCases: ReadonlyArray<Record<string, string>> = [
      { "openai-beta": "assistants=v2" },
      { "OpenAI-Beta": "assistants=v2" },
      { authorization: "Bearer attacker-secret" },
      { "content-type": "text/plain" },
    ];
    for (const headers of reservedHeaderCases) {
      const caught = await captureError(() =>
        countTokensHook()(
          providerTokenCountContext({ headers, fetchImpl }),
          baseTokenRequest,
        ),
      );
      expect(caught, JSON.stringify(headers)).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toMatch(/headers/i);
      expect(message).not.toContain("attacker-secret");
    }

    expect(fetchCalls).toBe(0);
  });

  it("fails locally when credentials are missing without network I/O", async () => {
    const server = await startServer();
    const credentialResolver: ProviderCredentialResolver = {
      async resolve() {
        throw new ProviderError(
          'No credential found for provider connection "primary".',
          {
            category: "credential",
            retryable: false,
            connection: "primary",
          },
        );
      },
    };
    const { factory, observations } = createFactory(server, {
      credentialResolver,
    });

    await expect(
      factory.countTokens("main", baseTokenRequest),
    ).rejects.toMatchObject({
      category: "credential",
      retryable: false,
      connection: "primary",
    });
    await expect(
      factory.embed("embed", baseEmbeddingRequest),
    ).rejects.toMatchObject({
      category: "credential",
      retryable: false,
      connection: "primary",
    });
    expect(server.requests).toHaveLength(0);
    expect(observations).toEqual([]);
  });

  it("sends bearer auth, JSON headers, manual redirects, and injected fetch/now for token counting", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const retryAt = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        init: init ?? {},
      });
      return new Response("rate limited BODY_SECRET_MARKER", {
        status: 429,
        headers: {
          "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT",
          "x-request-id": "req_429",
        },
      });
    };
    const attempt = createAttemptContext();
    const context = providerTokenCountContext({
      baseURL: "https://api.openai.com/proxy/v1",
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      attempt: attempt.context,
      fetchImpl,
      now: () => retryAt - 1_000,
    });

    const caught = await captureError(() =>
      countTokensHook()(context, baseTokenRequest),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 429,
      retryAfterMs: 1_000,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
      requestId: "req_429",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.openai.com/proxy/v1/responses/input_tokens",
    );
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      authorization: "Bearer sk-secret-123",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(
      expectedTokenCountBody,
    );
    expect(attempt.counts.responseStarts).toBe(1);
    expect(error.message).not.toContain("BODY_SECRET_MARKER");
    expect(error.message).not.toContain("sk-secret-123");
  });

  it("redacts credentials, auth headers, and connection headers from count network errors", async () => {
    const credential = "NETWORK_SECRET_TOKEN";
    const headerSecret = "CONNECTION_HEADER_SECRET";
    const authHeader = `Bearer ${credential}`;
    const fetchImpl: typeof fetch = async () => {
      throw new Error(
        `connect failed ${credential} ${authHeader} ${headerSecret}`,
      );
    };
    const context = providerTokenCountContext({
      credential,
      headers: { "x-trace-secret": headerSecret },
      fetchImpl,
    });

    const caught = await captureError(() =>
      countTokensHook()(context, baseTokenRequest),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "network",
      retryable: true,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
    });
    const inspected = inspect(caught);
    for (const leaked of [credential, authHeader, headerSecret]) {
      expect((caught as Error).message).not.toContain(leaked);
      expect(inspected).not.toContain(leaked);
    }
  });

  it("retries retryable count failures via connection policy and records observations", async () => {
    const server = await startServer({
      responses: [
        {
          status: 503,
          headers: { "x-request-id": "req_retry_1" },
          body: "overloaded BODY_SECRET_MARKER",
        },
        {
          status: 200,
          json: { input_tokens: 77, type: "input_tokens" },
        },
      ],
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
    });

    const result = await factory.countTokens("main", baseTokenRequest);

    expect(result).toEqual({ inputTokens: 77, source: "provider" });
    expect(server.requests).toHaveLength(2);
    expect(server.requests.map((request) => request.path)).toEqual([
      "/proxy/v1/responses/input_tokens",
      "/proxy/v1/responses/input_tokens",
    ]);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations.map((entry) => entry.operation)).toEqual([
      "count_tokens",
      "count_tokens",
    ]);
    expect(observations[0]).toMatchObject({
      operation: "count_tokens",
      category: "overloaded",
      status: 503,
      retryable: true,
      attempt: 1,
    });
  });

  it("maps failed count responses to sanitized errors and refuses redirects", async () => {
    const credential = "HTTP_SECRET_TOKEN";
    const headerSecret = "HTTP_HEADER_SECRET";
    const bodySecret = "BODY_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_401" },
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
          retry: { maxAttempts: 1 },
        },
      }),
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });

    const authCaught = await captureError(() =>
      factory.countTokens("main", baseTokenRequest),
    );
    expect(authCaught).toBeInstanceOf(ProviderError);
    expect(authCaught).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
      requestId: "req_401",
    });

    const serverCaught = await captureError(() =>
      factory.countTokens("main", baseTokenRequest),
    );
    expect(serverCaught).toBeInstanceOf(ProviderError);
    expect(serverCaught).toMatchObject({
      category: "server",
      retryable: true,
      status: 500,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
    });

    const redirectCaught = await captureError(() =>
      factory.countTokens("main", baseTokenRequest),
    );
    expect(redirectCaught).toBeInstanceOf(ProviderError);
    expect(redirectCaught).toMatchObject({
      category: "protocol",
      retryable: false,
      status: 302,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
    });
    expect(server.requests).toHaveLength(3);
    for (const caught of [authCaught, serverCaught, redirectCaught]) {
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
  });

  it("rejects malformed count responses as non-retryable sanitized protocol errors", async () => {
    const credential = "MALFORMED_SECRET_TOKEN";
    const bodySecret = "BODY_SECRET_MARKER";
    const cases: Array<{ name: string; response: MockResponseScript }> = [
      {
        name: "malformed JSON",
        response: {
          status: 200,
          body: `{"input_tokens": 12, "secret": "${bodySecret} ${credential}"`,
        },
      },
      {
        name: "empty body",
        response: { status: 200, body: "" },
      },
      {
        name: "array payload",
        response: { status: 200, json: [] },
      },
      {
        name: "null payload",
        response: { status: 200, json: null },
      },
      {
        name: "string payload",
        response: { status: 200, json: "12" },
      },
      {
        name: "missing input_tokens",
        response: { status: 200, json: { type: "input_tokens" } },
      },
      {
        name: "negative input_tokens",
        response: { status: 200, json: { input_tokens: -1 } },
      },
      {
        name: "fractional input_tokens",
        response: { status: 200, json: { input_tokens: 1.5 } },
      },
      {
        name: "string input_tokens",
        response: { status: 200, json: { input_tokens: "12" } },
      },
      {
        name: "null input_tokens",
        response: { status: 200, json: { input_tokens: null } },
      },
      {
        name: "unsafe input_tokens",
        response: {
          status: 200,
          json: { input_tokens: Number.MAX_SAFE_INTEGER + 2 },
        },
      },
    ];
    const server = await startServer({
      responses: cases.map((testCase, index) => ({
        ...testCase.response,
        headers: {
          "x-request-id": `req_bad_${index}`,
          ...(testCase.response.headers ?? {}),
        },
      })),
    });
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
      credentialResolver: {
        async resolve() {
          return credential;
        },
      },
    });

    for (const [index, testCase] of cases.entries()) {
      const caught = await captureError(() =>
        factory.countTokens("main", baseTokenRequest),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error, testCase.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "openai-responses",
        connection: "primary",
        model: "gpt-test",
        attempt: 1,
        requestId: `req_bad_${index}`,
      });
      const inspected = inspect(error);
      for (const leaked of [bodySecret, credential]) {
        expect(error.message, testCase.name).not.toContain(leaked);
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

  it("times out waiting for count response headers and aborts the attempt signal", async () => {
    const clock = new ManualProviderClock();
    const server = await startServer({
      responses: [
        {
          delayMs: 10_000,
          json: { input_tokens: 1 },
        },
      ],
    });
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    let attemptSignal: AbortSignal | undefined;
    const { factory, observations } = createFactory(server, {
      ports: clock,
      connectionExtra: {
        limits: { rateLimit: null },
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1_000,
        },
        retry: { maxAttempts: 1 },
      },
      fetchImpl: (input, init) => {
        attemptSignal = init?.signal ?? undefined;
        fetchStartedResolve();
        return fetch(input, init);
      },
    });

    const pending = factory.countTokens("main", baseTokenRequest);
    const outcome = pending.then(
      () => {
        throw new Error("Expected token counting to time out.");
      },
      (error: unknown) => error,
    );
    await fetchStarted;
    await flushAsync();
    expect(attemptSignal?.aborted).toBe(false);

    clock.advanceBy(99);
    await flushAsync();
    expect(attemptSignal?.aborted).toBe(false);
    clock.advanceBy(1);

    const error = await outcome;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-test",
      attempt: 1,
    });
    expect(attemptSignal?.aborted).toBe(true);
    expect(observations).toEqual([
      expect.objectContaining({
        operation: "count_tokens",
        outcome: "error",
        category: "timeout",
        timeoutKind: "headers",
        decision: "fail",
        retryable: true,
      }),
    ]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("cancels before dispatch on an aborted signal without network I/O", async () => {
    const server = await startServer();
    let fetchCalls = 0;
    const { factory, observations } = createFactory(server, {
      fetchImpl: async (input, init) => {
        fetchCalls += 1;
        return fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);

    await expect(
      factory.countTokens("main", {
        ...baseTokenRequest,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(fetchCalls).toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(observations).toEqual([]);
  });

  it("propagates caller cancellation to abort an in-flight count attempt", async () => {
    const server = await startServer({
      responses: [
        {
          delayMs: 60_000,
          json: { input_tokens: 1 },
        },
      ],
    });
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    let attemptSignal: AbortSignal | undefined;
    const { factory, observations } = createFactory(server, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 3, baseDelayMs: 0 },
      },
      fetchImpl: (input, init) => {
        attemptSignal = init?.signal ?? undefined;
        fetchStartedResolve();
        return fetch(input, init);
      },
    });
    const controller = new AbortController();
    const reason = new Error("stop count");
    const pending = factory.countTokens("main", {
      ...baseTokenRequest,
      signal: controller.signal,
    });
    const outcome = pending.then(
      () => {
        throw new Error("Expected token counting to be cancelled.");
      },
      (error: unknown) => error,
    );
    await fetchStarted;
    expect(await waitUntil(() => server.requests.length === 1)).toBe(true);
    expect(attemptSignal?.aborted).toBe(false);

    controller.abort(reason);
    await expect(outcome).resolves.toBe(reason);
    expect(attemptSignal?.aborted).toBe(true);
    expect(server.requests).toHaveLength(1);
    expect(observations.at(-1)).toMatchObject({
      operation: "count_tokens",
      outcome: "error",
      decision: "aborted",
      retryable: false,
    });
  });
});
