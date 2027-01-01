import { inspect } from "node:util";
import {
  MAX_CITATIONS_PER_MESSAGE,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_ERROR_METADATA_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  MAX_REASONING_MESSAGE_BYTES,
  type ProviderBatchItemRequest,
  type ProviderBatchRequest,
  ProviderError,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { openAIResponsesAdapterDefinition } from "./adapters/openai-responses.js";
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
  buildOpenAIResponsesBatchJsonl,
  createOpenAIResponsesReasoningMetadata,
  createOpenAIResponsesRoutes,
  MAX_OPENAI_RESPONSES_CONTENT_PARTS,
  MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_BATCH_ITEM_URL,
  OPENAI_RESPONSES_CAPABILITIES,
  type OpenAIResponsesFields,
  type OpenAIResponsesRoutes,
  parseOpenAIResponsesBatchJob,
  parseOpenAIResponsesBatchResults,
} from "./openai-responses.js";
import { ProviderFactory } from "./provider-factory.js";
import { FakeProviderKeychainBackend } from "./testing/credentials.js";
import { createManualProviderClock } from "./testing/manual-clock.js";
import {
  type MockProviderServer,
  startMockProviderServer,
} from "./testing/mock-server.js";
import { createTestContext } from "./transport/test-helpers.js";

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

const SECRET = "sk-responses-batch-secret";
const CREATED_AT = 1_700_000_000;
const COMPLETED_AT = 1_700_000_010;
const EXPIRES_AT = 1_700_086_400;
const CANCEL_AT = 1_700_000_005;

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

function configFor(
  baseURL: string,
  connectionExtra: Record<string, unknown> = {},
) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "openai-responses",
          baseURL,
          apiKeyEnv: "PRIMARY_KEY",
          ...connectionExtra,
        },
      },
      models: {
        main: { connection: "primary", model: "gpt-batch-model" },
      },
    },
    { env: {} },
  ).config;
}

function recordingObserver(): {
  observations: ProviderAttemptObservation[];
  observer: { onAttempt(observation: ProviderAttemptObservation): void };
} {
  const observations: ProviderAttemptObservation[] = [];
  return {
    observations,
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
    },
  };
}

function jobPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "batch_1",
    object: "batch",
    endpoint: OPENAI_RESPONSES_BATCH_ITEM_URL,
    errors: null,
    input_file_id: "file-input-1",
    completion_window: "24h",
    status: "validating",
    created_at: CREATED_AT,
    expires_at: EXPIRES_AT,
    request_counts: { total: 2, completed: 0, failed: 0 },
    ...overrides,
  };
}

function completedJobPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return jobPayload({
    status: "completed",
    output_file_id: "file-output-1",
    completed_at: COMPLETED_AT,
    request_counts: { total: 2, completed: 1, failed: 1 },
    ...overrides,
  });
}

function extractMultipartJsonl(body: string, contentType: string): string {
  const boundary = contentType.split("boundary=")[1];
  expect(boundary).toBeTruthy();
  const fileStart = body.indexOf('name="file"');
  expect(fileStart).toBeGreaterThanOrEqual(0);
  const contentStart = body.indexOf("\r\n\r\n", fileStart) + 4;
  const contentEnd = body.indexOf(`\r\n--${boundary}--`, contentStart);
  expect(contentEnd).toBeGreaterThan(contentStart);
  return body.slice(contentStart, contentEnd);
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for test condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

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
        generation: { topP: 0.9, reasoning: { effort: "high" } },
        providerOptions: {
          "openai-responses": {
            reasoning: { effort: "high", summary: "auto" },
          },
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

function succeededBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "resp_1",
    object: "response",
    status: "completed",
    output: [
      {
        id: "rs_1",
        type: "reasoning",
        summary: [
          { type: "summary_text", text: "plan " },
          { type: "summary_text", text: "more" },
        ],
        encrypted_content: "opaque-encrypted-reasoning",
      },
      {
        id: "msg_1",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Hel",
            annotations: [
              {
                type: "url_citation",
                url: "https://example.com/a",
                title: "A",
                start_index: 0,
                end_index: 3,
              },
              {
                type: "url_citation",
                url: "https://example.com/a",
                title: "A",
                start_index: 0,
                end_index: 3,
              },
              { type: "url_citation", url: "", title: "bad" },
              { type: "unknown_annotation", url: "https://example.com/x" },
            ],
          },
        ],
      },
      {
        id: "fc_1",
        type: "function_call",
        status: "completed",
        call_id: "call_1",
        name: "read_file",
        arguments: '{"path":"a.txt"}',
      },
      {
        id: "msg_2",
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "lo",
            annotations: [
              {
                type: "url_citation",
                url: "https://example.com/b",
                title: "",
                start_index: 1,
                end_index: 2,
              },
            ],
          },
          { type: "output_text", text: "!", annotations: [] },
        ],
      },
    ],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 3 },
    },
    ...overrides,
  };
}

function succeededEntry(
  customId: string,
  body: unknown = succeededBody(),
): Record<string, unknown> {
  return {
    id: `r_${customId}`,
    custom_id: customId,
    response: { status_code: 200, body, request_id: "req_1" },
    error: null,
  };
}

function failedEntry(
  customId: string,
  error: unknown,
): Record<string, unknown> {
  return { custom_id: customId, response: null, error };
}

