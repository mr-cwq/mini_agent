import {
  type CapabilityDescriptor,
  type JsonObject,
  type JsonSchema,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  MAX_OPENAI_RESPONSES_PROMPT_CACHE_KEY_LENGTH,
  OPENAI_RESPONSES_CAPABILITIES,
  OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE,
  OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS,
  OPENAI_RESPONSES_REASONING_EFFORTS,
  OPENAI_RESPONSES_REASONING_SUMMARIES,
  OpenAIResponsesProvider,
  type OpenAIResponsesProviderOptions,
  PROTECTED_OPENAI_RESPONSES_FIELDS,
  validateOpenAIResponsesProviderOptions,
} from "./openai-responses.js";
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

function sse(
  type: string,
  fields: Record<string, unknown> = {},
  sequenceNumber?: number,
): MockSseEvent {
  return {
    event: type,
    data: {
      type,
      ...(sequenceNumber !== undefined
        ? { sequence_number: sequenceNumber }
        : {}),
      ...fields,
    },
  };
}

function okEvents(text = "ok"): MockSseEvent[] {
  const item = {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    sse(
      "response.created",
      { response: { id: "resp_1", status: "in_progress", output: [] } },
      0,
    ),
    sse(
      "response.completed",
      {
        response: {
          id: "resp_1",
          object: "response",
          status: "completed",
          output: [item],
          usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
        },
      },
      1,
    ),
  ];
}

function userMessage(text: string) {
  return { role: "user" as const, parts: [{ type: "text" as const, text }] };
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "gpt-test",
    messages: [userMessage("hello")],
    tools: [],
    ...overrides,
  };
}

function withOpenAIResponsesOptions(
  options: Record<string, unknown>,
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return baseRequest({
    ...overrides,
    providerOptions: { "openai-responses": options as never },
  });
}

