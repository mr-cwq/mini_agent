import {
  MAX_PROVIDER_BATCH_LINE_BYTES,
  type ProviderBatchRequest,
  ProviderError,
  ProviderRequestError,
  validateProviderBatchRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./execution/index.js";
import {
  buildOpenAIBatchJsonl,
  parseOpenAIBatchJob,
  parseOpenAIBatchResults,
} from "./openai/batch.js";
import { ProviderFactory } from "./provider-factory.js";
import { createManualProviderClock } from "./testing/manual-clock.js";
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

const SECRET = "sk-batch-secret-value";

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
          adapter: "openai-compatible",
          baseURL,
          apiKeyEnv: "PRIMARY_KEY",
          ...connectionExtra,
        },
      },
      models: {
        main: { connection: "primary", model: "batch-model" },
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

const request: ProviderBatchRequest = {
  items: [
    {
      customId: "req-1",
      request: {
        messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
        tools: [tool],
        maxOutputTokens: 16,
        providerOptions: {
          "openai-compatible": { streamUsage: true },
        },
      },
    },
    {
      customId: "req-2",
      request: {
        messages: [{ role: "user", parts: [{ type: "text", text: "second" }] }],
        tools: [],
      },
    },
  ],
};

function jobPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "batch_1",
    object: "batch",
    status: "validating",
    input_file_id: "file-input-1",
    created_at: 1_700_000_000,
    request_counts: { total: 2, completed: 0, failed: 0 },
    errors: null,
    ...overrides,
  };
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

