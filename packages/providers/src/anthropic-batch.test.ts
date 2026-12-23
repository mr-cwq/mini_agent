import { inspect } from "node:util";
import {
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_ERROR_METADATA_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  type ProviderBatchRequest,
  ProviderError,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { anthropicAdapterDefinition } from "./adapters/anthropic.js";
import type {
  ProviderAdapterOperationContext,
  ProviderAuthStrategy,
} from "./adapters/types.js";
import {
  ANTHROPIC_CAPABILITIES,
  type AnthropicFields,
  type AnthropicRoutes,
  buildAnthropicBatchRequestBody,
  createAnthropicRoutes,
  parseAnthropicBatchJob,
  parseAnthropicBatchResults,
} from "./anthropic.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import { createProviderCredentialService } from "./credentials/index.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./execution/index.js";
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

const SECRET = "plain-batch-secret-42";
const CREATED_AT = "2024-09-24T22:52:51.336Z";
const EXPIRES_AT = "2024-09-25T22:52:51.336Z";
const ENDED_AT = "2024-09-24T23:10:00.000Z";
const CANCEL_AT = "2024-09-24T23:00:00.000Z";
const CREATED_MS = Date.parse(CREATED_AT);
const EXPIRES_MS = Date.parse(EXPIRES_AT);
const ENDED_MS = Date.parse(ENDED_AT);
const CANCEL_MS = Date.parse(CANCEL_AT);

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
          adapter: "anthropic",
          baseURL,
          apiKeyEnv: "PRIMARY_KEY",
          ...connectionExtra,
        },
      },
      models: {
        main: { connection: "primary", model: "claude-batch" },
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
    id: "msgbatch_1",
    type: "message_batch",
    processing_status: "in_progress",
    request_counts: {
      processing: 2,
      succeeded: 0,
      errored: 0,
      canceled: 0,
      expired: 0,
    },
    created_at: CREATED_AT,
    expires_at: EXPIRES_AT,
    ended_at: null,
    cancel_initiated_at: null,
    results_url:
      "https://provider-supplied.example/v1/messages/batches/msgbatch_1/results?token=leak",
    ...overrides,
  };
}

function completedJobPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return jobPayload({
    processing_status: "ended",
    request_counts: {
      processing: 0,
      succeeded: 1,
      errored: 1,
      canceled: 0,
      expired: 0,
    },
    ended_at: ENDED_AT,
    ...overrides,
  });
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
        generation: { stop: ["END"] },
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

function succeededResultLine(): unknown {
  return {
    custom_id: "req-1",
    result: {
      type: "succeeded",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-batch",
        content: [
          { type: "thinking", thinking: "plan ", signature: "sig-1" },
          { type: "redacted_thinking", data: "opaque-encrypted-thinking" },
          {
            type: "text",
            text: "Hel",
            citations: [
              {
                type: "web_search_result_location",
                url: "https://example.com/a",
                title: "A",
                cited_text: "quote A",
              },
            ],
          },
          { type: "thinking", thinking: "more" },
          {
            type: "text",
            text: "lo",
            citations: [
              {
                type: "char_location",
                document_title: "Doc",
                cited_text: "quote B",
                start_char_index: 0,
                end_char_index: 4,
              },
            ],
          },
          {
            type: "tool_use",
            id: "tool_1",
            name: "read_file",
            input: { path: "a.txt" },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
          output_tokens_details: { thinking_tokens: 4 },
        },
      },
    },
    extra_entry_field: "ignored",
  };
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
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2);
    });
  }
}