function createProvider(
  server: MockProviderServer,
  options: Partial<OpenAIResponsesProviderOptions> = {},
): OpenAIResponsesProvider {
  return new OpenAIResponsesProvider({
    baseURL: options.baseURL ?? `${server.url}/v1`,
    apiKey: options.apiKey ?? "test-api-key",
    ...(options.capabilities !== undefined
      ? { capabilities: options.capabilities }
      : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
}

function capabilitiesWithReasoning(): CapabilityDescriptor {
  return {
    ...OPENAI_RESPONSES_CAPABILITIES,
    reasoning: { ...OPENAI_RESPONSES_CAPABILITIES.reasoning, blocks: true },
  };
}

async function createFactoryProvider(
  server: MockProviderServer,
): Promise<{ stream(request: ProviderRequest): AsyncIterable<ProviderEvent> }> {
  const { config } = normalizeProviderConfig({
    providers: {
      primary: {
        adapter: "openai-responses",
        baseURL: `${server.url}/v1`,
      },
    },
    models: {
      main: { connection: "primary", model: "gpt-test" },
    },
  });
  const factory = new ProviderFactory({
    config,
    env: { OPENAI_API_KEY: "factory-secret" },
  });
  return factory.createProvider("main");
}

async function collectRequest(
  provider: { stream(request: ProviderRequest): AsyncIterable<ProviderEvent> },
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

function lastBody(server: MockProviderServer): Record<string, unknown> {
  const body = server.requests.at(-1)?.json<Record<string, unknown>>();
  expect(body).toBeDefined();
  return body ?? {};
}

function textFormat(body: Record<string, unknown>): unknown {
  return (body.text as { readonly format?: unknown } | undefined)?.format;
}

function expectRequestError(
  result: { error?: unknown },
  path: string,
  code: string,
): ProviderRequestError {
  expect(result.error).toBeInstanceOf(ProviderRequestError);
  const error = result.error as ProviderRequestError;
  expect(error.issues).toEqual(
    expect.arrayContaining([expect.objectContaining({ path, code })]),
  );
  return error;
}

function deeplyNestedVendorFields(): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current = root;
  for (let depth = 0; depth < 8; depth += 1) {
    const next: Record<string, unknown> = {};
    current.nested = next;
    current = next;
  }
  return root;
}

const STRICT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    answer: { type: "string", description: "final answer" },
  },
  required: ["answer"],
  additionalProperties: false,
};

describe("OpenAIResponsesProvider structured output", () => {
  it("maps responseFormat onto text.format and sends schemas verbatim", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);

    const cases: Array<{
      readonly responseFormat: ProviderRequest["responseFormat"];
      readonly expected: unknown;
    }> = [
      { responseFormat: undefined, expected: undefined },
      { responseFormat: "text", expected: undefined },
      {
        responseFormat: "json_object",
        expected: { type: "json_object" },
      },
      {
        responseFormat: {
          type: "json_schema",
          name: "answer_schema",
          schema: STRICT_SCHEMA,
          strict: true,
        },
        expected: {
          type: "json_schema",
          name: "answer_schema",
          schema: STRICT_SCHEMA,
          strict: true,
        },
      },
      {
        responseFormat: {
          type: "json_schema",
          name: "answer-default",
          schema: STRICT_SCHEMA,
        },
        expected: {
          type: "json_schema",
          name: "answer-default",
          schema: STRICT_SCHEMA,
        },
      },
    ];

    for (const testCase of cases) {
      const result = await collectRequest(
        provider,
        baseRequest(
          testCase.responseFormat !== undefined
            ? { responseFormat: testCase.responseFormat }
            : {},
        ),
      );
      expect(result.error).toBeUndefined();
      const body = lastBody(server);
      if (testCase.expected === undefined) {
        expect(Object.hasOwn(body, "text")).toBe(false);
      } else {
        expect(textFormat(body)).toEqual(testCase.expected);
        expect(body.text).toEqual({ format: testCase.expected });
      }
    }
  });

  it("sends strict:false schemas verbatim without strict subset rewriting", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const looseSchema: JsonSchema = {
      type: "object",
      title: "Loose",
      properties: {
        code: { type: "string", format: "uuid", minLength: 1 },
      },
      required: ["code"],
      additionalProperties: false,
    };
    const result = await collectRequest(
      provider,
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "loose_schema",
          schema: looseSchema,
          strict: false,
        },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(textFormat(lastBody(server))).toEqual({
      type: "json_schema",
      name: "loose_schema",
      schema: looseSchema,
      strict: false,
    });
  });

  it("maps structured output through ProviderFactory", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = await createFactoryProvider(server);
    const result = await collectRequest(
      provider,
      baseRequest({ responseFormat: "json_object" }),
    );
    expect(result.error).toBeUndefined();
    expect(textFormat(lastBody(server))).toEqual({ type: "json_object" });
  });

  it.each([
    {
      name: "invalid schema name",
      responseFormat: {
        type: "json_schema",
        name: "bad name",
        schema: STRICT_SCHEMA,
      },
      path: "responseFormat.name",
      code: "invalid_request",
    },
    {
      name: "schema name too long",
      responseFormat: {
        type: "json_schema",
        name: "a".repeat(65),
        schema: STRICT_SCHEMA,
      },
      path: "responseFormat.name",
      code: "invalid_request",
    },
    {
      name: "strict schema missing additionalProperties false",
      responseFormat: {
        type: "json_schema",
        name: "strict_missing_additional",
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
        strict: true,
      },
      path: "responseFormat.schema.additionalProperties",
      code: "invalid_request",
    },
    {
      name: "strict schema unsupported keyword",
      responseFormat: {
        type: "json_schema",
        name: "strict_keyword",
        schema: {
          type: "object",
          properties: {
            answer: { type: "string", format: "email" },
          },
          required: ["answer"],
          additionalProperties: false,
        },
        strict: true,
      },
      path: "responseFormat.schema.properties.answer.format",
      code: "unsupported_capability",
    },
    {
      name: "strict schema property missing from required",
      responseFormat: {
        type: "json_schema",
        name: "strict_required",
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: [],
          additionalProperties: false,
        },
        strict: true,
      },
      path: "responseFormat.schema.required",
      code: "invalid_request",
    },
    {
      name: "strict schema non-object node",
      responseFormat: {
        type: "json_schema",
        name: "strict_node",
        schema: {
          type: "object",
          properties: { answer: "string" },
          required: ["answer"],
          additionalProperties: false,
        },
        strict: true,
      },
      path: "responseFormat.schema.properties.answer",
      code: "invalid_request",
    },
  ] as Array<{
    readonly name: string;
    readonly responseFormat: ProviderRequest["responseFormat"];
    readonly path: string;
    readonly code: string;
  }>)(
    "rejects $name before network I/O",
    async ({ responseFormat, path, code }) => {
      const server = await startServer({
        defaultResponse: { status: 500 },
      });
      const provider = createProvider(server);
      const result = await collectRequest(
        provider,
        baseRequest({ responseFormat }),
      );
      expect(server.requests).toHaveLength(0);
      expectRequestError(result, path, code);
    },
  );
});

