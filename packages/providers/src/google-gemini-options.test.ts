import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGoogleGeminiRequestBody,
  GOOGLE_GEMINI_SAFETY_CATEGORIES,
  GOOGLE_GEMINI_SAFETY_THRESHOLDS,
  GoogleGeminiProvider,
  MAX_GOOGLE_GEMINI_SCHEMA_DEPTH,
  MAX_GOOGLE_GEMINI_SCHEMA_NODES,
  MAX_GOOGLE_GEMINI_STOP_SEQUENCES,
  MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES,
  MAX_GOOGLE_GEMINI_VENDOR_FIELD_DEPTH,
  preflightGoogleGeminiRequest,
  resolveGoogleGeminiProviderOptions,
  validateGoogleGeminiJsonSchema,
  validateGoogleGeminiProviderOptions,
  validateGoogleGeminiSchema,
} from "./google-gemini.js";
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
  options: { apiKey?: string; fetchImpl?: typeof fetch } = {},
): GoogleGeminiProvider {
  return new GoogleGeminiProvider({
    baseURL: server.url,
    apiKey: options.apiKey ?? "test-api-key",
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
}

async function collect(
  provider: Pick<GoogleGeminiProvider, "stream">,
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

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

function nestedSchema(levels: number): Record<string, unknown> {
  let node: Record<string, unknown> = { type: "object" };
  for (let index = 1; index < levels; index += 1) {
    node = {
      type: "object",
      properties: { child: node },
      required: ["child"],
    };
  }
  return node;
}

function nestedVendorFields(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: "ok" };
  for (let index = 1; index < levels; index += 1) {
    value = { child: value };
  }
  return value;
}

const validComplexSchema: Record<string, unknown> = {
  type: "object",
  title: "Answer",
  description: "A complex but supported schema.",
  properties: {
    mode: {
      type: "string",
      format: "enum",
      enum: ["fast", "slow"],
      description: "Execution mode.",
    },
    createdAt: {
      type: "string",
      format: "date-time",
      minLength: 1,
      maxLength: 32,
      pattern: "^\\d{4}-\\d{2}-\\d{2}",
      nullable: true,
      default: "2026-01-01",
      example: "2026-12-31",
    },
    score: {
      type: "number",
      format: "float",
      minimum: 0,
      maximum: 1,
    },
    count: {
      type: "integer",
      format: "int32",
      minimum: 0,
      maximum: 10,
      default: 1,
    },
    active: {
      type: "boolean",
      nullable: true,
      default: true,
      example: false,
    },
    tags: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: 0,
      maxItems: 5,
    },
    meta: {
      type: "object",
      properties: { note: { type: "string" } },
      required: ["note"],
      additionalProperties: false,
      propertyOrdering: ["note"],
      minProperties: 0,
      maxProperties: 1,
    },
    union: {
      anyOf: [{ type: "string" }, { type: "integer" }],
    },
    map: {
      type: "object",
      additionalProperties: { type: "number" },
    },
  },
  required: ["mode", "createdAt", "tags"],
  additionalProperties: false,
  propertyOrdering: ["mode", "createdAt"],
  default: { mode: "fast", createdAt: "2026-01-01", tags: [] },
  example: { mode: "fast", createdAt: "2026-01-01", tags: [] },
};

describe("google-gemini generation configuration mapping", () => {
  it("maps sampling and output options into generationConfig deterministically", () => {
    const request = baseRequest({
      temperature: 0.7,
      maxOutputTokens: 256,
      generation: {
        topP: 0.9,
        topK: 40,
        stop: ["END", "STOP"],
        seed: 42,
      },
    });
    expect(preflightIssues(request)).toEqual([]);
    expect(buildGoogleGeminiRequestBody(request)).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: {
        maxOutputTokens: 256,
        temperature: 0.7,
        topP: 0.9,
        topK: 40,
        stopSequences: ["END", "STOP"],
        seed: 42,
      },
    });
  });

  it("omits generationConfig when no generation fields are set", () => {
    const body = buildGoogleGeminiRequestBody(
      baseRequest({ maxOutputTokens: undefined, generation: {} }),
    );
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
    expect(Object.hasOwn(body, "generationConfig")).toBe(false);
  });

  it("accepts the documented stop sequence limit and rejects invalid sequences", () => {
    const atLimit = Array.from(
      { length: MAX_GOOGLE_GEMINI_STOP_SEQUENCES },
      (_, index) => `STOP_${index}`,
    );
    expect(
      preflightIssues(baseRequest({ generation: { stop: atLimit } })),
    ).toEqual([]);

    expectPreflightIssue(
      baseRequest({
        generation: {
          stop: [...atLimit, "ONE_TOO_MANY"],
        },
      }),
      { path: "generation.stop", code: "invalid_request" },
    );
    expectPreflightIssue(baseRequest({ generation: { stop: ["valid", ""] } }), {
      path: "generation.stop.1",
      code: "invalid_request",
    });
  });

  it("rejects unsupported n values, reasoning controls, and invalid sampling options", () => {
    expectPreflightIssue(baseRequest({ n: 1 }), {
      path: "n",
      code: "unsupported_capability",
    });
    expectPreflightIssue(baseRequest({ n: 2 }), { path: "n" });
    expectPreflightIssue(
      baseRequest({ generation: { reasoning: { budgetTokens: 10 } } }),
      { path: "generation.reasoning", code: "unsupported_capability" },
    );
    expectPreflightIssue(
      baseRequest({ generation: { reasoning: { effort: "high" } } }),
      { path: "generation.reasoning", code: "unsupported_capability" },
    );
    expectPreflightIssue(baseRequest({ generation: { topP: 1.5 } }), {
      path: "generation.topP",
      code: "invalid_request",
    });
    expectPreflightIssue(baseRequest({ generation: { topK: 0 } }), {
      path: "generation.topK",
      code: "invalid_request",
    });
    expectPreflightIssue(baseRequest({ generation: { seed: 1.5 } }), {
      path: "generation.seed",
      code: "invalid_request",
    });
    expectPreflightIssue(baseRequest({ temperature: 2.5 }), {
      path: "temperature",
      code: "invalid_request",
    });
  });
});

