import { inspect } from "node:util";
import {
  createPermissionPolicy,
  ProviderError,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderRequest,
  ProviderRequestError,
  runAgent,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultProviderRegistry } from "./adapters/registry.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  buildGoogleGeminiRequestBody,
  createGoogleGeminiToolCallIdMetadataEntry,
  GOOGLE_GEMINI_SYNTHETIC_TOOL_CALL_ID_PREFIX,
  type GoogleGeminiMessageMetadataTarget,
  isValidGoogleGeminiFunctionName,
  MAX_GOOGLE_GEMINI_TOOL_CALL_ARGUMENT_BYTES,
  MAX_GOOGLE_GEMINI_TOOL_NAME_LENGTH,
  mapGoogleGeminiMessages,
  parseGoogleGeminiFunctionCallPart,
  preflightGoogleGeminiRequest,
  selectGoogleGeminiToolCallIdOrigin,
  synthesizeGoogleGeminiToolCallId,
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

function functionCallChunk(
  functionCall: Record<string, unknown>,
  options: { text?: string; thoughtSignature?: string } = {},
): MockSseEvent {
  const parts: Record<string, unknown>[] = [];
  if (options.text !== undefined) {
    parts.push({ text: options.text });
  }
  parts.push({
    functionCall,
    ...(options.thoughtSignature !== undefined
      ? { thoughtSignature: options.thoughtSignature }
      : {}),
  });
  return sseChunk({
    candidates: [
      {
        content: { role: "model", parts },
      },
    ],
  });
}

function finishChunk(
  finishReason: string,
  options: ReportOptions = {},
): MockSseEvent {
  return sseChunk({
    candidates: [
      {
        ...(options.text !== undefined
          ? { content: { role: "model", parts: [{ text: options.text }] } }
          : {}),
        finishReason,
      },
    ],
  });
}

interface ReportOptions {
  readonly text?: string;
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

function toolDefinition(
  name = "lookup",
  parameters: Record<string, unknown> = {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
): {
  name: string;
  description: string;
  parameters: never;
  readOnly: false;
} {
  return {
    name,
    description: `Tool ${name}`,
    parameters: parameters as never,
    readOnly: false,
  };
}

function preflightIssues(request: ProviderRequest): readonly unknown[] {
  try {
    preflightGoogleGeminiRequest(request);
    return [];
  } catch (error) {
    if (error instanceof ProviderRequestError) {
      return error.issues;
    }
    throw error;
  }
}

function expectPreflightIssue(
  request: ProviderRequest,
  expected: { path: string; code?: string },
): void {
  const issues = preflightIssues(request);
  expect(issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: expected.path,
        ...(expected.code !== undefined ? { code: expected.code } : {}),
      }),
    ]),
  );
}

const metadataTarget: GoogleGeminiMessageMetadataTarget = {
  adapter: "google-gemini",
  model: "gemini-test",
  connection: "google-gemini",
  apiVersion: "v1beta",
};

function provenanceMetadata(
  records: readonly {
    callIndex: number;
    callId: string;
    origin: "provider" | "synthetic";
  }[],
  target: GoogleGeminiMessageMetadataTarget = metadataTarget,
): ProviderMetadata {
  return records.map((record) =>
    createGoogleGeminiToolCallIdMetadataEntry(target, record),
  );
}

async function createFactoryProvider(
  server: MockProviderServer,
  options: { readonly apiKey?: string } = {},
): Promise<ReturnType<ProviderFactory["createProvider"]>> {
  const apiKey = options.apiKey ?? "test-api-key";
  const { config } = normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL: server.url,
          retry: { maxAttempts: 1, baseDelayMs: 0 },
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
  stream: AsyncIterable<ProviderEvent>,
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of stream) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

