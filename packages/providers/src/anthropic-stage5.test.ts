import {
  type JsonObject,
  type JsonSchema,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  MAX_REASONING_MESSAGE_BYTES,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTHROPIC_CAPABILITIES,
  ANTHROPIC_DEFAULT_API_VERSION,
  AnthropicProvider,
  buildAnthropicRequestBody,
  createAnthropicRedactedThinkingMetadata,
  createAnthropicThinkingMetadata,
  MAX_ANTHROPIC_REDACTED_THINKING_BYTES,
  MAX_ANTHROPIC_THINKING_SIGNATURE_BYTES,
  mapAnthropicMessages,
  preflightAnthropicRequest,
  selectAnthropicReasoningBlock,
  validateAnthropicStructuredOutput,
} from "./anthropic.js";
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

function messageStart(usage?: Record<string, unknown>): MockSseEvent {
  return {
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
        ...(usage !== undefined ? { usage } : {}),
      },
    },
  };
}

function blockStart(
  index: number,
  contentBlock: Record<string, unknown>,
): MockSseEvent {
  return {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index,
      content_block: contentBlock,
    },
  };
}

function blockDelta(
  index: number,
  delta: Record<string, unknown>,
): MockSseEvent {
  return {
    event: "content_block_delta",
    data: { type: "content_block_delta", index, delta },
  };
}

function blockStop(index: number): MockSseEvent {
  return {
    event: "content_block_stop",
    data: { type: "content_block_stop", index },
  };
}

function messageDelta(
  stopReason: string | null,
  usage?: Record<string, unknown>,
): MockSseEvent {
  return {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      ...(usage !== undefined ? { usage } : {}),
    },
  };
}

function messageStop(): MockSseEvent {
  return { event: "message_stop", data: { type: "message_stop" } };
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "claude-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 4096,
    ...overrides,
  };
}

function createProvider(
  server: MockProviderServer,
  options: { name?: string } = {},
): AnthropicProvider {
  return new AnthropicProvider({
    baseURL: server.url,
    apiKey: "test-api-key",
    ...(options.name !== undefined ? { name: options.name } : {}),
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

const VALID_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    answer: { type: "string", description: "The answer." },
    tags: { type: "array", items: { type: "string" } },
    choice: {
      anyOf: [
        {
          type: "object",
          properties: { label: { type: "string" } },
          required: ["label"],
          additionalProperties: false,
        },
        { type: "null" },
      ],
    },
    item: { $ref: "#/$defs/item" },
  },
  required: ["answer", "tags", "choice", "item"],
  additionalProperties: false,
  $defs: {
    item: {
      type: "object",
      properties: {
        id: { type: "integer" },
        kind: { enum: ["a", "b"] },
        flag: { const: true },
        score: { type: "number" },
      },
      required: ["id", "kind", "flag", "score"],
      additionalProperties: false,
    },
  },
};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

function preflightIssues(
  request: ProviderRequest,
  context: { adapterName?: string } = {},
): readonly { path: string; code: string }[] {
  try {
    preflightAnthropicRequest(request, context);
    return [];
  } catch (error) {
    return issuesOf(error);
  }
}

function issuesOf(error: unknown): readonly { path: string; code: string }[] {
  if (error instanceof ProviderRequestError) {
    return error.issues;
  }
  throw error;
}

describe("Anthropic Stage 5 capabilities", () => {
  it("advertises structured output and block/signature reasoning", () => {
    expect(ANTHROPIC_CAPABILITIES.structuredOutput).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.reasoning).toEqual({
      blocks: true,
      signatures: true,
      summaries: false,
    });
    expect(ANTHROPIC_DEFAULT_API_VERSION).toBe("2026-10-21");
  });
});