describe("Anthropic Message Batches lifecycle", () => {
  it("advertises batch capability and builds fixed batch routes", () => {
    expect(ANTHROPIC_CAPABILITIES.batch).toBe(true);
    expect(anthropicAdapterDefinition.defaultCapabilities.batch).toBe(true);
    const routes: AnthropicRoutes = createAnthropicRoutes(
      "https://proxy.example/anthropic/",
    );
    expect(routes.batches()).toBe(
      "https://proxy.example/anthropic/v1/messages/batches",
    );
    expect(routes.batches({ limit: 100, afterId: "msgbatch_1" })).toBe(
      "https://proxy.example/anthropic/v1/messages/batches?limit=100&after_id=msgbatch_1",
    );
    expect(routes.batch("msgbatch_1")).toBe(
      "https://proxy.example/anthropic/v1/messages/batches/msgbatch_1",
    );
    expect(routes.cancelBatch("msgbatch_1")).toBe(
      "https://proxy.example/anthropic/v1/messages/batches/msgbatch_1/cancel",
    );
    expect(routes.batchResults("msgbatch_1")).toBe(
      "https://proxy.example/anthropic/v1/messages/batches/msgbatch_1/results",
    );
    expect(createAnthropicRoutes("https://api.anthropic.com").batches()).toBe(
      "https://api.anthropic.com/v1/messages/batches",
    );
  });

  it("runs submit, get, list, cancel, and fixed-route results through ProviderFactory", async () => {
    const resultLines = [
      JSON.stringify(succeededResultLine()),
      JSON.stringify({
        custom_id: "req-2",
        result: {
          type: "errored",
          error: {
            type: "invalid_request_error",
            message: `bad ${SECRET}`,
          },
        },
      }),
      JSON.stringify({
        custom_id: "req-3",
        result: { type: "canceled", message: `ignored ${SECRET}` },
      }),
      JSON.stringify({
        custom_id: "req-4",
        result: { type: "expired" },
      }),
    ].join("\n");
    const server = await startServer({
      responses: [
        { json: jobPayload() },
        {
          json: completedJobPayload({
            results_url: "https://evil.example/steal?token=leak",
          }),
        },
        {
          json: {
            data: [
              completedJobPayload({
                results_url: "https://evil.example/steal?token=leak",
              }),
            ],
            has_more: false,
            first_id: "msgbatch_1",
            last_id: "msgbatch_1",
            additive: "ignored",
          },
        },
        {
          json: jobPayload({
            processing_status: "canceling",
            request_counts: {
              processing: 1,
              succeeded: 1,
              errored: 0,
              canceled: 0,
              expired: 0,
            },
            cancel_initiated_at: CANCEL_AT,
          }),
        },
        {
          headers: { "content-type": "application/x-ndjson" },
          body: `${resultLines}\n`,
        },
      ],
    });
    const recorded = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      observer: recorded.observer,
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/anthropic`, {
        headers: { "X-Custom": "yes" },
      }),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });

    const submitted = await factory.submitBatch("main", batchRequest);
    expect(submitted).toEqual({
      id: "msgbatch_1",
      status: "in_progress",
      createdAt: CREATED_MS,
      expiresAt: EXPIRES_MS,
      requestCounts: {
        total: 2,
        completed: 0,
        failed: 0,
        processing: 2,
        cancelled: 0,
        expired: 0,
      },
    });

    const submitRequest = server.requests[0];
    expect(submitRequest?.method).toBe("POST");
    expect(submitRequest?.path).toBe("/anthropic/v1/messages/batches");
    expect(submitRequest?.header("x-api-key")).toBe(SECRET);
    expect(submitRequest?.header("authorization")).toBeUndefined();
    expect(submitRequest?.header("anthropic-version")).toBe("2026-10-21");
    expect(submitRequest?.header("content-type")).toBe("application/json");
    expect(submitRequest?.header("accept")).toBe("application/json");
    expect(submitRequest?.header("x-custom")).toBe("yes");
    const submittedBody = submitRequest?.json<{
      requests: Array<{
        custom_id: string;
        params: Record<string, unknown>;
      }>;
    }>();
    expect(submittedBody?.requests).toHaveLength(2);
    const firstEntry = submittedBody?.requests[0];
    expect(firstEntry).toMatchObject({
      custom_id: "req-1",
      params: {
        model: "claude-batch",
        max_tokens: 64,
        system: "You are helpful.",
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi" },
          { role: "user", content: "again" },
        ],
        tools: [
          {
            name: "read_file",
            description: "Read a file.",
            input_schema: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
        tool_choice: { type: "auto" },
        stop_sequences: ["END"],
      },
    });
    expect(firstEntry?.params).not.toHaveProperty("stream");
    expect(firstEntry?.params).not.toHaveProperty("stream_options");
    const secondEntry = submittedBody?.requests[1];
    expect(secondEntry).toEqual({
      custom_id: "req-2",
      params: {
        model: "claude-batch",
        max_tokens: 32,
        messages: [{ role: "user", content: "second" }],
      },
    });

    const retrieved = await factory.getBatch("main", "msgbatch_1");
    expect(server.requests[1]?.method).toBe("GET");
    expect(server.requests[1]?.path).toBe(
      "/anthropic/v1/messages/batches/msgbatch_1",
    );
    expect(server.requests[1]?.header("anthropic-version")).toBe("2026-10-21");
    expect(retrieved).toEqual({
      id: "msgbatch_1",
      status: "completed",
      createdAt: CREATED_MS,
      completedAt: ENDED_MS,
      expiresAt: EXPIRES_MS,
      requestCounts: {
        total: 2,
        completed: 1,
        failed: 1,
        processing: 0,
        cancelled: 0,
        expired: 0,
      },
    });
    expect(retrieved).not.toHaveProperty("resultsUrl");
    expect(JSON.stringify(retrieved)).not.toContain("evil.example");

    const listed = await factory.listBatches("main", {
      limit: 2,
      after: "msgbatch_0",
    });
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/anthropic/v1/messages/batches");
    expect(server.requests[2]?.query).toBe("limit=2&after_id=msgbatch_0");
    expect(listed).toEqual({
      jobs: [
        {
          id: "msgbatch_1",
          status: "completed",
          createdAt: CREATED_MS,
          completedAt: ENDED_MS,
          expiresAt: EXPIRES_MS,
          requestCounts: {
            total: 2,
            completed: 1,
            failed: 1,
            processing: 0,
            cancelled: 0,
            expired: 0,
          },
        },
      ],
      hasMore: false,
      firstId: "msgbatch_1",
      lastId: "msgbatch_1",
    });

    const cancelled = await factory.cancelBatch("main", "msgbatch_1");
    expect(server.requests[3]?.method).toBe("POST");
    expect(server.requests[3]?.path).toBe(
      "/anthropic/v1/messages/batches/msgbatch_1/cancel",
    );
    expect(server.requests[3]?.header("content-type")).toBe("application/json");
    expect(cancelled).toEqual({
      id: "msgbatch_1",
      status: "cancelling",
      createdAt: CREATED_MS,
      expiresAt: EXPIRES_MS,
      cancellingAt: CANCEL_MS,
      requestCounts: {
        total: 2,
        completed: 1,
        failed: 0,
        processing: 1,
        cancelled: 0,
        expired: 0,
      },
    });

    const results = await factory.downloadBatchResults("main", {
      kind: "batch",
      id: "msgbatch_1",
    });
    expect(server.requests[4]?.method).toBe("GET");
    expect(server.requests[4]?.path).toBe(
      "/anthropic/v1/messages/batches/msgbatch_1/results",
    );
    expect(server.requests[4]?.query).toBe("");
    expect(server.requests).toHaveLength(5);
    expect(results.results).toHaveLength(4);
    expect(results.results[0]).toEqual({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "Hello",
        reasoning: "plan more",
        citations: [
          { url: "https://example.com/a", title: "A", quote: "quote A" },
          { title: "Doc", quote: "quote B" },
        ],
        toolCalls: [
          {
            type: "tool_call",
            id: "tool_1",
            name: "read_file",
            arguments: '{"path":"a.txt"}',
          },
        ],
        finishReason: "tool_calls",
        rawFinishReason: "tool_use",
        usage: {
          inputTokens: 15,
          outputTokens: 5,
          totalTokens: 20,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
          reasoningTokens: 4,
          source: "provider",
        },
      },
    });
    expect(results.results[1]).toEqual({
      customId: "req-2",
      status: "error",
      error: {
        code: "invalid_request_error",
        message: "bad [REDACTED]",
      },
    });
    expect(results.results[2]).toEqual({
      customId: "req-3",
      status: "error",
      error: { code: "canceled", message: "Batch request was canceled." },
    });
    expect(results.results[3]).toEqual({
      customId: "req-4",
      status: "error",
      error: { code: "expired", message: "Batch request expired." },
    });
    expect(
      recorded.observations.every((entry) => entry.outcome === "success"),
    ).toBe(true);
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_submit",
      "batch_status",
      "batch_list",
      "batch_cancel",
      "batch_file_download",
    ]);
  });

  it("supports bearer auth, custom apiVersion, and proxy prefixes", async () => {
    const server = await startServer({
      responses: [{ json: completedJobPayload() }],
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/proxy`, {
        apiVersion: "2023-06-01",
        auth: { strategy: "bearer" },
        headers: { "X-Trace": "yes" },
      }),
      env: { PRIMARY_KEY: "bearer-secret-value" },
    });
    const job = await factory.getBatch("main", "msgbatch_1");
    expect(job.status).toBe("completed");
    const request = server.requests[0];
    expect(request?.path).toBe("/proxy/v1/messages/batches/msgbatch_1");
    expect(request?.header("authorization")).toBe("Bearer bearer-secret-value");
    expect(request?.header("x-api-key")).toBeUndefined();
    expect(request?.header("anthropic-version")).toBe("2023-06-01");
    expect(request?.header("accept")).toBe("application/json");
    expect(request?.header("content-type")).toBeUndefined();
    expect(request?.header("x-trace")).toBe("yes");
  });

  it("polls through in_progress, cancelling, and completed with shared timers", async () => {
    const server = await startServer({
      responses: [
        { json: jobPayload({ id: "msgbatch_poll" }) },
        {
          json: jobPayload({
            id: "msgbatch_poll",
            processing_status: "canceling",
            cancel_initiated_at: CANCEL_AT,
          }),
        },
        {
          json: completedJobPayload({
            id: "msgbatch_poll",
            request_counts: {
              processing: 0,
              succeeded: 2,
              errored: 0,
              canceled: 0,
              expired: 0,
            },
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
      config: configFor(server.url),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });
    const seen: string[] = [];
    const pending = factory.waitForBatch("main", "msgbatch_poll", {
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
      id: "msgbatch_poll",
      status: "completed",
    });
    expect(server.requests).toHaveLength(3);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(seen).toEqual(["in_progress", "cancelling", "completed"]);
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_status",
      "batch_status",
      "batch_status",
    ]);
  });

  it("fails closed with sanitized errors for failed, expired, and cancelled polling", async () => {
    const cases = [
      {
        status: "failed",
        payload: jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 1,
            canceled: 0,
            expired: 0,
          },
          error: {
            type: "server_error",
            message: `${SECRET} ${"x".repeat(3_000)}`,
          },
        }),
        category: "batch",
      },
      {
        status: "expired",
        payload: jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 0,
            canceled: 0,
            expired: 1,
          },
        }),
        category: "batch",
      },
      {
        status: "cancelled",
        payload: jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          cancel_initiated_at: CANCEL_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 0,
            canceled: 1,
            expired: 0,
          },
        }),
        category: "cancelled",
      },
    ] as const;
    for (const entry of cases) {
      const server = await startServer({
        responses: [{ json: entry.payload }],
      });
      const factory = new ProviderFactory({
        config: configFor(server.url),
        env: { PRIMARY_KEY: SECRET },
      });
      const error = await factory
        .waitForBatch("main", "msgbatch_1", { pollIntervalMs: 10 })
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

  it("rejects non-batch result references and invalid ids before I/O", async () => {
    const server = await startServer({
      defaultResponse: { json: { id: "unexpected" } },
    });
    const factory = new ProviderFactory({
      config: configFor(server.url),
      env: { PRIMARY_KEY: SECRET },
    });
    const fileKind = await factory
      .downloadBatchResults("main", { kind: "file", id: "file_1" })
      .catch((caught: unknown) => caught);
    expect(fileKind).toBeInstanceOf(ProviderRequestError);
    expect(
      (fileKind as ProviderRequestError).issues.some(
        (issue) => issue.path === "resultRef.kind",
      ),
    ).toBe(true);
    const invalidId = await factory
      .downloadBatchResults("main", { kind: "batch", id: "../escape" })
      .catch((caught: unknown) => caught);
    expect(invalidId).toBeInstanceOf(ProviderRequestError);
    expect(
      (invalidId as ProviderRequestError).issues.some(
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
      config: configFor(server.url),
      env: {},
      credentialResolver,
    });
    const missing = await missingFactory
      .getBatch("main", "msgbatch_1")
      .catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(ProviderError);
    expect(missing).toMatchObject({
      category: "credential",
      retryable: false,
    });

    const testContext = createTestContext();
    const baseContext: ProviderAdapterOperationContext<AnthropicFields> = {
      connectionName: "primary",
      baseURL: server.url,
      fields: {},
      headers: {},
      auth: {
        id: "x-api-key",
        headerName: "x-api-key",
        reservedHeaders: ["x-api-key"],
        createHeaders: (credential) => ({ "x-api-key": credential }),
      },
      credential: SECRET,
      attempt: testContext.context,
      model: "claude-batch",
    };
    const unsupportedAuth: ProviderAuthStrategy = {
      id: "api-key",
      headerName: "api-key",
      reservedHeaders: ["api-key"],
      createHeaders: (credential) => ({ "api-key": credential }),
    };
    const getBatch = anthropicAdapterDefinition.getBatch;
    if (getBatch === undefined) {
      throw new Error("Expected Anthropic batch retrieval hook.");
    }
    const badAuth = await getBatch(
      { ...baseContext, auth: unsupportedAuth },
      "msgbatch_1",
    ).catch((caught: unknown) => caught);
    expect(badAuth).toMatchObject({ name: "ConfigError" });
    const badHeaders = await getBatch(
      { ...baseContext, headers: { "anthropic-version": "9999-01-01" } },
      "msgbatch_1",
    ).catch((caught: unknown) => caught);
    expect(badHeaders).toMatchObject({ name: "ConfigError" });
    expect(server.requests).toHaveLength(0);
  });

  it("retries retryable HTTP failures with observations and redacts non-retryable HTTP errors", async () => {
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
      config: configFor(retryServer.url, {
        retry: { maxAttempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
        limits: { rateLimit: null },
      }),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });
    const pending = retryFactory.submitBatch("main", batchRequest);
    await waitUntil(
      () =>
        retryServer.requests.length === 1 && clock.pendingTimerCount() === 1,
    );
    clock.advanceBy(1_000);
    await expect(pending).resolves.toMatchObject({
      id: "msgbatch_1",
      status: "in_progress",
    });
    expect(retryServer.requests).toHaveLength(2);
    expect(retryServer.requests[0]?.path).toBe("/v1/messages/batches");
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_submit",
      "batch_submit",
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
      config: configFor(errorServer.url, {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      }),
      env: { PRIMARY_KEY: SECRET },
    });
    const error = await errorFactory
      .getBatch("main", "msgbatch_1")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "invalid_request",
      retryable: false,
      provider: "anthropic",
      connection: "primary",
      model: "claude-batch",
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
      config: configFor(timeoutServer.url, {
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
    const pendingTimeout = timeoutFactory.getBatch("main", "msgbatch_1");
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
      config: configFor(cancelServer.url),
      env: { PRIMARY_KEY: SECRET },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled batch operation");
    const pendingCancel = cancelFactory.getBatch("main", "msgbatch_1", {
      signal: controller.signal,
    });
    await waitUntil(() => cancelServer.requests.length === 1);
    controller.abort(reason);
    await expect(pendingCancel).rejects.toBe(reason);
  });
});