function resultLines(entries: readonly unknown[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

const resultMetadata = {
  provider: OPENAI_RESPONSES_ADAPTER_ID,
  knownSecrets: [SECRET],
};

function protocolErrorFrom(parse: () => unknown, label: string): ProviderError {
  let caught: unknown;
  try {
    parse();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(ProviderError);
  const providerError = caught as ProviderError;
  expect(providerError, label).toMatchObject({
    category: "protocol",
    retryable: false,
  });
  expect(inspect(providerError), label).not.toContain(SECRET);
  return providerError;
}

describe("OpenAI Responses batch capability and routes", () => {
  it("advertises the batch capability and builds fixed, encoded routes", () => {
    expect(OPENAI_RESPONSES_CAPABILITIES.batch).toBe(true);
    expect(openAIResponsesAdapterDefinition.defaultCapabilities.batch).toBe(
      true,
    );
    const routes: OpenAIResponsesRoutes = createOpenAIResponsesRoutes(
      "https://proxy.example/openai/",
    );
    expect(routes.responses()).toBe("https://proxy.example/openai/responses");
    expect(routes.files()).toBe("https://proxy.example/openai/files");
    expect(routes.batches()).toBe("https://proxy.example/openai/batches");
    expect(routes.batches({ limit: 100, after: "batch_1" })).toBe(
      "https://proxy.example/openai/batches?limit=100&after=batch_1",
    );
    expect(routes.batch("batch_1")).toBe(
      "https://proxy.example/openai/batches/batch_1",
    );
    expect(routes.batch("batch:id")).toBe(
      "https://proxy.example/openai/batches/batch%3Aid",
    );
    expect(routes.cancelBatch("batch_1")).toBe(
      "https://proxy.example/openai/batches/batch_1/cancel",
    );
    expect(routes.fileContent("file_1")).toBe(
      "https://proxy.example/openai/files/file_1/content",
    );
    expect(routes.batchItemUrl).toBe("/v1/responses");
    expect(OPENAI_RESPONSES_BATCH_ITEM_URL).toBe("/v1/responses");
    expect(
      createOpenAIResponsesRoutes("https://api.openai.com/v1").batches(),
    ).toBe("https://api.openai.com/v1/batches");
  });
});

describe("OpenAI Responses batch lifecycle", () => {
  it("runs submit, get, list, cancel, and file results through ProviderFactory", async () => {
    const failed: Record<string, unknown> = {
      id: "r_req-4",
      custom_id: "req-4",
      response: {
        status_code: 200,
        body: {
          status: "cancelled",
          error: { code: "batch_cancelled", message: `cancelled ${SECRET}` },
        },
      },
      error: null,
    };
    const lines = resultLines([
      succeededEntry("req-1"),
      failedEntry("req-2", {
        code: "batch_cancelled",
        message: `cancelled ${SECRET}`,
      }),
      {
        id: "r_req-3",
        custom_id: "req-3",
        response: {
          status_code: 400,
          body: {
            error: {
              code: "invalid_request_error",
              message: `bad ${SECRET}`,
            },
          },
        },
        error: null,
      },
      failed,
    ]);
    const server = await startServer({
      responses: [
        { json: { id: "file-input-1", object: "file", purpose: "batch" } },
        {
          json: jobPayload({
            request_counts: { total: 4, completed: 0, failed: 0 },
          }),
        },
        { json: completedJobPayload() },
        {
          json: {
            object: "list",
            data: [completedJobPayload()],
            first_id: "batch_1",
            last_id: "batch_1",
            has_more: false,
            additive: "ignored",
          },
        },
        {
          json: jobPayload({
            status: "cancelling",
            cancelling_at: CANCEL_AT,
          }),
        },
        { headers: { "content-type": "application/jsonl" }, body: lines },
      ],
    });
    const recorded = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      observer: recorded.observer,
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`, {
        headers: { "X-Custom": "yes" },
      }),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });

    const submitted = await factory.submitBatch("main", batchRequest);
    expect(submitted).toEqual({
      id: "batch_1",
      status: "validating",
      inputFileId: "file-input-1",
      createdAt: CREATED_AT,
      expiresAt: EXPIRES_AT,
      requestCounts: { total: 4, completed: 0, failed: 0 },
    });

    const uploadRequest = server.requests[0];
    expect(uploadRequest?.method).toBe("POST");
    expect(uploadRequest?.path).toBe("/v1/files");
    expect(uploadRequest?.header("authorization")).toBe(`Bearer ${SECRET}`);
    expect(uploadRequest?.header("x-custom")).toBe("yes");
    expect(uploadRequest?.header("accept")).toBe("application/json");
    const uploadContentType = uploadRequest?.header("content-type") ?? "";
    expect(uploadContentType).toMatch(/^multipart\/form-data; boundary=/);
    const uploadBody = uploadRequest?.body ?? "";
    expect(uploadBody).toContain('name="purpose"');
    expect(uploadBody).toContain("batch");
    expect(uploadBody).toContain('filename="batch.jsonl"');
    expect(uploadBody).toContain("Content-Type: application/jsonl");
    const jsonl = extractMultipartJsonl(uploadBody, uploadContentType);
    expect(jsonl.endsWith("\n")).toBe(true);
    const linesParsed = jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(linesParsed).toHaveLength(2);
    expect(linesParsed[0]).toMatchObject({
      custom_id: "req-1",
      method: "POST",
      url: "/v1/responses",
      body: {
        model: "gpt-batch-model",
        instructions: "You are helpful.",
        max_output_tokens: 64,
        temperature: 0.2,
        top_p: 0.9,
        store: false,
        include: ["reasoning.encrypted_content"],
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Read a file.",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
        tool_choice: "auto",
        reasoning: { effort: "high", summary: "auto" },
      },
    });
    expect(linesParsed[0]?.body).not.toHaveProperty("stream");
    expect(linesParsed[1]).toMatchObject({
      custom_id: "req-2",
      method: "POST",
      url: "/v1/responses",
      body: {
        model: "gpt-batch-model",
        max_output_tokens: 32,
        store: false,
        include: ["reasoning.encrypted_content"],
      },
    });
    expect(linesParsed[1]?.body).not.toHaveProperty("stream");
    expect(linesParsed[1]?.body).not.toHaveProperty("tools");

    const createRequest = server.requests[1];
    expect(createRequest?.method).toBe("POST");
    expect(createRequest?.path).toBe("/v1/batches");
    expect(createRequest?.header("content-type")).toBe("application/json");
    expect(createRequest?.json()).toEqual({
      input_file_id: "file-input-1",
      endpoint: "/v1/responses",
      completion_window: "24h",
    });

    const retrieved = await factory.getBatch("main", "batch_1");
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/v1/batches/batch_1");
    expect(retrieved).toEqual({
      id: "batch_1",
      status: "completed",
      inputFileId: "file-input-1",
      outputFileId: "file-output-1",
      createdAt: CREATED_AT,
      completedAt: COMPLETED_AT,
      expiresAt: EXPIRES_AT,
      requestCounts: { total: 2, completed: 1, failed: 1 },
    });

    const listed = await factory.listBatches("main", {
      limit: 2,
      after: "batch_1",
    });
    expect(server.requests[3]?.method).toBe("GET");
    expect(server.requests[3]?.path).toBe("/v1/batches");
    expect(server.requests[3]?.query).toBe("limit=2&after=batch_1");
    expect(listed).toEqual({
      jobs: [
        {
          id: "batch_1",
          status: "completed",
          inputFileId: "file-input-1",
          outputFileId: "file-output-1",
          createdAt: CREATED_AT,
          completedAt: COMPLETED_AT,
          expiresAt: EXPIRES_AT,
          requestCounts: { total: 2, completed: 1, failed: 1 },
        },
      ],
      hasMore: false,
      firstId: "batch_1",
      lastId: "batch_1",
    });

    const cancelled = await factory.cancelBatch("main", "batch_1");
    expect(server.requests[4]?.method).toBe("POST");
    expect(server.requests[4]?.path).toBe("/v1/batches/batch_1/cancel");
    expect(cancelled).toEqual({
      id: "batch_1",
      status: "cancelling",
      inputFileId: "file-input-1",
      createdAt: CREATED_AT,
      expiresAt: EXPIRES_AT,
      cancellingAt: CANCEL_AT,
      requestCounts: { total: 2, completed: 0, failed: 0 },
    });

    const results = await factory.downloadBatchResults("main", {
      kind: "file",
      id: "file-output-1",
    });
    expect(server.requests[5]?.method).toBe("GET");
    expect(server.requests[5]?.path).toBe("/v1/files/file-output-1/content");
    expect(server.requests).toHaveLength(6);
    expect(results.results).toHaveLength(4);
    expect(results.results[0]).toEqual({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "Hello!",
        reasoning: "plan more",
        citations: [
          {
            url: "https://example.com/a",
            title: "A",
            startIndex: 0,
            endIndex: 3,
          },
          {
            url: "https://example.com/b",
            startIndex: 1,
            endIndex: 2,
          },
        ],
        toolCalls: [
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: '{"path":"a.txt"}',
          },
        ],
        finishReason: "tool_calls",
        rawFinishReason: "completed",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cacheReadInputTokens: 2,
          reasoningTokens: 3,
          source: "provider",
        },
      },
    });
    const succeededResponse = results.results[0];
    if (succeededResponse?.status === "succeeded") {
      expect(succeededResponse.response).not.toHaveProperty("providerMetadata");
      expect(JSON.stringify(succeededResponse.response)).not.toContain(
        "opaque-encrypted-reasoning",
      );
      expect(JSON.stringify(succeededResponse.response)).not.toContain("rs_1");
    }
    expect(results.results[1]).toEqual({
      customId: "req-2",
      status: "error",
      error: {
        code: "batch_cancelled",
        message: "cancelled [REDACTED]",
      },
    });
    expect(results.results[2]).toEqual({
      customId: "req-3",
      status: "error",
      error: {
        code: "invalid_request_error",
        message: "bad [REDACTED]",
      },
    });
    expect(results.results[3]).toEqual({
      customId: "req-4",
      status: "error",
      error: {
        code: "batch_cancelled",
        message: "cancelled [REDACTED]",
      },
    });
    expect(JSON.stringify(results)).not.toContain(SECRET);
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_submit",
      "batch_status",
      "batch_list",
      "batch_cancel",
      "batch_file_download",
    ]);
    expect(
      recorded.observations.every((entry) => entry.outcome === "success"),
    ).toBe(true);
  });

  it("polls through validating, in_progress, and completed with shared timers", async () => {
    const server = await startServer({
      responses: [
        { json: jobPayload({ id: "batch_poll", status: "validating" }) },
        { json: jobPayload({ id: "batch_poll", status: "in_progress" }) },
        {
          json: completedJobPayload({
            id: "batch_poll",
            request_counts: { total: 2, completed: 2, failed: 0 },
          }),
        },
      ],
    });
    const clock = createManualProviderClock();
    const recorded = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: recorded.observer,
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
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
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_status",
      "batch_status",
      "batch_status",
    ]);
  });

  it("cancels poll waits through the caller signal and clears runtime timers", async () => {
    const server = await startServer({
      responses: [{ json: jobPayload({ status: "in_progress" }) }],
    });
    const clock = createManualProviderClock();
    const runtime = new ProviderExecutionRuntime({ ports: clock });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled responses batch poll");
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

  it("fails closed with sanitized errors for failed, expired, and cancelled polling", async () => {
    const cases = [
      {
        status: "failed",
        payload: jobPayload({
          status: "failed",
          failed_at: COMPLETED_AT,
          error: {
            code: "server_error",
            message: `${SECRET} ${"x".repeat(3_000)}`,
          },
        }),
        category: "batch",
      },
      {
        status: "expired",
        payload: jobPayload({
          status: "expired",
          expires_at: COMPLETED_AT,
        }),
        category: "batch",
      },
      {
        status: "cancelled",
        payload: jobPayload({
          status: "cancelled",
          cancelling_at: CANCEL_AT,
        }),
        category: "cancelled",
      },
    ] as const;
    for (const entry of cases) {
      const server = await startServer({
        responses: [{ json: entry.payload }],
      });
      const factory = new ProviderFactory({
        config: configFor(`${server.url}/v1`),
        env: { PRIMARY_KEY: SECRET },
      });
      const error = await factory
        .waitForBatch("main", "batch_1", { pollIntervalMs: 10 })
        .catch((caught: unknown) => caught);
      expect(error, entry.status).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({
        category: entry.category,
        retryable: false,
      });
      const rendered = inspect(error);
      expect(rendered).not.toContain(SECRET);
      if (entry.status === "failed") {
        expect((error as ProviderError).message).toContain("[REDACTED]");
        expect((error as ProviderError).message.length).toBeLessThan(2_500);
      }
    }
  });

  it("rejects invalid result refs, ids, and list options before I/O", async () => {
    const server = await startServer({
      defaultResponse: { json: { id: "unexpected" } },
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });
    const batchRef = await factory
      .downloadBatchResults("main", { kind: "batch", id: "batch_1" })
      .catch((caught: unknown) => caught);
    expect(batchRef).toBeInstanceOf(ProviderRequestError);
    expect(
      (batchRef as ProviderRequestError).issues.some(
        (issue) => issue.path === "resultRef.kind",
      ),
    ).toBe(true);
    const invalidRef = await factory
      .downloadBatchResults("main", { kind: "file", id: "../escape" })
      .catch((caught: unknown) => caught);
    expect(invalidRef).toBeInstanceOf(ProviderRequestError);
    expect(
      (invalidRef as ProviderRequestError).issues.some(
        (issue) => issue.path === "resultRef.id",
      ),
    ).toBe(true);
    for (const [operation, expectedPath] of [
      [factory.getBatch("main", "../escape"), "batchId"],
      [factory.cancelBatch("main", "bad id"), "batchId"],
      [factory.listBatches("main", { limit: 101 }), "limit"],
      [factory.listBatches("main", { after: "../escape" }), "after"],
    ] as const) {
      const error = await operation.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ProviderRequestError);
      expect(
        (error as ProviderRequestError).issues.some(
          (issue) => issue.path === expectedPath,
        ),
      ).toBe(true);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("rejects missing credentials and unsupported auth or reserved headers before I/O", async () => {
    const server = await startServer({
      defaultResponse: { json: jobPayload() },
    });
    const credentialResolver = createProviderCredentialService({
      env: {},
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const missingFactory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: {},
      credentialResolver,
    });
    const missing = await missingFactory
      .getBatch("main", "batch_1")
      .catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(ProviderError);
    expect(missing).toMatchObject({
      category: "credential",
      retryable: false,
    });

    const testContext = createTestContext();
    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("Expected bearer auth strategy.");
    }
    const baseContext: ProviderAdapterOperationContext<OpenAIResponsesFields> =
      {
        connectionName: "primary",
        baseURL: `${server.url}/v1`,
        fields: {},
        headers: {},
        auth: bearer,
        credential: SECRET,
        attempt: testContext.context,
        model: "gpt-batch-model",
        capabilities: OPENAI_RESPONSES_CAPABILITIES,
      };
    const unsupportedAuth: ProviderAuthStrategy = {
      id: "x-api-key",
      headerName: "x-api-key",
      reservedHeaders: ["x-api-key"],
      createHeaders: (credential) => ({ "x-api-key": credential }),
    };
    const getBatch = openAIResponsesAdapterDefinition.getBatch;
    if (getBatch === undefined) {
      throw new Error("Expected OpenAI Responses batch retrieval hook.");
    }
    const badAuth = await getBatch(
      { ...baseContext, auth: unsupportedAuth },
      "batch_1",
    ).catch((caught: unknown) => caught);
    expect(badAuth).toMatchObject({ name: "ConfigError" });
    const badHeaders = await getBatch(
      { ...baseContext, headers: { "openai-beta": "assistants=v2" } },
      "batch_1",
    ).catch((caught: unknown) => caught);
    expect(badHeaders).toMatchObject({ name: "ConfigError" });
    const noBatchCapability = await getBatch(
      {
        ...baseContext,
        capabilities: { ...OPENAI_RESPONSES_CAPABILITIES, batch: false },
      },
      "batch_1",
    ).catch((caught: unknown) => caught);
    expect(noBatchCapability).toMatchObject({
      category: "unsupported_capability",
    });
    expect(server.requests).toHaveLength(0);
  });

  it("retries retryable HTTP failures with observations and redacts non-retryable errors", async () => {
    const retryServer = await startServer({
      responses: [
        {
          status: 500,
          json: { error: { message: `temporary ${SECRET}` } },
        },
        { json: jobPayload() },
      ],
    });
    const clock = createManualProviderClock();
    const recorded = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: recorded.observer,
    });
    const retryFactory = new ProviderFactory({
      config: configFor(`${retryServer.url}/v1`, {
        retry: { maxAttempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
        limits: { rateLimit: null },
      }),
      env: { PRIMARY_KEY: SECRET },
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
      status: "validating",
    });
    expect(retryServer.requests).toHaveLength(2);
    expect(retryServer.requests[0]?.path).toBe("/v1/batches/batch_1");
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_status",
      "batch_status",
    ]);
    expect(recorded.observations[0]).toMatchObject({
      outcome: "error",
      decision: "retry",
    });
    expect(recorded.observations[1]).toMatchObject({
      outcome: "success",
      decision: "completed",
    });

    const errorServer = await startServer({
      responses: [
        {
          status: 400,
          json: {
            error: {
              type: "invalid_request_error",
              message: `bad ${SECRET}`,
            },
          },
        },
      ],
      defaultResponse: { json: jobPayload() },
    });
    const errorFactory = new ProviderFactory({
      config: configFor(`${errorServer.url}/v1`, {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      }),
      env: { PRIMARY_KEY: SECRET },
    });
    const error = await errorFactory
      .getBatch("main", "batch_1")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "invalid_request",
      retryable: false,
      provider: "openai-responses",
      connection: "primary",
      model: "gpt-batch-model",
      attempt: 1,
    });
    expect(errorServer.requests).toHaveLength(1);
    expect(inspect(error)).not.toContain(SECRET);
  });

  it("enforces headers timeouts and caller cancellation", async () => {
    const timeoutServer = await startServer({
      responses: [{ delayMs: 5_000, json: jobPayload() }],
    });
    const clock = createManualProviderClock();
    const recorded = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      observer: recorded.observer,
    });
    const timeoutFactory = new ProviderFactory({
      config: configFor(`${timeoutServer.url}/v1`, {
        timeouts: {
          headersTimeoutMs: 100,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 10_000,
        },
        retry: { maxAttempts: 1 },
        limits: { rateLimit: null },
      }),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });
    const pendingTimeout = timeoutFactory.getBatch("main", "batch_1");
    await waitUntil(
      () =>
        timeoutServer.requests.length === 1 && clock.pendingTimerCount() > 0,
    );
    clock.advanceBy(100);
    const timeout = await pendingTimeout.catch((caught: unknown) => caught);
    expect(timeout).toBeInstanceOf(ProviderError);
    expect(timeout).toMatchObject({
      category: "timeout",
      retryable: true,
      attempt: 1,
    });
    expect(recorded.observations.at(-1)).toMatchObject({
      operation: "batch_status",
      outcome: "error",
      category: "timeout",
      timeoutKind: "headers",
    });
    expect(clock.pendingTimerCount()).toBe(0);

    const cancelServer = await startServer({
      responses: [{ delayMs: 5_000, json: jobPayload() }],
    });
    const cancelFactory = new ProviderFactory({
      config: configFor(`${cancelServer.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled batch status");
    const pendingCancel = cancelFactory.getBatch("main", "batch_1", {
      signal: controller.signal,
    });
    await waitUntil(() => cancelServer.requests.length === 1);
    controller.abort(reason);
    await expect(pendingCancel).rejects.toBe(reason);
  });

  it("fails closed on malformed list payloads and oversized lists", async () => {
    const server = await startServer({
      responses: [
        {
          json: {
            data: Array.from(
              { length: MAX_PROVIDER_BATCH_LIST_LIMIT + 1 },
              (_, index) => jobPayload({ id: `batch_${index}` }),
            ),
            has_more: false,
          },
        },
        { json: { data: "not-array" } },
        { json: { data: [], has_more: "no" } },
        { json: { data: [], first_id: "../escape" } },
        { json: { data: [], last_id: "bad id" } },
        { json: { data: [jobPayload({ status: "unknown" })] } },
        {
          json: {
            data: [
              jobPayload({
                request_counts: { total: 1, completed: "x", failed: 0 },
              }),
            ],
          },
        },
        { json: { data: [jobPayload({ created_at: -1 })] } },
        { json: { data: [jobPayload({ input_file_id: "../escape" })] } },
        { json: { data: [{ ...jobPayload(), error: "bad" }] } },
      ],
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });
    for (let index = 0; index < 10; index += 1) {
      const error = await factory
        .listBatches("main")
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ category: "protocol", retryable: false });
      expect(inspect(error)).not.toContain(SECRET);
    }
    expect(server.requests).toHaveLength(10);
  });
});

describe("OpenAI Responses batch JSONL builder", () => {
  it("preflights each item, injects the profile model, maps shared responses features, and omits stream", () => {
    const itemRequest: ProviderBatchItemRequest = {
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
                mediaType: "image/png",
                base64: "AAAA",
                bytes: 3,
              },
            },
          ],
        },
        {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "hidden",
              providerMetadata: createOpenAIResponsesReasoningMetadata(
                {
                  adapter: OPENAI_RESPONSES_ADAPTER_ID,
                  model: "gpt-batch-model",
                  connection: OPENAI_RESPONSES_ADAPTER_ID,
                },
                { itemId: "rs_1", encryptedContent: "enc_1" },
              ),
            },
            { type: "text", text: "hi" },
          ],
        },
        { role: "user", parts: [{ type: "text", text: "next" }] },
      ],
      tools: [tool],
      toolChoice: "auto",
      maxOutputTokens: 64,
      generation: { reasoning: { effort: "high" } },
      providerOptions: {
        "openai-responses": {
          reasoning: { effort: "high", summary: "detailed" },
          promptCacheKey: "cache-key",
          promptCacheRetention: "in_memory",
          vendorFields: { custom_vendor_flag: true },
        },
      },
    };
    const bytes = buildOpenAIResponsesBatchJsonl(
      { items: [{ customId: "item-1", request: itemRequest }] },
      { model: "gpt-batch-model" },
    );
    const text = new TextDecoder().decode(bytes);
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? "{}") as {
      custom_id: string;
      method: string;
      url: string;
      body: Record<string, unknown>;
    };
    expect(entry.custom_id).toBe("item-1");
    expect(entry.method).toBe("POST");
    expect(entry.url).toBe("/v1/responses");
    expect(entry.body).toMatchObject({
      model: "gpt-batch-model",
      instructions: "Be concise.",
      store: false,
      include: ["reasoning.encrypted_content"],
      max_output_tokens: 64,
      tool_choice: "auto",
      reasoning: { effort: "high", summary: "detailed" },
      prompt_cache_key: "cache-key",
      prompt_cache_retention: "in_memory",
      custom_vendor_flag: true,
    });
    expect(entry.body).not.toHaveProperty("stream");
    expect(entry.body.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "Read a file.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ]);
    expect(entry.body.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "inspect" },
          {
            type: "input_image",
            image_url: "data:image/png;base64,AAAA",
          },
        ],
      },
      {
        type: "reasoning",
        id: "rs_1",
        summary: [],
        encrypted_content: "enc_1",
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "hi" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "next" }],
      },
    ]);
  });

  it("rejects invalid, forbidden, oversized, and over-counted items before network I/O", async () => {
    const server = await startServer({
      defaultResponse: { json: jobPayload() },
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });

    const baseItem: ProviderBatchItemRequest = {
      messages: [{ role: "user", parts: [{ type: "text", text: "x" }] }],
      tools: [],
    };
    const invalidCases: Array<{
      name: string;
      request: ProviderBatchRequest;
      expectedPath: string;
      expectedCode?: string;
    }> = [
      {
        name: "smuggled stream",
        request: {
          items: [
            {
              customId: "stream",
              request: { ...baseItem, stream: true } as never,
            },
          ],
        },
        expectedPath: "items.0.request.stream",
      },
      {
        name: "item model",
        request: {
          items: [
            {
              customId: "model",
              request: { ...baseItem, model: "other" } as never,
            },
          ],
        },
        expectedPath: "items.0.request.model",
      },
      {
        name: "item signal",
        request: {
          items: [
            {
              customId: "signal",
              request: {
                ...baseItem,
                signal: new AbortController().signal,
              } as never,
            },
          ],
        },
        expectedPath: "items.0.request.signal",
      },
      {
        name: "response-specific unsupported option",
        request: {
          items: [
            {
              customId: "stop",
              request: { ...baseItem, generation: { stop: ["END"] } },
            },
          ],
        },
        expectedPath: "items.0.request.generation.stop",
        expectedCode: "unsupported_capability",
      },
      {
        name: "unknown responses provider option",
        request: {
          items: [
            {
              customId: "option",
              request: {
                ...baseItem,
                providerOptions: { "openai-responses": { unknown: true } },
              },
            },
          ],
        },
        expectedPath:
          "items.0.request.providerOptions.openai-responses.unknown",
        expectedCode: "invalid_provider_options",
      },
      {
        name: "invalid tool definition",
        request: {
          items: [
            {
              customId: "tool",
              request: {
                ...baseItem,
                tools: [{ ...tool, name: "bad name" }],
              },
            },
          ],
        },
        expectedPath: "items.0.request.tools.0.name",
      },
      {
        name: "duplicate custom id",
        request: {
          items: [
            { customId: "same", request: baseItem },
            { customId: "same", request: baseItem },
          ],
        },
        expectedPath: "items.1.customId",
      },
      {
        name: "custom id too long",
        request: {
          items: [{ customId: "c".repeat(65), request: baseItem }],
        },
        expectedPath: "items.0.customId",
      },
      {
        name: "custom id control character",
        request: {
          items: [{ customId: "bad\nid", request: baseItem }],
        },
        expectedPath: "items.0.customId",
      },
      {
        name: "empty item list",
        request: { items: [] },
        expectedPath: "items",
      },
      {
        name: "too many items",
        request: {
          items: Array.from(
            { length: MAX_PROVIDER_BATCH_ITEMS + 1 },
            (_, index) => ({
              customId: `c${index}`,
              request: baseItem,
            }),
          ),
        },
        expectedPath: "items",
      },
    ];

    for (const entry of invalidCases) {
      const caught = await factory
        .submitBatch("main", entry.request)
        .catch((error: unknown) => error);
      expect(caught, entry.name).toBeInstanceOf(ProviderRequestError);
      const issues = (caught as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === entry.expectedPath &&
            (entry.expectedCode === undefined ||
              issue.code === entry.expectedCode),
        ),
        `${entry.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
    expect(server.requests).toHaveLength(0);

    const lineError = await factory
      .submitBatch("main", {
        items: [
          {
            customId: "huge-line",
            request: {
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
              tools: [],
            },
          },
        ],
      })
      .catch((error: unknown) => error);
    expect(lineError).toBeInstanceOf(ProviderRequestError);
    expect((lineError as ProviderRequestError).issues[0]?.path).toBe("items.0");

    const totalError = await factory
      .submitBatch("main", {
        items: Array.from({ length: 17 }, (_, index) => ({
          customId: `body-${index}`,
          request: {
            messages: [
              {
                role: "user" as const,
                parts: [{ type: "text" as const, text: "x".repeat(1_000_000) }],
              },
            ],
            tools: [],
          },
        })),
      })
      .catch((error: unknown) => error);
    expect(totalError).toBeInstanceOf(ProviderRequestError);
    expect((totalError as ProviderRequestError).issues[0]?.path).toBe("items");
    expect((totalError as ProviderRequestError).message).toContain(
      String(MAX_PROVIDER_BATCH_JSONL_BYTES),
    );
    expect(server.requests).toHaveLength(0);
  });
});

describe("OpenAI Responses batch results parsing", () => {
  it("normalizes text, reasoning summary text, tools, citations, usage, and bounded finish reasons", () => {
    const results = parseOpenAIResponsesBatchResults(
      resultLines([succeededEntry("req-1")]),
      resultMetadata,
    );
    expect(results.results).toEqual([
      {
        customId: "req-1",
        status: "succeeded",
        response: {
          text: "Hello!",
          reasoning: "plan more",
          citations: [
            {
              url: "https://example.com/a",
              title: "A",
              startIndex: 0,
              endIndex: 3,
            },
            {
              url: "https://example.com/b",
              startIndex: 1,
              endIndex: 2,
            },
          ],
          toolCalls: [
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: '{"path":"a.txt"}',
            },
          ],
          finishReason: "tool_calls",
          rawFinishReason: "completed",
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            cacheReadInputTokens: 2,
            reasoningTokens: 3,
            source: "provider",
          },
        },
      },
    ]);

    const plain = parseOpenAIResponsesBatchResults(
      resultLines([
        succeededEntry("plain", {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "only" }],
            },
          ],
        }),
      ]),
      resultMetadata,
    );
    expect(plain.results[0]).toEqual({
      customId: "plain",
      status: "succeeded",
      response: {
        text: "only",
        toolCalls: [],
        finishReason: "stop",
        rawFinishReason: "completed",
      },
    });

    const incomplete = parseOpenAIResponsesBatchResults(
      resultLines([
        succeededEntry("short", {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "partial" }],
            },
          ],
        }),
        succeededEntry("unknown", {
          status: "incomplete",
          incomplete_details: { reason: "r".repeat(400) },
          output: [],
        }),
      ]),
      resultMetadata,
    );
    expect(incomplete.results[0]).toMatchObject({
      status: "succeeded",
      response: {
        text: "partial",
        finishReason: "length",
        rawFinishReason: "max_output_tokens",
      },
    });
    expect(incomplete.results[1]).toMatchObject({
      status: "succeeded",
      response: {
        finishReason: "incomplete",
      },
    });
    const unknownRaw = (
      incomplete.results[1] as {
        response: { rawFinishReason?: string };
      }
    ).response.rawFinishReason;
    expect(unknownRaw?.length).toBeLessThanOrEqual(256);
  });

  it("caps and dedupes citations across parts and drops malformed annotations", () => {
    const annotations = Array.from(
      { length: MAX_CITATIONS_PER_MESSAGE + 12 },
      (_, index) => ({
        type: "url_citation",
        url: `https://example.com/${index}`,
        start_index: 0,
        end_index: 1,
      }),
    );
    const first = annotations.slice(0, 100);
    const second = [annotations[0], ...annotations.slice(100)];
    const results = parseOpenAIResponsesBatchResults(
      resultLines([
        succeededEntry("cap", {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: "a",
                  annotations: [
                    null,
                    "bad",
                    { type: "url_citation", url: "" },
                    { type: "url_citation", url: 42, title: "bad" },
                    {
                      type: "url_citation",
                      url: "https://example.com/bad-index",
                      start_index: -1,
                    },
                    {
                      type: "url_citation",
                      url: "https://example.com/bad-range",
                      start_index: 5,
                      end_index: 2,
                    },
                    ...first,
                  ],
                },
                {
                  type: "output_text",
                  text: "b",
                  annotations: second,
                },
              ],
            },
          ],
        }),
      ]),
      resultMetadata,
    );
    const firstResult = results.results[0];
    expect(firstResult?.status).toBe("succeeded");
    if (firstResult?.status !== "succeeded") {
      throw new Error("Expected succeeded result.");
    }
    expect(firstResult.response.citations).toHaveLength(
      MAX_CITATIONS_PER_MESSAGE,
    );
    expect(firstResult.response.citations?.[0]).toEqual({
      url: "https://example.com/0",
      startIndex: 0,
      endIndex: 1,
    });
    expect(
      firstResult.response.citations?.[MAX_CITATIONS_PER_MESSAGE - 1],
    ).toEqual({
      url: `https://example.com/${MAX_CITATIONS_PER_MESSAGE - 1}`,
      startIndex: 0,
      endIndex: 1,
    });
    expect(
      firstResult.response.citations?.some((citation) =>
        citation.url?.includes("bad"),
      ),
    ).toBe(false);
  });

  it("maps failed, cancelled, and expired items to sanitized bounded errors", () => {
    const results = parseOpenAIResponsesBatchResults(
      resultLines([
        failedEntry("cancelled-entry", {
          code: "batch_cancelled",
          message: `cancelled ${SECRET} ${"x".repeat(3_000)}`,
        }),
        failedEntry("expired-entry", {
          type: "batch_expired",
          message: `expired ${SECRET}`,
        }),
        failedEntry("empty-error", {}),
        {
          custom_id: "http-failure",
          response: {
            status_code: 400,
            body: {
              error: {
                code: "invalid_request_error",
                message: `bad ${SECRET}`,
              },
            },
          },
          error: null,
        },
        {
          custom_id: "http-generic",
          response: { status_code: 429, body: { error: `leaked ${SECRET}` } },
          error: null,
        },
        succeededEntry("failed-body", {
          status: "failed",
          error: { code: "server_error", message: `failed ${SECRET}` },
          output: [{ type: "message", role: "assistant", content: [] }],
        }),
        succeededEntry("cancelled-body", {
          status: "cancelled",
          error: null,
          output: [],
        }),
        succeededEntry("expired-body", {
          status: "expired",
          output: [],
        }),
      ]),
      resultMetadata,
    );
    expect(results.results.map((result) => result.customId)).toEqual([
      "cancelled-entry",
      "expired-entry",
      "empty-error",
      "http-failure",
      "http-generic",
      "failed-body",
      "cancelled-body",
      "expired-body",
    ]);
    for (const result of results.results) {
      expect(result.status, result.customId).toBe("error");
    }
    const errors = results.results.map((result) =>
      result.status === "error" ? result.error : undefined,
    );
    expect(errors[0]).toEqual({
      code: "batch_cancelled",
      message: expect.stringContaining("[REDACTED]"),
    });
    const cancelledMessage = errors[0]?.message ?? "";
    expect(cancelledMessage.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
    expect(errors[1]).toEqual({
      code: "batch_expired",
      message: "expired [REDACTED]",
    });
    expect(errors[2]).toEqual({
      code: "batch_item_failed",
      message: "Batch item failed.",
    });
    expect(errors[3]).toEqual({
      code: "invalid_request_error",
      message: "bad [REDACTED]",
    });
    expect(errors[4]).toEqual({
      code: "http_429",
      message: "Batch item failed.",
    });
    expect(errors[5]).toEqual({
      code: "server_error",
      message: "failed [REDACTED]",
    });
    expect(errors[6]).toEqual({
      code: "batch_cancelled",
      message: "Batch item was cancelled.",
    });
    expect(errors[7]).toEqual({
      code: "batch_expired",
      message: "Batch item expired.",
    });
    const serialized = JSON.stringify(results);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("leaked");

    const longCode = parseOpenAIResponsesBatchResults(
      resultLines([
        failedEntry("long-code", {
          code: "c".repeat(400),
          message: "m".repeat(3_000),
        }),
      ]),
      resultMetadata,
    );
    const longResult = longCode.results[0];
    if (longResult?.status !== "error") {
      throw new Error("Expected error result.");
    }
    expect(longResult.error.code?.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_METADATA_LENGTH,
    );
    expect(longResult.error.message?.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
  });

  it("rejects malformed result lines, entries, and response shapes as sanitized protocol errors", () => {
    const malformedLines = [
      "not json",
      "null",
      "[]",
      JSON.stringify({ response: { status_code: 200, body: {} } }),
      JSON.stringify({
        custom_id: 5,
        response: { status_code: 200, body: {} },
      }),
      JSON.stringify({
        custom_id: "",
        response: { status_code: 200, body: {} },
      }),
      JSON.stringify({
        custom_id: "c".repeat(65),
        response: { status_code: 200, body: {} },
      }),
      JSON.stringify({
        custom_id: "bad\nid",
        response: { status_code: 200, body: {} },
      }),
      JSON.stringify({ custom_id: "error-string", error: "bad" }),
      JSON.stringify({ custom_id: "error-array", error: ["bad"] }),
      JSON.stringify({ custom_id: "missing-response", error: null }),
      JSON.stringify({
        custom_id: "status-low",
        response: { status_code: 99, body: {} },
      }),
      JSON.stringify({
        custom_id: "status-high",
        response: { status_code: 600, body: {} },
      }),
      JSON.stringify({
        custom_id: "status-fraction",
        response: { status_code: 200.5, body: {} },
      }),
      JSON.stringify({
        custom_id: "status-string",
        response: { status_code: "200", body: {} },
      }),
      JSON.stringify({
        custom_id: "body-string",
        response: { status_code: 200, body: "ok" },
      }),
      JSON.stringify({
        custom_id: "body-array",
        response: { status_code: 200, body: [] },
      }),
    ];
    for (const line of malformedLines) {
      protocolErrorFrom(
        () => parseOpenAIResponsesBatchResults(line, resultMetadata),
        `line ${line.slice(0, 60)}`,
      );
    }

    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          resultLines([
            succeededEntry("duplicate-id"),
            succeededEntry("duplicate-id"),
          ]),
          resultMetadata,
        ),
      "duplicate custom_id entries",
    );

    const malformedBodies: Array<{ name: string; body: unknown }> = [
      { name: "missing status", body: { output: [] } },
      { name: "invalid status", body: { status: "in_progress", output: [] } },
      { name: "non-string status", body: { status: 1, output: [] } },
      { name: "missing output", body: { status: "completed" } },
      {
        name: "non-array output",
        body: { status: "completed", output: {} },
      },
      {
        name: "non-record output item",
        body: { status: "completed", output: [null] },
      },
      {
        name: "empty item type",
        body: { status: "completed", output: [{ type: "" }] },
      },
      {
        name: "unsupported item type",
        body: { status: "completed", output: [{ type: "web_search_call" }] },
      },
      {
        name: "message invalid role",
        body: {
          status: "completed",
          output: [{ type: "message", role: "user", content: [] }],
        },
      },
      {
        name: "message missing content",
        body: {
          status: "completed",
          output: [{ type: "message", role: "assistant" }],
        },
      },
      {
        name: "message non-array content",
        body: {
          status: "completed",
          output: [{ type: "message", role: "assistant", content: "text" }],
        },
      },
      {
        name: "message non-record part",
        body: {
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [null] }],
        },
      },
      {
        name: "message unknown part type",
        body: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "input_text", text: "x" }],
            },
          ],
        },
      },
      {
        name: "message text not string",
        body: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: 5 }],
            },
          ],
        },
      },
      {
        name: "function call empty call_id",
        body: {
          status: "completed",
          output: [
            { type: "function_call", call_id: "", name: "x", arguments: "{}" },
          ],
        },
      },
      {
        name: "function call blank name",
        body: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "   ",
              arguments: "{}",
            },
          ],
        },
      },
      {
        name: "function call arguments not string",
        body: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "x",
              arguments: {},
            },
          ],
        },
      },
      {
        name: "function call arguments not json",
        body: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "x",
              arguments: "not json",
            },
          ],
        },
      },
      {
        name: "function call arguments not object",
        body: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "x",
              arguments: "[]",
            },
          ],
        },
      },
      {
        name: "duplicate call ids",
        body: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "x",
              arguments: "{}",
            },
            {
              type: "function_call",
              call_id: "call_1",
              name: "y",
              arguments: "{}",
            },
          ],
        },
      },
      {
        name: "reasoning summary non-array",
        body: {
          status: "completed",
          output: [{ type: "reasoning", summary: "plan" }],
        },
      },
      {
        name: "reasoning summary non-record part",
        body: {
          status: "completed",
          output: [{ type: "reasoning", summary: [null] }],
        },
      },
      {
        name: "reasoning summary wrong part type",
        body: {
          status: "completed",
          output: [
            {
              type: "reasoning",
              summary: [{ type: "reasoning_text", text: "x" }],
            },
          ],
        },
      },
      {
        name: "reasoning summary text not string",
        body: {
          status: "completed",
          output: [
            {
              type: "reasoning",
              summary: [{ type: "summary_text", text: 5 }],
            },
          ],
        },
      },
      {
        name: "usage string",
        body: { status: "completed", output: [], usage: "bad" },
      },
      {
        name: "usage negative",
        body: {
          status: "completed",
          output: [],
          usage: { input_tokens: -1, output_tokens: 1 },
        },
      },
      {
        name: "usage cached exceeds input",
        body: {
          status: "completed",
          output: [],
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            input_tokens_details: { cached_tokens: 2 },
          },
        },
      },
      {
        name: "incomplete details non-record",
        body: {
          status: "incomplete",
          output: [],
          incomplete_details: "bad",
        },
      },
      {
        name: "incomplete reason non-string",
        body: {
          status: "incomplete",
          output: [],
          incomplete_details: { reason: 5 },
        },
      },
      {
        name: "failed body malformed error",
        body: { status: "failed", error: "bad", output: [] },
      },
    ];
    for (const entry of malformedBodies) {
      const line = JSON.stringify(succeededEntry("bad", entry.body));
      protocolErrorFrom(
        () => parseOpenAIResponsesBatchResults(line, resultMetadata),
        entry.name,
      );
    }
  });

  it("enforces item, line, body, output, content, and reasoning bounds", () => {
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          "x".repeat(MAX_PROVIDER_BATCH_LINE_BYTES + 1),
          resultMetadata,
        ),
      "oversized line",
    );
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          "x".repeat(MAX_PROVIDER_BATCH_RESULT_BYTES + 1),
          resultMetadata,
        ),
      "oversized body",
    );
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          resultLines([succeededEntry("a"), succeededEntry("b")]),
          resultMetadata,
          { maxItems: 1 },
        ),
      "too many entries",
    );
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          resultLines([
            succeededEntry("too-many-items", {
              status: "completed",
              output: Array.from(
                { length: MAX_OPENAI_RESPONSES_OUTPUT_ITEMS + 1 },
                () => ({ type: "reasoning", summary: [] }),
              ),
            }),
          ]),
          resultMetadata,
        ),
      "too many output items",
    );
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          resultLines([
            succeededEntry("too-many-parts", {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: Array.from(
                    { length: MAX_OPENAI_RESPONSES_CONTENT_PARTS + 1 },
                    () => ({ type: "output_text", text: "x" }),
                  ),
                },
              ],
            }),
          ]),
          resultMetadata,
        ),
      "too many content parts",
    );
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          resultLines([
            succeededEntry("too-many-summary-parts", {
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  summary: Array.from(
                    { length: MAX_OPENAI_RESPONSES_CONTENT_PARTS + 1 },
                    () => ({ type: "summary_text", text: "x" }),
                  ),
                },
              ],
            }),
          ]),
          resultMetadata,
        ),
      "too many reasoning summary parts",
    );
    protocolErrorFrom(
      () =>
        parseOpenAIResponsesBatchResults(
          resultLines([
            succeededEntry("oversized-reasoning", {
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  summary: [
                    {
                      type: "summary_text",
                      text: "r".repeat(MAX_REASONING_MESSAGE_BYTES),
                    },
                  ],
                },
              ],
            }),
          ]),
          resultMetadata,
        ),
      "oversized reasoning",
    );
  });
});