describe("google-gemini structured output and schema validation", () => {
  it("omits structured output fields for undefined and text formats", () => {
    expect(
      buildGoogleGeminiRequestBody(baseRequest({ responseFormat: "text" })),
    ).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: { maxOutputTokens: 128 },
    });
    expect(preflightIssues(baseRequest({ responseFormat: "text" }))).toEqual(
      [],
    );
  });

  it("maps json_object to JSON MIME without a schema", () => {
    const request = baseRequest({
      responseFormat: "json_object",
      temperature: 0.2,
    });
    expect(preflightIssues(request)).toEqual([]);
    const body = buildGoogleGeminiRequestBody(request);
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 128,
      temperature: 0.2,
      responseMimeType: "application/json",
    });
    expect(
      Object.hasOwn(body.generationConfig ?? {}, "responseJsonSchema"),
    ).toBe(false);
  });

  it("passes json_schema through verbatim and never mutates the caller schema", () => {
    const schema = deepFreeze({
      type: "object",
      properties: {
        answer: { type: "string", description: "Final answer" },
      },
      required: ["answer"],
      additionalProperties: false,
    });
    const snapshot = structuredClone(schema);
    const request = baseRequest({
      responseFormat: {
        type: "json_schema",
        name: "Answer",
        schema: schema as never,
        strict: true,
      },
      generation: { topP: 0.5 },
    });
    expect(preflightIssues(request)).toEqual([]);
    const body = buildGoogleGeminiRequestBody(request);
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 128,
      topP: 0.5,
      responseMimeType: "application/json",
      responseJsonSchema: schema,
    });
    expect(body.generationConfig?.responseJsonSchema).toBe(schema);
    expect(schema).toEqual(snapshot);
  });

  it("rejects strict: false because Gemini always enforces the supplied schema", () => {
    const issues = preflightIssues(
      baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "Answer",
          schema: { type: "object" },
          strict: false,
        },
      }),
    );
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "responseFormat.strict",
          code: "unsupported_capability",
        }),
      ]),
    );
  });

  it("accepts the documented Gemini schema keyword subset", () => {
    expect(validateGoogleGeminiJsonSchema(validComplexSchema)).toEqual([]);
    expect(
      preflightIssues(
        baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "Complex",
            schema: validComplexSchema as never,
          },
        }),
      ),
    ).toEqual([]);
  });

  it("is reusable for tool parameter schemas with caller-selected paths", () => {
    const toolSchema = {
      type: "object",
      properties: { query: { type: "string", minLength: 1 } },
      required: ["query"],
    };
    expect(
      validateGoogleGeminiJsonSchema(toolSchema, "tools.0.parameters"),
    ).toEqual([]);
    expect(
      validateGoogleGeminiSchema(toolSchema, "tools.0.parameters"),
    ).toEqual([]);

    const invalid = {
      type: "object",
      properties: { query: { type: "string", oneOf: [{ type: "string" }] } },
    };
    expect(
      validateGoogleGeminiJsonSchema(invalid, "tools.0.parameters"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "tools.0.parameters.properties.query.oneOf",
          code: "unsupported_capability",
        }),
      ]),
    );
  });

  it.each([
    {
      name: "root is not an object",
      schema: { type: "array", items: { type: "string" } },
      path: "responseFormat.schema.type",
      code: "invalid_request",
    },
    {
      name: "root omits type",
      schema: { properties: {} },
      path: "responseFormat.schema.type",
      code: "invalid_request",
    },
    {
      name: "nested node omits type",
      schema: {
        type: "object",
        properties: { value: { description: "no type" } },
      },
      path: "responseFormat.schema.properties.value",
      code: "invalid_request",
    },
    {
      name: "unsupported oneOf keyword",
      schema: {
        type: "object",
        properties: {
          value: { type: "string", oneOf: [{ type: "string" }] },
        },
      },
      path: "responseFormat.schema.properties.value.oneOf",
      code: "unsupported_capability",
    },
    {
      name: "unsupported $ref keyword",
      schema: {
        type: "object",
        properties: { value: { $ref: "#/definitions/Value" } },
      },
      path: "responseFormat.schema.properties.value.$ref",
      code: "unsupported_capability",
    },
    {
      name: "unsupported allOf keyword",
      schema: {
        type: "object",
        properties: {
          value: { type: "string", allOf: [{ type: "string" }] },
        },
      },
      path: "responseFormat.schema.properties.value.allOf",
      code: "unsupported_capability",
    },
    {
      name: "properties on non-object",
      schema: {
        type: "object",
        properties: {
          value: {
            type: "string",
            properties: { inner: { type: "string" } },
          },
        },
      },
      path: "responseFormat.schema.properties.value.properties",
      code: "invalid_request",
    },
    {
      name: "unknown required property",
      schema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["missing"],
      },
      path: "responseFormat.schema.required",
      code: "invalid_request",
    },
    {
      name: "duplicate required property",
      schema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value", "value"],
      },
      path: "responseFormat.schema.required",
      code: "invalid_request",
    },
    {
      name: "non-string required entry",
      schema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: [1],
      },
      path: "responseFormat.schema.required[0]",
      code: "invalid_request",
    },
    {
      name: "array without items",
      schema: {
        type: "object",
        properties: { values: { type: "array" } },
      },
      path: "responseFormat.schema.properties.values.items",
      code: "invalid_request",
    },
    {
      name: "tuple-style items array",
      schema: {
        type: "object",
        properties: {
          values: { type: "array", items: [{ type: "string" }] },
        },
      },
      path: "responseFormat.schema.properties.values.items",
      code: "unsupported_capability",
    },
    {
      name: "items on non-array",
      schema: {
        type: "object",
        properties: {
          value: { type: "string", items: { type: "string" } },
        },
      },
      path: "responseFormat.schema.properties.value.items",
      code: "invalid_request",
    },
    {
      name: "negative minItems",
      schema: {
        type: "object",
        properties: {
          values: {
            type: "array",
            items: { type: "string" },
            minItems: -1,
          },
        },
      },
      path: "responseFormat.schema.properties.values.minItems",
      code: "invalid_request",
    },
    {
      name: "maxItems below minItems",
      schema: {
        type: "object",
        properties: {
          values: {
            type: "array",
            items: { type: "string" },
            minItems: 3,
            maxItems: 2,
          },
        },
      },
      path: "responseFormat.schema.properties.values.maxItems",
      code: "invalid_request",
    },
    {
      name: "maxLength below minLength",
      schema: {
        type: "object",
        properties: {
          value: { type: "string", minLength: 5, maxLength: 4 },
        },
      },
      path: "responseFormat.schema.properties.value.maxLength",
      code: "invalid_request",
    },
    {
      name: "maximum below minimum",
      schema: {
        type: "object",
        properties: {
          value: { type: "number", minimum: 5, maximum: 4 },
        },
      },
      path: "responseFormat.schema.properties.value.maximum",
      code: "invalid_request",
    },
    {
      name: "invalid pattern",
      schema: {
        type: "object",
        properties: { value: { type: "string", pattern: "(" } },
      },
      path: "responseFormat.schema.properties.value.pattern",
      code: "invalid_request",
    },
    {
      name: "non-boolean nullable",
      schema: {
        type: "object",
        properties: { value: { type: "string", nullable: "yes" } },
      },
      path: "responseFormat.schema.properties.value.nullable",
      code: "invalid_request",
    },
    {
      name: "unsupported format for type",
      schema: {
        type: "object",
        properties: {
          value: { type: "string", format: "unsupported-format" },
        },
      },
      path: "responseFormat.schema.properties.value.format",
      code: "invalid_request",
    },
    {
      name: "non-Gemini documented format",
      schema: {
        type: "object",
        properties: { value: { type: "string", format: "email" } },
      },
      path: "responseFormat.schema.properties.value.format",
      code: "invalid_request",
    },
    {
      name: "type combined with anyOf",
      schema: {
        type: "object",
        properties: {
          value: {
            type: "string",
            anyOf: [{ type: "string" }],
          },
        },
      },
      path: "responseFormat.schema.properties.value.anyOf",
      code: "invalid_request",
    },
    {
      name: "object keyword on anyOf-only node",
      schema: {
        type: "object",
        properties: {
          value: {
            anyOf: [{ type: "string" }, { type: "integer" }],
            properties: { nested: { type: "string" } },
          },
        },
      },
      path: "responseFormat.schema.properties.value.properties",
      code: "invalid_request",
    },
    {
      name: "empty enum",
      schema: {
        type: "object",
        properties: { value: { type: "string", enum: [] } },
      },
      path: "responseFormat.schema.properties.value.enum",
      code: "invalid_request",
    },
    {
      name: "non-scalar enum entry",
      schema: {
        type: "object",
        properties: { value: { type: "object", enum: [{}] } },
      },
      path: "responseFormat.schema.properties.value.enum[0]",
      code: "invalid_request",
    },
    {
      name: "duplicate enum entry",
      schema: {
        type: "object",
        properties: { value: { type: "string", enum: ["a", "a"] } },
      },
      path: "responseFormat.schema.properties.value.enum",
      code: "invalid_request",
    },
    {
      name: "enum entry mismatches type",
      schema: {
        type: "object",
        properties: { value: { type: "string", enum: ["a", 2] } },
      },
      path: "responseFormat.schema.properties.value.enum[1]",
      code: "invalid_request",
    },
    {
      name: "unknown propertyOrdering entry",
      schema: {
        type: "object",
        properties: { value: { type: "string" } },
        propertyOrdering: ["missing"],
      },
      path: "responseFormat.schema.propertyOrdering",
      code: "invalid_request",
    },
    {
      name: "duplicate propertyOrdering entry",
      schema: {
        type: "object",
        properties: { value: { type: "string" } },
        propertyOrdering: ["value", "value"],
      },
      path: "responseFormat.schema.propertyOrdering",
      code: "invalid_request",
    },
    {
      name: "empty anyOf",
      schema: {
        type: "object",
        properties: { value: { type: "string", anyOf: [] } },
      },
      path: "responseFormat.schema.properties.value.anyOf",
      code: "invalid_request",
    },
    {
      name: "invalid additionalProperties",
      schema: {
        type: "object",
        properties: { value: { type: "object", additionalProperties: 1 } },
      },
      path: "responseFormat.schema.properties.value.additionalProperties",
      code: "invalid_request",
    },
  ])("rejects response schema case: $name", ({ schema, path, code }) => {
    expect(
      preflightIssues(
        baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "Invalid",
            schema: schema as never,
          },
        }),
      ),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ path, code })]),
    );
  });

  it("rejects schemas exceeding the depth and node bounds", () => {
    const tooDeep = nestedSchema(MAX_GOOGLE_GEMINI_SCHEMA_DEPTH + 1);
    expect(
      preflightIssues(
        baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "Deep",
            schema: tooDeep as never,
          },
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_request",
          message: expect.stringContaining("maximum nesting depth"),
        }),
      ]),
    );
    expect(
      validateGoogleGeminiJsonSchema(
        nestedSchema(MAX_GOOGLE_GEMINI_SCHEMA_DEPTH),
      ),
    ).toEqual([]);

    const properties: Record<string, unknown> = {};
    const childCount = MAX_GOOGLE_GEMINI_SCHEMA_NODES;
    for (let index = 0; index < childCount; index += 1) {
      properties[`p${index}`] = { type: "string" };
    }
    const tooWide = { type: "object", properties };
    expect(validateGoogleGeminiJsonSchema(tooWide, "schema")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_request",
          message: expect.stringContaining("maximum node count"),
        }),
      ]),
    );
  });

  it("rejects non-JSON schema values", () => {
    expect(
      validateGoogleGeminiJsonSchema(
        { type: "object", default: Number.NaN },
        "schema",
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "schema",
          code: "invalid_request",
          message: expect.stringContaining("valid JSON"),
        }),
      ]),
    );
  });
});