describe("Anthropic structured output mapping and preflight", () => {
  it("maps a json_schema to output_config.format without rewriting the caller schema", () => {
    const schema = deepFreeze(structuredClone(VALID_SCHEMA));
    const dto = {
      type: "json_schema" as const,
      name: "answer",
      schema,
      strict: true,
    };
    const request = baseRequest({ responseFormat: dto });
    preflightAnthropicRequest(request);
    const body = buildAnthropicRequestBody(request, {
      adapterName: "anthropic",
    });
    expect(body.output_config).toEqual({
      format: { type: "json_schema", schema },
    });
    expect(
      (body.output_config as { format: { schema: unknown } }).format.schema,
    ).toBe(schema);
    expect(JSON.stringify(body.output_config)).not.toContain('"name"');
    expect(schema).toEqual(VALID_SCHEMA);
  });

  it("omits output_config without format/effort and combines effort with format", () => {
    expect(
      buildAnthropicRequestBody(baseRequest()).output_config,
    ).toBeUndefined();
    expect(
      buildAnthropicRequestBody(baseRequest({ responseFormat: "text" }))
        .output_config,
    ).toBeUndefined();
    expect(
      buildAnthropicRequestBody(
        baseRequest({ generation: { reasoning: { effort: "high" } } }),
      ).output_config,
    ).toEqual({ effort: "high" });
    const schema = structuredClone(VALID_SCHEMA);
    const body = buildAnthropicRequestBody(
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "answer",
          schema,
        },
        generation: { reasoning: { effort: "low" } },
      }),
    );
    expect(body.output_config).toEqual({
      format: { type: "json_schema", schema },
      effort: "low",
    });
  });

  it("sends output_config and thinking through the provider request body", async () => {
    const schema = deepFreeze(structuredClone(VALID_SCHEMA));
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "thinking", thinking: "" }),
              blockDelta(0, { type: "thinking_delta", thinking: "plan" }),
              blockDelta(0, { type: "signature_delta", signature: "sig-1" }),
              blockStop(0),
              blockStart(1, { type: "text", text: "" }),
              blockDelta(1, { type: "text_delta", text: "done" }),
              blockStop(1),
              messageDelta("end_turn", { output_tokens: 4 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server),
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "answer",
          schema,
          strict: true,
        },
        generation: { reasoning: { effort: "high", budgetTokens: 2048 } },
        providerOptions: {
          anthropic: {
            thinking: {
              type: "enabled",
              budgetTokens: 2048,
              display: "omitted",
            },
          },
        },
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.output_config).toEqual({
      format: { type: "json_schema", schema },
      effort: "high",
    });
    expect(body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 2048,
      display: "omitted",
    });
    expect(result.events).toEqual(
      expect.arrayContaining([
        { type: "reasoning_delta", text: "plan" },
        expect.objectContaining({
          type: "reasoning_end",
          providerMetadata: [
            {
              adapter: "anthropic",
              model: "claude-test",
              connection: "anthropic",
              data: {
                kind: "thinking",
                signature: "sig-1",
                dialect: "anthropic-thinking",
              },
            },
          ],
        }),
      ]),
    );
    expect(schema).toEqual(VALID_SCHEMA);
  });

  it("rejects unsupported responseFormat modes and strict false", async () => {
    const server = await startServer({
      responses: [{ sse: { events: [messageStart(), messageStop()] } }],
    });
    const provider = createProvider(server);
    const cases: Array<{
      name: string;
      request: ProviderRequest;
      path: string;
      code: string;
    }> = [
      {
        name: "json_object",
        request: baseRequest({ responseFormat: "json_object" }),
        path: "responseFormat",
        code: "unsupported_capability",
      },
      {
        name: "strict false",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "answer",
            schema: structuredClone(VALID_SCHEMA),
            strict: false,
          },
        }),
        path: "responseFormat.strict",
        code: "unsupported_capability",
      },
      {
        name: "invalid schema name",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "bad name",
            schema: structuredClone(VALID_SCHEMA),
          },
        }),
        path: "responseFormat.name",
        code: "invalid_request",
      },
      {
        name: "schema keyword",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "answer",
            schema: {
              type: "object",
              properties: { name: { type: "string", pattern: "^a" } },
              required: ["name"],
              additionalProperties: false,
            },
          },
        }),
        path: "responseFormat.schema.properties.name.pattern",
        code: "unsupported_capability",
      },
    ];
    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      expect(result.events, scenario.name).toEqual([]);
      const issues = issuesOf(result.error);
      expect(issues, scenario.name).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: scenario.path,
            code: scenario.code,
          }),
        ]),
      );
    }
    expect(server.requests).toHaveLength(0);
  });

  it("validates the documented schema subset with path-named issues", () => {
    const valid = structuredClone(VALID_SCHEMA);
    expect(
      validateAnthropicStructuredOutput({
        type: "json_schema",
        name: "answer",
        schema: valid,
      }),
    ).toEqual([]);

    const invalidCases: Array<{
      name: string;
      schema: Record<string, unknown>;
      path: string;
      code: string;
    }> = [
      {
        name: "missing additionalProperties false",
        schema: { type: "object", properties: {} },
        path: "responseFormat.schema.additionalProperties",
        code: "invalid_request",
      },
      {
        name: "missing required property",
        schema: {
          type: "object",
          properties: { a: { type: "string" } },
          required: [],
          additionalProperties: false,
        },
        path: "responseFormat.schema.required",
        code: "invalid_request",
      },
      {
        name: "required property not declared",
        schema: {
          type: "object",
          properties: {},
          required: ["missing"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.required",
        code: "invalid_request",
      },
      {
        name: "duplicate required property",
        schema: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a", "a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.required",
        code: "invalid_request",
      },
      {
        name: "pattern keyword",
        schema: {
          type: "object",
          properties: { a: { type: "string", pattern: "^a" } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.pattern",
        code: "unsupported_capability",
      },
      {
        name: "format keyword",
        schema: {
          type: "object",
          properties: { a: { type: "string", format: "date" } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.format",
        code: "unsupported_capability",
      },
      {
        name: "minimum keyword",
        schema: {
          type: "object",
          properties: { a: { type: "number", minimum: 1 } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.minimum",
        code: "unsupported_capability",
      },
      {
        name: "oneOf keyword",
        schema: {
          type: "object",
          properties: {
            a: { oneOf: [{ type: "string" }, { type: "null" }] },
          },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.oneOf",
        code: "unsupported_capability",
      },
      {
        name: "allOf keyword",
        schema: {
          type: "object",
          properties: {
            a: { allOf: [{ type: "string" }] },
          },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.allOf",
        code: "unsupported_capability",
      },
      {
        name: "not keyword",
        schema: {
          type: "object",
          properties: { a: { not: { type: "string" } } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.not",
        code: "unsupported_capability",
      },
      {
        name: "patternProperties keyword",
        schema: {
          type: "object",
          properties: {},
          additionalProperties: false,
          patternProperties: { "^x": { type: "string" } },
        },
        path: "responseFormat.schema.patternProperties",
        code: "unsupported_capability",
      },
      {
        name: "tuple items",
        schema: {
          type: "object",
          properties: {
            a: {
              type: "array",
              items: [{ type: "string" }, { type: "number" }],
            },
          },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.items",
        code: "unsupported_capability",
      },
      {
        name: "array missing items",
        schema: {
          type: "object",
          properties: { a: { type: "array" } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.items",
        code: "invalid_request",
      },
      {
        name: "type array",
        schema: {
          type: "object",
          properties: { a: { type: ["string", "null"] } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.type",
        code: "invalid_request",
      },
      {
        name: "ref missing target",
        schema: {
          type: "object",
          properties: { a: { $ref: "#/$defs/missing" } },
          required: ["a"],
          additionalProperties: false,
          $defs: {},
        },
        path: "responseFormat.schema.properties.a.$ref",
        code: "invalid_request",
      },
      {
        name: "nested defs",
        schema: {
          type: "object",
          properties: {
            a: {
              type: "object",
              properties: {},
              required: [],
              additionalProperties: false,
              $defs: {},
            },
          },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.$defs",
        code: "unsupported_capability",
      },
      {
        name: "empty enum",
        schema: {
          type: "object",
          properties: { a: { enum: [] } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.enum",
        code: "invalid_request",
      },
      {
        name: "empty anyOf",
        schema: {
          type: "object",
          properties: { a: { anyOf: [] } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.anyOf",
        code: "invalid_request",
      },
      {
        name: "properties on non-object",
        schema: {
          type: "object",
          properties: {
            a: { type: "string", properties: {} },
          },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.properties",
        code: "invalid_request",
      },
      {
        name: "empty schema node",
        schema: {
          type: "object",
          properties: { a: {} },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a",
        code: "invalid_request",
      },
      {
        name: "unknown keyword",
        schema: {
          type: "object",
          properties: { a: { type: "string", default: "x" } },
          required: ["a"],
          additionalProperties: false,
        },
        path: "responseFormat.schema.properties.a.default",
        code: "unsupported_capability",
      },
    ];

    for (const scenario of invalidCases) {
      const before = JSON.stringify(scenario.schema);
      const issues = validateAnthropicStructuredOutput({
        type: "json_schema",
        name: "answer",
        schema: scenario.schema as unknown as JsonSchema,
      });
      expect(issues, scenario.name).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: scenario.path,
            code: scenario.code,
          }),
        ]),
      );
      expect(JSON.stringify(scenario.schema), scenario.name).toBe(before);
    }
  });

  it("rewards valid schema shapes including refs, anyOf, enum, and const", () => {
    const schema = deepFreeze(structuredClone(VALID_SCHEMA));
    const issues = validateAnthropicStructuredOutput({
      type: "json_schema",
      name: "answer",
      schema,
    });
    expect(issues).toEqual([]);
  });
});

describe("Anthropic thinking request configuration", () => {
  it("maps core budgetTokens to enabled thinking and effort to output_config", () => {
    const body = buildAnthropicRequestBody(
      baseRequest({
        generation: { reasoning: { budgetTokens: 2048, effort: "medium" } },
      }),
    );
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(body.output_config).toEqual({ effort: "medium" });
  });

  it.each<{
    name: string;
    thinking: JsonObject;
    expected: Record<string, unknown>;
  }>([
    {
      name: "adaptive",
      thinking: { type: "adaptive" },
      expected: { type: "adaptive" },
    },
    {
      name: "adaptive with display",
      thinking: { type: "adaptive", display: "summarized" },
      expected: { type: "adaptive", display: "summarized" },
    },
    {
      name: "disabled",
      thinking: { type: "disabled" },
      expected: { type: "disabled" },
    },
    {
      name: "between_tools",
      thinking: { type: "between_tools" },
      expected: { type: "between_tools" },
    },
    {
      name: "enabled with provider budget",
      thinking: { type: "enabled", budgetTokens: 2048 },
      expected: { type: "enabled", budget_tokens: 2048 },
    },
    {
      name: "enabled with display",
      thinking: {
        type: "enabled",
        budgetTokens: 2048,
        display: "omitted",
      },
      expected: {
        type: "enabled",
        budget_tokens: 2048,
        display: "omitted",
      },
    },
  ])(
    "maps providerOptions.anthropic.thinking $name",
    ({ thinking, expected }) => {
      const request = baseRequest({
        providerOptions: { anthropic: { thinking } },
      });
      expect(preflightIssues(request)).toEqual([]);
      expect(buildAnthropicRequestBody(request).thinking).toEqual(expected);
    },
  );

  it("resolves enabled thinking budgets from core and provider options when equal", () => {
    const providerOnly = baseRequest({
      generation: { reasoning: { budgetTokens: 2048 } },
      providerOptions: {
        anthropic: {
          thinking: { type: "enabled", display: "omitted" },
        },
      },
    });
    expect(preflightIssues(providerOnly)).toEqual([]);
    expect(buildAnthropicRequestBody(providerOnly).thinking).toEqual({
      type: "enabled",
      budget_tokens: 2048,
      display: "omitted",
    });

    const equal = baseRequest({
      generation: { reasoning: { budgetTokens: 2048 } },
      providerOptions: {
        anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } },
      },
    });
    expect(preflightIssues(equal)).toEqual([]);
    expect(buildAnthropicRequestBody(equal).thinking).toEqual({
      type: "enabled",
      budget_tokens: 2048,
    });
  });

  it("allows core effort alongside adaptive thinking", () => {
    const request = baseRequest({
      generation: { reasoning: { effort: "high" } },
      providerOptions: { anthropic: { thinking: { type: "adaptive" } } },
    });
    expect(preflightIssues(request)).toEqual([]);
    const body = buildAnthropicRequestBody(request);
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "high" });
  });

  it.each([
    {
      name: "core budget below minimum",
      request: baseRequest({
        generation: { reasoning: { budgetTokens: 1023 } },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "core budget equals maxOutputTokens",
      request: baseRequest({
        maxOutputTokens: 2048,
        generation: { reasoning: { budgetTokens: 2048 } },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "core budget above maxOutputTokens",
      request: baseRequest({
        maxOutputTokens: 2048,
        generation: { reasoning: { budgetTokens: 4096 } },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "enabled without any budget",
      request: baseRequest({
        providerOptions: { anthropic: { thinking: { type: "enabled" } } },
      }),
      path: "providerOptions.anthropic.thinking.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "conflicting provider and core budgets",
      request: baseRequest({
        generation: { reasoning: { budgetTokens: 2048 } },
        providerOptions: {
          anthropic: {
            thinking: { type: "enabled", budgetTokens: 3072 },
          },
        },
      }),
      path: "providerOptions.anthropic.thinking.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "provider budget equals maxOutputTokens",
      request: baseRequest({
        maxOutputTokens: 2048,
        providerOptions: {
          anthropic: {
            thinking: { type: "enabled", budgetTokens: 2048 },
          },
        },
      }),
      path: "providerOptions.anthropic.thinking.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "disabled conflicts with core budget",
      request: baseRequest({
        generation: { reasoning: { budgetTokens: 2048 } },
        providerOptions: { anthropic: { thinking: { type: "disabled" } } },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "adaptive conflicts with core budget",
      request: baseRequest({
        generation: { reasoning: { budgetTokens: 2048 } },
        providerOptions: { anthropic: { thinking: { type: "adaptive" } } },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "between_tools conflicts with core budget",
      request: baseRequest({
        generation: { reasoning: { budgetTokens: 2048 } },
        providerOptions: {
          anthropic: { thinking: { type: "between_tools" } },
        },
      }),
      path: "generation.reasoning.budgetTokens",
      code: "invalid_request",
    },
    {
      name: "disabled conflicts with core effort",
      request: baseRequest({
        generation: { reasoning: { effort: "high" } },
        providerOptions: { anthropic: { thinking: { type: "disabled" } } },
      }),
      path: "generation.reasoning.effort",
      code: "invalid_request",
    },
    {
      name: "budget with adaptive type",
      request: baseRequest({
        providerOptions: {
          anthropic: {
            thinking: { type: "adaptive", budgetTokens: 2048 },
          },
        },
      }),
      path: "providerOptions.anthropic.thinking.budgetTokens",
      code: "invalid_provider_options",
    },
    {
      name: "provider budget below minimum",
      request: baseRequest({
        providerOptions: {
          anthropic: {
            thinking: { type: "enabled", budgetTokens: 512 },
          },
        },
      }),
      path: "providerOptions.anthropic.thinking.budgetTokens",
      code: "invalid_provider_options",
    },
    {
      name: "provider budget non-integer",
      request: baseRequest({
        providerOptions: {
          anthropic: {
            thinking: { type: "enabled", budgetTokens: 2048.5 },
          },
        },
      }),
      path: "providerOptions.anthropic.thinking.budgetTokens",
      code: "invalid_provider_options",
    },
    {
      name: "unknown thinking key",
      request: baseRequest({
        providerOptions: {
          anthropic: { thinking: { type: "adaptive", mode: "x" } },
        },
      }),
      path: "providerOptions.anthropic.thinking.mode",
      code: "invalid_provider_options",
    },
    {
      name: "unknown provider option",
      request: baseRequest({
        providerOptions: { anthropic: { cache: { mode: "auto" } } },
      }),
      path: "providerOptions.anthropic.cache",
      code: "invalid_provider_options",
    },
    {
      name: "missing thinking type",
      request: baseRequest({
        providerOptions: { anthropic: { thinking: { display: "omitted" } } },
      }),
      path: "providerOptions.anthropic.thinking.type",
      code: "invalid_provider_options",
    },
    {
      name: "invalid thinking type",
      request: baseRequest({
        providerOptions: { anthropic: { thinking: { type: "auto" } } },
      }),
      path: "providerOptions.anthropic.thinking.type",
      code: "invalid_provider_options",
    },
    {
      name: "invalid display",
      request: baseRequest({
        providerOptions: {
          anthropic: { thinking: { type: "adaptive", display: "full" } },
        },
      }),
      path: "providerOptions.anthropic.thinking.display",
      code: "invalid_provider_options",
    },
    {
      name: "display with disabled",
      request: baseRequest({
        providerOptions: {
          anthropic: { thinking: { type: "disabled", display: "omitted" } },
        },
      }),
      path: "providerOptions.anthropic.thinking.display",
      code: "invalid_provider_options",
    },
    {
      name: "thinking not an object",
      request: baseRequest({
        providerOptions: { anthropic: { thinking: "adaptive" } },
      }),
      path: "providerOptions.anthropic.thinking",
      code: "invalid_provider_options",
    },
  ])("fails preflight for $name", ({ request, path, code }) => {
    const issues = preflightIssues(request);
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ path, code })]),
    );
    expect(buildAnthropicRequestBody(request).thinking).toBeUndefined();
  });
});

describe("Anthropic thinking streaming", () => {
  it("streams thinking and signature deltas with bound metadata", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "thinking", thinking: "" }),
              blockDelta(0, {
                type: "thinking_delta",
                thinking: "Let me ",
              }),
              blockDelta(0, { type: "thinking_delta", thinking: "think" }),
              blockDelta(0, {
                type: "signature_delta",
                signature: "sig-part1",
              }),
              blockDelta(0, {
                type: "signature_delta",
                signature: "sig-part2",
              }),
              blockStop(0),
              blockStart(1, { type: "text", text: "" }),
              blockDelta(1, { type: "text_delta", text: "Answer" }),
              blockStop(1),
              messageDelta("end_turn", { output_tokens: 5 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server), baseRequest());
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "reasoning_delta", text: "Let me " },
      { type: "reasoning_delta", text: "think" },
      {
        type: "reasoning_end",
        providerMetadata: [
          {
            adapter: "anthropic",
            model: "claude-test",
            connection: "anthropic",
            data: {
              kind: "thinking",
              signature: "sig-part1sig-part2",
              dialect: "anthropic-thinking",
            },
          },
        ],
      },
      { type: "text_delta", text: "Answer" },
      {
        type: "usage",
        usage: expect.objectContaining({
          inputTokens: 1,
          outputTokens: 5,
        }),
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("emits initial thinking at block start and tolerates a missing signature", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "thinking", thinking: "Initial" }),
              blockStop(0),
              messageDelta("end_turn", { output_tokens: 1 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server), baseRequest());
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(
      expect.arrayContaining([
        { type: "reasoning_delta", text: "Initial" },
        {
          type: "reasoning_end",
          providerMetadata: [
            {
              adapter: "anthropic",
              model: "claude-test",
              connection: "anthropic",
              data: {
                kind: "thinking",
                dialect: "anthropic-thinking",
              },
            },
          ],
        },
      ]),
    );
  });

  it("streams redacted_thinking as metadata-only reasoning", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "text", text: "" }),
              blockDelta(0, { type: "text_delta", text: "Before" }),
              blockStop(0),
              blockStart(1, {
                type: "redacted_thinking",
                data: "encrypted-blob",
              }),
              blockStop(1),
              blockStart(2, { type: "text", text: "" }),
              blockDelta(2, { type: "text_delta", text: "After" }),
              blockStop(2),
              messageDelta("end_turn", { output_tokens: 2 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server), baseRequest());
    expect(result.error).toBeUndefined();
    expect(
      result.events.filter((event) => event.type === "reasoning_delta"),
    ).toEqual([]);
    expect(result.events).toEqual([
      { type: "text_delta", text: "Before" },
      {
        type: "reasoning_end",
        providerMetadata: [
          {
            adapter: "anthropic",
            model: "claude-test",
            connection: "anthropic",
            data: {
              kind: "redacted_thinking",
              data: "encrypted-blob",
              dialect: "anthropic-thinking",
            },
          },
        ],
      },
      { type: "text_delta", text: "After" },
      {
        type: "usage",
        usage: expect.objectContaining({ inputTokens: 1, outputTokens: 2 }),
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("binds metadata to the custom adapter name and request model", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "thinking", thinking: "" }),
              blockDelta(0, { type: "signature_delta", signature: "sig-x" }),
              blockStop(0),
              messageDelta("end_turn", { output_tokens: 1 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server, { name: "custom-anthropic" }),
      baseRequest({ model: "claude-custom-model" }),
    );
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual(
      expect.arrayContaining([
        {
          type: "reasoning_end",
          providerMetadata: [
            {
              adapter: "custom-anthropic",
              model: "claude-custom-model",
              connection: "custom-anthropic",
              data: {
                kind: "thinking",
                signature: "sig-x",
                dialect: "anthropic-thinking",
              },
            },
          ],
        },
      ]),
    );
  });

  it("fails closed when bound metadata would exceed the core entry limit", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "thinking", thinking: "" }),
              blockDelta(0, { type: "signature_delta", signature: "sig" }),
              blockStop(0),
              messageDelta("end_turn", { output_tokens: 1 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server),
      baseRequest({ model: "m".repeat(MAX_PROVIDER_METADATA_ENTRY_BYTES) }),
    );
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect(result.events.some((event) => event.type === "reasoning_end")).toBe(
      false,
    );
  });

  it.each([
    {
      name: "malformed thinking block",
      events: [blockStart(0, { type: "thinking", thinking: 42 })],
    },
    {
      name: "malformed thinking block signature",
      events: [blockStart(0, { type: "thinking", signature: 42 })],
    },
    {
      name: "malformed thinking delta",
      events: [
        blockStart(0, { type: "thinking", thinking: "" }),
        blockDelta(0, { type: "thinking_delta", thinking: 42 }),
      ],
    },
    {
      name: "malformed signature delta",
      events: [
        blockStart(0, { type: "thinking", thinking: "" }),
        blockDelta(0, { type: "signature_delta", signature: 42 }),
      ],
    },
    {
      name: "text delta in thinking block",
      events: [
        blockStart(0, { type: "thinking", thinking: "" }),
        blockDelta(0, { type: "text_delta", text: "x" }),
      ],
    },
    {
      name: "thinking delta in text block",
      events: [
        blockStart(0, { type: "text", text: "" }),
        blockDelta(0, { type: "thinking_delta", thinking: "x" }),
      ],
    },
    {
      name: "oversized signature",
      events: [
        blockStart(0, { type: "thinking", thinking: "" }),
        blockDelta(0, {
          type: "signature_delta",
          signature: "s".repeat(MAX_ANTHROPIC_THINKING_SIGNATURE_BYTES + 1),
        }),
      ],
    },
    {
      name: "accumulated oversized signature",
      events: [
        blockStart(0, { type: "thinking", thinking: "" }),
        blockDelta(0, {
          type: "signature_delta",
          signature: "s".repeat(MAX_ANTHROPIC_THINKING_SIGNATURE_BYTES),
        }),
        blockDelta(0, { type: "signature_delta", signature: "s" }),
      ],
    },
    {
      name: "oversized thinking content",
      events: [
        blockStart(0, { type: "thinking", thinking: "" }),
        blockDelta(0, {
          type: "thinking_delta",
          thinking: "t".repeat(MAX_REASONING_MESSAGE_BYTES + 1),
        }),
      ],
    },
    {
      name: "redacted missing data",
      events: [blockStart(0, { type: "redacted_thinking" })],
    },
    {
      name: "redacted empty data",
      events: [blockStart(0, { type: "redacted_thinking", data: "   " })],
    },
    {
      name: "redacted non-string data",
      events: [blockStart(0, { type: "redacted_thinking", data: 42 })],
    },
    {
      name: "redacted oversized data",
      events: [
        blockStart(0, {
          type: "redacted_thinking",
          data: "d".repeat(MAX_ANTHROPIC_REDACTED_THINKING_BYTES + 1),
        }),
      ],
    },
    {
      name: "redacted delta",
      events: [
        blockStart(0, { type: "redacted_thinking", data: "encrypted" }),
        blockDelta(0, { type: "thinking_delta", thinking: "x" }),
      ],
    },
  ])("fails closed as a protocol error on $name", async ({ events }) => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              ...events,
            ],
          },
        },
      ],
    });
    const result = await collect(createProvider(server), baseRequest());
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect(
      result.events.some(
        (event) =>
          event.type === "reasoning_end" || event.type === "text_delta",
      ),
    ).toBe(false);
  });
});

describe("Anthropic reasoning history replay", () => {
  const target = {
    adapter: "anthropic",
    model: "claude-test",
    connection: "anthropic",
  };
  const thinkingMetadata = createAnthropicThinkingMetadata(target, "sig-1");
  const redactedMetadata = createAnthropicRedactedThinkingMetadata(
    target,
    "encrypted-1",
  );

  it("replays matching thinking and redacted blocks in original part order", () => {
    const request = baseRequest({
      messages: [
        { role: "user", parts: [{ type: "text", text: "question" }] },
        {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "step one",
              providerMetadata: thinkingMetadata,
            },
            { type: "text", text: "partial" },
            {
              type: "reasoning",
              providerMetadata: redactedMetadata,
            },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: '{"path":"a.ts"}',
            },
          ],
        },
        {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "ok",
              isError: false,
            },
          ],
        },
      ],
    });
    expect(preflightIssues(request)).toEqual([]);
    const body = buildAnthropicRequestBody(request, {
      adapterName: "anthropic",
    });
    expect(body.messages).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "step one", signature: "sig-1" },
          { type: "text", text: "partial" },
          { type: "redacted_thinking", data: "encrypted-1" },
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: { path: "a.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "ok",
            is_error: false,
          },
        ],
      },
    ]);
  });

  it("falls back to message metadata only for unbound reasoning parts", () => {
    const message = {
      role: "assistant" as const,
      providerMetadata: thinkingMetadata,
      parts: [
        { type: "reasoning" as const, text: "from message metadata" },
        {
          type: "reasoning" as const,
          text: "foreign part metadata wins",
          providerMetadata: createAnthropicThinkingMetadata(
            {
              adapter: "other-adapter",
              model: "claude-test",
              connection: "anthropic",
            },
            "foreign-sig",
          ),
        },
        { type: "text" as const, text: "answer" },
      ],
    };
    const mapped = mapAnthropicMessages({
      messages: [message],
      adapterName: "anthropic",
      model: "claude-test",
    });
    expect(mapped).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "from message metadata",
            signature: "sig-1",
          },
          { type: "text", text: "answer" },
        ],
      },
    ]);
  });

  it("drops foreign, foreign-model, unbound, and malformed reasoning", () => {
    const cases: Array<{ name: string; metadata: unknown }> = [
      {
        name: "foreign adapter",
        metadata: createAnthropicThinkingMetadata(
          {
            adapter: "other-adapter",
            model: "claude-test",
            connection: "anthropic",
          },
          "sig",
        ),
      },
      {
        name: "foreign model",
        metadata: createAnthropicThinkingMetadata(
          {
            adapter: "anthropic",
            model: "claude-other",
            connection: "anthropic",
          },
          "sig",
        ),
      },
      {
        name: "wrong dialect",
        metadata: [
          {
            adapter: "anthropic",
            model: "claude-test",
            connection: "anthropic",
            data: { kind: "thinking", signature: "sig", dialect: "other" },
          },
        ],
      },
      {
        name: "missing signature",
        metadata: [
          {
            adapter: "anthropic",
            model: "claude-test",
            connection: "anthropic",
            data: { kind: "thinking", dialect: "anthropic-thinking" },
          },
        ],
      },
      {
        name: "oversized signature",
        metadata: [
          {
            adapter: "anthropic",
            model: "claude-test",
            connection: "anthropic",
            data: {
              kind: "thinking",
              signature: "s".repeat(MAX_ANTHROPIC_THINKING_SIGNATURE_BYTES + 1),
              dialect: "anthropic-thinking",
            },
          },
        ],
      },
      {
        name: "unknown kind",
        metadata: [
          {
            adapter: "anthropic",
            model: "claude-test",
            connection: "anthropic",
            data: {
              kind: "other",
              signature: "sig",
              dialect: "anthropic-thinking",
            },
          },
        ],
      },
    ];
    for (const scenario of cases) {
      const messages = [
        {
          role: "assistant" as const,
          parts: [
            {
              type: "reasoning" as const,
              text: "hidden",
              providerMetadata: scenario.metadata as never,
            },
            { type: "text" as const, text: "visible" },
          ],
        },
      ];
      const mapped = mapAnthropicMessages({
        messages,
        adapterName: "anthropic",
        model: "claude-test",
      });
      expect(mapped, scenario.name).toEqual([
        { role: "assistant", content: "visible" },
      ]);
    }
  });

  it("drops thinking without text and redacted with invalid data", () => {
    const noText = mapAnthropicMessages({
      messages: [
        {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              providerMetadata: thinkingMetadata,
            },
            { type: "text", text: "only text" },
          ],
        },
      ],
      adapterName: "anthropic",
      model: "claude-test",
    });
    expect(noText).toEqual([{ role: "assistant", content: "only text" }]);

    for (const data of [
      "",
      "   ",
      "d".repeat(MAX_ANTHROPIC_REDACTED_THINKING_BYTES + 1),
    ]) {
      const redacted = mapAnthropicMessages({
        messages: [
          {
            role: "assistant",
            parts: [
              {
                type: "reasoning",
                providerMetadata: [
                  {
                    adapter: "anthropic",
                    model: "claude-test",
                    connection: "anthropic",
                    data: {
                      kind: "redacted_thinking",
                      data,
                      dialect: "anthropic-thinking",
                    },
                  },
                ],
              },
              { type: "text", text: "only text" },
            ],
          },
        ],
        adapterName: "anthropic",
        model: "claude-test",
      });
      expect(redacted).toEqual([{ role: "assistant", content: "only text" }]);
    }
  });

  it("does not replay reasoning without an explicit adapter/model target", () => {
    const messages = [
      {
        role: "assistant" as const,
        parts: [
          {
            type: "reasoning" as const,
            text: "hidden",
            providerMetadata: thinkingMetadata,
          },
          { type: "text" as const, text: "visible" },
        ],
      },
    ];
    expect(mapAnthropicMessages({ messages })).toEqual([
      { role: "assistant", content: "visible" },
    ]);
    expect(
      mapAnthropicMessages({
        messages,
        adapterName: "anthropic",
      }),
    ).toEqual([{ role: "assistant", content: "visible" }]);
    expect(
      selectAnthropicReasoningBlock(thinkingMetadata, target, "hidden"),
    ).toEqual({
      type: "thinking",
      thinking: "hidden",
      signature: "sig-1",
    });
  });

  it("keeps compact string content when only text remains alongside tool calls", () => {
    const mapped = mapAnthropicMessages({
      messages: [
        {
          role: "assistant",
          parts: [
            { type: "text", text: "Calling " },
            { type: "text", text: "tool" },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: "{}",
            },
          ],
        },
      ],
      adapterName: "anthropic",
      model: "claude-test",
    });
    expect(mapped).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Calling " },
          { type: "text", text: "tool" },
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: {},
          },
        ],
      },
    ]);
  });

  it("replays reasoning through the provider end-to-end", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 1, output_tokens: 0 }),
              blockStart(0, { type: "text", text: "next" }),
              blockStop(0),
              messageDelta("end_turn", { output_tokens: 1 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const result = await collect(
      createProvider(server),
      baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "hello" }] },
          {
            role: "assistant",
            parts: [
              {
                type: "reasoning",
                text: "thought",
                providerMetadata: thinkingMetadata,
              },
              { type: "text", text: "answer" },
            ],
          },
          { role: "user", parts: [{ type: "text", text: "again" }] },
        ],
      }),
    );
    expect(result.error).toBeUndefined();
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.messages).toEqual([
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "thought", signature: "sig-1" },
          { type: "text", text: "answer" },
        ],
      },
      { role: "user", content: "again" },
    ]);
  });
});