describe("standard batch operations", () => {
  it("submits, retrieves, lists, cancels, and downloads normalized batch data against a loopback server", async () => {
    const completedJob = jobPayload({
      status: "completed",
      output_file_id: "file-output-1",
      completed_at: 1_700_000_010,
      request_counts: { total: 2, completed: 1, failed: 1 },
    });
    const resultLines = [
      JSON.stringify({
        id: "r1",
        custom_id: "req-1",
        response: {
          status_code: 200,
          body: {
            id: "chatcmpl-1",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "done",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "read_file", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 3,
              completion_tokens: 2,
              total_tokens: 5,
            },
          },
        },
        error: null,
      }),
      JSON.stringify({
        id: "r2",
        custom_id: "req-2",
        response: {
          status_code: 400,
          body: {
            error: {
              code: "invalid_request",
              message: `bad request ${SECRET}`,
            },
          },
        },
        error: null,
      }),
    ].join("\n");
    const server = await startServer({
      responses: [
        { json: { id: "file-input-1", object: "file", purpose: "batch" } },
        { json: jobPayload() },
        { json: completedJob },
        {
          json: {
            object: "list",
            data: [completedJob],
            first_id: "batch_1",
            last_id: "batch_1",
            has_more: false,
          },
        },
        {
          json: jobPayload({
            status: "cancelling",
            cancelling_at: 1_700_000_005,
          }),
        },
        {
          headers: { "content-type": "application/jsonl" },
          body: resultLines,
        },
      ],
    });
    const recorded = recordingObserver();
    const runtime = new ProviderExecutionRuntime({
      observer: recorded.observer,
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
      executionRuntime: runtime,
    });

    const submitted = await factory.submitBatch("main", request);
    expect(submitted).toEqual({
      id: "batch_1",
      status: "validating",
      inputFileId: "file-input-1",
      createdAt: 1_700_000_000,
      requestCounts: { total: 2, completed: 0, failed: 0 },
    });

    expect(server.requests[0]?.method).toBe("POST");
    expect(server.requests[0]?.path).toBe("/v1/files");
    expect(server.requests[0]?.header("authorization")).toBe(
      `Bearer ${SECRET}`,
    );
    const uploadContentType = server.requests[0]?.header("content-type") ?? "";
    expect(uploadContentType).toMatch(/^multipart\/form-data; boundary=/);
    const uploadBody = server.requests[0]?.body ?? "";
    expect(uploadBody).toContain('name="purpose"');
    expect(uploadBody).toContain("batch");
    expect(uploadBody).toContain('filename="batch.jsonl"');
    const jsonl = extractMultipartJsonl(uploadBody, uploadContentType);
    const lines = jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      custom_id: "req-1",
      method: "POST",
      url: "/v1/chat/completions",
      body: {
        model: "batch-model",
        max_completion_tokens: 16,
        messages: [{ role: "user", content: "hello" }],
      },
    });
    const firstBody = (lines[0]?.body ?? {}) as Record<string, unknown>;
    expect(firstBody.stream).toBeUndefined();
    expect(firstBody.stream_options).toBeUndefined();
    expect(lines[1]).toMatchObject({
      custom_id: "req-2",
      body: { model: "batch-model" },
    });

    expect(server.requests[1]?.method).toBe("POST");
    expect(server.requests[1]?.path).toBe("/v1/batches");
    expect(server.requests[1]?.json()).toEqual({
      input_file_id: "file-input-1",
      endpoint: "/v1/chat/completions",
      completion_window: "24h",
    });

    const retrieved = await factory.getBatch("main", "batch_1");
    expect(retrieved).toMatchObject({
      id: "batch_1",
      status: "completed",
      inputFileId: "file-input-1",
      outputFileId: "file-output-1",
      completedAt: 1_700_000_010,
      requestCounts: { total: 2, completed: 1, failed: 1 },
    });
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/v1/batches/batch_1");

    const listed = await factory.listBatches("main", {
      limit: 2,
      after: "batch_1",
    });
    expect(server.requests[3]?.path).toBe("/v1/batches");
    expect(server.requests[3]?.query).toBe("limit=2&after=batch_1");
    expect(listed).toEqual({
      jobs: [
        {
          id: "batch_1",
          status: "completed",
          inputFileId: "file-input-1",
          outputFileId: "file-output-1",
          createdAt: 1_700_000_000,
          completedAt: 1_700_000_010,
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
    expect(cancelled).toMatchObject({
      id: "batch_1",
      status: "cancelling",
      cancellingAt: 1_700_000_005,
    });

    const results = await factory.downloadBatchResults("main", {
      kind: "file",
      id: "file-output-1",
    });
    expect(server.requests[5]?.method).toBe("GET");
    expect(server.requests[5]?.path).toBe("/v1/files/file-output-1/content");
    expect(results.results).toHaveLength(2);
    expect(results.results[0]).toEqual({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "done",
        toolCalls: [
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: "{}",
          },
        ],
        finishReason: "stop",
        rawFinishReason: "stop",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          source: "provider",
        },
      },
    });
    expect(results.results[1]).toMatchObject({
      customId: "req-2",
      status: "error",
      error: { code: "invalid_request" },
    });
    const errorResult = results.results[1];
    if (errorResult?.status === "error") {
      expect(errorResult.error.message).not.toContain(SECRET);
      expect(errorResult.error.message).toContain("[REDACTED]");
    }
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

  it("polls with shared runtime timers and observations", async () => {
    const completed = jobPayload({
      id: "batch_poll",
      status: "completed",
      output_file_id: "file-output-1",
    });
    const inProgress = jobPayload({
      id: "batch_poll",
      status: "in_progress",
    });
    const server = await startServer({
      responses: [
        { json: inProgress },
        { json: inProgress },
        { json: completed },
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
    expect(seen).toEqual(["in_progress", "in_progress", "completed"]);
    expect(recorded.observations.map((entry) => entry.operation)).toEqual([
      "batch_status",
      "batch_status",
      "batch_status",
    ]);
    expect(recorded.observations.map((entry) => entry.decision)).toEqual([
      "completed",
      "completed",
      "completed",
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
    const reason = new Error("caller cancelled batch poll");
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

  it("fails closed on failed batch states with bounded sanitized errors", async () => {
    const server = await startServer({
      responses: [
        {
          json: jobPayload({
            status: "failed",
            failed_at: 1_700_000_020,
            error: {
              code: "server_error",
              message: `${SECRET} ${"x".repeat(3_000)}`,
            },
          }),
        },
      ],
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });
    const result = factory.waitForBatch("main", "batch_1", {
      pollIntervalMs: 10,
    });
    const error = await result.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "batch", retryable: false });
    const message = (error as ProviderError).message;
    expect(message).not.toContain(SECRET);
    expect(message).toContain("[REDACTED]");
    expect(message.length).toBeLessThan(2_500);
  });

  it("enforces request, JSONL line, and capability limits before network I/O", async () => {
    const server = await startServer({
      defaultResponse: { json: { id: "unexpected" } },
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });

    const huge: ProviderBatchRequest = {
      items: [
        {
          customId: "huge",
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
    };
    const lineError = await factory
      .submitBatch("main", huge)
      .catch((caught: unknown) => caught);
    expect(lineError).toBeInstanceOf(ProviderRequestError);
    expect((lineError as ProviderRequestError).issues[0]?.path).toBe("items.0");
    expect(server.requests).toHaveLength(0);

    const validCaps = validateProviderBatchRequest(request, { maxItems: 1 });
    expect(validCaps.ok).toBe(false);
    expect(validCaps.issues[0]?.path).toBe("items");

    const duplicate = validateProviderBatchRequest({
      items: [
        {
          customId: "same",
          request: { messages: [], tools: [] },
        },
        {
          customId: "same",
          request: { messages: [], tools: [] },
        },
      ],
    });
    expect(duplicate.ok).toBe(false);
    expect(
      duplicate.issues.some(
        (issue) =>
          issue.path.endsWith("customId") &&
          issue.message.includes("Duplicate"),
      ),
    ).toBe(true);

    const ownModel = validateProviderBatchRequest({
      items: [
        {
          customId: "a",
          request: {
            model: "other",
            messages: [],
            tools: [],
          },
        },
      ],
    });
    expect(ownModel.ok).toBe(false);
    expect(
      ownModel.issues.some((issue) => issue.path.endsWith(".request.model")),
    ).toBe(true);

    for (const dialect of ["deepseek", "openrouter"]) {
      const dialectFactory = new ProviderFactory({
        config: configFor(`${server.url}/v1`, { dialect }),
        env: { PRIMARY_KEY: SECRET },
      });
      const submitError = await dialectFactory
        .submitBatch("main", request)
        .catch((caught: unknown) => caught);
      expect(submitError, dialect).toBeInstanceOf(ProviderRequestError);
      expect(
        (submitError as ProviderRequestError).issues.some(
          (issue) =>
            issue.path === "batch" && issue.code === "unsupported_capability",
        ),
      ).toBe(true);
      const statusError = await dialectFactory
        .getBatch("main", "batch_1")
        .catch((caught: unknown) => caught);
      expect(statusError, dialect).toMatchObject({
        category: "unsupported_capability",
      });
    }
    expect(server.requests).toHaveLength(0);
  });

  it("rejects non-file result references before any request", async () => {
    const server = await startServer({
      defaultResponse: { json: { id: "unexpected" } },
    });
    const factory = new ProviderFactory({
      config: configFor(`${server.url}/v1`),
      env: { PRIMARY_KEY: SECRET },
    });
    const rejected = await factory
      .downloadBatchResults("main", { kind: "batch", id: "batch_1" })
      .catch((caught: unknown) => caught);
    expect(rejected).toBeInstanceOf(ProviderRequestError);
    expect(
      (rejected as ProviderRequestError).issues.some(
        (issue) => issue.path === "resultRef.kind",
      ),
    ).toBe(true);

    const invalid = await factory
      .downloadBatchResults("main", { kind: "file", id: "../escape" })
      .catch((caught: unknown) => caught);
    expect(invalid).toBeInstanceOf(ProviderRequestError);
    expect(
      (invalid as ProviderRequestError).issues.some(
        (issue) => issue.path === "resultRef.id",
      ),
    ).toBe(true);
    expect(server.requests).toHaveLength(0);
  });

  it("parses optional batch request counts and rejects invalid values", () => {
    const metadata = { provider: "openai-compatible" };
    const parsed = parseOpenAIBatchJob(
      jobPayload({
        request_counts: {
          total: 5,
          completed: 1,
          failed: 1,
          processing: 2,
          cancelled: 1,
          expired: 0,
        },
      }),
      metadata,
    );
    expect(parsed.requestCounts).toEqual({
      total: 5,
      completed: 1,
      failed: 1,
      processing: 2,
      cancelled: 1,
      expired: 0,
    });

    for (const request_counts of [
      { total: 1, completed: 0, failed: 0, processing: -1 },
      { total: 1, completed: 0, failed: 0, cancelled: "1" },
      { total: 1, completed: 0, failed: 0, expired: 1.5 },
    ]) {
      let caught: unknown;
      try {
        parseOpenAIBatchJob(jobPayload({ request_counts }), metadata);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({ category: "protocol", retryable: false });
    }
  });

  it("normalizes optional reasoning and citations on batch completions", () => {
    const metadata = { provider: "openai-compatible", knownSecrets: [SECRET] };
    const resultLine = (message: Record<string, unknown>) =>
      JSON.stringify({
        id: "r1",
        custom_id: "req-1",
        response: {
          status_code: 200,
          body: {
            id: "chatcmpl-1",
            choices: [
              {
                index: 0,
                message: { role: "assistant", ...message },
                finish_reason: "stop",
              },
            ],
          },
        },
        error: null,
      });

    const results = parseOpenAIBatchResults(
      resultLine({
        content: "answer",
        reasoning_content: "thinking",
        annotations: [
          {
            type: "url_citation",
            url_citation: {
              url: "https://example.com/source",
              title: "Source",
              start_index: 0,
              end_index: 6,
            },
          },
          { type: "url_citation", url_citation: { url: "" } },
        ],
      }),
      metadata,
    );
    expect(results.results[0]).toMatchObject({
      customId: "req-1",
      status: "succeeded",
      response: {
        text: "answer",
        reasoning: "thinking",
        citations: [
          {
            url: "https://example.com/source",
            title: "Source",
            startIndex: 0,
            endIndex: 6,
          },
        ],
      },
    });

    const genericReasoning = parseOpenAIBatchResults(
      resultLine({ content: "answer", reasoning: "generic thinking" }),
      metadata,
    );
    expect(genericReasoning.results[0]).toMatchObject({
      status: "succeeded",
      response: { reasoning: "generic thinking" },
    });

    let caught: unknown;
    try {
      parseOpenAIBatchResults(
        resultLine({ content: "answer", reasoning_content: 5 }),
        metadata,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({ category: "protocol", retryable: false });
  });

  it("fails closed and sanitizes malformed job and result payloads", () => {
    const metadata = { provider: "openai-compatible", knownSecrets: [SECRET] };
    const malformedJobs: unknown[] = [
      null,
      {},
      jobPayload({ status: "unknown" }),
      jobPayload({ input_file_id: "../escape" }),
      jobPayload({ request_counts: { total: 1, completed: "x", failed: 0 } }),
      jobPayload({ error: "not-an-object" }),
    ];
    for (const payload of malformedJobs) {
      let caught: unknown;
      try {
        parseOpenAIBatchJob(payload, metadata);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({ category: "protocol", retryable: false });
    }

    const failed = parseOpenAIBatchJob(
      jobPayload({
        status: "failed",
        error: {
          code: "c".repeat(400),
          message: `${SECRET} ${"m".repeat(3_000)}`,
        },
      }),
      metadata,
    );
    expect(failed.error?.code?.length).toBeLessThanOrEqual(256);
    expect(failed.error?.message?.length).toBeLessThanOrEqual(2_000);
    expect(failed.error?.message).not.toContain(SECRET);

    const malformedResults: string[] = [
      "not json",
      JSON.stringify({ custom_id: "missing-response" }),
      JSON.stringify({
        custom_id: "bad-status",
        response: { status_code: 999, body: {} },
      }),
      JSON.stringify({
        custom_id: 3,
        response: { status_code: 200, body: {} },
      }),
      JSON.stringify({
        custom_id: "bad-completion",
        response: { status_code: 200, body: { choices: [] } },
      }),
    ];
    for (const text of malformedResults) {
      let caught: unknown;
      try {
        parseOpenAIBatchResults(text, metadata);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderError);
      expect(caught).toMatchObject({ category: "protocol", retryable: false });
      if (caught instanceof ProviderError) {
        expect(caught.message).not.toContain(SECRET);
      }
    }

    const hugeLine = "x".repeat(MAX_PROVIDER_BATCH_LINE_BYTES + 1);
    expect(() => parseOpenAIBatchResults(hugeLine, metadata)).toThrow(
      ProviderError,
    );

    const duplicateToolCalls = JSON.stringify({
      id: "r-dup",
      custom_id: "dup-tools",
      response: {
        status_code: 200,
        body: {
          id: "chatcmpl-dup",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_dup",
                    type: "function",
                    function: { name: "a", arguments: "{}" },
                  },
                  {
                    id: "call_dup",
                    type: "function",
                    function: { name: "b", arguments: "{}" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      },
      error: null,
    });
    let duplicateError: unknown;
    try {
      parseOpenAIBatchResults(duplicateToolCalls, metadata);
    } catch (error) {
      duplicateError = error;
    }
    expect(duplicateError).toBeInstanceOf(ProviderError);
    expect(duplicateError).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((duplicateError as ProviderError).message).toMatch(
      /duplicate tool call ids/i,
    );
  });

  it("builds batch JSONL in memory with profile models and rejects invalid item requests", () => {
    const preflightContext = {
      capabilities: resolveStandardCapabilities(),
      dialect: {
        id: "standard",
        createCapabilities: () => resolveStandardCapabilities(),
        defaultStreamUsage: true,
        sendsStreamOptions: true,
        defaultMaxTokensField: "max_completion_tokens" as const,
      },
      variant: "openai" as const,
      adapterName: "openai-compatible",
    };
    const bytes = buildOpenAIBatchJsonl(request, {
      preflight: preflightContext,
      model: "batch-model",
    });
    const text = new TextDecoder().decode(bytes);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trim().split("\n")).toHaveLength(2);
    const first = JSON.parse(text.split("\n")[0] ?? "{}") as Record<
      string,
      unknown
    >;
    expect(first.body).toMatchObject({ model: "batch-model" });
    expect(() =>
      buildOpenAIBatchJsonl(
        {
          items: [
            {
              customId: "bad",
              request: {
                messages: [
                  { role: "user", parts: [{ type: "text", text: "hi" }] },
                ],
                tools: [],
                generation: { topK: 2 },
              },
            },
          ],
        },
        { preflight: preflightContext, model: "batch-model" },
      ),
    ).toThrow(ProviderRequestError);
  });
});

function resolveStandardCapabilities() {
  const provider = new ProviderFactory({
    config: normalizeProviderConfig(
      {
        providers: {
          primary: {
            adapter: "openai-compatible",
            baseURL: "https://api.example.com/v1",
            apiKeyEnv: "PRIMARY_KEY",
          },
        },
        models: { main: { connection: "primary", model: "batch-model" } },
      },
      { env: {} },
    ).config,
    env: { PRIMARY_KEY: SECRET },
  });
  return provider.resolveProfile("main").capabilities;
}
