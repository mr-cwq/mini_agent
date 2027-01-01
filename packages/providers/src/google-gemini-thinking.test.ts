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
  createGoogleGeminiThoughtSignatureMetadataEntry,
  GOOGLE_GEMINI_THOUGHT_DIALECT_ID,
  GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
  type GoogleGeminiMessageMetadataTarget,
  type GoogleGeminiThoughtSignaturePartKind,
  isValidGoogleGeminiThinkingBudget,
  MAX_GOOGLE_GEMINI_THINKING_BUDGET,
  mapGoogleGeminiMessages,
  preflightGoogleGeminiRequest,
  selectGoogleGeminiThoughtSignature,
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

function thoughtChunk(text: string, thoughtSignature?: string): MockSseEvent {
  return sseChunk({
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              text,
              thought: true,
              ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
            },
          ],
        },
      },
    ],
  });
}

function textChunk(text: string, thoughtSignature?: string): MockSseEvent {
  return sseChunk({
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              text,
              ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
            },
          ],
        },
      },
    ],
  });
}

function functionCallChunk(
  functionCall: Record<string, unknown>,
  thoughtSignature?: string,
): MockSseEvent {
  return sseChunk({
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              functionCall,
              ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
            },
          ],
        },
      },
    ],
  });
}

function finishChunk(finishReason: string): MockSseEvent {
  return sseChunk({ candidates: [{ finishReason }] });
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

const target: GoogleGeminiMessageMetadataTarget = {
  adapter: "google-gemini",
  model: "gemini-test",
  connection: "google-gemini",
  apiVersion: "v1beta",
};

function signatureMetadata(
  records: readonly {
    partIndex: number;
    partKind: GoogleGeminiThoughtSignaturePartKind;
    signature: string;
  }[],
): ProviderMetadata {
  return records.map((record) =>
    createGoogleGeminiThoughtSignatureMetadataEntry(target, record),
  );
}

async function createFactoryProvider(
  server: MockProviderServer,
): Promise<ReturnType<ProviderFactory["createProvider"]>> {
  const apiKey = "test-api-key";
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

describe("google-gemini thinking controls", () => {
  it("maps core budgetTokens and strict thinkingConfig options into generationConfig", () => {
    const coreBudget = baseRequest({
      generation: { reasoning: { budgetTokens: 512 } },
    });
    expect(preflightIssues(coreBudget)).toEqual([]);
    expect(buildGoogleGeminiRequestBody(coreBudget).generationConfig).toEqual({
      maxOutputTokens: 128,
      thinkingConfig: { thinkingBudget: 512 },
    });

    const providerOptions = {
      "google-gemini": {
        thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 },
      },
    };
    const providerRequest = baseRequest({ providerOptions });
    expect(preflightIssues(providerRequest)).toEqual([]);
    expect(
      buildGoogleGeminiRequestBody(providerRequest).generationConfig,
    ).toEqual({
      maxOutputTokens: 128,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 },
    });

    const merged = baseRequest({
      generation: { reasoning: { budgetTokens: 512 } },
      providerOptions: {
        "google-gemini": {
          thinkingConfig: { includeThoughts: true, thinkingBudget: 512 },
        },
      },
    });
    expect(preflightIssues(merged)).toEqual([]);
    expect(buildGoogleGeminiRequestBody(merged).generationConfig).toEqual({
      maxOutputTokens: 128,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 512 },
    });

    const includeOnly = baseRequest({
      providerOptions: {
        "google-gemini": { thinkingConfig: { includeThoughts: false } },
      },
    });
    expect(preflightIssues(includeOnly)).toEqual([]);
    expect(buildGoogleGeminiRequestBody(includeOnly).generationConfig).toEqual({
      maxOutputTokens: 128,
      thinkingConfig: { includeThoughts: false },
    });
  });

  it("accepts sentinel and bounded budgets and rejects invalid shapes", () => {
    for (const thinkingBudget of [
      -1,
      0,
      1,
      MAX_GOOGLE_GEMINI_THINKING_BUDGET,
    ]) {
      expect(isValidGoogleGeminiThinkingBudget(thinkingBudget)).toBe(true);
      const request = baseRequest({
        providerOptions: {
          "google-gemini": { thinkingConfig: { thinkingBudget } },
        },
      });
      expect(preflightIssues(request)).toEqual([]);
      expect(
        buildGoogleGeminiRequestBody(request).generationConfig?.thinkingConfig,
      ).toEqual({ thinkingBudget });
    }
    for (const thinkingBudget of [
      -2,
      MAX_GOOGLE_GEMINI_THINKING_BUDGET + 1,
      1.5,
      "10",
      null,
    ]) {
      expect(isValidGoogleGeminiThinkingBudget(thinkingBudget)).toBe(false);
      expectPreflightIssue(
        baseRequest({
          providerOptions: {
            "google-gemini": { thinkingConfig: { thinkingBudget } },
          },
        }),
        {
          path: "providerOptions.google-gemini.thinkingConfig.thinkingBudget",
          code: "invalid_provider_options",
        },
      );
    }
    for (const thinkingConfig of [
      "bad",
      null,
      [],
      { unknown: true },
      { includeThoughts: "yes" },
    ] as unknown[]) {
      const expectedPath =
        thinkingConfig !== null &&
        typeof thinkingConfig === "object" &&
        !Array.isArray(thinkingConfig)
          ? Object.hasOwn(thinkingConfig, "unknown")
            ? "providerOptions.google-gemini.thinkingConfig.unknown"
            : "providerOptions.google-gemini.thinkingConfig.includeThoughts"
          : "providerOptions.google-gemini.thinkingConfig";
      expectPreflightIssue(
        baseRequest({
          providerOptions: {
            "google-gemini": { thinkingConfig: thinkingConfig as never },
          },
        }),
        {
          path: expectedPath,
          code: "invalid_provider_options",
        },
      );
    }
  });

  it("rejects core budget conflicts, oversized budgets, and effort without explicit config", () => {
    expectPreflightIssue(
      baseRequest({
        generation: { reasoning: { budgetTokens: 512 } },
        providerOptions: {
          "google-gemini": { thinkingConfig: { thinkingBudget: 1024 } },
        },
      }),
      {
        path: "providerOptions.google-gemini.thinkingConfig.thinkingBudget",
        code: "invalid_request",
      },
    );
    expectPreflightIssue(
      baseRequest({
        generation: { reasoning: { budgetTokens: 512 } },
        providerOptions: {
          "google-gemini": { thinkingConfig: { thinkingBudget: -1 } },
        },
      }),
      {
        path: "providerOptions.google-gemini.thinkingConfig.thinkingBudget",
        code: "invalid_request",
      },
    );
    expectPreflightIssue(
      baseRequest({
        generation: {
          reasoning: {
            budgetTokens: MAX_GOOGLE_GEMINI_THINKING_BUDGET + 1,
          },
        },
      }),
      {
        path: "generation.reasoning.budgetTokens",
        code: "invalid_request",
      },
    );
    expectPreflightIssue(
      baseRequest({ generation: { reasoning: { effort: "high" } } }),
      {
        path: "generation.reasoning.effort",
        code: "unsupported_capability",
      },
    );
    expectPreflightIssue(
      baseRequest({
        generation: { reasoning: { effort: "high" } },
        providerOptions: { "google-gemini": { thinkingConfig: {} } },
      }),
      {
        path: "generation.reasoning.effort",
        code: "unsupported_capability",
      },
    );
    expectPreflightIssue(
      baseRequest({
        generation: { reasoning: { effort: "high" } },
        providerOptions: {
          "google-gemini": { thinkingConfig: { unknown: true } },
        },
      }),
      {
        path: "generation.reasoning.effort",
        code: "unsupported_capability",
      },
    );
    const explicitEffort = baseRequest({
      generation: { reasoning: { effort: "high" } },
      providerOptions: {
        "google-gemini": { thinkingConfig: { includeThoughts: true } },
      },
    });
    expect(preflightIssues(explicitEffort)).toEqual([]);
    expect(
      buildGoogleGeminiRequestBody(explicitEffort).generationConfig,
    ).toEqual({
      maxOutputTokens: 128,
      thinkingConfig: { includeThoughts: true },
    });
  });
});