describe("Anthropic Message Batches validation and limits", () => {
  it("maps inline requests and rejects invalid items before network I/O", async () => {
    const server = await startServer({
      defaultResponse: { json: jobPayload() },
    });
    const factory = new ProviderFactory({
      config: configFor(server.url),
      env: { PRIMARY_KEY: SECRET },
    });
    const missingMaxTokens = await factory
      .submitBatch("main", {
        items: [
          {
            customId: "missing-max",
            request: {
              messages: [
                { role: "user", parts: [{ type: "text", text: "x" }] },
              ],
              tools: [],
            },
          },
        ],
      })
      .catch((caught: unknown) => caught);
    expect(missingMaxTokens).toBeInstanceOf(ProviderRequestError);
    expect((missingMaxTokens as ProviderRequestError).issues).toEqual([
      expect.objectContaining({
        path: "items.0.request.maxOutputTokens",
        code: "invalid_request",
      }),
    ]);

    const unsupportedOption = await factory
      .submitBatch("main", {
        items: [
          {
            customId: "unsupported",
            request: {
              messages: [
                { role: "user", parts: [{ type: "text", text: "x" }] },
              ],
              tools: [],
              maxOutputTokens: 16,
              temperature: 0.5,
            },
          },
        ],
      })
      .catch((caught: unknown) => caught);
    expect(unsupportedOption).toBeInstanceOf(ProviderRequestError);
    expect(
      (unsupportedOption as ProviderRequestError).issues.some(
        (issue) =>
          issue.path === "items.0.request.temperature" &&
          issue.code === "unsupported_capability",
      ),
    ).toBe(true);

    const duplicate = await factory
      .submitBatch("main", {
        items: [
          {
            customId: "same",
            request: {
              messages: [
                { role: "user", parts: [{ type: "text", text: "a" }] },
              ],
              tools: [],
              maxOutputTokens: 8,
            },
          },
          {
            customId: "same",
            request: {
              messages: [
                { role: "user", parts: [{ type: "text", text: "b" }] },
              ],
              tools: [],
              maxOutputTokens: 8,
            },
          },
        ],
      })
      .catch((caught: unknown) => caught);
    expect(duplicate).toBeInstanceOf(ProviderRequestError);
    expect(
      (duplicate as ProviderRequestError).issues.some(
        (issue) =>
          issue.path === "items.1.customId" &&
          issue.message.includes("Duplicate"),
      ),
    ).toBe(true);

    const ownModel = await factory
      .submitBatch("main", {
        items: [
          {
            customId: "model",
            request: {
              model: "other",
              messages: [
                { role: "user", parts: [{ type: "text", text: "a" }] },
              ],
              tools: [],
              maxOutputTokens: 8,
            } as never,
          },
        ],
      })
      .catch((caught: unknown) => caught);
    expect(ownModel).toBeInstanceOf(ProviderRequestError);
    expect(
      (ownModel as ProviderRequestError).issues.some(
        (issue) => issue.path === "items.0.request.model",
      ),
    ).toBe(true);

    const malformedItems: Array<{
      name: string;
      request: Record<string, unknown>;
      path: string;
    }> = [
      {
        name: "non-object message",
        request: {
          messages: [null],
          tools: [],
          maxOutputTokens: 8,
        },
        path: "items.0.request.messages.0",
      },
      {
        name: "non-object message part",
        request: {
          messages: [{ role: "user", parts: [null] }],
          tools: [],
          maxOutputTokens: 8,
        },
        path: "items.0.request.messages.0.parts.0",
      },
      {
        name: "non-object tool-result attachment",
        request: {
          messages: [
            {
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallId: "call_1",
                  content: "result",
                  isError: false,
                  attachments: [null],
                },
              ],
            },
          ],
          tools: [],
          maxOutputTokens: 8,
        },
        path: "items.0.request.messages.0.parts.0.attachments.0",
      },
    ];
    for (const malformed of malformedItems) {
      const caught = await factory
        .submitBatch("main", {
          items: [{ customId: "bad", request: malformed.request as never }],
        })
        .catch((error: unknown) => error);
      expect(caught, malformed.name).toBeInstanceOf(ProviderRequestError);
      expect(
        (caught as ProviderRequestError).issues.some(
          (issue) => issue.path === malformed.path,
        ),
        malformed.name,
      ).toBe(true);
    }

    const hugeItem: ProviderBatchRequest = {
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
            maxOutputTokens: 8,
          },
        },
      ],
    };
    const lineError = await factory
      .submitBatch("main", hugeItem)
      .catch((caught: unknown) => caught);
    expect(lineError).toBeInstanceOf(ProviderRequestError);
    expect((lineError as ProviderRequestError).issues[0]?.path).toBe("items.0");

    const hugeBody: ProviderBatchRequest = {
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
          maxOutputTokens: 8,
        },
      })),
    };
    const bodyError = await factory
      .submitBatch("main", hugeBody)
      .catch((caught: unknown) => caught);
    expect(bodyError).toBeInstanceOf(ProviderRequestError);
    expect((bodyError as ProviderRequestError).issues[0]?.path).toBe("items");
    expect((bodyError as ProviderRequestError).message).toContain(
      String(MAX_PROVIDER_BATCH_JSONL_BYTES),
    );

    const directBuild = buildAnthropicBatchRequestBody(batchRequest, {
      model: "claude-batch",
    });
    expect(directBuild.requests).toHaveLength(2);
    expect(directBuild.requests[0]?.params).not.toHaveProperty("stream");
    expect(server.requests).toHaveLength(0);
  });

  it("enforces the core item count limit before serialization", async () => {
    const server = await startServer({
      defaultResponse: { json: jobPayload() },
    });
    const factory = new ProviderFactory({
      config: configFor(server.url),
      env: { PRIMARY_KEY: SECRET },
    });
    const tooMany: ProviderBatchRequest = {
      items: Array.from(
        { length: MAX_PROVIDER_BATCH_ITEMS + 1 },
        (_, index) => ({
          customId: `c${index}`,
          request: {
            messages: [
              {
                role: "user" as const,
                parts: [{ type: "text" as const, text: "x" }],
              },
            ],
            tools: [],
            maxOutputTokens: 8,
          },
        }),
      ),
    };
    const error = await factory
      .submitBatch("main", tooMany)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderRequestError);
    expect(
      (error as ProviderRequestError).issues.some(
        (issue) => issue.path === "items",
      ),
    ).toBe(true);
    expect(server.requests).toHaveLength(0);
  });

  it("fails closed on malformed batch list payloads and oversized lists", async () => {
    const server = await startServer({
      responses: [
        {
          json: {
            data: Array.from(
              { length: MAX_PROVIDER_BATCH_LIST_LIMIT + 1 },
              (_, index) => jobPayload({ id: `msgbatch_${index}` }),
            ),
            has_more: false,
          },
        },
        { json: { data: "not-array" } },
        { json: { data: [], has_more: "no" } },
        { json: { data: [], first_id: "../escape" } },
        { json: { data: [{ ...jobPayload(), processing_status: "unknown" }] } },
      ],
    });
    const factory = new ProviderFactory({
      config: configFor(server.url),
      env: { PRIMARY_KEY: SECRET },
    });
    for (let index = 0; index < 5; index += 1) {
      const error = await factory
        .listBatches("main")
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ category: "protocol", retryable: false });
      expect(inspect(error)).not.toContain(SECRET);
    }
    expect(server.requests).toHaveLength(5);
  });
});