describe("OpenAIResponsesProvider providerOptions validation", () => {
  it("accepts every allowed option shape and boundary value", async () => {
    expect(
      validateOpenAIResponsesProviderOptions({
        reasoning: { effort: "high", summary: "detailed" },
        promptCacheKey: "k".repeat(
          MAX_OPENAI_RESPONSES_PROMPT_CACHE_KEY_LENGTH,
        ),
        promptCacheRetention: "in_memory",
        vendorFields: { custom: { flag: true } },
      }),
    ).toEqual([]);

    for (const effort of OPENAI_RESPONSES_REASONING_EFFORTS) {
      expect(
        validateOpenAIResponsesProviderOptions({ reasoning: { effort } }),
      ).toEqual([]);
    }
    for (const summary of OPENAI_RESPONSES_REASONING_SUMMARIES) {
      expect(
        validateOpenAIResponsesProviderOptions({ reasoning: { summary } }),
      ).toEqual([]);
    }
    for (const promptCacheRetention of OPENAI_RESPONSES_PROMPT_CACHE_RETENTIONS) {
      expect(
        validateOpenAIResponsesProviderOptions({ promptCacheRetention }),
      ).toEqual([]);
    }
    expect(
      validateOpenAIResponsesProviderOptions({ promptCacheKey: "k" }),
    ).toEqual([]);
    expect(validateOpenAIResponsesProviderOptions({ reasoning: {} })).toEqual(
      [],
    );
  });

  it("rejects unknown keys and malformed option shapes before network I/O", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server);
    const cases: Array<{
      readonly name: string;
      readonly options: Record<string, unknown>;
      readonly path: string;
    }> = [
      {
        name: "unknown provider option",
        options: { extra: true },
        path: "providerOptions.openai-responses.extra",
      },
      {
        name: "non-object reasoning",
        options: { reasoning: "high" },
        path: "providerOptions.openai-responses.reasoning",
      },
      {
        name: "array reasoning",
        options: { reasoning: [] },
        path: "providerOptions.openai-responses.reasoning",
      },
      {
        name: "null reasoning",
        options: { reasoning: null },
        path: "providerOptions.openai-responses.reasoning",
      },
      {
        name: "unknown reasoning key",
        options: { reasoning: { effort: "high", verbosity: "low" } },
        path: "providerOptions.openai-responses.reasoning.verbosity",
      },
      {
        name: "invalid reasoning effort",
        options: { reasoning: { effort: "extreme" } },
        path: "providerOptions.openai-responses.reasoning.effort",
      },
      {
        name: "non-string reasoning effort",
        options: { reasoning: { effort: 3 } },
        path: "providerOptions.openai-responses.reasoning.effort",
      },
      {
        name: "invalid reasoning summary",
        options: { reasoning: { summary: "full" } },
        path: "providerOptions.openai-responses.reasoning.summary",
      },
      {
        name: "non-string reasoning summary",
        options: { reasoning: { summary: true } },
        path: "providerOptions.openai-responses.reasoning.summary",
      },
      {
        name: "empty promptCacheKey",
        options: { promptCacheKey: "" },
        path: "providerOptions.openai-responses.promptCacheKey",
      },
      {
        name: "blank promptCacheKey",
        options: { promptCacheKey: "   " },
        path: "providerOptions.openai-responses.promptCacheKey",
      },
      {
        name: "overlong promptCacheKey",
        options: {
          promptCacheKey: "k".repeat(
            MAX_OPENAI_RESPONSES_PROMPT_CACHE_KEY_LENGTH + 1,
          ),
        },
        path: "providerOptions.openai-responses.promptCacheKey",
      },
      {
        name: "control character promptCacheKey",
        options: { promptCacheKey: "key\nvalue" },
        path: "providerOptions.openai-responses.promptCacheKey",
      },
      {
        name: "non-string promptCacheKey",
        options: { promptCacheKey: 42 },
        path: "providerOptions.openai-responses.promptCacheKey",
      },
      {
        name: "invalid promptCacheRetention",
        options: { promptCacheRetention: "1h" },
        path: "providerOptions.openai-responses.promptCacheRetention",
      },
      {
        name: "non-string promptCacheRetention",
        options: { promptCacheRetention: 24 },
        path: "providerOptions.openai-responses.promptCacheRetention",
      },
      {
        name: "array vendorFields",
        options: { vendorFields: [] },
        path: "providerOptions.openai-responses.vendorFields",
      },
      {
        name: "string vendorFields",
        options: { vendorFields: "x" },
        path: "providerOptions.openai-responses.vendorFields",
      },
      {
        name: "null vendorFields",
        options: { vendorFields: null },
        path: "providerOptions.openai-responses.vendorFields",
      },
      {
        name: "oversized vendorFields",
        options: { vendorFields: { big: "x".repeat(9_000) } },
        path: "providerOptions.openai-responses.vendorFields",
      },
      {
        name: "too deeply nested vendorFields",
        options: { vendorFields: deeplyNestedVendorFields() },
        path: "providerOptions.openai-responses.vendorFields",
      },
    ];

    for (const testCase of cases) {
      const before = server.requests.length;
      const result = await collectRequest(
        provider,
        withOpenAIResponsesOptions(testCase.options),
      );
      expect(server.requests.length, testCase.name).toBe(before);
      expectRequestError(result, testCase.path, "invalid_provider_options");
    }
  });

  it("rejects every protocol-owned vendorFields key", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server);
    for (const field of PROTECTED_OPENAI_RESPONSES_FIELDS) {
      const before = server.requests.length;
      const result = await collectRequest(
        provider,
        withOpenAIResponsesOptions({ vendorFields: { [field]: "x" } }),
      );
      expect(server.requests.length, field).toBe(before);
      expectRequestError(
        result,
        `providerOptions.openai-responses.vendorFields.${field}`,
        "invalid_provider_options",
      );
    }
  });

  it("rejects cyclic vendorFields in the validator and through preflight", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const issues = validateOpenAIResponsesProviderOptions({
      vendorFields: cyclic as never,
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "vendorFields",
          message: expect.stringContaining("cyclic"),
        }),
      ]),
    );

    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server);
    const result = await collectRequest(
      provider,
      withOpenAIResponsesOptions({ vendorFields: cyclic }),
    );
    expect(server.requests).toHaveLength(0);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    expect(
      (result.error as ProviderRequestError).issues.some((issue) =>
        issue.path.startsWith("providerOptions.openai-responses"),
      ),
    ).toBe(true);
  });
});

