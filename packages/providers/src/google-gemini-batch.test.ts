import { inspect } from "node:util";
import {
  MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  type ProviderBatchRequest,
  ProviderError,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { googleGeminiAdapterDefinition } from "./adapters/google-gemini.js";
import { resolveProviderAuthStrategy } from "./adapters/security.js";
import type {
  ProviderAdapterOperationContext,
  ProviderAuthStrategy,
} from "./adapters/types.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import { createProviderCredentialService } from "./credentials/index.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./execution/index.js";
import {
  buildGoogleGeminiBatchRequestBody,
  createGoogleGeminiRoutes,
  GOOGLE_GEMINI_CAPABILITIES,
  type GoogleGeminiFields,
  type GoogleGeminiRoutes,
  parseGoogleGeminiBatchJob,
  parseGoogleGeminiBatchResultEntries,
  parseGoogleGeminiBatchResults,
} from "./google-gemini.js";
import { ProviderFactory } from "./provider-factory.js";
import { FakeProviderKeychainBackend } from "./testing/credentials.js";
import { createManualProviderClock } from "./testing/manual-clock.js";
import {
  type MockProviderServer,
  startMockProviderServer,
} from "./testing/mock-server.js";
import type { ProviderTransportErrorMetadata } from "./transport/errors.js";

const SECRET = "gemini-batch-secret";
const batchMetadata: ProviderTransportErrorMetadata = {
  provider: "google-gemini",
  connection: "primary",
  model: "gemini-batch-model",
  attempt: 1,
  knownSecrets: [SECRET],
};

const tool = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object" as const,
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  readOnly: true,
};

const batchRequest: ProviderBatchRequest = {
  items: [
    {
      customId: "req-1",
      request: {
        system: "You are helpful.",
        messages: [
          { role: "user", parts: [{ type: "text", text: "hello" }] },
          { role: "assistant", parts: [{ type: "text", text: "hi" }] },
          { role: "user", parts: [{ type: "text", text: "again" }] },
        ],
        tools: [tool],
        toolChoice: "auto",
        maxOutputTokens: 64,
        temperature: 0.2,
        responseFormat: {
          type: "json_schema",
          name: "Answer",
          strict: true,
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
        },
        generation: {
          topP: 0.9,
          topK: 20,
          stop: ["END"],
          reasoning: { budgetTokens: 1024 },
        },
      },
    },
    {
      customId: "req-2",
      request: {
        messages: [{ role: "user", parts: [{ type: "text", text: "second" }] }],
        tools: [],
        maxOutputTokens: 32,
      },
    },
  ],
};