describe("google-gemini provider options", () => {
  it("applies validated safetySettings and vendorFields to the request body", () => {
    const request = baseRequest({
      responseFormat: "json_object",
      temperature: 0.1,
      providerOptions: {
        "google-gemini": {
          safetySettings: [
            {
              category: "HARM_CATEGORY_HARASSMENT",
              threshold: "BLOCK_MEDIUM_AND_ABOVE",
            },
            {
              category: "HARM_CATEGORY_HATE_SPEECH",
              threshold: "BLOCK_ONLY_HIGH",
            },
          ],
          vendorFields: {
            customField: { nested: [1, true, "x"] },
            userTier: "free",
          },
        },
      },
    });
    expect(preflightIssues(request)).toEqual([]);
    expect(buildGoogleGeminiRequestBody(request)).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: {
        maxOutputTokens: 128,
        temperature: 0.1,
        responseMimeType: "application/json",
      },
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_MEDIUM_AND_ABOVE",
        },
        {
          category: "HARM_CATEGORY_HATE_SPEECH",
          threshold: "BLOCK_ONLY_HIGH",
        },
      ],
      customField: { nested: [1, true, "x"] },
      userTier: "free",
    });
  });

  it("accepts every documented harm category and block threshold", () => {
    expect(GOOGLE_GEMINI_SAFETY_CATEGORIES).toEqual([
      "HARM_CATEGORY_HARASSMENT",
      "HARM_CATEGORY_HATE_SPEECH",
      "HARM_CATEGORY_SEXUALLY_EXPLICIT",
      "HARM_CATEGORY_DANGEROUS_CONTENT",
      "HARM_CATEGORY_CIVIC_INTEGRITY",
    ]);
    expect(GOOGLE_GEMINI_SAFETY_THRESHOLDS).toEqual([
      "BLOCK_LOW_AND_ABOVE",
      "BLOCK_MEDIUM_AND_ABOVE",
      "BLOCK_ONLY_HIGH",
      "BLOCK_NONE",
      "OFF",
    ]);
    for (const category of GOOGLE_GEMINI_SAFETY_CATEGORIES) {
      for (const threshold of GOOGLE_GEMINI_SAFETY_THRESHOLDS) {
        expect(
          preflightIssues(
            baseRequest({
              providerOptions: {
                "google-gemini": {
                  safetySettings: [{ category, threshold }],
                },
              },
            }),
          ),
        ).toEqual([]);
      }
    }
  });

  it("allows an empty safetySettings array", () => {
    expect(
      preflightIssues(
        baseRequest({
          providerOptions: {
            "google-gemini": { safetySettings: [] },
          },
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    {
      name: "not an array",
      safetySettings: "blocked",
      path: "safetySettings",
    },
    {
      name: "entry not an object",
      safetySettings: ["HARM_CATEGORY_HARASSMENT"],
      path: "safetySettings.0",
    },
    {
      name: "entry is an array",
      safetySettings: [[]],
      path: "safetySettings.0",
    },
    {
      name: "missing category",
      safetySettings: [{ threshold: "BLOCK_NONE" }],
      path: "safetySettings.0.category",
    },
    {
      name: "missing threshold",
      safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT" }],
      path: "safetySettings.0.threshold",
    },
    {
      name: "unknown entry key",
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_NONE",
          extra: true,
        },
      ],
      path: "safetySettings.0.extra",
    },
    {
      name: "unknown category",
      safetySettings: [
        {
          category: "HARM_CATEGORY_UNSPECIFIED",
          threshold: "BLOCK_NONE",
        },
      ],
      path: "safetySettings.0.category",
    },
    {
      name: "unknown threshold",
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_SOMETIMES",
        },
      ],
      path: "safetySettings.0.threshold",
    },
    {
      name: "non-string category",
      safetySettings: [{ category: 1, threshold: "BLOCK_NONE" }],
      path: "safetySettings.0.category",
    },
    {
      name: "duplicate category",
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_NONE",
        },
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_ONLY_HIGH",
        },
      ],
      path: "safetySettings.1.category",
    },
  ] as Array<{
    readonly name: string;
    readonly safetySettings: unknown;
    readonly path: string;
  }>)("rejects invalid safetySettings: $name", (scenario) => {
    expectPreflightIssue(
      baseRequest({
        providerOptions: {
          "google-gemini": { safetySettings: scenario.safetySettings as never },
        },
      }),
      {
        path: `providerOptions.google-gemini.${scenario.path}`,
        code: "invalid_provider_options",
      },
    );
  });

  it("merges bounded vendorFields and rejects excessive size in UTF-8 bytes", () => {
    const emptyOverhead = Buffer.byteLength(
      JSON.stringify({ data: "" }),
      "utf8",
    );
    const atLimit = {
      data: "a".repeat(MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES - emptyOverhead),
    };
    expect(Buffer.byteLength(JSON.stringify(atLimit), "utf8")).toBe(
      MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES,
    );
    expect(
      preflightIssues(
        baseRequest({
          providerOptions: { "google-gemini": { vendorFields: atLimit } },
        }),
      ),
    ).toEqual([]);

    const tooLarge = {
      data: "a".repeat(
        MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES - emptyOverhead + 1,
      ),
    };
    expectPreflightIssue(
      baseRequest({
        providerOptions: { "google-gemini": { vendorFields: tooLarge } },
      }),
      {
        path: "providerOptions.google-gemini.vendorFields",
        code: "invalid_provider_options",
      },
    );

    const multibyte = { data: "é".repeat(4_096) };
    expect(
      Buffer.byteLength(JSON.stringify(multibyte), "utf8"),
    ).toBeGreaterThan(MAX_GOOGLE_GEMINI_VENDOR_FIELD_BYTES);
    expectPreflightIssue(
      baseRequest({
        providerOptions: { "google-gemini": { vendorFields: multibyte } },
      }),
      {
        path: "providerOptions.google-gemini.vendorFields",
        code: "invalid_provider_options",
      },
    );
  });

  it("enforces the vendorFields nesting depth limit", () => {
    expect(
      preflightIssues(
        baseRequest({
          providerOptions: {
            "google-gemini": {
              vendorFields: nestedVendorFields(
                MAX_GOOGLE_GEMINI_VENDOR_FIELD_DEPTH,
              ) as never,
            },
          },
        }),
      ),
    ).toEqual([]);

    expectPreflightIssue(
      baseRequest({
        providerOptions: {
          "google-gemini": {
            vendorFields: nestedVendorFields(
              MAX_GOOGLE_GEMINI_VENDOR_FIELD_DEPTH + 1,
            ) as never,
          },
        },
      }),
      {
        path: "providerOptions.google-gemini.vendorFields",
        code: "invalid_provider_options",
      },
    );
  });

  it("rejects non-object, cyclic, and non-JSON vendorFields", () => {
    for (const vendorFields of [[], "value", null, 5]) {
      expectPreflightIssue(
        baseRequest({
          providerOptions: { "google-gemini": { vendorFields } },
        }),
        {
          path: "providerOptions.google-gemini.vendorFields",
          code: "invalid_provider_options",
        },
      );
    }

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(
      validateGoogleGeminiProviderOptions({
        vendorFields: cyclic as never,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "vendorFields",
          message: expect.stringContaining("cyclic"),
        }),
      ]),
    );
    expect(
      validateGoogleGeminiProviderOptions({
        vendorFields: { bad: Number.POSITIVE_INFINITY },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "vendorFields",
          message: expect.stringContaining("valid JSON"),
        }),
      ]),
    );
  });

  it.each([
    "model",
    "contents",
    "systemInstruction",
    "system_instruction",
    "tools",
    "toolConfig",
    "tool_config",
    "generationConfig",
    "generation_config",
    "safetySettings",
    "safety_settings",
    "cachedContent",
    "cached_content",
    "labels",
  ])("rejects protocol-owned vendorFields key %s", (key) => {
    expectPreflightIssue(
      baseRequest({
        providerOptions: {
          "google-gemini": {
            vendorFields: { [key]: { smuggled: true } },
          },
        },
      }),
      {
        path: `providerOptions.google-gemini.vendorFields.${key}`,
        code: "invalid_provider_options",
      },
    );
  });

  it("rejects __proto__ in vendorFields and never pollutes merged bodies", () => {
    const vendorFields = JSON.parse('{"__proto__":{"polluted":true}}') as never;
    expectPreflightIssue(
      baseRequest({
        providerOptions: { "google-gemini": { vendorFields } },
      }),
      {
        path: "providerOptions.google-gemini.vendorFields.__proto__",
        code: "invalid_provider_options",
      },
    );

    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        maxOutputTokens: undefined,
        providerOptions: {
          "google-gemini": {
            vendorFields: { generationConfig: { temperature: 1 } },
          },
        },
      }),
    );
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects unknown provider option keys and ignores foreign adapter keys", () => {
    expectPreflightIssue(
      baseRequest({
        providerOptions: {
          "google-gemini": { safetySetting: [] },
        },
      }),
      {
        path: "providerOptions.google-gemini.safetySetting",
        code: "invalid_provider_options",
      },
    );
    expect(
      preflightIssues(
        baseRequest({
          providerOptions: { "other-adapter": { anything: true } },
        }),
      ),
    ).toEqual([]);
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        providerOptions: { "other-adapter": { anything: true } },
      }),
    );
    expect(Object.hasOwn(body, "anything")).toBe(false);
  });

  it("resolves only fully valid options and honors custom adapter names", () => {
    expect(resolveGoogleGeminiProviderOptions(undefined)).toEqual({});
    expect(
      resolveGoogleGeminiProviderOptions(
        {
          "custom-gemini": {
            safetySettings: [
              {
                category: "HARM_CATEGORY_HARASSMENT",
                threshold: "BLOCK_NONE",
              },
            ],
            vendorFields: { custom: "ok" },
          },
        },
        "custom-gemini",
      ),
    ).toEqual({
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_NONE",
        },
      ],
      vendorFields: { custom: "ok" },
    });
    expect(
      resolveGoogleGeminiProviderOptions({
        "google-gemini": {
          safetySettings: [
            {
              category: "HARM_CATEGORY_HARASSMENT",
              threshold: "BLOCK_NONE",
            },
            {
              category: "HARM_CATEGORY_HARASSMENT",
              threshold: "BLOCK_ONLY_HIGH",
            },
          ],
          vendorFields: { model: "smuggled" },
        },
      }),
    ).toEqual({});
  });
});

