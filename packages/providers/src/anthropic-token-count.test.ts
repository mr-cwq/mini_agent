import { inspect } from "node:util";
import {
  ConfigError,
  ProviderError,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { anthropicAdapterDefinition } from "./adapters/anthropic.js";
import { resolveProviderAuthStrategy } from "./adapters/security.js";
import type {
  ProviderAdapterTokenCountContext,
  ProviderAdapterTokenCountProviderContext,
  ProviderAuthStrategy,
} from "./adapters/types.js";
import {
  ANTHROPIC_CAPABILITIES,
  ANTHROPIC_DEFAULT_API_VERSION,
  ANTHROPIC_MESSAGES_COUNT_TOKENS_PATH,
  type AnthropicFields,
  buildAnthropicRequestBody,
  buildAnthropicTokenCountRequestBody,
  createAnthropicRoutes,
  createAnthropicThinkingMetadata,
} from "./anthropic.js";
import type { ProviderAttemptContext } from "./attempt.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import type { ProviderCredentialResolver } from "./credentials/index.js";
import {
  type ProviderAttemptObservation,
  type ProviderExecutionPorts,
  ProviderExecutionRuntime,
} from "./execution/index.js";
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

function authStrategy(id: "x-api-key" | "bearer" = "x-api-key") {
  const strategy = resolveProviderAuthStrategy(id);
  if (strategy === undefined) {
    throw new Error(`Missing auth strategy ${id}`);
  }
  return strategy;
}

function anthropicCountTokens() {
  const countTokens = anthropicAdapterDefinition.countTokens;
  if (countTokens === undefined) {
    throw new Error("Expected Anthropic countTokens hook.");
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

function providerTokenCountContext(
  overrides: Partial<
    ProviderAdapterTokenCountProviderContext<AnthropicFields>
  > = {},
): ProviderAdapterTokenCountProviderContext<AnthropicFields> {
  return {
    execution: "provider",
    connectionName: "primary",
    baseURL: "https://api.anthropic.com",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "sk-ant-secret-123",
    attempt: createAttemptContext().context,
    model: "claude-test",
    ...overrides,
  };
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

const baseTokenRequest: ProviderTokenCountRequest = {
  model: "claude-test",
  system: "You are helpful.",
  messages: [
    { role: "user", parts: [{ type: "text", text: "hello" }] },
    {
      role: "assistant",
      parts: [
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
  model: "claude-test",
  system: "You are helpful.",
  messages: [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "calling" },
        {
          type: "tool_use",
          id: "call_1",
          name: "echo",
          input: { text: "hi" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_1",
          content: "done",
          is_error: false,
        },
      ],
    },
  ],
  tools: [
    {
      name: "echo",
      description: "Echo text.",
      input_schema: {
        type: "object",
        properties: { text: { type: "string" } },
      },
    },
  ],
};

function configFor(
  server: MockProviderServer,
  connectionExtra: Record<string, unknown> = {},
  profileOverrides: Record<string, unknown> = {},
) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "anthropic",
          baseURL: `${server.url}/proxy/`,
          headers: { "X-Custom": "yes" },
          ...connectionExtra,
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "claude-test",
          ...profileOverrides,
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
    profileOverrides?: Record<string, unknown>;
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
      configFor(server, options.connectionExtra, options.profileOverrides),
    executionRuntime: runtime,
    env: options.env ?? { ANTHROPIC_API_KEY: "factory-secret" },
    ...(options.credentialResolver !== undefined
      ? { credentialResolver: options.credentialResolver }
      : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  return { factory, observations };
}

describe("Anthropic provider token counting", () => {
  it("advertises provider counting without estimated fallback and exposes the count_tokens route", () => {
    expect(ANTHROPIC_CAPABILITIES.tokenCounting).toEqual({
      provider: true,
      estimated: false,
    });
    expect(ANTHROPIC_MESSAGES_COUNT_TOKENS_PATH).toBe(
      "/v1/messages/count_tokens",
    );
    expect(
      createAnthropicRoutes("https://api.anthropic.com/").countTokens(),
    ).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    expect(
      createAnthropicRoutes("https://proxy.example/anthropic/").countTokens(),
    ).toBe("https://proxy.example/anthropic/v1/messages/count_tokens");
  });

  it("builds count_tokens bodies with the shared system, messages, and tools mapper", () => {
    const body = buildAnthropicTokenCountRequestBody(baseTokenRequest);
    expect(body).toEqual(expectedTokenCountBody);
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("stream");

    const messagesBody = buildAnthropicRequestBody(
      { ...baseTokenRequest, maxOutputTokens: 128 },
      {},
      { includeStreamFields: false },
    );
    const messagesWithoutMaxTokens: Record<string, unknown> = {
      ...messagesBody,
    };
    delete messagesWithoutMaxTokens.max_tokens;
    expect(body).toEqual(messagesWithoutMaxTokens);

    const withoutOptionalFields = buildAnthropicTokenCountRequestBody({
      ...baseTokenRequest,
      system: "",
      tools: [],
    });
    expect(withoutOptionalFields).toEqual({
      model: "claude-test",
      messages: expectedTokenCountBody.messages,
    });
  });

  it("replays matching Anthropic thinking history when counting tokens", () => {
    const matching = createAnthropicThinkingMetadata(
      { adapter: "anthropic", model: "claude-test", connection: "anthropic" },
      "sig_123",
    );
    const foreign = createAnthropicThinkingMetadata(
      {
        adapter: "other-adapter",
        model: "claude-test",
        connection: "anthropic",
      },
      "sig_foreign",
    );
    const messages = [
      { role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] },
      {
        role: "assistant" as const,
        parts: [
          {
            type: "reasoning" as const,
            text: "matching thought",
            providerMetadata: matching,
          },
          {
            type: "reasoning" as const,
            text: "foreign thought",
            providerMetadata: foreign,
          },
          { type: "text" as const, text: "answer" },
        ],
      },
    ];

    const body = buildAnthropicTokenCountRequestBody({
      model: "claude-test",
      messages,
      tools: [],
    });

    expect(body.messages).toEqual([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "matching thought",
            signature: "sig_123",
          },
          { type: "text", text: "answer" },
        ],
      },
    ]);
  });

  it("counts tokens through ProviderFactory with mapped payload, resolved credential, and headers", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_count_1" },
          json: {
            type: "message_tokens_count",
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
    expect(resolutions).toEqual([{ name: "primary", adapter: "anthropic" }]);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/proxy/v1/messages/count_tokens");
    expect(request?.query).toBe("");
    expect(request?.header("x-api-key")).toBe("factory-secret");
    expect(request?.header("authorization")).toBeUndefined();
    expect(request?.header("anthropic-version")).toBe(
      ANTHROPIC_DEFAULT_API_VERSION,
    );
    expect(request?.header("content-type")).toBe("application/json");
    expect(request?.header("accept")).toBe("application/json");
    expect(request?.header("x-custom")).toBe("yes");
    expect(request?.json()).toEqual(expectedTokenCountBody);
    expect(request?.body).not.toContain("max_tokens");
    expect(request?.body).not.toContain("stream");
    expect(observations).toEqual([
      expect.objectContaining({
        adapter: "anthropic",
        connection: "primary",
        model: "claude-test",
        operation: "count_tokens",
        attempt: 1,
        outcome: "success",
        decision: "completed",
      }),
    ]);
  });

  it("fails closed on offline contexts and narrowed capability profiles without network or credential resolution", async () => {
    const server = await startServer();
    const offlineContexts: ProviderAdapterTokenCountContext<AnthropicFields>[] =
      [
        {
          execution: "offline",
          connectionName: "primary",
          baseURL: "https://api.example.com",
          fields: {},
          headers: {},
          model: "claude-test",
        },
        {
          connectionName: "primary",
          baseURL: "https://api.example.com",
          fields: {},
          headers: {},
          model: "claude-test",
        },
      ];
    for (const context of offlineContexts) {
      const caught = await captureError(() =>
        anthropicCountTokens()(context, baseTokenRequest),
      );
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({
        category: "unsupported_capability",
        retryable: false,
        provider: "anthropic",
        connection: "primary",
        model: "claude-test",
      });
    }

    let credentialResolutions = 0;
    const credentialResolver: ProviderCredentialResolver = {
      async resolve() {
        credentialResolutions += 1;
        return "factory-secret";
      },
    };

    const disabled = createFactory(server, {
      profileOverrides: {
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
    });
    expect(credentialResolutions).toBe(0);
    expect(disabled.observations).toEqual([]);

    const estimatedOverride = createFactory(server, {
      profileOverrides: {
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
      profileOverrides: {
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
      profileOverrides: { capabilityOverrides: { tools: false } },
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

  it("rejects unsupported request shapes path-named before network I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };
    const context = providerTokenCountContext({ fetchImpl });
    const cases: Array<[string, unknown, string]> = [
      ["empty model", { ...baseTokenRequest, model: "" }, "model"],
      ["empty messages", { ...baseTokenRequest, messages: [] }, "messages"],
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
        "unsupported media part",
        {
          ...baseTokenRequest,
          messages: [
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
          ],
        },
        "messages.0.parts.0",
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
        "invalid tool parameters",
        {
          ...baseTokenRequest,
          tools: [{ ...tools[0], parameters: { type: "string" } }],
        },
        "tools.0.parameters.type",
      ],
      [
        "unsupported token request option",
        { ...baseTokenRequest, maxOutputTokens: 128 },
        "maxOutputTokens",
      ],
    ];

    for (const [name, request, expectedPath] of cases) {
      const caught = await captureError(() =>
        anthropicCountTokens()(context, request as ProviderTokenCountRequest),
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

  it("rejects invalid credentials, unsupported auth, and reserved headers before network I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "bad\r\nvalue"]) {
      const caught = await captureError(() =>
        anthropicCountTokens()(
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
      anthropicCountTokens()(
        providerTokenCountContext({ auth: unsupportedAuth, fetchImpl }),
        baseTokenRequest,
      ),
    );
    expect(authCaught).toBeInstanceOf(ConfigError);
    expect((authCaught as Error).message).toMatch(/auth/i);

    const reservedHeaderCases: ReadonlyArray<Record<string, string>> = [
      { "anthropic-version": "2023-06-01" },
      { "Anthropic-Beta": "tools-2024" },
      { "x-api-key": "attacker-secret" },
    ];
    for (const headers of reservedHeaderCases) {
      const caught = await captureError(() =>
        anthropicCountTokens()(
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
    const { factory, observations } = createFactory(server, {
      credentialResolver: {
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
      },
    });

    await expect(
      factory.countTokens("main", baseTokenRequest),
    ).rejects.toMatchObject({
      category: "credential",
      retryable: false,
      connection: "primary",
    });
    expect(server.requests).toHaveLength(0);
    expect(observations).toEqual([]);
  });

  it("sends bearer auth, resolved version, content headers, manual redirects, and injected fetch/now", async () => {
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
      baseURL: "https://api.anthropic.com/proxy",
      fields: { apiVersion: "2023-06-01" },
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      auth: authStrategy("bearer"),
      attempt: attempt.context,
      fetchImpl,
      now: () => retryAt - 1_000,
    });

    const caught = await captureError(() =>
      anthropicCountTokens()(context, baseTokenRequest),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 429,
      retryAfterMs: 1_000,
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
      attempt: 1,
      requestId: "req_429",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.anthropic.com/proxy/v1/messages/count_tokens",
    );
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      authorization: "Bearer sk-ant-secret-123",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(
      expectedTokenCountBody,
    );
    expect(attempt.counts.responseStarts).toBe(1);
    expect(error.message).not.toContain("BODY_SECRET_MARKER");
    expect(error.message).not.toContain("sk-ant-secret-123");
  });

  it("redacts credentials, auth headers, and connection headers from network errors", async () => {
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
      auth: authStrategy("bearer"),
      headers: { "x-trace-secret": headerSecret },
      fetchImpl,
    });

    const caught = await captureError(() =>
      anthropicCountTokens()(context, baseTokenRequest),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "network",
      retryable: true,
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
          json: { input_tokens: 77, type: "message_tokens_count" },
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
      "/proxy/v1/messages/count_tokens",
      "/proxy/v1/messages/count_tokens",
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
      config: configFor(
        server,
        {
          headers: { "X-Trace": "yes", "x-trace-secret": headerSecret },
          limits: { rateLimit: null },
          retry: { maxAttempts: 1 },
        },
        {},
      ),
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
        response: { status: 200, json: { type: "message_tokens_count" } },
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
        provider: "anthropic",
        connection: "primary",
        model: "claude-test",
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
      provider: "anthropic",
      connection: "primary",
      model: "claude-test",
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