describe("google-gemini tool declarations and tool choice", () => {
  it("maps function declarations, parametersJsonSchema, and all tool choice modes", () => {
    const schema = {
      type: "object",
      properties: { query: { type: "string", minLength: 1 } },
      required: ["query"],
      additionalProperties: false,
    };
    const tool = toolDefinition("lookup", schema);

    const modes: Array<{
      choice?: ProviderRequest["toolChoice"];
      config?: Record<string, unknown>;
    }> = [
      { choice: "auto", config: { mode: "AUTO" } },
      { choice: "none", config: { mode: "NONE" } },
      { choice: "required", config: { mode: "ANY" } },
      {
        choice: { name: "lookup" },
        config: { mode: "ANY", allowedFunctionNames: ["lookup"] },
      },
    ];
    for (const scenario of modes) {
      const request = baseRequest({
        tools: [tool],
        ...(scenario.choice !== undefined
          ? { toolChoice: scenario.choice }
          : {}),
        parallelToolCalls: true,
      });
      expect(preflightIssues(request)).toEqual([]);
      const body = buildGoogleGeminiRequestBody(request);
      expect(body.tools).toEqual([
        {
          functionDeclarations: [
            {
              name: "lookup",
              description: "Tool lookup",
              parametersJsonSchema: schema,
            },
          ],
        },
      ]);
      expect(body.toolConfig).toEqual({
        functionCallingConfig: scenario.config,
      });
    }

    const omittedChoice = buildGoogleGeminiRequestBody(
      baseRequest({ tools: [tool] }),
    );
    expect(omittedChoice.toolConfig).toBeUndefined();
    expect(omittedChoice.tools).toHaveLength(1);

    const noTools = buildGoogleGeminiRequestBody(baseRequest());
    expect(noTools.tools).toBeUndefined();
    expect(noTools.toolConfig).toBeUndefined();

    const noToolsNone = buildGoogleGeminiRequestBody(
      baseRequest({ toolChoice: "none" }),
    );
    expect(noToolsNone.tools).toBeUndefined();
    expect(noToolsNone.toolConfig).toEqual({
      functionCallingConfig: { mode: "NONE" },
    });

    const dialectSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...schema,
    };
    const dialectBody = buildGoogleGeminiRequestBody(
      baseRequest({ tools: [toolDefinition("lookup", dialectSchema)] }),
    );
    expect(
      dialectBody.tools?.[0]?.functionDeclarations[0]?.parametersJsonSchema,
    ).toEqual(schema);
  });

  it("rejects invalid or duplicate tool names, schemas, and descriptions", () => {
    const invalidNames = [
      "",
      "1lookup",
      "bad name",
      "dot.allowed",
      "dash-allowed",
      "x".repeat(MAX_GOOGLE_GEMINI_TOOL_NAME_LENGTH + 1),
    ];
    for (const [index, name] of invalidNames.entries()) {
      if (name === "dot.allowed" || name === "dash-allowed") {
        expect(isValidGoogleGeminiFunctionName(name), name).toBe(true);
        continue;
      }
      expect(isValidGoogleGeminiFunctionName(name), name).toBe(false);
      void index;
      expectPreflightIssue(baseRequest({ tools: [toolDefinition(name)] }), {
        path: "tools.0.name",
      });
    }

    expect(
      isValidGoogleGeminiFunctionName(
        "x".repeat(MAX_GOOGLE_GEMINI_TOOL_NAME_LENGTH),
      ),
    ).toBe(true);
    expect(isValidGoogleGeminiFunctionName("_lookup.1-a")).toBe(true);

    expectPreflightIssue(
      baseRequest({
        tools: [toolDefinition("lookup"), toolDefinition("lookup")],
      }),
      { path: "tools.1.name" },
    );
    expectPreflightIssue(
      baseRequest({
        tools: [
          {
            ...toolDefinition(),
            description: 42 as unknown as string,
          },
        ],
      }),
      { path: "tools.0.description" },
    );
    expectPreflightIssue(
      baseRequest({
        tools: [toolDefinition("lookup", { type: "string" })],
      }),
      { path: "tools.0.parameters.type" },
    );
    expectPreflightIssue(
      baseRequest({
        tools: [
          toolDefinition("lookup", {
            type: "object",
            properties: { q: { type: "string", oneOf: [] } },
          }),
        ],
      }),
      { path: "tools.0.parameters.properties.q.oneOf" },
    );
  });

  it("validates named and tool-less choices and rejects parallelToolCalls: false", () => {
    expectPreflightIssue(baseRequest({ toolChoice: "auto", tools: [] }), {
      path: "toolChoice",
    });
    expectPreflightIssue(baseRequest({ toolChoice: "required", tools: [] }), {
      path: "toolChoice",
    });
    expectPreflightIssue(
      baseRequest({
        toolChoice: { name: "missing" },
        tools: [toolDefinition()],
      }),
      { path: "toolChoice.name" },
    );
    expectPreflightIssue(baseRequest({ parallelToolCalls: false }), {
      path: "parallelToolCalls",
      code: "unsupported_capability",
    });
  });
});