describe("google-gemini batch request builder", () => {
  it("builds bounded inline batch requests with the profile model injected", () => {
    const body = buildGoogleGeminiBatchRequestBody(batchRequest, {
      model: "gemini-batch-model",
      adapterName: "google-gemini",
      apiVersion: "v1beta",
    });
    expect(body.batch.inputConfig.requests.requests).toHaveLength(2);
    const first = body.batch.inputConfig.requests.requests[0];
    expect(first).toMatchObject({
      model: "models/gemini-batch-model",
      metadata: { custom_id: "req-1" },
      request: {
        systemInstruction: { parts: [{ text: "You are helpful." }] },
        contents: [
          { role: "user", parts: [{ text: "hello" }] },
          { role: "model", parts: [{ text: "hi" }] },
          { role: "user", parts: [{ text: "again" }] },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: "read_file",
                description: "Read a file.",
                parametersJsonSchema: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
              },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: {
          maxOutputTokens: 64,
          temperature: 0.2,
          topP: 0.9,
          topK: 20,
          stopSequences: ["END"],
          responseMimeType: "application/json",
          responseJsonSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
          thinkingConfig: { thinkingBudget: 1024 },
        },
      },
    });
    expect(first?.request).not.toHaveProperty("model");
    expect(body.batch.inputConfig.requests.requests[1]).toEqual({
      model: "models/gemini-batch-model",
      metadata: { custom_id: "req-2" },
      request: {
        contents: [{ role: "user", parts: [{ text: "second" }] }],
        generationConfig: { maxOutputTokens: 32 },
      },
    });
  });

  it("prefixes item preflight errors and enforces custom id and body bounds", () => {
    const invalid: ProviderBatchRequest = {
      items: [
        {
          customId: "req-1",
          request: {
            messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
            tools: [],
            n: 2,
          },
        },
      ],
    };
    let caught: unknown;
    try {
      buildGoogleGeminiBatchRequestBody(invalid, { model: "gemini-test" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect(
      (caught as ProviderRequestError).issues.some(
        (issue) => issue.path === "items.0.request.n",
      ),
    ).toBe(true);

    const duplicate: ProviderBatchRequest = {
      items: [
        {
          customId: "same",
          request: {
            messages: [{ role: "user", parts: [{ type: "text", text: "a" }] }],
            tools: [],
          },
        },
        {
          customId: "same",
          request: {
            messages: [{ role: "user", parts: [{ type: "text", text: "b" }] }],
            tools: [],
          },
        },
      ],
    };
    expect(() =>
      buildGoogleGeminiBatchRequestBody(duplicate, { model: "gemini-test" }),
    ).toThrow(ProviderRequestError);

    const tooLongId = "x".repeat(MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH + 1);
    expect(() =>
      buildGoogleGeminiBatchRequestBody(
        {
          items: [
            {
              customId: tooLongId,
              request: {
                messages: [
                  { role: "user", parts: [{ type: "text", text: "a" }] },
                ],
                tools: [],
              },
            },
          ],
        },
        { model: "gemini-test" },
      ),
    ).toThrow(ProviderRequestError);
  });

  it("maps media and cache options per item and enforces the 16 MiB body bound", () => {
    const body = buildGoogleGeminiBatchRequestBody(
      {
        items: [
          {
            customId: "media",
            request: {
              tools: [],
              messages: [
                {
                  role: "user",
                  parts: [
                    {
                      type: "text",
                      text: "describe",
                    },
                    {
                      type: "image",
                      source: {
                        type: "inline",
                        mediaType: "image/png",
                        base64: "aGVsbG8=",
                        bytes: 5,
                      },
                    },
                  ],
                },
              ],
            },
          },
          {
            customId: "cache",
            request: {
              tools: [],
              providerOptions: {
                "google-gemini": {
                  cachedContent: "cachedContents/abc123",
                },
              },
              messages: [
                {
                  role: "user",
                  parts: [{ type: "text", text: "cached" }],
                },
              ],
            },
          },
        ],
      },
      {
        model: "gemini-batch-model",
        baseURL: "https://proxy.example/gemini",
        apiVersion: "v1beta",
      },
    );
    expect(
      body.batch.inputConfig.requests.requests[0]?.request.contents,
    ).toEqual([
      {
        role: "user",
        parts: [
          { text: "describe" },
          { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
        ],
      },
    ]);
    expect(body.batch.inputConfig.requests.requests[1]?.request).toMatchObject({
      cachedContent: "cachedContents/abc123",
      contents: [{ role: "user", parts: [{ text: "cached" }] }],
    });

    const tooLargeLine: ProviderBatchRequest = {
      items: [
        {
          customId: "huge-line",
          request: {
            tools: [],
            messages: [
              {
                role: "user",
                parts: [
                  {
                    type: "text",
                    text: "x".repeat(MAX_PROVIDER_BATCH_LINE_BYTES),
                  },
                ],
              },
            ],
          },
        },
      ],
    };
    let lineError: unknown;
    try {
      buildGoogleGeminiBatchRequestBody(tooLargeLine, {
        model: "gemini-test",
      });
    } catch (error) {
      lineError = error;
    }
    expect(lineError).toBeInstanceOf(ProviderRequestError);
    expect((lineError as ProviderRequestError).issues[0]?.path).toBe("items.0");

    const tooLargeBody: ProviderBatchRequest = {
      items: Array.from({ length: 17 }, (_, index) => ({
        customId: `body-${index}`,
        request: {
          tools: [] as const,
          messages: [
            {
              role: "user" as const,
              parts: [
                {
                  type: "text" as const,
                  text: "x".repeat(1_000_000),
                },
              ],
            },
          ],
        },
      })),
    };
    let bodyError: unknown;
    try {
      buildGoogleGeminiBatchRequestBody(tooLargeBody, {
        model: "gemini-test",
      });
    } catch (error) {
      bodyError = error;
    }
    expect(bodyError).toBeInstanceOf(ProviderRequestError);
    expect((bodyError as ProviderRequestError).issues[0]?.path).toBe("items");
    expect((bodyError as ProviderRequestError).message).toContain(
      String(MAX_PROVIDER_BATCH_JSONL_BYTES),
    );
  });

  it("enforces the core 50,000 item limit before serialization", () => {
    const tooMany: ProviderBatchRequest = {
      items: Array.from(
        { length: MAX_PROVIDER_BATCH_ITEMS + 1 },
        (_, index) => ({
          customId: `c${index}`,
          request: {
            tools: [],
            messages: [
              {
                role: "user" as const,
                parts: [{ type: "text" as const, text: "x" }],
              },
            ],
          },
        }),
      ),
    };
    let caught: unknown;
    try {
      buildGoogleGeminiBatchRequestBody(tooMany, { model: "gemini-test" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect(
      (caught as ProviderRequestError).issues.some(
        (issue) => issue.path === "items",
      ),
    ).toBe(true);
  });
});

describe("google-gemini batch job normalization", () => {
  it("normalizes direct batch resources, states, counts, timestamps, ids, and errors", () => {
    const running = parseGoogleGeminiBatchJob(
      {
        name: "batches/batch_1",
        displayName: "my batch",
        model: "models/gemini-batch-model",
        state: "BATCH_STATE_RUNNING",
        createTime: "2025-01-01T00:00:00Z",
        expireTime: "2025-01-03T00:00:00Z",
        updateTime: "2025-01-01T00:01:00Z",
        output: { responsesFile: "files/out_1" },
        batchStats: {
          requestCount: "2",
          successfulRequestCount: "1",
          failedRequestCount: "0",
          pendingRequestCount: "1",
        },
        additive: "ignored",
      },
      batchMetadata,
    );
    expect(running).toEqual({
      id: "batch_1",
      status: "in_progress",
      outputFileId: "out_1",
      createdAt: Date.parse("2025-01-01T00:00:00Z"),
      expiresAt: Date.parse("2025-01-03T00:00:00Z"),
      requestCounts: {
        total: 2,
        completed: 1,
        failed: 0,
        processing: 1,
      },
    });

    expect(
      parseGoogleGeminiBatchJob(
        {
          name: "batches/batch_2",
          state: "BATCH_STATE_PENDING",
          batchStats: {
            requestCount: "2",
            successfulRequestCount: "0",
            failedRequestCount: "0",
            pendingRequestCount: "2",
          },
        },
        batchMetadata,
      ),
    ).toMatchObject({ id: "batch_2", status: "validating" });

    for (const state of [
      "BATCH_STATE_SUCCEEDED",
      "BATCH_STATE_PARTIALLY_SUCCEEDED",
    ]) {
      expect(
        parseGoogleGeminiBatchJob(
          {
            name: "batches/batch_done",
            state,
            completionTime: "2025-01-01T00:05:00Z",
            batchStats: {
              requestCount: "2",
              successfulRequestCount: "1",
              failedRequestCount: "1",
            },
          },
          batchMetadata,
        ),
      ).toMatchObject({
        id: "batch_done",
        status: "completed",
        completedAt: Date.parse("2025-01-01T00:05:00Z"),
        requestCounts: { total: 2, completed: 1, failed: 1 },
      });
    }

    expect(
      parseGoogleGeminiBatchJob(
        {
          name: "batches/batch_failed",
          state: "BATCH_STATE_FAILED",
          completionTime: "2025-01-01T00:06:00Z",
          error: {
            code: 9,
            status: "FAILED_PRECONDITION",
            message: `failed ${SECRET} ${"x".repeat(3_000)}`,
            details: [{ "@type": "ignored" }],
          },
        },
        batchMetadata,
      ),
    ).toMatchObject({
      id: "batch_failed",
      status: "failed",
      completedAt: Date.parse("2025-01-01T00:06:00Z"),
      failedAt: Date.parse("2025-01-01T00:06:00Z"),
      error: {
        code: "FAILED_PRECONDITION",
        message: expect.stringContaining("[REDACTED]"),
      },
    });
    const failed = parseGoogleGeminiBatchJob(
      {
        name: "batches/batch_failed",
        state: "BATCH_STATE_FAILED",
        error: { status: "FAILED_PRECONDITION", message: `failed ${SECRET}` },
      },
      batchMetadata,
    );
    expect(failed.error?.message).not.toContain(SECRET);
    expect((failed.error?.message ?? "").length).toBeLessThanOrEqual(2_000);

    expect(
      parseGoogleGeminiBatchJob(
        { name: "batches/batch_cancelled", state: "CANCELLED" },
        batchMetadata,
      ).status,
    ).toBe("cancelled");
    expect(
      parseGoogleGeminiBatchJob(
        { name: "batches/batch_expired", state: "BATCH_STATE_EXPIRED" },
        batchMetadata,
      ).status,
    ).toBe("expired");
  });

  it("normalizes operation wrappers and opaque resource names", () => {
    expect(
      parseGoogleGeminiBatchJob(
        {
          name: "operations/op_1",
          done: false,
          metadata: {
            batchName: "batches/batch_from_op",
            createTime: "2025-02-01T00:00:00Z",
          },
        },
        batchMetadata,
      ),
    ).toEqual({
      id: "batch_from_op",
      status: "validating",
      createdAt: Date.parse("2025-02-01T00:00:00Z"),
    });

    expect(
      parseGoogleGeminiBatchJob(
        {
          name: "models/gemini-batch-model/operations/op_2",
          done: true,
          response: {
            name: "batches/batch_done_op",
            state: "BATCH_STATE_SUCCEEDED",
            completionTime: "2025-02-01T00:02:00Z",
            batchStats: {
              requestCount: "1",
              successfulRequestCount: "1",
              failedRequestCount: "0",
              pendingRequestCount: "0",
            },
          },
        },
        batchMetadata,
      ),
    ).toEqual({
      id: "batch_done_op",
      status: "completed",
      completedAt: Date.parse("2025-02-01T00:02:00Z"),
      requestCounts: {
        total: 1,
        completed: 1,
        failed: 0,
        processing: 0,
      },
    });

    expect(
      parseGoogleGeminiBatchJob(
        {
          name: "operations/op_failed",
          done: true,
          metadata: { batchName: "batches/batch_failed_op" },
          error: { code: 13, message: `internal ${SECRET}` },
        },
        batchMetadata,
      ),
    ).toMatchObject({
      id: "batch_failed_op",
      status: "failed",
      error: { code: "13", message: "internal [REDACTED]" },
    });
  });

  it("fails closed on malformed jobs, counts, timestamps, errors, and ids", () => {
    const malformed: unknown[] = [
      null,
      "batch",
      [],
      {},
      { name: "batches/bad", state: "BATCH_STATE_UNSPECIFIED" },
      { name: "batches/bad", state: "UNKNOWN" },
      { name: "batches/bad", state: 1 },
      { name: "batches/../escape", state: "BATCH_STATE_PENDING" },
      { name: "files/bad", state: "BATCH_STATE_PENDING" },
      { name: "operations/bad/extra", state: "BATCH_STATE_PENDING" },
      { state: "BATCH_STATE_PENDING" },
      {
        name: "batches/bad",
        state: "BATCH_STATE_RUNNING",
        batchStats: {},
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_RUNNING",
        batchStats: {
          requestCount: "1",
          successfulRequestCount: "0",
          failedRequestCount: "0",
          pendingRequestCount: 1,
        },
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_RUNNING",
        batchStats: {
          requestCount: "1",
          successfulRequestCount: "-1",
          failedRequestCount: "0",
        },
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_RUNNING",
        batchStats: {
          requestCount: "1",
          successfulRequestCount: "0",
          failedRequestCount: "0",
          pendingRequestCount: "99999999999999999999999",
        },
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_RUNNING",
        createTime: "not-a-timestamp",
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_FAILED",
        error: "bad",
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_FAILED",
        error: { message: 42 },
      },
      {
        name: "batches/bad",
        state: "BATCH_STATE_RUNNING",
        output: { responsesFile: "files/../escape" },
      },
      {
        name: "operations/op",
        done: "no",
        metadata: { batchName: "batches/bad" },
      },
      {
        name: "operations/op",
        done: true,
        metadata: { batchName: "batches/bad" },
      },
      {
        name: "operations/op",
        done: true,
        response: "bad",
      },
    ];
    for (const payload of malformed) {
      let caught: unknown;
      try {
        parseGoogleGeminiBatchJob(payload, batchMetadata);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(payload)).toBeInstanceOf(ProviderError);
      expect(caught, JSON.stringify(payload)).toMatchObject({
        category: "protocol",
        retryable: false,
      });
      expect(JSON.stringify(caught), JSON.stringify(payload)).not.toContain(
        SECRET,
      );
    }
  });
});

function succeededEntry(
  customId = "req-1",
  response: unknown = succeededResponse(),
): Record<string, unknown> {
  return {
    metadata: { custom_id: customId, extra: "ignored" },
    response,
  };
}

function succeededResponse(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    candidates: [
      {
        index: 0,
        content: {
          role: "model",
          parts: [
            {
              text: "plan ",
              thought: true,
              thoughtSignature: "opaque-thought-sig",
            },
            { text: "more", thought: true },
            { text: "Hel", thoughtSignature: "opaque-text-sig" },
            { text: "lo" },
            {
              functionCall: {
                id: "call_1",
                name: "read_file",
                args: { path: "a.txt" },
              },
              thoughtSignature: "opaque-fc-sig",
            },
            { functionCall: { name: "list_files", args: {} } },
          ],
        },
        groundingMetadata: {
          groundingChunks: [
            { web: { uri: "https://example.com/a", title: "A" } },
          ],
          groundingSupports: [
            {
              segment: { partIndex: 2, startIndex: 0, endIndex: 3 },
              groundingChunkIndices: [0],
            },
          ],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
      thoughtsTokenCount: 2,
      cachedContentTokenCount: 3,
      toolUsePromptTokenCount: 1,
    },
    unknownAdditive: true,
    ...overrides,
  };
}

function protocolErrorFrom(
  parse: () => unknown,
  label: string,
  secrets: readonly string[] = [SECRET],
): ProviderError {
  let caught: unknown;
  try {
    parse();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(ProviderError);
  expect(caught, label).toMatchObject({
    category: "protocol",
    retryable: false,
  });
  const rendered = inspect(caught);
  for (const secret of secrets) {
    expect(rendered, label).not.toContain(secret);
  }
  return caught as ProviderError;
}

describe("google-gemini batch result normalization", () => {
  it("normalizes succeeded completions and sanitizes failed entries", () => {
    const results = parseGoogleGeminiBatchResultEntries(
      [
        succeededEntry(),
        {
          metadata: { custom_id: "req-2" },
          error: {
            code: 1,
            status: "CANCELLED",
            message: `cancelled ${SECRET}`,
            details: [],
          },
        },
        {
          metadata: { custom_id: "req-3" },
          error: { code: 4, status: "EXPIRED", message: `${SECRET} expired` },
        },
        {
          metadata: { custom_id: "req-4" },
          error: {},
        },
        {
          metadata: { custom_id: "req-5" },
          response: { promptFeedback: { blockReason: "SAFETY" } },
        },
        {
          metadata: { custom_id: "req-6" },
          error: { code: 4, message: "" },
        },
      ],
      batchMetadata,
    );
    expect(results.results).toHaveLength(6);
    expect(results.results[0]).toEqual({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "Hello",
        reasoning: "plan more",
        citations: [
          {
            url: "https://example.com/a",
            title: "A",
            startIndex: 0,
            endIndex: 3,
          },
        ],
        toolCalls: [
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: '{"path":"a.txt"}',
          },
          {
            type: "tool_call",
            id: "google-gemini-call-1",
            name: "list_files",
            arguments: "{}",
          },
        ],
        finishReason: "tool_calls",
        rawFinishReason: "STOP",
        usage: {
          inputTokens: 11,
          outputTokens: 7,
          totalTokens: 15,
          cacheReadInputTokens: 3,
          reasoningTokens: 2,
          source: "provider",
        },
      },
    });
    const serialized = JSON.stringify(results);
    for (const opaque of [
      "opaque-thought-sig",
      "opaque-text-sig",
      "opaque-fc-sig",
      "providerMetadata",
      SECRET,
    ]) {
      expect(serialized).not.toContain(opaque);
    }
    expect(results.results[1]).toEqual({
      customId: "req-2",
      status: "error",
      error: {
        code: "CANCELLED",
        message: "cancelled [REDACTED]",
      },
    });
    expect(results.results[2]).toEqual({
      customId: "req-3",
      status: "error",
      error: {
        code: "EXPIRED",
        message: "[REDACTED] expired",
      },
    });
    expect(results.results[3]).toEqual({
      customId: "req-4",
      status: "error",
      error: {
        code: "batch_item_failed",
        message: "Batch item failed.",
      },
    });
    expect(results.results[4]).toEqual({
      customId: "req-5",
      status: "succeeded",
      response: {
        text: "",
        toolCalls: [],
        finishReason: "content_filter",
        rawFinishReason: "SAFETY",
      },
    });
    expect(results.results[5]).toEqual({
      customId: "req-6",
      status: "error",
      error: { code: "4", message: "Batch item expired." },
    });
  });

  it("enforces result entry count limits for inline and JSONL inputs", () => {
    const entries = Array.from({ length: 3 }, (_, index) =>
      succeededEntry(`req-${index}`),
    );
    protocolErrorFrom(
      () =>
        parseGoogleGeminiBatchResultEntries(entries, batchMetadata, {
          maxItems: 2,
        }),
      "inline maxItems",
    );
    const lines = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    protocolErrorFrom(
      () =>
        parseGoogleGeminiBatchResults(lines, batchMetadata, { maxItems: 2 }),
      "jsonl maxItems",
    );
    expect(
      parseGoogleGeminiBatchResultEntries(entries, batchMetadata, {
        maxItems: 3,
      }).results,
    ).toHaveLength(3);
  });

  it("parses bounded result JSONL and fails closed on malformed lines and duplicate metadata ids", () => {
    const text = `${JSON.stringify(succeededEntry())}\n\n${JSON.stringify({
      metadata: { custom_id: "req-2" },
      error: { status: "INTERNAL", message: "failed" },
    })}\n`;
    const parsed = parseGoogleGeminiBatchResults(text, batchMetadata);
    expect(parsed.results.map((result) => result.customId)).toEqual([
      "req-1",
      "req-2",
    ]);

    for (const [label, line] of [
      ["not object", "[]"],
      ["missing metadata", JSON.stringify({ response: {} })],
      ["metadata not object", JSON.stringify({ metadata: [] })],
      ["missing custom_id", JSON.stringify({ metadata: {}, response: {} })],
      [
        "invalid custom_id",
        JSON.stringify({ metadata: { custom_id: "bad\nid" }, response: {} }),
      ],
      [
        "long custom_id",
        JSON.stringify({
          metadata: {
            custom_id: "x".repeat(MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH + 1),
          },
          response: {},
        }),
      ],
      [
        "ambiguous outcome",
        JSON.stringify({
          metadata: { custom_id: "x" },
          response: {},
          error: {},
        }),
      ],
      ["missing outcome", JSON.stringify({ metadata: { custom_id: "x" } })],
      [
        "malformed error",
        JSON.stringify({ metadata: { custom_id: "x" }, error: "bad" }),
      ],
      [
        "malformed error code",
        JSON.stringify({
          metadata: { custom_id: "x" },
          error: { code: "1" },
        }),
      ],
      [
        "malformed error message",
        JSON.stringify({
          metadata: { custom_id: "x" },
          error: { message: 42 },
        }),
      ],
      [
        "malformed response",
        JSON.stringify({ metadata: { custom_id: "x" }, response: [] }),
      ],
    ] as const) {
      protocolErrorFrom(
        () => parseGoogleGeminiBatchResults(`${line}\n`, batchMetadata),
        label,
      );
    }
    protocolErrorFrom(
      () =>
        parseGoogleGeminiBatchResults(
          `${JSON.stringify(succeededEntry("dup"))}\n${JSON.stringify(
            succeededEntry("dup"),
          )}\n`,
          batchMetadata,
        ),
      "duplicate custom ids",
    );
    protocolErrorFrom(
      () => parseGoogleGeminiBatchResults("{not json}\n", batchMetadata),
      "invalid JSON",
    );
    protocolErrorFrom(
      () =>
        parseGoogleGeminiBatchResults(
          `${"x".repeat(MAX_PROVIDER_BATCH_LINE_BYTES + 1)}\n`,
          batchMetadata,
        ),
      "oversized line",
      [],
    );
    protocolErrorFrom(
      () =>
        parseGoogleGeminiBatchResults(
          "x".repeat(MAX_PROVIDER_BATCH_RESULT_BYTES + 1),
          batchMetadata,
        ),
      "oversized result body",
      [],
    );
  });

  it("fails closed on malformed succeeded GenerateContentResponse bodies", () => {
    const cases: Array<{ name: string; response: unknown }> = [
      { name: "non-object", response: "bad" },
      { name: "candidates missing", response: {} },
      { name: "candidates not array", response: { candidates: {} } },
      {
        name: "multiple candidates",
        response: {
          candidates: [
            { finishReason: "STOP", content: { parts: [] } },
            { finishReason: "STOP", content: { parts: [] } },
          ],
        },
      },
      {
        name: "candidate non-object",
        response: { candidates: [null] },
      },
      {
        name: "candidate index",
        response: {
          candidates: [
            { index: 1, finishReason: "STOP", content: { parts: [] } },
          ],
        },
      },
      {
        name: "missing finish",
        response: { candidates: [{ content: { parts: [] } }] },
      },
      {
        name: "unknown finish",
        response: {
          candidates: [{ finishReason: "MYSTERY", content: { parts: [] } }],
        },
      },
      {
        name: "content not object",
        response: {
          candidates: [{ finishReason: "STOP", content: "bad" }],
        },
      },
      {
        name: "content role",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: { role: "user", parts: [] },
            },
          ],
        },
      },
      {
        name: "parts not array",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: { role: "model", parts: {} },
            },
          ],
        },
      },
      {
        name: "part non-object",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: { role: "model", parts: [null] },
            },
          ],
        },
      },
      {
        name: "part both text and call",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  {
                    text: "x",
                    functionCall: { name: "read_file", args: {} },
                  },
                ],
              },
            },
          ],
        },
      },
      {
        name: "thought function call",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  {
                    thought: true,
                    functionCall: { name: "read_file", args: {} },
                  },
                ],
              },
            },
          ],
        },
      },
      {
        name: "invalid function name",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [{ functionCall: { name: "bad name", args: {} } }],
              },
            },
          ],
        },
      },
      {
        name: "malformed signature",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [{ text: "x", thoughtSignature: " " }],
              },
            },
          ],
        },
      },
      {
        name: "duplicate function ids",
        response: {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: { id: "dup", name: "read_file", args: {} },
                  },
                  {
                    functionCall: { id: "dup", name: "read_file", args: {} },
                  },
                ],
              },
            },
          ],
        },
      },
      {
        name: "conflicting prompt block and candidate",
        response: {
          promptFeedback: { blockReason: "SAFETY" },
          candidates: [{ finishReason: "STOP", content: { parts: [] } }],
        },
      },
      {
        name: "malformed prompt feedback",
        response: { promptFeedback: "blocked" },
      },
      {
        name: "malformed usage",
        response: {
          candidates: [{ finishReason: "STOP", content: { parts: [] } }],
          usageMetadata: { promptTokenCount: -1 },
        },
      },
    ];
    for (const testCase of cases) {
      protocolErrorFrom(
        () =>
          parseGoogleGeminiBatchResultEntries(
            [succeededEntry("x", testCase.response)],
            batchMetadata,
          ),
        testCase.name,
      );
    }
  });
});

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