describe("OpenAIResponsesProvider reasoning request controls", () => {
  it("maps providerOptions reasoning through ProviderFactory with default capabilities", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = await createFactoryProvider(server);

    const combined = await collectRequest(
      provider,
      withOpenAIResponsesOptions({
        reasoning: { effort: "minimal", summary: "detailed" },
      }),
    );
    expect(combined.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({
      effort: "minimal",
      summary: "detailed",
    });

    const summaryOnly = await collectRequest(
      provider,
      withOpenAIResponsesOptions({ reasoning: { summary: "auto" } }),
    );
    expect(summaryOnly.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({ summary: "auto" });
  });

  it("maps core effort with custom capabilities and resolves provider effort over equal core effort", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server, {
      capabilities: capabilitiesWithReasoning(),
    });

    const coreOnly = await collectRequest(
      provider,
      baseRequest({ generation: { reasoning: { effort: "high" } } }),
    );
    expect(coreOnly.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({ effort: "high" });

    const equal = await collectRequest(
      provider,
      baseRequest({
        generation: { reasoning: { effort: "high" } },
        providerOptions: {
          "openai-responses": {
            reasoning: { effort: "high", summary: "concise" },
          },
        },
      }),
    );
    expect(equal.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({
      effort: "high",
      summary: "concise",
    });

    const providerOnly = await collectRequest(
      provider,
      withOpenAIResponsesOptions({ reasoning: { effort: "none" } }),
    );
    expect(providerOnly.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({ effort: "none" });
  });

  it("rejects conflicting core and providerOptions effort before network I/O", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server, {
      capabilities: capabilitiesWithReasoning(),
    });
    const result = await collectRequest(
      provider,
      baseRequest({
        generation: { reasoning: { effort: "high" } },
        providerOptions: {
          "openai-responses": { reasoning: { effort: "low" } },
        },
      }),
    );
    expect(server.requests).toHaveLength(0);
    expectRequestError(
      result,
      "providerOptions.openai-responses.reasoning.effort",
      "invalid_request",
    );
  });

  it("rejects generation.reasoning.budgetTokens as unsupported with default and custom capabilities", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    for (const capabilities of [
      OPENAI_RESPONSES_CAPABILITIES,
      capabilitiesWithReasoning(),
    ]) {
      const before = server.requests.length;
      const provider = createProvider(server, { capabilities });
      const result = await collectRequest(
        provider,
        baseRequest({
          generation: { reasoning: { effort: "high", budgetTokens: 1024 } },
        }),
      );
      expect(server.requests.length).toBe(before);
      expectRequestError(
        result,
        "generation.reasoning.budgetTokens",
        "unsupported_capability",
      );
    }
  });

  it("advertises reasoning capabilities while mapping providerOptions and core reasoning", async () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.reasoning).toEqual({
      blocks: true,
      signatures: true,
      summaries: true,
    });
    const server = await startServer({
      responses: [
        { sse: { events: okEvents() } },
        { sse: { events: okEvents() } },
      ],
    });
    const provider = createProvider(server);
    const providerOnly = await collectRequest(
      provider,
      withOpenAIResponsesOptions({ reasoning: { effort: "high" } }),
    );
    expect(providerOnly.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({ effort: "high" });

    const coreOnly = await collectRequest(
      provider,
      baseRequest({ generation: { reasoning: { effort: "medium" } } }),
    );
    expect(coreOnly.error).toBeUndefined();
    expect(lastBody(server).reasoning).toEqual({ effort: "medium" });
  });
});