describe("google-gemini options preflight and error paths", () => {
  it.each([
    {
      name: "too many stop sequences",
      request: baseRequest({
        generation: { stop: ["1", "2", "3", "4", "5", "6"] },
      }),
      path: "generation.stop",
      code: "invalid_request",
    },
    {
      name: "invalid response schema",
      request: baseRequest({
        responseFormat: {
          type: "json_schema",
          name: "Bad",
          schema: {
            type: "object",
            properties: { x: { type: "string", oneOf: [{ type: "string" }] } },
          } as never,
        },
      }),
      path: "responseFormat.schema.properties.x.oneOf",
      code: "unsupported_capability",
    },
    {
      name: "duplicate safety category",
      request: baseRequest({
        providerOptions: {
          "google-gemini": {
            safetySettings: [
              {
                category: "HARM_CATEGORY_HARASSMENT",
                threshold: "BLOCK_NONE",
              },
              {
                category: "HARM_CATEGORY_HARASSMENT",
                threshold: "BLOCK_ONLY_HIGH",
              },
            ],
          },
        },
      }),
      path: "providerOptions.google-gemini.safetySettings.1.category",
      code: "invalid_provider_options",
    },
    {
      name: "protected vendor field",
      request: baseRequest({
        providerOptions: {
          "google-gemini": {
            vendorFields: { generationConfig: { temperature: 1 } },
          },
        },
      }),
      path: "providerOptions.google-gemini.vendorFields.generationConfig",
      code: "invalid_provider_options",
    },
    {
      name: "unknown provider option",
      request: baseRequest({
        providerOptions: { "google-gemini": { futureOption: true } },
      }),
      path: "providerOptions.google-gemini.futureOption",
      code: "invalid_provider_options",
    },
  ])("fails $name before network I/O", async ({ request, path, code }) => {
    const server = await startServer();
    const calls: unknown[] = [];
    const provider = createProvider(server, {
      fetchImpl: async (...args) => {
        calls.push(args);
        throw new Error("network must not be reached");
      },
    });
    const result = await collect(provider, request);
    expect(calls).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    expect((result.error as ProviderRequestError).issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ path, code })]),
    );
  });

  it("still redacts provider errors when new request options are present", async () => {
    const apiKey = "sk-gemini-options-secret";
    const bodySecret = "OPTIONS_BODY_SECRET";
    const server = await startServer({
      responses: [
        {
          status: 400,
          body: JSON.stringify({
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: `bad request ${bodySecret} ${apiKey}`,
            },
          }),
        },
      ],
    });
    const provider = createProvider(server, { apiKey });
    const result = await collect(
      provider,
      baseRequest({
        temperature: 0.3,
        generation: { topP: 0.8, topK: 20, stop: ["END"], seed: 7 },
        responseFormat: {
          type: "json_schema",
          name: "Result",
          schema: validComplexSchema as never,
        },
        providerOptions: {
          "google-gemini": {
            safetySettings: [
              {
                category: "HARM_CATEGORY_HARASSMENT",
                threshold: "BLOCK_MEDIUM_AND_ABOVE",
              },
            ],
            vendorFields: { customField: "value" },
          },
        },
      }),
    );
    expect(result.error).toBeInstanceOf(ProviderError);
    const error = result.error as ProviderError;
    expect(error.message).not.toContain(bodySecret);
    expect(error.message).not.toContain(apiKey);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.json()).toMatchObject({
      generationConfig: {
        maxOutputTokens: 128,
        temperature: 0.3,
        topP: 0.8,
        topK: 20,
        stopSequences: ["END"],
        seed: 7,
        responseMimeType: "application/json",
        responseJsonSchema: validComplexSchema,
      },
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_MEDIUM_AND_ABOVE",
        },
      ],
      customField: "value",
    });
  });
});