function configFor(
  baseURL: string,
  connectionExtra: Record<string, unknown> = {},
  mainProfileOverrides: Record<string, unknown> = {},
) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL,
          headers: { "X-Custom": "yes" },
          ...connectionExtra,
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "gemini-batch-model",
          ...mainProfileOverrides,
        },
      },
    },
    { env: { GEMINI_API_KEY: "factory-secret" } },
  ).config;
}

function createFactory(
  server: MockProviderServer,
  options: {
    connectionExtra?: Record<string, unknown>;
    mainProfileOverrides?: Record<string, unknown>;
    executeRuntime?: boolean;
  } = {},
): { factory: ProviderFactory; observations: ProviderAttemptObservation[] } {
  const observations: ProviderAttemptObservation[] = [];
  const runtime = new ProviderExecutionRuntime({
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
    },
  });
  const factory = new ProviderFactory({
    config: configFor(
      `${server.url}/proxy/`,
      options.connectionExtra ?? { limits: { rateLimit: null } },
      options.mainProfileOverrides ?? {},
    ),
    env: { GEMINI_API_KEY: "factory-secret" },
    ...(options.executeRuntime !== false ? { executionRuntime: runtime } : {}),
  });
  return { factory, observations };
}

function completedInlineBatchPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: "batches/batch_1",
    displayName: "inline batch",
    model: "models/gemini-batch-model",
    state: "BATCH_STATE_PARTIALLY_SUCCEEDED",
    createTime: "2025-01-01T00:00:00Z",
    completionTime: "2025-01-01T00:05:00Z",
    output: {
      inlinedResponses: {
        inlinedResponses: [
          succeededEntry(),
          {
            metadata: { custom_id: "req-2" },
            error: {
              code: 1,
              status: "CANCELLED",
              message: "cancelled factory-secret",
            },
          },
        ],
      },
    },
    batchStats: {
      requestCount: "2",
      successfulRequestCount: "1",
      failedRequestCount: "1",
      pendingRequestCount: "0",
    },
    ...overrides,
  };
}