describe("OpenAIResponsesProvider prompt caching hints", () => {
  it("advertises auto caching without explicit breakpoints and keeps usage details", () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.promptCaching).toEqual({
      auto: true,
      explicitBreakpoints: false,
    });
    expect(OPENAI_RESPONSES_CAPABILITIES.usageDetails).toEqual({
      cacheRead: true,
      cacheWrite: false,
      reasoningTokens: true,
    });
  });

  it("sends hints for auto and unspecified cache modes and omits absent hints", async () => {
    const server = await startServer({
      defaultResponse: { sse: { events: okEvents() } },
    });
    const provider = createProvider(server);

    const autoBoth = await collectRequest(
      provider,
      withOpenAIResponsesOptions(
        { promptCacheKey: "key-1", promptCacheRetention: "24h" },
        { cache: { mode: "auto" } },
      ),
    );
    expect(autoBoth.error).toBeUndefined();
    expect(lastBody(server)).toMatchObject({
      prompt_cache_key: "key-1",
      prompt_cache_retention: "24h",
    });

    const unspecifiedBoth = await collectRequest(
      provider,
      withOpenAIResponsesOptions({
        promptCacheKey: "key-2",
        promptCacheRetention: "in_memory",
      }),
    );
    expect(unspecifiedBoth.error).toBeUndefined();
    expect(lastBody(server)).toMatchObject({
      prompt_cache_key: "key-2",
      prompt_cache_retention: "in_memory",
    });

    const keyOnly = await collectRequest(
      provider,
      withOpenAIResponsesOptions(
        { promptCacheKey: "key-3" },
        { cache: { mode: "auto" } },
      ),
    );
    expect(keyOnly.error).toBeUndefined();
    const keyOnlyBody = lastBody(server);
    expect(keyOnlyBody.prompt_cache_key).toBe("key-3");
    expect(Object.hasOwn(keyOnlyBody, "prompt_cache_retention")).toBe(false);

    const retentionOnly = await collectRequest(
      provider,
      withOpenAIResponsesOptions({ promptCacheRetention: "24h" }),
    );
    expect(retentionOnly.error).toBeUndefined();
    const retentionOnlyBody = lastBody(server);
    expect(retentionOnlyBody.prompt_cache_retention).toBe("24h");
    expect(Object.hasOwn(retentionOnlyBody, "prompt_cache_key")).toBe(false);

    const autoNoHints = await collectRequest(
      provider,
      baseRequest({ cache: { mode: "auto" } }),
    );
    expect(autoNoHints.error).toBeUndefined();
    const autoNoHintsBody = lastBody(server);
    expect(Object.hasOwn(autoNoHintsBody, "prompt_cache_key")).toBe(false);
    expect(Object.hasOwn(autoNoHintsBody, "prompt_cache_retention")).toBe(
      false,
    );

    const offNoHints = await collectRequest(
      provider,
      baseRequest({ cache: { mode: "off" } }),
    );
    expect(offNoHints.error).toBeUndefined();
    const offNoHintsBody = lastBody(server);
    expect(Object.hasOwn(offNoHintsBody, "prompt_cache_key")).toBe(false);
    expect(Object.hasOwn(offNoHintsBody, "prompt_cache_retention")).toBe(false);
  });

  it("sends cache hints through ProviderFactory with cache auto", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = await createFactoryProvider(server);
    const result = await collectRequest(
      provider,
      withOpenAIResponsesOptions(
        { promptCacheKey: "factory-key" },
        { cache: { mode: "auto" } },
      ),
    );
    expect(result.error).toBeUndefined();
    expect(lastBody(server).prompt_cache_key).toBe("factory-key");
  });

  it.each([
    {
      name: "promptCacheKey",
      options: { promptCacheKey: "key-1" },
      path: "providerOptions.openai-responses.promptCacheKey",
    },
    {
      name: "promptCacheRetention",
      options: { promptCacheRetention: "24h" },
      path: "providerOptions.openai-responses.promptCacheRetention",
    },
  ])(
    "rejects $name combined with cache.mode off before network I/O",
    async ({ options, path }) => {
      const server = await startServer({ defaultResponse: { status: 500 } });
      const provider = createProvider(server);
      const result = await collectRequest(
        provider,
        withOpenAIResponsesOptions(options, { cache: { mode: "off" } }),
      );
      expect(server.requests).toHaveLength(0);
      expectRequestError(result, path, "invalid_cache");
    },
  );

  it("rejects both cache hints combined with cache.mode off", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server);
    const result = await collectRequest(
      provider,
      withOpenAIResponsesOptions(
        { promptCacheKey: "key-1", promptCacheRetention: "in_memory" },
        { cache: { mode: "off" } },
      ),
    );
    expect(server.requests).toHaveLength(0);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    const issues = (result.error as ProviderRequestError).issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "providerOptions.openai-responses.promptCacheKey",
          code: "invalid_cache",
        }),
        expect.objectContaining({
          path: "providerOptions.openai-responses.promptCacheRetention",
          code: "invalid_cache",
        }),
      ]),
    );
  });

  it("rejects explicit cache mode as unsupported without duplicate cache issues", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server);
    const result = await collectRequest(
      provider,
      baseRequest({
        cache: { mode: "explicit", breakpoints: [{ target: "system" }] },
      }),
    );
    expect(server.requests).toHaveLength(0);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    const issues = (result.error as ProviderRequestError).issues;
    expect(
      issues.filter(
        (issue) =>
          issue.path === "cache" && issue.code === "unsupported_capability",
      ),
    ).toHaveLength(1);
  });
});