describe("Anthropic Message Batch job parsing", () => {
  const metadata = { provider: "anthropic", knownSecrets: [SECRET] };

  it("maps processing statuses, terminal statuses, counts, and ISO timestamps", () => {
    const inProgress = parseAnthropicBatchJob(jobPayload(), metadata);
    expect(inProgress).toEqual({
      id: "msgbatch_1",
      status: "in_progress",
      createdAt: CREATED_MS,
      expiresAt: EXPIRES_MS,
      requestCounts: {
        total: 2,
        completed: 0,
        failed: 0,
        processing: 2,
        cancelled: 0,
        expired: 0,
      },
    });

    expect(
      parseAnthropicBatchJob(
        jobPayload({
          processing_status: "canceling",
          cancel_initiated_at: CANCEL_AT,
        }),
        metadata,
      ),
    ).toMatchObject({
      status: "cancelling",
      cancellingAt: CANCEL_MS,
    });

    expect(
      parseAnthropicBatchJob(
        completedJobPayload({
          request_counts: {
            processing: 0,
            succeeded: 1,
            errored: 1,
            canceled: 0,
            expired: 0,
          },
        }),
        metadata,
      ),
    ).toMatchObject({
      status: "completed",
      completedAt: ENDED_MS,
      requestCounts: {
        total: 2,
        completed: 1,
        failed: 1,
        processing: 0,
        cancelled: 0,
        expired: 0,
      },
    });

    expect(
      parseAnthropicBatchJob(
        jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 0,
            canceled: 2,
            expired: 0,
          },
        }),
        metadata,
      ).status,
    ).toBe("cancelled");
    expect(
      parseAnthropicBatchJob(
        jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          cancel_initiated_at: CANCEL_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 0,
            canceled: 0,
            expired: 0,
          },
        }),
        metadata,
      ).status,
    ).toBe("cancelled");

    expect(
      parseAnthropicBatchJob(
        jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 0,
            canceled: 0,
            expired: 2,
          },
        }),
        metadata,
      ),
    ).toMatchObject({
      status: "expired",
      requestCounts: {
        total: 2,
        completed: 0,
        failed: 0,
        processing: 0,
        cancelled: 0,
        expired: 2,
      },
    });

    const failed = parseAnthropicBatchJob(
      jobPayload({
        processing_status: "ended",
        ended_at: ENDED_AT,
        request_counts: {
          processing: 0,
          succeeded: 0,
          errored: 2,
          canceled: 0,
          expired: 0,
        },
        error: {
          type: "overloaded_error",
          message: `${SECRET} ${"m".repeat(3_000)}`,
        },
      }),
      metadata,
    );
    expect(failed).toMatchObject({
      status: "failed",
      completedAt: ENDED_MS,
      failedAt: ENDED_MS,
      error: { code: "overloaded_error" },
    });
    expect(failed.error?.message).not.toContain(SECRET);
    expect(failed.error?.message).toContain("[REDACTED]");
    expect(failed.error?.code?.length ?? 0).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_METADATA_LENGTH,
    );
    expect(failed.error?.message?.length ?? 0).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );

    expect(
      parseAnthropicBatchJob(
        jobPayload({
          processing_status: "ended",
          ended_at: ENDED_AT,
          request_counts: {
            processing: 0,
            succeeded: 0,
            errored: 0,
            canceled: 0,
            expired: 0,
          },
          error: { code: "batch_failed", message: "job failed" },
        }),
        metadata,
      ),
    ).toMatchObject({
      status: "failed",
      error: { code: "batch_failed", message: "job failed" },
    });

    expect(
      parseAnthropicBatchJob(
        jobPayload({
          created_at: null,
          expires_at: undefined,
          type: undefined,
        }),
        metadata,
      ),
    ).not.toHaveProperty("createdAt");
  });

  it("rejects malformed job payloads", () => {
    const malformedJobs: unknown[] = [
      null,
      [],
      jobPayload({ id: "../escape" }),
      jobPayload({ type: "batch" }),
      jobPayload({ processing_status: "failed" }),
      jobPayload({ processing_status: undefined }),
      jobPayload({ request_counts: undefined }),
      jobPayload({ request_counts: "bad" }),
      jobPayload({
        request_counts: {
          processing: -1,
          succeeded: 0,
          errored: 0,
          canceled: 0,
          expired: 0,
        },
      }),
      jobPayload({
        request_counts: {
          processing: 0,
          succeeded: 0.5,
          errored: 0,
          canceled: 0,
          expired: 0,
        },
      }),
      jobPayload({
        request_counts: {
          processing: 0,
          succeeded: Number.MAX_SAFE_INTEGER,
          errored: 1,
          canceled: 0,
          expired: 0,
        },
      }),
      jobPayload({ created_at: "not-a-date" }),
      jobPayload({ created_at: "2024-09-24" }),
      jobPayload({ created_at: 1_700_000_000 }),
      jobPayload({ ended_at: "2024-99-99T99:99:99Z" }),
      jobPayload({ error: "not-an-object" }),
    ];
    for (const payload of malformedJobs) {
      let caught: unknown;
      try {
        parseAnthropicBatchJob(payload, metadata);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({ category: "protocol", retryable: false });
      expect(inspect(caught)).not.toContain(SECRET);
    }
  });
});