describe("google-gemini streaming function calls", () => {
  it("streams complete function calls with stable indices, ids, provenance metadata, and tool_calls finish", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              functionCallChunk(
                {
                  id: "provider_call",
                  name: "lookup",
                  args: { query: "a" },
                },
                { text: "working" },
              ),
              functionCallChunk({
                name: "echo",
                args: {},
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server);
    const result = await collect(provider.stream(baseRequest()));

    expect(result.error).toBeUndefined();
    const syntheticId = synthesizeGoogleGeminiToolCallId(1);
    expect(syntheticId).toBe(`${GOOGLE_GEMINI_SYNTHETIC_TOOL_CALL_ID_PREFIX}1`);
    expect(result.events).toEqual([
      { type: "text_delta", text: "working" },
      {
        type: "tool_call_delta",
        index: 0,
        id: "provider_call",
        name: "lookup",
        argumentsDelta: '{"query":"a"}',
      },
      {
        type: "tool_call_end",
        index: 0,
        id: "provider_call",
        name: "lookup",
        arguments: '{"query":"a"}',
      },
      {
        type: "tool_call_delta",
        index: 1,
        id: syntheticId,
        name: "echo",
        argumentsDelta: "{}",
      },
      {
        type: "tool_call_end",
        index: 1,
        id: syntheticId,
        name: "echo",
        arguments: "{}",
      },
      {
        type: "done",
        finishReason: "tool_calls",
        rawFinishReason: "STOP",
        providerMetadata: provenanceMetadata(
          [
            {
              callIndex: 0,
              callId: "provider_call",
              origin: "provider",
            },
            { callIndex: 1, callId: syntheticId, origin: "synthetic" },
          ],
          { ...metadataTarget, connection: "primary" },
        ),
      },
    ]);
  });

  it("synthesizes deterministic unique ids when provider ids are absent and accepts missing args and willContinue:false", async () => {
    const events = [
      functionCallChunk({
        name: "first",
        willContinue: false,
      }),
      functionCallChunk({
        name: "second",
        args: { value: 2 },
      }),
      finishChunk("STOP"),
    ];
    const server = await startServer({
      responses: [{ sse: { events } }, { sse: { events } }],
    });
    const provider = await createFactoryProvider(server);
    const first = await collect(provider.stream(baseRequest()));
    const second = await collect(provider.stream(baseRequest()));

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    const firstIds = first.events
      .filter((event) => event.type === "tool_call_end")
      .map((event) => event.id);
    const secondIds = second.events
      .filter((event) => event.type === "tool_call_end")
      .map((event) => event.id);
    expect(firstIds).toEqual([
      synthesizeGoogleGeminiToolCallId(0),
      synthesizeGoogleGeminiToolCallId(1),
    ]);
    expect(secondIds).toEqual(firstIds);
    expect(new Set(firstIds).size).toBe(2);
    expect(
      first.events.find(
        (event) => event.type === "tool_call_end" && event.name === "first",
      ),
    ).toMatchObject({ arguments: "{}" });
  });

  it("round-trips provider and synthetic call provenance through history replay", async () => {
    const firstServer = await startServer({
      responses: [
        {
          sse: {
            events: [
              functionCallChunk({
                id: "provider_call",
                name: "lookup",
                args: { query: "a" },
              }),
              functionCallChunk({
                name: "echo",
                args: { text: "b" },
              }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const firstProvider = await createFactoryProvider(firstServer);
    const first = await collect(firstProvider.stream(baseRequest()));
    expect(first.error).toBeUndefined();
    const done = first.events.at(-1);
    expect(done?.type).toBe("done");
    const providerMetadata =
      done?.type === "done" ? done.providerMetadata : undefined;
    const syntheticId = synthesizeGoogleGeminiToolCallId(1);

    const assistantParts = first.events
      .filter((event) => event.type === "tool_call_end")
      .map((event) => ({
        type: "tool_call" as const,
        id: event.id,
        name: event.name,
        arguments: event.arguments,
      }));
    expect(assistantParts).toEqual([
      {
        type: "tool_call",
        id: "provider_call",
        name: "lookup",
        arguments: '{"query":"a"}',
      },
      {
        type: "tool_call",
        id: syntheticId,
        name: "echo",
        arguments: '{"text":"b"}',
      },
    ]);

    const replayServer = await startServer({
      responses: [
        {
          sse: {
            events: [textCatalog("final"), finishChunk("STOP")],
          },
        },
      ],
    });
    const replayProvider = await createFactoryProvider(replayServer);
    const replay = await collect(
      replayProvider.stream(
        baseRequest({
          messages: [
            { role: "user", parts: [{ type: "text", text: "hello" }] },
            {
              role: "assistant",
              parts: assistantParts,
              ...(providerMetadata !== undefined ? { providerMetadata } : {}),
            },
            {
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallId: syntheticId,
                  content: "echoed",
                  isError: false,
                },
              ],
            },
            {
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallId: "provider_call",
                  content: "failed",
                  isError: true,
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(replay.error).toBeUndefined();
    expect(replayServer.requests).toHaveLength(1);
    expect(replayServer.requests[0]?.json()).toEqual({
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: {
                id: "provider_call",
                name: "lookup",
                args: { query: "a" },
              },
            },
            {
              functionCall: {
                name: "echo",
                args: { text: "b" },
              },
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "provider_call",
                name: "lookup",
                response: { error: "failed" },
              },
            },
            {
              functionResponse: {
                name: "echo",
                response: { output: "echoed" },
              },
            },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 128 },
    });
  });

  it("replays provider-originated ids through the core agent loop", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              functionCallChunk({
                id: "provider_call",
                name: "lookup",
                args: { query: "a" },
              }),
              functionCallChunk({
                name: "echo",
                args: { text: "b" },
              }),
              finishChunk("STOP"),
            ],
          },
        },
        {
          sse: {
            events: [textCatalog("done"), finishChunk("STOP")],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server);
    const result = await runAgent("call tools", {
      execution: {
        provider,
        model: "gemini-test",
        permissions: createPermissionPolicy("auto"),
        workspaceRoot: process.cwd(),
        maxOutputTokens: 128,
      },
      tools: [
        {
          name: "lookup",
          description: "Look up a value",
          schema: z.object({ query: z.string() }),
          readOnly: true,
          async execute(args) {
            return {
              content: `lookup:${JSON.stringify(args)}`,
              isError: false,
            };
          },
        },
        {
          name: "echo",
          description: "Echo text",
          schema: z.object({ text: z.string() }),
          readOnly: true,
          async execute(args) {
            return {
              content: `echo:${JSON.stringify(args)}`,
              isError: false,
            };
          },
        },
      ],
    });

    const assistantMessage = result.messages.find(
      (message) => message.role === "assistant",
    );
    expect(assistantMessage?.providerMetadata).toBeDefined();
    expect(server.requests).toHaveLength(2);
    const replayBody = server.requests[1]?.json() as {
      contents: Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
      }>;
    };
    expect(replayBody.contents).toHaveLength(3);
    expect(replayBody.contents[1]?.parts).toEqual([
      {
        functionCall: {
          id: "provider_call",
          name: "lookup",
          args: { query: "a" },
        },
      },
      {
        functionCall: {
          name: "echo",
          args: { text: "b" },
        },
      },
    ]);
    const responseParts = replayBody.contents[2]?.parts;
    expect(responseParts).toEqual([
      {
        functionResponse: {
          id: "provider_call",
          name: "lookup",
          response: { output: 'lookup:{"query":"a"}' },
        },
      },
      {
        functionResponse: {
          name: "echo",
          response: { output: 'echo:{"text":"b"}' },
        },
      },
    ]);
  });

  it("rejects malformed, fragmented, duplicate-id, and oversized function calls", async () => {
    const cases: Array<{
      name: string;
      events: MockSseEvent[];
      message: RegExp;
    }> = [
      {
        name: "non-object functionCall",
        events: [
          sseChunk({
            candidates: [{ content: { parts: [{ functionCall: "x" }] } }],
          }),
        ],
        message: /functionCall/i,
      },
      {
        name: "missing function name",
        events: [functionCallChunk({ args: {} })],
        message: /name/i,
      },
      {
        name: "invalid function name",
        events: [functionCallChunk({ name: "1bad", args: {} })],
        message: /name/i,
      },
      {
        name: "array args",
        events: [functionCallChunk({ name: "lookup", args: [] })],
        message: /args/i,
      },
      {
        name: "string args",
        events: [functionCallChunk({ name: "lookup", args: "SECRET_ARGS" })],
        message: /args/i,
      },
      {
        name: "null args",
        events: [functionCallChunk({ name: "lookup", args: null })],
        message: /args/i,
      },
      {
        name: "invalid id",
        events: [functionCallChunk({ id: " ", name: "lookup", args: {} })],
        message: /id/i,
      },
      {
        name: "partialArgs",
        events: [
          functionCallChunk({
            name: "lookup",
            args: {},
            partialArgs: [{ jsonPath: "$", stringValue: "x" }],
          }),
        ],
        message: /partialArgs/i,
      },
      {
        name: "willContinue true",
        events: [
          functionCallChunk({
            name: "lookup",
            args: {},
            willContinue: true,
          }),
        ],
        message: /willContinue|streamed function arguments/i,
      },
      {
        name: "willContinue non-boolean",
        events: [
          functionCallChunk({
            name: "lookup",
            args: {},
            willContinue: "yes",
          }),
        ],
        message: /willContinue/i,
      },
      {
        name: "duplicate provider ids",
        events: [
          functionCallChunk({ id: "dup", name: "first", args: {} }),
          functionCallChunk({ id: "dup", name: "second", args: {} }),
        ],
        message: /duplicate functionCall id/i,
      },
      {
        name: "provider id collides with synthetic id",
        events: [
          functionCallChunk({ name: "first", args: {} }),
          functionCallChunk({
            id: synthesizeGoogleGeminiToolCallId(0),
            name: "second",
            args: {},
          }),
        ],
        message: /duplicate functionCall id/i,
      },
      {
        name: "ambiguous text and functionCall",
        events: [
          sseChunk({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "x",
                      functionCall: { name: "lookup", args: {} },
                    },
                  ],
                },
              },
            ],
          }),
        ],
        message: /both text and functionCall/i,
      },
      {
        name: "thought functionCall",
        events: [
          sseChunk({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      thought: true,
                      functionCall: { name: "lookup", args: {} },
                    },
                  ],
                },
              },
            ],
          }),
        ],
        message: /thought/i,
      },
    ];

    for (const scenario of cases) {
      const server = await startServer({
        responses: [{ sse: { events: scenario.events } }],
      });
      const provider = await createFactoryProvider(server);
      const result = await collect(provider.stream(baseRequest()));
      expect(result.error, scenario.name).toBeInstanceOf(ProviderError);
      expect(result.error, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "google-gemini",
      });
      expect((result.error as ProviderError).message, scenario.name).toMatch(
        scenario.message,
      );
      expect(inspect(result.error), scenario.name).not.toContain("SECRET_ARGS");
    }

    expect(() =>
      parseGoogleGeminiFunctionCallPart(
        {
          functionCall: {
            name: "lookup",
            args: {
              data: "x".repeat(MAX_GOOGLE_GEMINI_TOOL_CALL_ARGUMENT_BYTES + 1),
            },
          },
        },
        (message) => {
          throw new ProviderError(message, { category: "protocol" });
        },
      ),
    ).toThrow(/maximum tool call arguments/i);
  });

  it("rejects oversized streamed function call arguments through the SSE path", async () => {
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
                      parts: [
                        {
                          functionCall: {
                            name: "lookup",
                            args: {
                              data: `OVERSIZE_SECRET_${"x".repeat(
                                MAX_GOOGLE_GEMINI_TOOL_CALL_ARGUMENT_BYTES,
                              )}`,
                            },
                          },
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
    const provider = await createFactoryProvider(server);
    const result = await collect(provider.stream(baseRequest()));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "google-gemini",
    });
    expect((result.error as ProviderError).message).toMatch(
      /maximum (tool call arguments|size)/i,
    );
    expect(inspect(result.error)).not.toContain("OVERSIZE_SECRET");
  }, 15_000);
});

