import { describe, expect, it } from "vitest";
import {
  isValidProviderBatchListCursor,
  MAX_PROVIDER_BATCH_ID_LENGTH,
  MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH,
  MAX_PROVIDER_EMBEDDING_INPUTS,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
  type ProviderBatchJob,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
  type ProviderBatchResultRef,
  type ProviderCompletion,
  type ProviderRequest,
  ProviderRequestError,
  preflightProviderBatchListRequest,
  preflightProviderBatchResultRef,
  preflightProviderEmbeddingRequest,
  resolveCapabilities,
  validateProviderBatchListRequest,
  validateProviderBatchResultRef,
  validateProviderEmbeddingRequest,
  validateProviderRequest,
} from "./index.js";

describe("provider embedding operation validation", () => {
  it("accepts valid string and string-array inputs", () => {
    expect(validateProviderEmbeddingRequest({ input: "hello" }).ok).toBe(true);
    expect(
      validateProviderEmbeddingRequest({
        input: ["a", "b"],
        dimensions: 3,
        user: "user-1",
      }).ok,
    ).toBe(true);
  });

  it("rejects malformed inputs, bounds, and unknown keys with paths", () => {
    const cases: Array<{ request: unknown; path: string }> = [
      { request: null, path: "request" },
      { request: { input: "" }, path: "input" },
      { request: { input: [] }, path: "input" },
      { request: { input: [1] }, path: "input[0]" },
      {
        request: {
          input: Array.from(
            { length: MAX_PROVIDER_EMBEDDING_INPUTS + 1 },
            () => "x",
          ),
        },
        path: "input",
      },
      {
        request: {
          input: "x".repeat(MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES + 1),
        },
        path: "input",
      },
      { request: { input: "x", dimensions: 0 }, path: "dimensions" },
      { request: { input: "x", dimensions: 1.2 }, path: "dimensions" },
      { request: { input: "x", user: "" }, path: "user" },
      { request: { input: "x", user: "bad\nuser" }, path: "user" },
      { request: { input: "x", user: "u".repeat(257) }, path: "user" },
      { request: { input: "x", extra: true }, path: "extra" },
    ];
    for (const scenario of cases) {
      const result = validateProviderEmbeddingRequest(scenario.request);
      expect(result.ok, scenario.path).toBe(false);
      expect(
        result.issues.some((issue) => issue.path === scenario.path),
        scenario.path,
      ).toBe(true);
    }
  });

  it("rejects embedding requests when the capability is disabled", () => {
    const capabilities = resolveCapabilities({
      adapterDefaults: { embeddings: false },
    });
    const result = validateProviderEmbeddingRequest(
      { input: "x" },
      { capabilities },
    );
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    ]);
    expect(() =>
      preflightProviderEmbeddingRequest({ input: "x" }, { capabilities }),
    ).toThrow(ProviderRequestError);
  });
});

describe("provider batch contract", () => {
  it("accepts file and batch result references with safe ids", () => {
    const refs: ProviderBatchResultRef[] = [
      { kind: "file", id: "file-output_1" },
      { kind: "batch", id: "msgbatch_01ABC-xyz:1" },
    ];
    for (const ref of refs) {
      expect(validateProviderBatchResultRef(ref)).toEqual([]);
      expect(preflightProviderBatchResultRef(ref)).toEqual(ref);
    }
  });

  it("rejects malformed result references and unsafe ids with path-named issues", () => {
    const cases: Array<{ ref: unknown; path: string }> = [
      { ref: null, path: "resultRef" },
      { ref: [], path: "resultRef" },
      { ref: { kind: "other", id: "ok" }, path: "resultRef.kind" },
      { ref: { id: "ok" }, path: "resultRef.kind" },
      { ref: { kind: "file" }, path: "resultRef.id" },
      { ref: { kind: "file", id: "" }, path: "resultRef.id" },
      { ref: { kind: "file", id: "../escape" }, path: "resultRef.id" },
      { ref: { kind: "batch", id: "batch/1" }, path: "resultRef.id" },
      { ref: { kind: "file", id: "bad\nid" }, path: "resultRef.id" },
      {
        ref: { kind: "file", id: "x".repeat(MAX_PROVIDER_BATCH_ID_LENGTH + 1) },
        path: "resultRef.id",
      },
      {
        ref: { kind: "file", id: "ok", extra: true },
        path: "resultRef.extra",
      },
    ];
    for (const scenario of cases) {
      const issues = validateProviderBatchResultRef(scenario.ref);
      expect(issues, scenario.path).not.toEqual([]);
      expect(
        issues.some((issue) => issue.path === scenario.path),
        scenario.path,
      ).toBe(true);
      expect(() => preflightProviderBatchResultRef(scenario.ref)).toThrow(
        ProviderRequestError,
      );
    }
  });

  it("exposes optional input file ids, richer counts, and completion fields", () => {
    const job: ProviderBatchJob = {
      id: "batch_1",
      status: "completed",
      requestCounts: {
        total: 4,
        completed: 1,
        failed: 1,
        processing: 1,
        cancelled: 1,
        expired: 0,
      },
    };
    const completion: ProviderCompletion = {
      text: "answer",
      reasoning: "thinking",
      citations: [{ url: "https://example.com/source", title: "Example" }],
      toolCalls: [],
      finishReason: "stop",
    };
    expect(job.inputFileId).toBeUndefined();
    expect(job.requestCounts?.processing).toBe(1);
    expect(completion.reasoning).toBe("thinking");
    expect(completion.citations).toHaveLength(1);
  });
});