describe("OpenAIResponsesProvider combined request mapping", () => {
  it("maps sampling fields with structured output, reasoning, cache hints, and vendor fields", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server, {
      capabilities: capabilitiesWithReasoning(),
    });
    const result = await collectRequest(
      provider,
      baseRequest({
        system: "sys",
        maxOutputTokens: 256,
        temperature: 0.3,
        generation: { topP: 0.9, reasoning: { effort: "high" } },
        responseFormat: "json_object",
        cache: { mode: "auto" },
        providerOptions: {
          "openai-responses": {
            reasoning: { effort: "high", summary: "auto" },
            promptCacheKey: "combined-key",
            promptCacheRetention: "in_memory",
            vendorFields: {
              custom_field: { nested: true },
              top_logprobs: 3,
            },
          },
        },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(lastBody(server)).toEqual({
      model: "gpt-test",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
      ],
      stream: true,
      store: false,
      include: [OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE],
      instructions: "sys",
      max_output_tokens: 256,
      temperature: 0.3,
      top_p: 0.9,
      text: { format: { type: "json_object" } },
      reasoning: { effort: "high", summary: "auto" },
      prompt_cache_key: "combined-key",
      prompt_cache_retention: "in_memory",
      custom_field: { nested: true },
      top_logprobs: 3,
    });
  });

  it("keeps vendorFields from overriding mapped fields preflight", async () => {
    const server = await startServer({ defaultResponse: { status: 500 } });
    const provider = createProvider(server);
    const result = await collectRequest(
      provider,
      withOpenAIResponsesOptions({
        vendorFields: { model: "other-model" } as JsonObject,
      }),
    );
    expect(server.requests).toHaveLength(0);
    expectRequestError(
      result,
      "providerOptions.openai-responses.vendorFields.model",
      "invalid_provider_options",
    );
  });
});