function textCatalog(text: string): MockSseEvent {
  return {
    data: { candidates: [{ content: { role: "model", parts: [{ text }] } }] },
  };
}

describe("google-gemini tool history validation and mapping", () => {
  it("maps assistant tool calls and grouped function responses in call order with deterministic envelopes", () => {
    const metadata = provenanceMetadata([
      { callIndex: 0, callId: "provider_call", origin: "provider" },
      { callIndex: 1, callId: "synthetic_call", origin: "synthetic" },
    ]);
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "hello" }] },
          {
            role: "assistant",
            providerMetadata: metadata,
            parts: [
              { type: "text", text: "working" },
              {
                type: "tool_call",
                id: "provider_call",
                name: "lookup",
                arguments: '{"query":"a"}',
              },
              {
                type: "tool_call",
                id: "synthetic_call",
                name: "echo",
                arguments: '{"text":"b"}',
              },
            ],
          },
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "synthetic_call",
                content: "echoed",
                isError: false,
              },
              {
                type: "tool_result",
                toolCallId: "provider_call",
                content: "failed",
                isError: true,
              },
            ],
          },
        ],
      }),
    );

    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "hello" }] },
      {
        role: "model",
        parts: [
          { text: "working" },
          {
            functionCall: {
              id: "provider_call",
              name: "lookup",
              args: { query: "a" },
            },
          },
          {
            functionCall: {
              name: "echo",
              args: { text: "b" },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "provider_call",
              name: "lookup",
              response: { error: "failed" },
            },
          },
          {
            functionResponse: {
              name: "echo",
              response: { output: "echoed" },
            },
          },
        ],
      },
    ]);
  });

  it("omits ids when provenance metadata is missing, foreign, mismatched, or conflicting", () => {
    const assistant = {
      role: "assistant" as const,
      parts: [
        {
          type: "tool_call" as const,
          id: "provider_call",
          name: "lookup",
          arguments: "{}",
        },
      ],
    };
    const tool = {
      role: "tool" as const,
      parts: [
        {
          type: "tool_result" as const,
          toolCallId: "provider_call",
          content: "ok",
          isError: false,
        },
      ],
    };
    const cases: ProviderMetadata[] = [
      provenanceMetadata(
        [{ callIndex: 0, callId: "provider_call", origin: "provider" }],
        { ...metadataTarget, adapter: "other" },
      ),
      provenanceMetadata(
        [{ callIndex: 0, callId: "provider_call", origin: "provider" }],
        { ...metadataTarget, model: "other-model" },
      ),
      provenanceMetadata(
        [{ callIndex: 0, callId: "provider_call", origin: "provider" }],
        { ...metadataTarget, apiVersion: "v1" },
      ),
      provenanceMetadata([
        { callIndex: 0, callId: "other", origin: "provider" },
      ]),
      provenanceMetadata([
        { callIndex: 0, callId: "provider_call", origin: "provider" },
        { callIndex: 0, callId: "provider_call", origin: "synthetic" },
      ]),
      [
        {
          adapter: "google-gemini",
          model: "gemini-test",
          connection: "google-gemini",
          data: { kind: "tool_call_id" },
        },
      ],
    ];
    for (const [index, providerMetadata] of cases.entries()) {
      const contents = mapGoogleGeminiMessages(
        [
          { role: "user", parts: [{ type: "text", text: "hello" }] },
          { ...assistant, providerMetadata },
          tool,
        ],
        { target: metadataTarget },
      );
      expect(contents[1]?.parts[0], String(index)).toEqual({
        functionCall: { name: "lookup", args: {} },
      });
      expect(contents[2]?.parts[0], String(index)).toEqual({
        functionResponse: {
          name: "lookup",
          response: { output: "ok" },
        },
      });
    }
  });

  it("selects provenance only for exact bound metadata", () => {
    const metadata = provenanceMetadata([
      { callIndex: 0, callId: "provider_call", origin: "provider" },
    ]);
    expect(
      selectGoogleGeminiToolCallIdOrigin(
        metadata,
        metadataTarget,
        0,
        "provider_call",
      ),
    ).toBe("provider");
    expect(
      selectGoogleGeminiToolCallIdOrigin(
        metadata,
        { ...metadataTarget, apiVersion: "v1" },
        0,
        "provider_call",
      ),
    ).toBeUndefined();
    expect(
      selectGoogleGeminiToolCallIdOrigin(
        metadata,
        metadataTarget,
        1,
        "provider_call",
      ),
    ).toBeUndefined();
    expect(
      selectGoogleGeminiToolCallIdOrigin(undefined, metadataTarget, 0, "x"),
    ).toBeUndefined();
  });

  it.each<{
    name: string;
    messages: ProviderRequest["messages"];
    path: string;
    code?: string;
  }>([
    {
      name: "assistant tool call missing result",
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
      path: "messages.0.parts.0.id",
    },
    {
      name: "missing result before next user turn",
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
        { role: "user", parts: [{ type: "text", text: "next" }] },
      ],
      path: "messages.0.parts.0.id",
    },
    {
      name: "unknown tool result id",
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
              toolCallId: "unknown",
              content: "x",
              isError: false,
            },
          ],
        },
      ],
      path: "messages.1.parts.0.toolCallId",
    },
    {
      name: "duplicate tool result",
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
              content: "first",
              isError: false,
            },
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "second",
              isError: false,
            },
          ],
        },
      ],
      path: "messages.1.parts.1.toolCallId",
    },
    {
      name: "tool result without assistant call",
      messages: [
        { role: "user", parts: [{ type: "text", text: "hello" }] },
        {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "x",
              isError: false,
            },
          ],
        },
      ],
      path: "messages.1.parts.0.toolCallId",
    },
    {
      name: "tool result inside assistant message",
      messages: [
        {
          role: "assistant",
          parts: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: "x",
              isError: false,
            },
          ],
        },
      ],
      path: "messages.0.parts.0",
    },
    {
      name: "tool call inside user message",
      messages: [
        {
          role: "user",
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
      path: "messages.0.parts.0",
    },
    {
      name: "artifact tool result attachment",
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
              attachments: [
                {
                  type: "image",
                  source: {
                    type: "artifact",
                    sha256: "a".repeat(64),
                    mediaType: "image/png",
                    bytes: 3,
                  },
                },
              ],
            },
          ],
        },
      ],
      path: "messages.1.parts.0.attachments.0.source",
      code: "unsupported_capability",
    },
    {
      name: "non-tool_result part in tool message",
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
          parts: [{ type: "text", text: "x" }],
        },
      ],
      path: "messages.1.parts.0",
    },
    {
      name: "duplicate tool call id in assistant message",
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
            {
              type: "tool_call",
              id: "call_1",
              name: "other",
              arguments: "{}",
            },
          ],
        },
      ],
      path: "messages.0.parts.1.id",
    },
    {
      name: "malformed tool call arguments",
      messages: [
        {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "call_1",
              name: "lookup",
              arguments: "[]",
            },
          ],
        },
      ],
      path: "messages.0.parts.0.arguments",
    },
    {
      name: "invalid tool call name",
      messages: [
        {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "call_1",
              name: "1bad",
              arguments: "{}",
            },
          ],
        },
      ],
      path: "messages.0.parts.0.name",
    },
    {
      name: "missing tool call id",
      messages: [
        {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "",
              name: "lookup",
              arguments: "{}",
            },
          ],
        },
      ],
      path: "messages.0.parts.0.id",
    },
    {
      name: "empty tool message",
      messages: [{ role: "tool", parts: [] }],
      path: "messages.0.parts",
    },
  ])(
    "rejects $name with a path-named preflight issue",
    ({ messages, path, code }) => {
      expectPreflightIssue(baseRequest({ messages }), {
        path,
        ...(code !== undefined ? { code } : {}),
      });
    },
  );
});