describe("google-gemini batch lifecycle", () => {
  it("runs submit, get, list, cancel, inline download, and file download through ProviderFactory", async () => {
    const server = await startServer({
      responses: [
        {
          json: {
            name: "operations/op_create",
            done: false,
            metadata: {
              batchName: "batches/batch_1",
              createTime: "2025-01-01T00:00:00Z",
            },
          },
        },
        { json: completedInlineBatchPayload() },
        {
          json: {
            batches: [
              {
                name: "batches/batch_1",
                state: "BATCH_STATE_RUNNING",
                createTime: "2025-01-01T00:00:00Z",
                batchStats: {
                  requestCount: "2",
                  successfulRequestCount: "1",
                  failedRequestCount: "0",
                  pendingRequestCount: "1",
                },
              },
            ],
            nextPageToken: "opaque:next/cursor+value",
            unreachable: [],
          },
        },
        {
          json: {
            name: "batches/batch_1",
            state: "BATCH_STATE_CANCELLED",
            createTime: "2025-01-01T00:00:00Z",
            completionTime: "2025-01-01T00:01:00Z",
            batchStats: {
              requestCount: "2",
              successfulRequestCount: "1",
              failedRequestCount: "0",
              pendingRequestCount: "0",
            },
          },
        },
        { json: completedInlineBatchPayload() },
        {
          headers: { "content-type": "application/json" },
          body: `${JSON.stringify(succeededEntry())}\n${JSON.stringify({
            metadata: { custom_id: "req-2" },
            error: { status: "CANCELLED", message: "cancelled factory-secret" },
          })}\n`,
        },
      ],
    });
    const { factory, observations } = createFactory(server);

    const submitted = await factory.submitBatch("main", batchRequest);
    expect(submitted).toEqual({
      id: "batch_1",
      status: "validating",
      createdAt: Date.parse("2025-01-01T00:00:00Z"),
    });
    expect(server.requests[0]?.method).toBe("POST");
    expect(server.requests[0]?.path).toBe(
      "/proxy/v1beta/models/gemini-batch-model:batchGenerateContent",
    );
    expect(server.requests[0]?.header("x-goog-api-key")).toBe("factory-secret");
    expect(server.requests[0]?.header("x-custom")).toBe("yes");
    expect(server.requests[0]?.header("content-type")).toBe("application/json");
    expect(server.requests[0]?.header("accept")).toBe("application/json");
    const createBody = server.requests[0]?.json() as {
      batch: {
        inputConfig: {
          requests: {
            requests: Array<{
              model: string;
              metadata: { custom_id: string };
              request: Record<string, unknown>;
            }>;
          };
        };
      };
    };
    expect(createBody.batch.inputConfig.requests.requests).toHaveLength(2);
    expect(createBody.batch.inputConfig.requests.requests[0]?.model).toBe(
      "models/gemini-batch-model",
    );
    expect(createBody.batch.inputConfig.requests.requests[0]?.metadata).toEqual(
      { custom_id: "req-1" },
    );
    expect(
      createBody.batch.inputConfig.requests.requests[0]?.request,
    ).toMatchObject({
      systemInstruction: { parts: [{ text: "You are helpful." }] },
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "hi" }] },
        { role: "user", parts: [{ text: "again" }] },
      ],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      generationConfig: {
        maxOutputTokens: 64,
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    });
    expect(
      createBody.batch.inputConfig.requests.requests[0]?.request,
    ).not.toHaveProperty("model");
    expect(createBody.batch.inputConfig.requests.requests[1]?.model).toBe(
      "models/gemini-batch-model",
    );
    expect(createBody.batch.inputConfig.requests.requests[1]?.metadata).toEqual(
      { custom_id: "req-2" },
    );

    const retrieved = await factory.getBatch("main", "batch_1");
    expect(server.requests[1]?.method).toBe("GET");
    expect(server.requests[1]?.path).toBe("/proxy/v1beta/batches/batch_1");
    expect(retrieved).toEqual({
      id: "batch_1",
      status: "completed",
      createdAt: Date.parse("2025-01-01T00:00:00Z"),
      completedAt: Date.parse("2025-01-01T00:05:00Z"),
      requestCounts: {
        total: 2,
        completed: 1,
        failed: 1,
        processing: 0,
      },
    });

    const listed = await factory.listBatches("main", {
      limit: 2,
      cursor: "cursor:prev",
    });
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/proxy/v1beta/batches");
    expect(server.requests[2]?.query).toBe(
      "pageSize=2&pageToken=cursor%3Aprev",
    );
    expect(listed).toEqual({
      jobs: [
        {
          id: "batch_1",
          status: "in_progress",
          createdAt: Date.parse("2025-01-01T00:00:00Z"),
          requestCounts: {
            total: 2,
            completed: 1,
            failed: 0,
            processing: 1,
          },
        },
      ],
      nextCursor: "opaque:next/cursor+value",
    });

    const cancelled = await factory.cancelBatch("main", "batch_1");
    expect(server.requests[3]?.method).toBe("POST");
    expect(server.requests[3]?.path).toBe(
      "/proxy/v1beta/batches/batch_1:cancel",
    );
    expect(server.requests[3]?.header("content-type")).toBeUndefined();
    expect(cancelled).toMatchObject({
      id: "batch_1",
      status: "cancelled",
      completedAt: Date.parse("2025-01-01T00:01:00Z"),
    });

    const inlineResults = await factory.downloadBatchResults("main", {
      kind: "batch",
      id: "batch_1",
    });
    expect(server.requests[4]?.method).toBe("GET");
    expect(server.requests[4]?.path).toBe("/proxy/v1beta/batches/batch_1");
    expect(inlineResults.results.map((result) => result.customId)).toEqual([
      "req-1",
      "req-2",
    ]);
    expect(inlineResults.results[0]).toMatchObject({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "Hello",
        reasoning: "plan more",
        finishReason: "tool_calls",
      },
    });
    expect(inlineResults.results[1]).toEqual({
      customId: "req-2",
      status: "error",
      error: { code: "CANCELLED", message: "cancelled [REDACTED]" },
    });

    const fileResults = await factory.downloadBatchResults("main", {
      kind: "file",
      id: "out_1",
    });
    expect(server.requests[5]?.method).toBe("GET");
    expect(server.requests[5]?.path).toBe("/proxy/v1beta/files/out_1:download");
    expect(server.requests[5]?.query).toBe("alt=media");
    expect(fileResults.results.map((result) => result.customId)).toEqual([
      "req-1",
      "req-2",
    ]);
    expect(fileResults.results[1]).toEqual({
      customId: "req-2",
      status: "error",
      error: { code: "CANCELLED", message: "cancelled [REDACTED]" },
    });
    expect(server.requests).toHaveLength(6);
    expect(observations.map((entry) => entry.operation)).toEqual([
      "batch_submit",
      "batch_status",
      "batch_list",
      "batch_cancel",
      "batch_file_download",
      "batch_file_download",
    ]);
    expect(observations.every((entry) => entry.outcome === "success")).toBe(
      true,
    );
    const serialized = JSON.stringify([
      submitted,
      retrieved,
      listed,
      cancelled,
      inlineResults,
      fileResults,
    ]);
    expect(serialized).not.toContain(SECRET);
  });

  it("rejects invalid requests, ids, refs, list options, capabilities, and credentials before network", async () => {
    const server = await startServer({
      defaultResponse: {
        json: { name: "batches/unexpected", state: "BATCH_STATE_PENDING" },
      },
    });
    const { factory } = createFactory(server);
    const submitCases: Array<{
      readonly request: unknown;
      readonly path: string;
    }> = [
      {
        request: {
          items: [
            {
              customId: "req-1",
              request: {
                model: "gemini-other",
                tools: [],
                messages: [
                  { role: "user", parts: [{ type: "text", text: "hi" }] },
                ],
              },
            },
          ],
        },
        path: "items.0.request.model",
      },
      {
        request: {
          items: [
            {
              customId: "req-1",
              request: {
                signal: new AbortController().signal,
                tools: [],
                messages: [
                  { role: "user", parts: [{ type: "text", text: "hi" }] },
                ],
              },
            },
          ],
        },
        path: "items.0.request.signal",
      },
      {
        request: {
          items: [
            {
              customId: "same",
              request: {
                tools: [],
                messages: [
                  { role: "user", parts: [{ type: "text", text: "a" }] },
                ],
              },
            },
            {
              customId: "same",
              request: {
                tools: [],
                messages: [
                  { role: "user", parts: [{ type: "text", text: "b" }] },
                ],
              },
            },
          ],
        },
        path: "items.1.customId",
      },
      {
        request: {
          items: [
            {
              customId: "req-1",
              request: {
                tools: [],
                parallelToolCalls: false,
                messages: [
                  { role: "user", parts: [{ type: "text", text: "hi" }] },
                ],
              },
            },
          ],
        },
        path: "items.0.request.parallelToolCalls",
      },
    ];
    for (const scenario of submitCases) {
      const caught = await factory
        .submitBatch("main", scenario.request as ProviderBatchRequest)
        .catch((error: unknown) => error);
      expect(caught, scenario.path).toBeInstanceOf(ProviderRequestError);
      expect(
        (caught as ProviderRequestError).issues.some(
          (issue) => issue.path === scenario.path,
        ),
        scenario.path,
      ).toBe(true);
    }
    const listCases: Array<{
      readonly request: Record<string, unknown>;
      readonly path: string;
    }> = [
      { request: { limit: 0 }, path: "limit" },
      { request: { limit: 101 }, path: "limit" },
      { request: { after: "../escape" }, path: "after" },
      { request: { after: "batch_1" }, path: "after" },
      { request: { cursor: "bad\ncursor" }, path: "cursor" },
      { request: { cursor: "" }, path: "cursor" },
      { request: { after: "batch_1", cursor: "cursor_1" }, path: "cursor" },
    ];
    for (const scenario of listCases) {
      const caught = await factory
        .listBatches("main", scenario.request)
        .catch((error: unknown) => error);
      expect(caught, scenario.path).toBeInstanceOf(ProviderRequestError);
      expect(
        (caught as ProviderRequestError).issues.some(
          (issue) => issue.path === scenario.path,
        ),
        scenario.path,
      ).toBe(true);
    }
    const requestCases: Array<{
      readonly name: string;
      readonly run: () => Promise<unknown>;
      readonly expected: "request" | "provider";
      readonly path?: string;
    }> = [
      {
        name: "get bad id",
        run: () => factory.getBatch("main", "../escape"),
        expected: "request",
        path: "batchId",
      },
      {
        name: "cancel bad id",
        run: () => factory.cancelBatch("main", "bad id"),
        expected: "request",
        path: "batchId",
      },
      {
        name: "download bad kind",
        run: () =>
          factory.downloadBatchResults("main", {
            kind: "other",
            id: "x",
          } as never),
        expected: "request",
        path: "resultRef.kind",
      },
      {
        name: "download bad batch id",
        run: () =>
          factory.downloadBatchResults("main", {
            kind: "batch",
            id: "../escape",
          }),
        expected: "request",
        path: "resultRef.id",
      },
      {
        name: "download bad file id",
        run: () =>
          factory.downloadBatchResults("main", {
            kind: "file",
            id: "../escape",
          }),
        expected: "request",
        path: "resultRef.id",
      },
    ];
    for (const scenario of requestCases) {
      const caught = await scenario.run().catch((error: unknown) => error);
      if (scenario.expected === "request") {
        expect(caught, scenario.name).toBeInstanceOf(ProviderRequestError);
        expect(
          (caught as ProviderRequestError).issues.some(
            (issue) => issue.path === scenario.path,
          ),
          scenario.name,
        ).toBe(true);
      } else {
        expect(caught, scenario.name).toBeInstanceOf(ProviderError);
      }
    }

    const narrowedFactory = createFactory(server, {
      mainProfileOverrides: { capabilityOverrides: { batch: false } },
    }).factory;
    const narrowedSubmit = await narrowedFactory
      .submitBatch("main", batchRequest)
      .catch((error: unknown) => error);
    expect(narrowedSubmit).toBeInstanceOf(ProviderRequestError);
    expect(
      (narrowedSubmit as ProviderRequestError).issues.some(
        (issue) =>
          issue.path === "batch" && issue.code === "unsupported_capability",
      ),
    ).toBe(true);
    for (const operation of [
      narrowedFactory.getBatch("main", "batch_1"),
      narrowedFactory.listBatches("main", {}),
      narrowedFactory.cancelBatch("main", "batch_1"),
      narrowedFactory.downloadBatchResults("main", {
        kind: "batch",
        id: "batch_1",
      }),
    ]) {
      const caught = await operation.catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({
        category: "unsupported_capability",
        retryable: false,
      });
    }

    const credentialResolver = createProviderCredentialService({
      env: {},
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const missingFactory = new ProviderFactory({
      config: configFor(`${server.url}/proxy/`),
      env: {},
      credentialResolver,
    });
    const missingCredential = await missingFactory
      .getBatch("main", "batch_1")
      .catch((error: unknown) => error);
    expect(missingCredential).toBeInstanceOf(ProviderError);
    expect(missingCredential).toMatchObject({
      category: "credential",
      retryable: false,
    });

    const auth = resolveProviderAuthStrategy("x-goog-api-key");
    if (auth === undefined) {
      throw new Error("Expected x-goog-api-key auth strategy.");
    }
    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("Expected bearer auth strategy.");
    }
    const directContext: ProviderAdapterOperationContext<GoogleGeminiFields> = {
      connectionName: "primary",
      baseURL: server.url,
      fields: {},
      headers: {},
      auth,
      credential: "factory-secret",
      attempt: {
        attempt: 1,
        signal: new AbortController().signal,
        reportResponseStart() {},
        reportActivity() {},
      },
      model: "gemini-batch-model",
      capabilities: GOOGLE_GEMINI_CAPABILITIES,
    };
    const getBatch = googleGeminiAdapterDefinition.getBatch;
    if (getBatch === undefined) {
      throw new Error("Expected Gemini getBatch hook.");
    }
    const badAuth = await getBatch(
      { ...directContext, auth: bearer as ProviderAuthStrategy },
      "batch_1",
    ).catch((error: unknown) => error);
    expect(badAuth).toMatchObject({ name: "ConfigError" });
    const reservedHeader = await getBatch(
      { ...directContext, headers: { "x-goog-api-key": "leak" } },
      "batch_1",
    ).catch((error: unknown) => error);
    expect(reservedHeader).toMatchObject({ name: "ConfigError" });
    const disabledCapability = await getBatch(
      {
        ...directContext,
        capabilities: { ...GOOGLE_GEMINI_CAPABILITIES, batch: false },
      },
      "batch_1",
    ).catch((error: unknown) => error);
    expect(disabledCapability).toMatchObject({
      category: "unsupported_capability",
    });
    expect(server.requests).toHaveLength(0);
  });

  it("polls with shared runtime timers and fails closed on terminal states", async () => {
    const server = await startServer({
      responses: [
        { json: { name: "batches/batch_poll", state: "PENDING" } },
        { json: { name: "batches/batch_poll", state: "RUNNING" } },
        { json: { name: "batches/batch_poll", state: "SUCCEEDED" } },
      ],
    });
    const clock = createManualProviderClock();
    const observations: ProviderAttemptObservation[] = [];
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: {
        onAttempt(observation) {
          observations.push(observation);
        },
      },
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/proxy/`),
      env: { GEMINI_API_KEY: "factory-secret" },
      executionRuntime: runtime,
    });
    const seen: string[] = [];
    const pending = factory.waitForBatch("main", "batch_poll", {
      pollIntervalMs: 500,
      onJob: (job) => seen.push(job.status),
    });
    await waitUntil(() => clock.pendingTimerCount() === 1);
    expect(server.requests).toHaveLength(1);
    clock.advanceBy(500);
    await waitUntil(() => clock.pendingTimerCount() === 1);
    expect(server.requests).toHaveLength(2);
    clock.advanceBy(500);
    await expect(pending).resolves.toMatchObject({
      id: "batch_poll",
      status: "completed",
    });
    expect(server.requests).toHaveLength(3);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(seen).toEqual(["validating", "in_progress", "completed"]);
    expect(observations.map((entry) => entry.operation)).toEqual([
      "batch_status",
      "batch_status",
      "batch_status",
    ]);

    const terminalCases = [
      {
        state: "BATCH_STATE_FAILED",
        error: {
          code: 13,
          status: "INTERNAL",
          message: `factory-secret ${"x".repeat(3_000)}`,
        },
        category: "batch",
      },
      {
        state: "BATCH_STATE_EXPIRED",
        error: undefined,
        category: "batch",
      },
      {
        state: "BATCH_STATE_CANCELLED",
        error: undefined,
        category: "cancelled",
      },
    ] as const;
    for (const entry of terminalCases) {
      const failureServer = await startServer({
        responses: [
          {
            json: {
              name: "batches/batch_terminal",
              state: entry.state,
              completionTime: "2025-01-01T00:05:00Z",
              ...(entry.error !== undefined ? { error: entry.error } : {}),
            },
          },
        ],
      });
      const failureFactory = new ProviderFactory({
        config: configFor(`${failureServer.url}/proxy/`),
        env: { GEMINI_API_KEY: "factory-secret" },
      });
      const caught = await failureFactory
        .waitForBatch("main", "batch_terminal", { pollIntervalMs: 10 })
        .catch((error: unknown) => error);
      expect(caught, entry.state).toBeInstanceOf(ProviderError);
      expect(caught, entry.state).toMatchObject({
        category: entry.category,
        retryable: false,
      });
      const rendered = inspect(caught);
      expect(rendered, entry.state).not.toContain("factory-secret");
      if (entry.state === "BATCH_STATE_FAILED") {
        expect((caught as ProviderError).message).toContain("[REDACTED]");
        expect((caught as ProviderError).message.length).toBeLessThan(2_500);
      }
    }
  });

  it("aborts poll waits through the caller signal and clears runtime timers", async () => {
    const server = await startServer({
      responses: [
        { json: { name: "batches/batch_1", state: "BATCH_STATE_RUNNING" } },
      ],
    });
    const clock = createManualProviderClock();
    const runtime = new ProviderExecutionRuntime({ ports: clock });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/proxy/`),
      env: { GEMINI_API_KEY: "factory-secret" },
      executionRuntime: runtime,
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled gemini batch poll");
    const pending = factory.waitForBatch("main", "batch_1", {
      pollIntervalMs: 1_000,
      signal: controller.signal,
    });
    await waitUntil(() => clock.pendingTimerCount() === 1);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(server.requests).toHaveLength(1);
  });

  it("retries retryable failures and redacts non-retryable errors", async () => {
    const retryServer = await startServer({
      responses: [
        {
          status: 500,
          json: { error: { message: `temporary factory-secret` } },
        },
        {
          json: { name: "batches/batch_1", state: "BATCH_STATE_RUNNING" },
        },
      ],
    });
    const clock = createManualProviderClock();
    const observations: ProviderAttemptObservation[] = [];
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: {
        onAttempt(observation) {
          observations.push(observation);
        },
      },
    });
    const retryFactory = new ProviderFactory({
      config: configFor(`${retryServer.url}/proxy/`, {
        retry: { maxAttempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
        limits: { rateLimit: null },
      }),
      env: { GEMINI_API_KEY: "factory-secret" },
      executionRuntime: runtime,
    });
    const pending = retryFactory.getBatch("main", "batch_1");
    await waitUntil(
      () =>
        retryServer.requests.length === 1 && clock.pendingTimerCount() === 1,
    );
    clock.advanceBy(1_000);
    await expect(pending).resolves.toMatchObject({
      id: "batch_1",
      status: "in_progress",
    });
    expect(retryServer.requests).toHaveLength(2);
    expect(retryServer.requests[0]?.path).toBe("/proxy/v1beta/batches/batch_1");
    expect(observations.map((entry) => entry.operation)).toEqual([
      "batch_status",
      "batch_status",
    ]);
    expect(observations[0]).toMatchObject({
      outcome: "error",
      decision: "retry",
    });
    expect(observations[1]).toMatchObject({
      outcome: "success",
      decision: "completed",
    });

    const errorServer = await startServer({
      responses: [
        {
          status: 400,
          json: {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: `bad request factory-secret`,
            },
          },
        },
      ],
    });
    const errorFactory = new ProviderFactory({
      config: configFor(`${errorServer.url}/proxy/`, {
        retry: { maxAttempts: 1, baseDelayMs: 0 },
        limits: { rateLimit: null },
      }),
      env: { GEMINI_API_KEY: "factory-secret" },
    });
    const caught = await errorFactory
      .getBatch("main", "batch_1")
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "invalid_request",
      retryable: false,
    });
    expect(inspect(caught)).not.toContain("factory-secret");
  });

  it("times out and cancels batch operations through the shared pipeline", async () => {
    const timeoutServer = await startServer({
      responses: [
        {
          delayMs: 200,
          json: { name: "batches/batch_1", state: "BATCH_STATE_RUNNING" },
        },
      ],
    });
    const timeoutFactory = createFactory(timeoutServer, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 1, baseDelayMs: 0 },
        timeouts: { headersTimeoutMs: 25 },
      },
    });
    const timeoutCaught = await timeoutFactory.factory
      .getBatch("main", "batch_1")
      .catch((error: unknown) => error);
    expect(timeoutCaught).toBeInstanceOf(ProviderError);
    expect(timeoutCaught).toMatchObject({
      category: "timeout",
      retryable: true,
      provider: "google-gemini",
    });
    expect(inspect(timeoutCaught)).not.toContain("factory-secret");
    expect(timeoutServer.requests).toHaveLength(1);

    const waitServer = await startServer({
      responses: [
        {
          json: { name: "batches/batch_1", state: "BATCH_STATE_RUNNING" },
        },
      ],
    });
    const waitFactory = new ProviderFactory({
      config: configFor(`${waitServer.url}/proxy/`),
      env: { GEMINI_API_KEY: "factory-secret" },
    });
    const waitCaught = await waitFactory
      .waitForBatch("main", "batch_1", { pollIntervalMs: 1, maxWaitMs: 0 })
      .catch((error: unknown) => error);
    expect(waitCaught).toBeInstanceOf(ProviderError);
    expect(waitCaught).toMatchObject({
      category: "timeout",
      retryable: false,
    });
    expect(waitServer.requests).toHaveLength(1);

    const abortServer = await startServer({
      responses: [
        {
          delayMs: 60_000,
          json: { name: "batches/batch_1", state: "BATCH_STATE_RUNNING" },
        },
      ],
    });
    const abortFactory = createFactory(abortServer, {
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled gemini batch operation");
    const pending = abortFactory.factory.getBatch("main", "batch_1", {
      signal: controller.signal,
    });
    const outcome = pending.then(
      () => {
        throw new Error("Expected batch operation to be cancelled.");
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

  it("fails closed with sanitized protocol errors on malformed responses", async () => {
    const server = await startServer({
      responses: [
        {
          json: {
            name: "batches/batch_bad",
            state: "BATCH_STATE_RUNNING",
            batchStats: {
              requestCount: "1",
              successfulRequestCount: "bad",
              failedRequestCount: "0",
            },
          },
        },
        { json: { batches: "bad" } },
        {
          json: {
            batches: Array.from({ length: 101 }, (_, index) => ({
              name: `batches/b_${index}`,
              state: "BATCH_STATE_PENDING",
            })),
          },
        },
        { json: { batches: [], nextPageToken: "bad\ncursor" } },
        {
          json: {
            name: "batches/batch_1",
            state: "BATCH_STATE_RUNNING",
            output: {
              inlinedResponses: {
                inlinedResponses: [succeededEntry()],
              },
            },
          },
        },
        {
          json: {
            name: "batches/batch_1",
            state: "BATCH_STATE_FAILED",
            error: { status: "INTERNAL", message: "failed" },
            output: {
              inlinedResponses: {
                inlinedResponses: [succeededEntry()],
              },
            },
          },
        },
        {
          json: {
            name: "batches/batch_1",
            state: "BATCH_STATE_SUCCEEDED",
            output: { responsesFile: "https://evil.example/leak" },
          },
        },
        {
          json: {
            name: "batches/batch_1",
            state: "BATCH_STATE_SUCCEEDED",
            output: {
              inlinedResponses: {
                inlinedResponses: [
                  succeededEntry("dup"),
                  succeededEntry("dup"),
                ],
              },
            },
          },
        },
        {
          json: {
            name: "batches/batch_1",
            state: "BATCH_STATE_SUCCEEDED",
            output: {
              inlinedResponses: {
                inlinedResponses: [
                  {
                    metadata: { custom_id: "x" },
                    response: succeededResponse(),
                    error: { status: "INTERNAL", message: "ambiguous" },
                  },
                ],
              },
            },
          },
        },
        {
          body: `${JSON.stringify({ metadata: {}, response: succeededResponse() })}\n`,
        },
      ],
    });
    const { factory, observations } = createFactory(server);
    const operations: Array<() => Promise<unknown>> = [
      () => factory.getBatch("main", "batch_bad"),
      () => factory.listBatches("main", {}),
      () => factory.listBatches("main", {}),
      () => factory.listBatches("main", {}),
      () =>
        factory.downloadBatchResults("main", {
          kind: "batch",
          id: "batch_1",
        }),
      () =>
        factory.downloadBatchResults("main", {
          kind: "batch",
          id: "batch_1",
        }),
      () =>
        factory.downloadBatchResults("main", {
          kind: "batch",
          id: "batch_1",
        }),
      () =>
        factory.downloadBatchResults("main", {
          kind: "batch",
          id: "batch_1",
        }),
      () =>
        factory.downloadBatchResults("main", {
          kind: "batch",
          id: "batch_1",
        }),
      () =>
        factory.downloadBatchResults("main", {
          kind: "file",
          id: "out_1",
        }),
    ];
    for (const [index, run] of operations.entries()) {
      const caught = await run().catch((error: unknown) => error);
      expect(caught, String(index)).toBeInstanceOf(ProviderError);
      expect(caught, String(index)).toMatchObject({
        category: "protocol",
        retryable: false,
      });
      expect(inspect(caught), String(index)).not.toContain("factory-secret");
    }
    expect(server.requests).toHaveLength(operations.length);
    expect(
      observations.every(
        (entry) =>
          entry.outcome === "error" &&
          entry.category === "protocol" &&
          entry.retryable === false &&
          entry.decision === "fail",
      ),
    ).toBe(true);
  });
});

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for test condition.");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2);
    });
  }
}

describe("google-gemini batch capability and routes", () => {
  it("advertises batch and builds fixed versioned batch/file routes", () => {
    expect(GOOGLE_GEMINI_CAPABILITIES.batch).toBe(true);
    const routes: GoogleGeminiRoutes = createGoogleGeminiRoutes(
      "https://proxy.example/gemini/",
    );
    expect(routes.batchGenerateContent("gemini-test")).toBe(
      "https://proxy.example/gemini/v1beta/models/gemini-test:batchGenerateContent",
    );
    expect(routes.batches()).toBe(
      "https://proxy.example/gemini/v1beta/batches",
    );
    expect(routes.batches({ pageSize: 100, pageToken: "token-1" })).toBe(
      "https://proxy.example/gemini/v1beta/batches?pageSize=100&pageToken=token-1",
    );
    expect(routes.batch("batch:1")).toBe(
      "https://proxy.example/gemini/v1beta/batches/batch%3A1",
    );
    expect(routes.cancelBatch("batch:1")).toBe(
      "https://proxy.example/gemini/v1beta/batches/batch%3A1:cancel",
    );
    expect(routes.fileDownload("file:1")).toBe(
      "https://proxy.example/gemini/v1beta/files/file%3A1:download?alt=media",
    );
  });
});