describe("Anthropic Message Batch result parsing", () => {
  const metadata = { provider: "anthropic", knownSecrets: [SECRET] };

  it("normalizes succeeded messages with citations, thinking, tools, usage, and null finish", () => {
    const text = [
      "",
      JSON.stringify(succeededResultLine()),
      JSON.stringify({
        custom_id: "minimal",
        result: {
          type: "succeeded",
          message: {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "plain" }],
            stop_reason: null,
          },
        },
      }),
      "",
    ].join("\r\n");
    const parsed = parseAnthropicBatchResults(text, metadata);
    expect(parsed.results).toHaveLength(2);
    expect(parsed.results[0]).toMatchObject({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "Hello",
        reasoning: "plan more",
        citations: [
          { url: "https://example.com/a", title: "A", quote: "quote A" },
          { title: "Doc", quote: "quote B" },
        ],
        toolCalls: [
          {
            type: "tool_call",
            id: "tool_1",
            name: "read_file",
            arguments: '{"path":"a.txt"}',
          },
        ],
        finishReason: "tool_calls",
        rawFinishReason: "tool_use",
        usage: {
          inputTokens: 15,
          outputTokens: 5,
          totalTokens: 20,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
          reasoningTokens: 4,
          source: "provider",
        },
      },
    });
    expect(parsed.results[1]).toEqual({
      customId: "minimal",
      status: "succeeded",
      response: {
        text: "plain",
        toolCalls: [],
        finishReason: null,
      },
    });
    expect(parsed.results[1]).not.toHaveProperty("response.citations");
  });

  it("drops malformed or oversized citations and caps citations per message", () => {
    const messageLine = (citations: unknown[]) =>
      JSON.stringify({
        custom_id: "req-1",
        result: {
          type: "succeeded",
          message: {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "answer", citations }],
            stop_reason: "end_turn",
          },
        },
      });
    const mixed = parseAnthropicBatchResults(
      messageLine([
        null,
        { url: 42 },
        { title: "" },
        { title: "x".repeat(2_000), quote: "q" },
        { url: "https://example.com/ok", title: "Good", cited_text: "quote" },
        { title: "Title", quote: "only quote" },
      ]),
      metadata,
    );
    expect(mixed.results[0]).toMatchObject({
      status: "succeeded",
      response: {
        citations: [
          { url: "https://example.com/ok", title: "Good", quote: "quote" },
          { title: "Title", quote: "only quote" },
        ],
      },
    });

    const many = parseAnthropicBatchResults(
      messageLine(
        Array.from({ length: 300 }, (_, index) => ({
          url: `https://example.com/${index}`,
        })),
      ),
      metadata,
    );
    const response = many.results[0];
    expect(response?.status).toBe("succeeded");
    if (response?.status === "succeeded") {
      expect(response.response.citations).toHaveLength(256);
    }
  });

  it("maps errored, canceled, and expired result entries with sanitized fallbacks", () => {
    const lines = [
      {
        custom_id: "errored-type",
        result: {
          type: "errored",
          error: {
            type: "invalid_request_error",
            message: `${SECRET} ${"m".repeat(3_000)}`,
          },
        },
      },
      {
        custom_id: "errored-code",
        result: { type: "errored", error: { code: "c".repeat(400) } },
      },
      {
        custom_id: "errored-empty",
        result: { type: "errored" },
      },
      {
        custom_id: "canceled",
        result: { type: "canceled", error: { message: SECRET } },
      },
      {
        custom_id: "expired",
        result: { type: "expired" },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    const parsed = parseAnthropicBatchResults(lines, metadata);
    expect(parsed.results[0]).toMatchObject({
      customId: "errored-type",
      status: "error",
      error: { code: "invalid_request_error" },
    });
    const first = parsed.results[0];
    if (first?.status === "error") {
      expect(first.error.message).not.toContain(SECRET);
      expect(first.error.message).toContain("[REDACTED]");
      expect(first.error.message?.length ?? 0).toBeLessThanOrEqual(
        MAX_PROVIDER_ERROR_TEXT_LENGTH,
      );
    }
    const second = parsed.results[1];
    expect(second).toMatchObject({
      customId: "errored-code",
      status: "error",
      error: { message: "Batch item failed." },
    });
    if (second?.status === "error") {
      expect(second.error.code?.length ?? 0).toBeLessThanOrEqual(
        MAX_PROVIDER_ERROR_METADATA_LENGTH,
      );
    }
    expect(parsed.results[2]).toEqual({
      customId: "errored-empty",
      status: "error",
      error: {
        code: "batch_item_failed",
        message: "Batch item failed.",
      },
    });
    expect(parsed.results[3]).toEqual({
      customId: "canceled",
      status: "error",
      error: { code: "canceled", message: "Batch request was canceled." },
    });
    expect(parsed.results[4]).toEqual({
      customId: "expired",
      status: "error",
      error: { code: "expired", message: "Batch request expired." },
    });
  });

  it("fails closed on malformed result lines and entries", () => {
    const message = (overrides: Record<string, unknown> = {}) => ({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      ...overrides,
    });
    const entry = (
      customId: unknown,
      result: unknown,
    ): Record<string, unknown> => ({ custom_id: customId, result });
    const malformed: string[] = [
      "not json",
      `not json ${SECRET}`,
      "[]",
      "42",
      JSON.stringify({ custom_id: "x" }),
      JSON.stringify(entry("", { type: "canceled" })),
      JSON.stringify(entry("a".repeat(65), { type: "canceled" })),
      JSON.stringify(entry(`${SECRET}${"a".repeat(70)}`, { type: "canceled" })),
      JSON.stringify(entry("control\nid", { type: "canceled" })),
      JSON.stringify(entry("x", null)),
      JSON.stringify(entry("x", [])),
      JSON.stringify(entry("x", {})),
      JSON.stringify(entry("x", { type: "pending" })),
      JSON.stringify(entry("x", { type: "succeeded" })),
      JSON.stringify(entry("x", { type: "errored", error: "bad" })),
      JSON.stringify(
        entry("x", { type: "succeeded", message: message({ type: "other" }) }),
      ),
      JSON.stringify(
        entry("x", { type: "succeeded", message: message({ role: "user" }) }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ content: "not-array" }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ content: ["not-object"] }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ content: [{ type: "text" }] }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "text", text: "hi", citations: "bad" }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ content: [{ type: "image" }] }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "tool_use", id: "", name: "t", input: {} }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "tool_use", id: "t1", name: "", input: {} }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "tool_use", id: "t1", name: "t", input: [] }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [
              { type: "tool_use", id: "t1", name: "t", input: {} },
              { type: "tool_use", id: "t1", name: "t", input: {} },
            ],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ content: [{ type: "thinking", thinking: 5 }] }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "thinking", thinking: "x", signature: 5 }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "redacted_thinking", data: "" }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({
            content: [{ type: "redacted_thinking", data: 5 }],
          }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ stop_reason: 5 }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ stop_reason: "   " }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ usage: "bad" }),
        }),
      ),
      JSON.stringify(
        entry("x", {
          type: "succeeded",
          message: message({ usage: { input_tokens: -1 } }),
        }),
      ),
    ];
    for (const text of malformed) {
      let caught: unknown;
      try {
        parseAnthropicBatchResults(text, metadata);
      } catch (error) {
        caught = error;
      }
      expect(caught, text.slice(0, 120)).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({ category: "protocol", retryable: false });
      expect(inspect(caught)).not.toContain(SECRET);
    }
  });

  it("enforces result body, line, and item bounds", () => {
    const line = JSON.stringify({
      custom_id: "x",
      result: { type: "canceled" },
    });
    expect(() =>
      parseAnthropicBatchResults(`${line}\n${line}\n`, metadata, {
        maxItems: 1,
      }),
    ).toThrow(ProviderError);

    expect(() =>
      parseAnthropicBatchResults(
        "x".repeat(MAX_PROVIDER_BATCH_LINE_BYTES + 1),
        metadata,
      ),
    ).toThrow(ProviderError);
    expect(() =>
      parseAnthropicBatchResults(
        "x".repeat(MAX_PROVIDER_BATCH_RESULT_BYTES + 1),
        metadata,
      ),
    ).toThrow(ProviderError);
  });

  it("fails closed on oversized result bodies returned by the server", async () => {
    const server = await startServer({
      responses: [
        {
          headers: { "content-type": "application/x-ndjson" },
          body: "x".repeat(MAX_PROVIDER_BATCH_RESULT_BYTES + 1),
        },
      ],
    });
    const factory = new ProviderFactory({
      config: configFor(server.url),
      env: { PRIMARY_KEY: SECRET },
    });
    const error = await factory
      .downloadBatchResults("main", { kind: "batch", id: "msgbatch_1" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect(inspect(error)).not.toContain(SECRET);
  });
});