describe("google-gemini thought signatures and summaries", () => {
  it("streams thought summaries in order with text and function calls", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              thoughtChunk("plan"),
              textChunk("answer"),
              functionCallChunk({ id: "call_1", name: "lookup", args: {} }),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server);
    const result = await collect(provider.stream(baseRequest()));
    expect(result.error).toBeUndefined();
    expect(result.events.map((event) => event.type)).toEqual([
      "reasoning_delta",
      "reasoning_end",
      "text_delta",
      "tool_call_delta",
      "tool_call_end",
      "done",
    ]);
    expect(result.events[0]).toEqual({
      type: "reasoning_delta",
      text: "plan",
    });
    expect(result.events[2]).toEqual({ type: "text_delta", text: "answer" });
    const done = result.events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      finishReason: "tool_calls",
      rawFinishReason: "STOP",
    });
  });

  it("attaches late thought signatures to the active part and starts new parts after empty text", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              thoughtChunk("first"),
              thoughtChunk("", "sig_late"),
              textChunk(""),
              thoughtChunk("second", "sig_second"),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server);
    const result = await collect(provider.stream(baseRequest()));
    expect(result.error).toBeUndefined();
    expect(result.events.slice(0, -1)).toEqual([
      { type: "reasoning_delta", text: "first" },
      { type: "reasoning_end" },
      { type: "reasoning_delta", text: "second" },
      { type: "reasoning_end" },
    ]);
    expect(result.events.at(-1)).toMatchObject({
      type: "done",
      finishReason: "stop",
      rawFinishReason: "STOP",
    });
    const done = result.events.at(-1);
    const metadata = done?.type === "done" ? done.providerMetadata : undefined;
    expect(metadata).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            partIndex: 0,
            partKind: "thought",
            signature: "sig_late",
          }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            partIndex: 1,
            partKind: "thought",
            signature: "sig_second",
          }),
        }),
      ]),
    );
  });

  it("records message-level thoughtSignature provenance entries on done", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              thoughtChunk("plan", "sig_thought"),
              textChunk("answer", "sig_text"),
              functionCallChunk(
                { id: "call_1", name: "lookup", args: { query: "a" } },
                "sig_call",
              ),
              finishChunk("STOP"),
            ],
          },
        },
      ],
    });
    const provider = await createFactoryProvider(server);
    const result = await collect(provider.stream(baseRequest()));
    expect(result.error).toBeUndefined();
    const done = result.events.at(-1);
    expect(done?.type).toBe("done");
    const metadata = done?.type === "done" ? done.providerMetadata : undefined;
    expect(metadata).toEqual(
      expect.arrayContaining([
        {
          adapter: "google-gemini",
          model: "gemini-test",
          connection: "primary",
          data: {
            kind: GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
            dialect: GOOGLE_GEMINI_THOUGHT_DIALECT_ID,
            apiVersion: "v1beta",
            partIndex: 0,
            partKind: "thought",
            signature: "sig_thought",
          },
        },
        {
          adapter: "google-gemini",
          model: "gemini-test",
          connection: "primary",
          data: {
            kind: GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
            dialect: GOOGLE_GEMINI_THOUGHT_DIALECT_ID,
            apiVersion: "v1beta",
            partIndex: 1,
            partKind: "text",
            signature: "sig_text",
          },
        },
        {
          adapter: "google-gemini",
          model: "gemini-test",
          connection: "primary",
          data: {
            kind: GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
            dialect: GOOGLE_GEMINI_THOUGHT_DIALECT_ID,
            apiVersion: "v1beta",
            partIndex: 2,
            partKind: "functionCall",
            signature: "sig_call",
          },
        },
      ]),
    );
    expect(
      metadata?.some(
        (entry) =>
          (entry.data as Record<string, unknown>).kind === "tool_call_id",
      ),
    ).toBe(true);
  });

  it("replays signed text, thought, and functionCall parts with exact provenance", () => {
    const metadata: ProviderMetadata = [
      {
        adapter: "google-gemini",
        model: "gemini-test",
        connection: "google-gemini",
        data: {
          kind: "tool_call_id",
          dialect: "google-gemini-tool-call-id",
          apiVersion: "v1beta",
          callIndex: 0,
          callId: "call_1",
          origin: "provider",
        },
      },
      ...signatureMetadata([
        {
          partIndex: 0,
          partKind: "thought",
          signature: "sig_thought",
        },
        { partIndex: 1, partKind: "text", signature: "sig_text" },
        {
          partIndex: 2,
          partKind: "functionCall",
          signature: "sig_call",
        },
      ]),
    ];
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "hello" }] },
          {
            role: "assistant",
            providerMetadata: metadata,
            parts: [
              { type: "reasoning", text: "hidden plan" },
              { type: "text", text: "answer" },
              {
                type: "tool_call",
                id: "call_1",
                name: "lookup",
                arguments: '{"query":"a"}',
              },
            ],
          },
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "found",
                isError: false,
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
          {
            text: "hidden plan",
            thought: true,
            thoughtSignature: "sig_thought",
          },
          { text: "answer", thoughtSignature: "sig_text" },
          {
            functionCall: {
              id: "call_1",
              name: "lookup",
              args: { query: "a" },
            },
            thoughtSignature: "sig_call",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_1",
              name: "lookup",
              response: { output: "found" },
            },
          },
        ],
      },
    ]);
  });

  it("keeps unsigned thought summaries display-only and never emits a signature sentinel", () => {
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        messages: [
          {
            role: "assistant",
            parts: [
              { type: "reasoning", text: "display-only secret thought" },
              { type: "text", text: "visible" },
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
              },
            ],
          },
        ],
      }),
    );
    expect(body.contents[0]).toEqual({
      role: "model",
      parts: [
        { text: "visible" },
        { functionCall: { name: "lookup", args: {} } },
      ],
    });
    expect(JSON.stringify(body)).not.toContain("display-only secret thought");
    expect(JSON.stringify(body)).not.toContain(
      "skip_thought_signature_validator",
    );
  });

  it("replays signed summary-only reasoning parts with their signature", () => {
    const body = buildGoogleGeminiRequestBody(
      baseRequest({
        messages: [
          {
            role: "assistant",
            providerMetadata: signatureMetadata([
              { partIndex: 0, partKind: "thought", signature: "sig_summary" },
            ]),
            parts: [{ type: "reasoning", summary: "plan summary" }],
          },
        ],
      }),
    );
    expect(body.contents).toEqual([
      {
        role: "model",
        parts: [
          {
            text: "plan summary",
            thought: true,
            thoughtSignature: "sig_summary",
          },
        ],
      },
    ]);
  });

  it("drops foreign, mismatched, unbound, malformed, conflict, and oversized metadata while preserving content", () => {
    const baseMessages = (
      providerMetadata: ProviderMetadata,
    ): ProviderRequest["messages"] => [
      {
        role: "assistant",
        providerMetadata,
        parts: [
          { type: "reasoning", text: "hidden" },
          { type: "text", text: "visible" },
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
          },
        ],
      },
    ];
    const entry = (
      overrides: Partial<{
        adapter: string;
        model: string;
        data: Record<string, unknown>;
      }>,
    ): ProviderMetadata[number] => ({
      adapter: overrides.adapter ?? target.adapter,
      model: overrides.model ?? target.model,
      data: {
        kind: GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
        dialect: GOOGLE_GEMINI_THOUGHT_DIALECT_ID,
        apiVersion: target.apiVersion,
        partIndex: 1,
        partKind: "text",
        signature: "sig",
        ...overrides.data,
      },
    });
    const cases: Array<{ name: string; metadata: ProviderMetadata }> = [
      {
        name: "foreign adapter",
        metadata: [
          entry({ adapter: "other-adapter" }),
          entry({
            adapter: "other-adapter",
            data: { partIndex: 0, partKind: "thought" },
          }),
        ],
      },
      {
        name: "mismatched model",
        metadata: [entry({ model: "other-model" })],
      },
      {
        name: "mismatched apiVersion",
        metadata: [entry({ data: { apiVersion: "v1" } })],
      },
      {
        name: "wrong dialect",
        metadata: [entry({ data: { dialect: "foreign" } })],
      },
      {
        name: "wrong kind",
        metadata: [entry({ data: { kind: "something_else" } })],
      },
      {
        name: "wrong partKind",
        metadata: [entry({ data: { partKind: "thought" } })],
      },
      {
        name: "malformed partIndex",
        metadata: [entry({ data: { partIndex: -1 } })],
      },
      {
        name: "empty signature",
        metadata: [entry({ data: { signature: "" } })],
      },
      {
        name: "signature sentinel",
        metadata: [
          entry({ data: { signature: "skip_thought_signature_validator" } }),
        ],
      },
      {
        name: "conflicting duplicate signatures",
        metadata: [
          entry({ data: { signature: "sig_one" } }),
          entry({ data: { signature: "sig_two" } }),
        ],
      },
      {
        name: "malformed entries",
        metadata: [
          { adapter: target.adapter, model: target.model, data: null as never },
          null as never,
        ],
      },
      {
        name: "oversized entry",
        metadata: [
          entry({
            data: {
              signature: `SECRET_SIG_${"x".repeat(300 * 1024)}`,
            },
          }),
        ],
      },
      {
        name: "message metadata over cap",
        metadata: [0, 1, 2, 3, 4].map((partIndex) =>
          entry({
            data: {
              partIndex,
              partKind: "text",
              signature: `SECRET_${"x".repeat(230 * 1024)}`,
            },
          }),
        ),
      },
    ];
    for (const scenario of cases) {
      const mapped = mapGoogleGeminiMessages(baseMessages(scenario.metadata), {
        target,
      });
      expect(mapped[0], scenario.name).toEqual({
        role: "model",
        parts: [
          { text: "visible" },
          { functionCall: { name: "lookup", args: {} } },
        ],
      });
      expect(JSON.stringify(mapped), scenario.name).not.toContain(
        "skip_thought_signature_validator",
      );
    }
    expect(
      mapGoogleGeminiMessages(
        baseMessages(
          signatureMetadata([
            { partIndex: 1, partKind: "text", signature: "sig" },
          ]),
        ),
        {},
      )[0],
    ).toEqual({
      role: "model",
      parts: [
        { text: "visible" },
        { functionCall: { name: "lookup", args: {} } },
      ],
    });
    const selected = signatureMetadata([
      { partIndex: 0, partKind: "thought", signature: "sig_thought" },
      { partIndex: 1, partKind: "text", signature: "sig_text" },
    ]);
    expect(
      selectGoogleGeminiThoughtSignature(selected, target, 0, "thought"),
    ).toBe("sig_thought");
    expect(
      selectGoogleGeminiThoughtSignature(selected, target, 1, "text"),
    ).toBe("sig_text");
    expect(
      selectGoogleGeminiThoughtSignature(selected, target, 2, "text"),
    ).toBeUndefined();
  });

  it("rejects duplicate, oversized, and malformed signature state as sanitized protocol errors", async () => {
    const large = `SECRET_SIG_${"s".repeat(300 * 1024)}`;
    const cases: Array<{
      name: string;
      events: MockSseEvent[];
      message: RegExp;
    }> = [
      {
        name: "duplicate merged text signature",
        events: [
          textChunk("a", "sig_one"),
          textChunk("b", "sig_two"),
          finishChunk("STOP"),
        ],
        message: /duplicate thoughtSignature/i,
      },
      {
        name: "duplicate merged thought signature",
        events: [
          thoughtChunk("a", "sig_one"),
          thoughtChunk("b", "sig_two"),
          finishChunk("STOP"),
        ],
        message: /duplicate thoughtSignature/i,
      },
      {
        name: "empty signature",
        events: [textChunk("a", ""), finishChunk("STOP")],
        message: /thoughtSignature/i,
      },
      {
        name: "signature sentinel",
        events: [
          textChunk("a", "skip_thought_signature_validator"),
          finishChunk("STOP"),
        ],
        message: /thoughtSignature/i,
      },
      {
        name: "signature without matching text",
        events: [textChunk("", "sig"), finishChunk("STOP")],
        message: /without a matching/i,
      },
      {
        name: "signature without matching thought",
        events: [thoughtChunk("", "sig"), finishChunk("STOP")],
        message: /without a matching/i,
      },
      {
        name: "signature without content metadata",
        events: [
          sseChunk({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ thoughtSignature: "sig" }],
                },
              },
            ],
          }),
          finishChunk("STOP"),
        ],
        message: /thoughtSignature.*metadata/i,
      },
      {
        name: "oversized signature metadata entry",
        events: [textChunk("a", large), finishChunk("STOP")],
        message: /maximum entry size/i,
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
      expect(inspect(result.error), scenario.name).not.toContain("SECRET_SIG");
    }
  }, 15_000);

  it("rejects signature metadata exceeding the message cap", async () => {
    const signature = `SECRET_SIG_${"z".repeat(240 * 1024)}`;
    const events: MockSseEvent[] = [
      textChunk("a", signature),
      functionCallChunk({ id: "c1", name: "lookup", args: {} }, signature),
      textChunk("b", signature),
      functionCallChunk({ id: "c2", name: "lookup", args: {} }, signature),
      textChunk("c", signature),
      finishChunk("STOP"),
    ];
    const server = await startServer({
      responses: [{ sse: { events } }],
    });
    const provider = await createFactoryProvider(server);
    const result = await collect(provider.stream(baseRequest()));
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((result.error as ProviderError).message).toMatch(
      /maximum response metadata size/i,
    );
    expect(inspect(result.error)).not.toContain("SECRET_SIG");
  }, 15_000);

  it("round-trips signed parts through the core agent loop", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              thoughtChunk("plan", "sig_thought"),
              textChunk("calling", "sig_text"),
              functionCallChunk(
                { id: "provider_call", name: "echo", args: { text: "b" } },
                "sig_call",
              ),
              finishChunk("STOP"),
            ],
          },
        },
        {
          sse: {
            events: [textChunk("done"), finishChunk("STOP")],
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
    const assistant = result.messages.find(
      (message) => message.role === "assistant",
    );
    expect(assistant?.providerMetadata).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            kind: GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
            partIndex: 0,
            partKind: "thought",
            signature: "sig_thought",
          }),
        }),
      ]),
    );
    expect(server.requests).toHaveLength(2);
    const replay = server.requests[1]?.json() as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    expect(replay.contents[1]?.parts).toEqual([
      {
        text: "plan",
        thought: true,
        thoughtSignature: "sig_thought",
      },
      { text: "calling", thoughtSignature: "sig_text" },
      {
        functionCall: {
          id: "provider_call",
          name: "echo",
          args: { text: "b" },
        },
        thoughtSignature: "sig_call",
      },
    ]);
  });
});