describe("provider batch list cursor contract", () => {
  const validCursor = "opaque/cursor:value+with=chars and spaces";

  it("accepts valid cursors and preserves after behavior", () => {
    const requests: ProviderBatchListRequest[] = [
      {},
      { limit: 10 },
      { limit: 10, after: "batch_1" },
      { cursor: validCursor },
      {
        limit: 10,
        cursor: "x".repeat(MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH),
      },
    ];
    for (const request of requests) {
      expect(validateProviderBatchListRequest(request)).toEqual({
        ok: true,
        issues: [],
      });
      expect(preflightProviderBatchListRequest(request)).toBe(request);
    }
  });

  it("exposes a reusable cursor guard through public exports", () => {
    expect(isValidProviderBatchListCursor("cursor-1")).toBe(true);
    expect(isValidProviderBatchListCursor(validCursor)).toBe(true);
    expect(
      isValidProviderBatchListCursor(
        "x".repeat(MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH),
      ),
    ).toBe(true);
    const invalid: unknown[] = [
      123,
      null,
      undefined,
      {},
      [],
      "",
      "x".repeat(MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH + 1),
      "bad\ncursor",
      "bad\rcursor",
      "bad\tcursor",
      "bad\u0000cursor",
      "bad\u001fcursor",
      "bad\u007fcursor",
      "bad\u0080cursor",
      "bad\u009fcursor",
      "bad\u2028cursor",
      "bad\u2029cursor",
    ];
    for (const value of invalid) {
      expect(isValidProviderBatchListCursor(value), String(value)).toBe(false);
    }
  });

  it("rejects malformed cursors and after+cursor conflicts with path cursor", () => {
    const requests: unknown[] = [
      { cursor: 42 },
      { cursor: null },
      { cursor: {} },
      { cursor: "" },
      { cursor: "x".repeat(MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH + 1) },
      { cursor: "bad\ncursor" },
      { cursor: "bad\rcursor" },
      { cursor: "bad\u0000cursor" },
      { cursor: "bad\u007fcursor" },
      { cursor: "bad\u0085cursor" },
      { cursor: "bad\u2028cursor" },
      { after: "batch_1", cursor: "cursor_1" },
      { after: "batch_1", cursor: 42 },
    ];
    for (const request of requests) {
      const label = JSON.stringify(request);
      const result = validateProviderBatchListRequest(request);
      expect(result.ok, label).toBe(false);
      expect(
        result.issues.some((issue) => issue.path === "cursor"),
        label,
      ).toBe(true);
      expect(() => preflightProviderBatchListRequest(request)).toThrow(
        ProviderRequestError,
      );
    }
  });

  it("keeps existing limit, after, and unknown-key validation", () => {
    const invalidLimit = validateProviderBatchListRequest({ limit: 101 });
    expect(invalidLimit.ok).toBe(false);
    expect(invalidLimit.issues.some((issue) => issue.path === "limit")).toBe(
      true,
    );
    const invalidAfter = validateProviderBatchListRequest({
      after: "../escape",
    });
    expect(invalidAfter.ok).toBe(false);
    expect(invalidAfter.issues.some((issue) => issue.path === "after")).toBe(
      true,
    );
    const unknown = validateProviderBatchListRequest({ pageToken: "x" });
    expect(unknown.ok).toBe(false);
    expect(unknown.issues.some((issue) => issue.path === "pageToken")).toBe(
      true,
    );
  });

  it("round-trips paging fields through JSON and validates nextCursor", () => {
    const request: ProviderBatchListRequest = {
      limit: 5,
      cursor: validCursor,
    };
    const response: ProviderBatchListResponse = {
      jobs: [],
      hasMore: true,
      firstId: "batch_1",
      lastId: "batch_1",
      nextCursor: validCursor,
    };

    const parsedRequest = JSON.parse(
      JSON.stringify(request),
    ) as ProviderBatchListRequest;
    const parsedResponse = JSON.parse(
      JSON.stringify(response),
    ) as ProviderBatchListResponse;

    expect(parsedRequest).toEqual(request);
    expect(parsedResponse).toEqual(response);
    expect(isValidProviderBatchListCursor(parsedResponse.nextCursor)).toBe(
      true,
    );
  });
});

describe("structured provider option validation issues", () => {
  it("prefixes adapter-relative issue paths", () => {
    const request: ProviderRequest = {
      model: "m",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
      providerOptions: {
        "openai-compatible": { streamUsage: "no" as unknown as boolean },
      },
    };
    const result = validateProviderRequest(request, {
      adapter: "openai-compatible",
      validateProviderOptions: () => [
        { path: "streamUsage", message: "streamUsage must be a boolean." },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toEqual([
        expect.objectContaining({
          path: "providerOptions.openai-compatible.streamUsage",
          code: "invalid_provider_options",
        }),
      ]);
    }
  });
});