describe("OpenAI Responses batch job parsing", () => {
  it("maps statuses, optional ids, counts, timestamps, and sanitized errors", () => {
    expect(parseOpenAIResponsesBatchJob(jobPayload(), resultMetadata)).toEqual({
      id: "batch_1",
      status: "validating",
      inputFileId: "file-input-1",
      createdAt: CREATED_AT,
      expiresAt: EXPIRES_AT,
      requestCounts: { total: 2, completed: 0, failed: 0 },
    });

    expect(
      parseOpenAIResponsesBatchJob(
        jobPayload({
          status: "cancelling",
          cancelling_at: CANCEL_AT,
        }),
        resultMetadata,
      ),
    ).toMatchObject({
      status: "cancelling",
      cancellingAt: CANCEL_AT,
    });

    expect(
      parseOpenAIResponsesBatchJob(
        completedJobPayload({
          error_file_id: "file-error-1",
          request_counts: {
            total: 5,
            completed: 1,
            failed: 1,
            processing: 2,
            cancelled: 1,
            expired: 0,
          },
        }),
        resultMetadata,
      ),
    ).toEqual({
      id: "batch_1",
      status: "completed",
      inputFileId: "file-input-1",
      outputFileId: "file-output-1",
      errorFileId: "file-error-1",
      createdAt: CREATED_AT,
      completedAt: COMPLETED_AT,
      expiresAt: EXPIRES_AT,
      requestCounts: {
        total: 5,
        completed: 1,
        failed: 1,
        processing: 2,
        cancelled: 1,
        expired: 0,
      },
    });

    const minimal = parseOpenAIResponsesBatchJob(
      { id: "batch_2", status: "in_progress", input_file_id: "file_2" },
      resultMetadata,
    );
    expect(minimal).toEqual({
      id: "batch_2",
      status: "in_progress",
      inputFileId: "file_2",
    });

    const failed = parseOpenAIResponsesBatchJob(
      jobPayload({
        status: "failed",
        failed_at: COMPLETED_AT,
        errors: {
          data: [
            {
              code: "server_error",
              message: `${SECRET} ${"m".repeat(3_000)}`,
            },
          ],
        },
      }),
      resultMetadata,
    );
    expect(failed).toMatchObject({
      status: "failed",
      failedAt: COMPLETED_AT,
      error: { code: "server_error" },
    });
    expect(failed.error?.message?.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
    expect(failed.error?.message).not.toContain(SECRET);
  });

  it("rejects malformed job payloads strictly", () => {
    const malformed: unknown[] = [
      null,
      [],
      {},
      jobPayload({ status: "unknown" }),
      jobPayload({ input_file_id: "../escape" }),
      jobPayload({ output_file_id: "../escape" }),
      jobPayload({ error_file_id: 5 }),
      jobPayload({ created_at: -1 }),
      jobPayload({ completed_at: 1.5 }),
      jobPayload({ expires_at: "1700000000" }),
      jobPayload({ cancelling_at: Number.MAX_SAFE_INTEGER + 1 }),
      jobPayload({ failed_at: -5 }),
      jobPayload({ request_counts: "bad" }),
      jobPayload({ request_counts: { total: 1, completed: 0 } }),
      jobPayload({
        request_counts: { total: 1, completed: 0, failed: 0, processing: -1 },
      }),
      jobPayload({
        request_counts: { total: 1, completed: 0, failed: 0, cancelled: "1" },
      }),
      jobPayload({
        request_counts: { total: 1, completed: 0, failed: 0, expired: 1.5 },
      }),
      jobPayload({ error: "not-an-object" }),
      jobPayload({ errors: "not-an-object" }),
    ];
    for (const payload of malformed) {
      protocolErrorFrom(
        () => parseOpenAIResponsesBatchJob(payload, resultMetadata),
        JSON.stringify(payload) ?? String(payload),
      );
    }
  });
});
