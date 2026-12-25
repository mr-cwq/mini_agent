import { inspect } from "node:util";
import {
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  ProviderError,
  type ProviderErrorCategory,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import type { ProviderAttemptContext } from "../attempt.js";
import {
  type ProviderHttpRequest,
  ProviderHttpTransport,
  type ProviderHttpTransportOptions,
} from "./http.js";
import type {
  ProviderHttpErrorHintInput,
  ProviderHttpErrorHintParser,
} from "./index.js";
import type { ProviderSseEvent } from "./sse.js";
import {
  bytesStream,
  createTestContext,
  delay,
  type FixtureStream,
} from "./test-helpers.js";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function createFetchStub(
  respond: (call: FetchCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const call: FetchCall = { url, init: init ?? {} };
    calls.push(call);
    return respond(call);
  };
  return { fetchImpl, calls };
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject.");
}

async function collectEvents(
  iterable: AsyncIterable<ProviderSseEvent>,
): Promise<ProviderSseEvent[]> {
  const events: ProviderSseEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

function makeTransport(
  response: Response | FixtureStream,
  options: ProviderHttpTransportOptions = {},
): {
  transport: ProviderHttpTransport;
  fixture?: FixtureStream;
  calls: FetchCall[];
} {
  const fixture = isFixtureStream(response) ? response : undefined;
  const stub = createFetchStub(() =>
    fixture === undefined
      ? (response as Response)
      : new Response(fixture.stream, { status: 200 }),
  );
  const transport = new ProviderHttpTransport({
    fetchImpl: stub.fetchImpl,
    ...options,
  });
  return { transport, calls: stub.calls, ...(fixture ? { fixture } : {}) };
}

function isFixtureStream(value: unknown): value is FixtureStream {
  return (
    typeof value === "object" &&
    value !== null &&
    "stream" in value &&
    "state" in value
  );
}

describe("ProviderHttpTransport.send", () => {
  it("uses injected fetch with manual redirect, request fields, and the context signal", async () => {
    const stub = createFetchStub(
      () =>
        new Response(null, {
          status: 200,
          headers: { "x-request-id": "req_ok" },
        }),
    );
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "custom-provider",
      connection: "conn",
      model: "default-model",
    });
    const context = createTestContext({ attempt: 2 });
    const request: ProviderHttpRequest = {
      url: "https://api.example.com/v1/chat",
      method: "POST",
      headers: { "content-type": "application/json", "x-test": "1" },
      body: '{"hello":"world"}',
      model: "request-model",
    };

    const response = await transport.send(request, context.context);

    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0];
    expect(call?.url).toBe("https://api.example.com/v1/chat");
    expect(call?.init.redirect).toBe("manual");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toEqual({
      "content-type": "application/json",
      "x-test": "1",
    });
    expect(call?.init.body).toBe('{"hello":"world"}');
    expect(call?.init.signal).toBe(context.context.signal);
    expect(context.counts.responseStarts).toBe(1);
    expect(response.status).toBe(200);
    expect(response.url).toBe("https://api.example.com/v1/chat");
    expect(response.requestId).toBe("req_ok");
    expect(response.model).toBe("request-model");
  });

  it("reports sanitized request ids to the attempt context after headers arrive", async () => {
    const secret = "sk-live-request-id-report-secret-123456";
    const longId = `req_${secret}_${"x".repeat(400)}`;
    const successEvents: string[] = [];
    const successStub = createFetchStub(
      () =>
        new Response("{}", {
          status: 200,
          headers: { "x-request-id": longId },
        }),
    );
    const successTransport = new ProviderHttpTransport({
      fetchImpl: successStub.fetchImpl,
      knownSecrets: [secret],
    });
    const successContext = createTestContext({
      attempt: 2,
      onResponseStart: () => successEvents.push("responseStart"),
      onRequestId: (value) => successEvents.push(`requestId:${value}`),
    });

    const successResponse = await successTransport.send(
      { url: "https://api.example.com/v1/chat" },
      successContext.context,
    );

    expect(successContext.counts.responseStarts).toBe(1);
    expect(successContext.counts.requestIds).toHaveLength(1);
    const reported = successContext.counts.requestIds[0] ?? "";
    expect(reported).toBe(successResponse.requestId);
    expect(reported).toContain("req_[REDACTED]_");
    expect(reported).not.toContain(secret);
    expect(reported.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
    );
    expect(successEvents[0]).toBe("responseStart");
    expect(successEvents[1]).toBe(`requestId:${reported}`);

    const errorStub = createFetchStub(
      () =>
        new Response("rate limited", {
          status: 429,
          headers: { "openai-request-id": longId },
        }),
    );
    const errorTransport = new ProviderHttpTransport({
      fetchImpl: errorStub.fetchImpl,
      knownSecrets: [secret],
    });
    const errorContext = createTestContext({ attempt: 3 });

    const error = await captureError(() =>
      errorTransport.send(
        { url: "https://api.example.com/v1/chat" },
        errorContext.context,
      ),
    );

    expect(errorContext.counts.requestIds).toHaveLength(1);
    const errorReported = errorContext.counts.requestIds[0] ?? "";
    expect(errorReported).toBe(reported);
    expect(error).toMatchObject({
      category: "rate_limit",
      requestId: errorReported,
      attempt: 3,
    });
    expect((error as ProviderError).message).not.toContain(secret);
  });

  it("does not report request ids when response headers lack one", async () => {
    const stub = createFetchStub(() => new Response("{}", { status: 200 }));
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const context = createTestContext();

    const response = await transport.send(
      { url: "https://api.example.com/v1/chat" },
      context.context,
    );

    expect(response.requestId).toBeUndefined();
    expect(context.counts.requestIds).toEqual([]);
    expect(context.counts.responseStarts).toBe(1);
  });

  it("works with custom adapter contexts that omit reportRequestId", async () => {
    const stub = createFetchStub(
      () =>
        new Response("{}", {
          status: 200,
          headers: { "x-request-id": "req_minimal_context" },
        }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const controller = new AbortController();
    const minimalContext: ProviderAttemptContext = {
      attempt: 1,
      signal: controller.signal,
      reportResponseStart() {},
      reportActivity() {},
    };

    const response = await transport.send(
      { url: "https://api.example.com/v1/chat" },
      minimalContext,
    );

    expect(response.status).toBe(200);
    expect(response.requestId).toBe("req_minimal_context");

    const errorStub = createFetchStub(
      () => new Response("error", { status: 500 }),
    );
    const errorTransport = new ProviderHttpTransport({
      fetchImpl: errorStub.fetchImpl,
    });
    const error = await captureError(() =>
      errorTransport.send(
        { url: "https://api.example.com/v1/chat" },
        minimalContext,
      ),
    );
    expect(error).toMatchObject({ category: "server", status: 500 });
  });

  it("defaults fetchImpl to global fetch and redirect to manual", async () => {
    const originalFetch = globalThis.fetch;
    let seenInit: RequestInit | undefined;
    const stub: typeof fetch = async (_input, init) => {
      seenInit = init;
      return new Response("{}", { status: 200 });
    };
    globalThis.fetch = stub;
    try {
      const transport = new ProviderHttpTransport();
      const context = createTestContext();
      await transport.send(
        { url: "https://api.example.com/v1" },
        context.context,
      );
      expect(seenInit?.redirect).toBe("manual");
      expect(context.counts.responseStarts).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sanitizes the response handle URL and bounds request ids", async () => {
    const longRequestId = `req_${"x".repeat(500)}`;
    const stub = createFetchStub(
      () =>
        new Response("{}", {
          status: 200,
          headers: { "openai-request-id": longRequestId },
        }),
    );
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      knownSecrets: ["super-secret-key"],
    });
    const context = createTestContext();

    const response = await transport.send(
      {
        url: "https://user:pass@api.example.com/v1/chat?api_key=query-secret#frag",
      },
      context.context,
    );

    expect(response.url).toBe("https://api.example.com/v1/chat");
    expect(response.requestId).toBeDefined();
    expect(response.requestId?.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
    );
    expect(response.requestId).toContain("req_xxx");
  });

  it("rejects 3xx redirects as non-retryable protocol errors and cancels the body", async () => {
    const fixture = bytesStream(["redirect body"], { holdOpen: true });
    const stub = createFetchStub(
      () =>
        new Response(fixture.stream, {
          status: 302,
          headers: {
            location: "https://evil.example/next",
            "x-request-id": "req_redirect",
          },
        }),
    );
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
    });
    const context = createTestContext({ attempt: 3 });

    const error = await captureError(() =>
      transport.send({ url: "https://api.example.com/v1" }, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      status: 302,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
      requestId: "req_redirect",
      attempt: 3,
    });
    expect((error as ProviderError).message).toContain("302");
    expect((error as ProviderError).message).toContain("protocol");
    expect((error as ProviderError).message).toContain("req_redirect");
    expect(context.counts.responseStarts).toBe(1);
    expect(context.counts.activity).toBe(0);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("classifies HTTP statuses and provider hints without leaking bodies", async () => {
    const cases: Array<[number, string, string, boolean]> = [
      [401, "BODY_MARKER unauthorized", "authentication", false],
      [402, "BODY_MARKER payment required", "quota", false],
      [408, "BODY_MARKER timeout", "timeout", true],
      [413, "BODY_MARKER too large", "context_length", false],
      [429, "BODY_MARKER rate limited", "rate_limit", true],
      [
        429,
        '{"error":{"message":"BODY_MARKER","code":"insufficient_quota"}}',
        "quota",
        false,
      ],
      [
        400,
        '{"error":{"message":"BODY_MARKER","code":"context_length_exceeded"}}',
        "context_length",
        false,
      ],
      [
        400,
        '{"error":{"message":"BODY_MARKER","code":"content_policy_violation"}}',
        "content_filter",
        false,
      ],
      [400, "BODY_MARKER bad request", "invalid_request", false],
      [404, "BODY_MARKER not found", "invalid_request", false],
      [500, "BODY_MARKER server error", "server", true],
      [503, "BODY_MARKER service unavailable", "overloaded", true],
      [529, "BODY_MARKER overloaded", "overloaded", true],
    ];

    for (const [status, body, category, retryable] of cases) {
      const stub = createFetchStub(() => new Response(body, { status }));
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
        provider: "custom-provider",
        model: "model-x",
      });
      const context = createTestContext({ attempt: 1 });

      const error = await captureError(() =>
        transport.send({ url: "https://api.example.com/v1" }, context.context),
      );

      expect(error, `${status} ${category}`).toBeInstanceOf(ProviderError);
      const providerError = error as ProviderError;
      expect(providerError, `${status} ${category}`).toMatchObject({
        category,
        status,
        retryable,
        provider: "custom-provider",
        model: "model-x",
        attempt: 1,
      });
      expect(providerError.message).toContain(String(status));
      expect(providerError.message).toContain(category);
      expect(providerError.message).not.toContain("BODY_MARKER");
      expect(providerError.detail).toBeUndefined();
      expect(inspect(providerError)).not.toContain("BODY_MARKER");
      expect(context.counts.responseStarts).toBe(1);
    }
  });

  it("parses Retry-After seconds and HTTP-date with an injectable clock", async () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const cases: Array<[string | undefined, number | undefined]> = [
      ["2", 2_000],
      ["1.5", 1_500],
      ["Thu, 01 Jan 2026 00:00:05 GMT", 5_000],
      ["Wed, 31 Dec 2025 23:59:59 GMT", 0],
      ["not-a-date", undefined],
      [undefined, undefined],
    ];

    for (const [header, expected] of cases) {
      const stub = createFetchStub(
        () =>
          new Response("slow down", {
            status: 429,
            ...(header === undefined
              ? {}
              : { headers: { "retry-after": header } }),
          }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
        now: () => now,
      });
      const context = createTestContext();

      const error = await captureError(() =>
        transport.send({ url: "https://api.example.com/v1" }, context.context),
      );

      expect(error).toMatchObject({ category: "rate_limit", status: 429 });
      expect((error as ProviderError).retryAfterMs).toBe(expected);
    }
  });

  it("extracts request ids from all common headers and sanitizes secrets", async () => {
    const headers = [
      "x-request-id",
      "request-id",
      "x-ms-request-id",
      "openai-request-id",
    ];
    for (const header of headers) {
      const stub = createFetchStub(
        () =>
          new Response("error", {
            status: 500,
            headers: { [header]: `req_${header}` },
          }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
      });
      const error = await captureError(() =>
        transport.send(
          { url: "https://api.example.com/v1" },
          createTestContext().context,
        ),
      );
      expect(error).toMatchObject({ requestId: `req_${header}` });
      expect((error as ProviderError).message).toContain(`req_${header}`);
    }

    const apiKey = "sk-live-request-id-secret-123456";
    const bodySecret = "SECRET_UPSTREAM_BODY";
    const headerSecret = "RESPONSE_HEADER_SECRET";
    const stub = createFetchStub(
      () =>
        new Response(
          JSON.stringify({
            error: {
              message: bodySecret,
              authorization: `Bearer ${apiKey}`,
            },
          }),
          {
            status: 401,
            statusText: "Unauthorized SECRET_STATUS_TEXT",
            headers: {
              "x-request-id": `req_${apiKey}`,
              "x-secret-header": headerSecret,
            },
          },
        ),
    );
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "custom-openai",
      connection: "conn",
      model: "model-x",
      knownSecrets: [apiKey, headerSecret],
    });
    const context = createTestContext({ attempt: 1 });

    const error = await captureError(() =>
      transport.send(
        {
          url: "https://user:pass@api.example.com/v1?api_key=query-secret#frag",
        },
        context.context,
      ),
    );

    expect(error).toBeInstanceOf(ProviderError);
    const providerError = error as ProviderError;
    expect(providerError).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "custom-openai",
      connection: "conn",
      model: "model-x",
      requestId: "req_[REDACTED]",
      attempt: 1,
    });
    expect(providerError.message).toContain("401");
    expect(providerError.message).toContain("authentication");
    expect(providerError.message).toContain("req_[REDACTED]");
    for (const forbidden of [
      bodySecret,
      "SECRET_STATUS_TEXT",
      headerSecret,
      apiKey,
      "user:pass",
      "query-secret",
      "api_key=",
      "#frag",
    ]) {
      expect(providerError.message).not.toContain(forbidden);
      expect(inspect(providerError)).not.toContain(forbidden);
    }
    expect(providerError.detail).toBeUndefined();
  });

  it("bounds long request ids and error messages", async () => {
    const stub = createFetchStub(
      () =>
        new Response("BODY_MARKER", {
          status: 500,
          headers: { "x-request-id": `req_${"x".repeat(500)}` },
        }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const error = (await captureError(() =>
      transport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    )) as ProviderError;

    expect(error.requestId).toHaveLength(MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH);
    expect(error.message.length).toBeLessThanOrEqual(2_000);
    expect(error.message).not.toContain("BODY_MARKER");
  });

  it("bounds error-body inspection to maxErrorBodyBytes and cancels after the cap", async () => {
    const firstChunk = "x".repeat(65_536);
    const fixture = bytesStream(
      [firstChunk, '{"error":{"code":"insufficient_quota"}}'],
      { holdOpen: true },
    );
    const stub = createFetchStub(
      () => new Response(fixture.stream, { status: 429 }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const context = createTestContext();

    const error = await captureError(() =>
      transport.send({ url: "https://api.example.com/v1" }, context.context),
    );

    expect(error).toMatchObject({
      category: "rate_limit",
      status: 429,
      retryable: true,
    });
    expect((error as ProviderError).message).not.toContain(
      "insufficient_quota",
    );
    expect(inspect(error)).not.toContain(firstChunk.slice(0, 64));
    expect(context.counts.responseStarts).toBe(1);
    expect(context.counts.activity).toBe(1);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("stops reading the error body once the accumulated cap is reached", async () => {
    const fixture = bytesStream(["x".repeat(40_000), "y".repeat(25_536)], {
      holdOpen: true,
    });
    const stub = createFetchStub(
      () => new Response(fixture.stream, { status: 429 }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });

    const error = await captureError(() =>
      transport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );

    expect(error).toMatchObject({
      category: "rate_limit",
      status: 429,
      retryable: true,
    });
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("classifies error hints inside the cap and honors small error-body limits", async () => {
    const stub = createFetchStub(
      () =>
        new Response('{"error":{"code":"insufficient_quota"}}', {
          status: 429,
        }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const error = await captureError(() =>
      transport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );
    expect(error).toMatchObject({
      category: "quota",
      status: 429,
      retryable: false,
    });

    const lossyFixture = bytesStream([
      new Uint8Array([0xff]),
      '{"code":"insufficient_quota"}',
    ]);
    const lossyStub = createFetchStub(
      () => new Response(lossyFixture.stream, { status: 429 }),
    );
    const lossyTransport = new ProviderHttpTransport({
      fetchImpl: lossyStub.fetchImpl,
    });
    const lossyError = await captureError(() =>
      lossyTransport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );
    expect(lossyError).toMatchObject({
      category: "quota",
      status: 429,
      retryable: false,
    });
    expect(inspect(lossyError)).not.toContain("insufficient_quota");

    const fixture = bytesStream(["SECRET_", "insufficient_quota"], {
      holdOpen: true,
    });
    const customStub = createFetchStub(
      () => new Response(fixture.stream, { status: 429 }),
    );
    const customTransport = new ProviderHttpTransport({
      fetchImpl: customStub.fetchImpl,
      limits: { maxErrorBodyBytes: 6 },
    });
    const customError = await captureError(() =>
      customTransport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );
    expect(customError).toMatchObject({
      category: "rate_limit",
      status: 429,
      retryable: true,
    });
    expect(inspect(customError)).not.toContain("SECRET_");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("does not let error-body read failures mask the HTTP status", async () => {
    const fixture = bytesStream([], {
      error: new Error("reset while reading error body"),
    });
    const stub = createFetchStub(
      () => new Response(fixture.stream, { status: 500 }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });

    const error = await captureError(() =>
      transport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );

    expect(error).toMatchObject({
      category: "server",
      status: 500,
      retryable: true,
    });
  });

  it("still classifies the status when the error body stream is already locked", async () => {
    const fixture = bytesStream(["BODY_MARKER"]);
    const response = new Response(fixture.stream, { status: 500 });
    const lock = response.body?.getReader();
    const stub = createFetchStub(() => response);
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });

    const error = await captureError(() =>
      transport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );
    lock?.releaseLock();

    expect(error).toMatchObject({
      category: "server",
      status: 500,
      retryable: true,
    });
    expect(inspect(error)).not.toContain("BODY_MARKER");
  });

  it("maps fetch failures to sanitized retryable network or timeout errors", async () => {
    const apiKey = "sk-live-network-secret-123456";
    const url =
      "https://user:pass@api.example.com/v1/chat?api_key=query-secret#frag";
    const stub = createFetchStub(() => {
      throw new Error(`connect failed to ${url} with ${apiKey}`);
    });
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
      knownSecrets: [apiKey],
    });
    const context = createTestContext({ attempt: 2 });

    const error = await captureError(() =>
      transport.send({ url }, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    const providerError = error as ProviderError;
    expect(providerError).toMatchObject({
      category: "network",
      retryable: true,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
      attempt: 2,
    });
    expect(providerError.status).toBeUndefined();
    expect(providerError.message).toContain("https://api.example.com/v1/chat");
    expect(providerError.message).toContain("connect failed");
    for (const forbidden of [
      "user:pass",
      "query-secret",
      "api_key=",
      "#frag",
      apiKey,
    ]) {
      expect(providerError.message).not.toContain(forbidden);
      expect(String(providerError.cause)).not.toContain(forbidden);
      expect(inspect(providerError)).not.toContain(forbidden);
    }
    expect(context.counts.responseStarts).toBe(0);
    expect(context.counts.activity).toBe(0);

    const timeoutStub = createFetchStub(() => {
      const timeout = new Error("upstream timed out");
      timeout.name = "TimeoutError";
      throw timeout;
    });
    const timeoutTransport = new ProviderHttpTransport({
      fetchImpl: timeoutStub.fetchImpl,
    });
    const timeoutError = await captureError(() =>
      timeoutTransport.send(
        { url: "https://api.example.com/v1" },
        createTestContext().context,
      ),
    );
    expect(timeoutError).toMatchObject({
      category: "timeout",
      retryable: true,
    });
  });

  it("propagates abort reasons unchanged and never wraps them as provider errors", async () => {
    const preAborted = new AbortController();
    const preReason = new Error("already aborted");
    preAborted.abort(preReason);
    const preStub = createFetchStub(() => new Response("{}"));
    const preTransport = new ProviderHttpTransport({
      fetchImpl: preStub.fetchImpl,
    });
    const preError = await captureError(() =>
      preTransport.send(
        { url: "https://api.example.com/v1" },
        createTestContext({ signal: preAborted.signal }).context,
      ),
    );
    expect(preError).toBe(preReason);
    expect(preStub.calls).toHaveLength(0);

    const controller = new AbortController();
    const reason = new Error("caller stopped");
    const fetchImpl: typeof fetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted === true) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    const transport = new ProviderHttpTransport({ fetchImpl });
    const pending = transport.send(
      { url: "https://api.example.com/v1" },
      createTestContext({ signal: controller.signal }).context,
    );
    await delay(0);
    controller.abort(reason);
    expect(await captureError(() => pending)).toBe(reason);

    const lateController = new AbortController();
    const lateReason = new DOMException("late timeout", "TimeoutError");
    const lateFixture = bytesStream(["{}"], { holdOpen: true });
    const lateStub = createFetchStub(() => {
      lateController.abort(lateReason);
      return new Response(lateFixture.stream, { status: 200 });
    });
    const lateTransport = new ProviderHttpTransport({
      fetchImpl: lateStub.fetchImpl,
    });
    const lateContext = createTestContext({ signal: lateController.signal });
    const lateError = await captureError(() =>
      lateTransport.send(
        { url: "https://api.example.com/v1" },
        lateContext.context,
      ),
    );
    expect(lateError).toBe(lateReason);
    expect(lateContext.counts.responseStarts).toBe(1);
    expect(lateFixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("applies a valid error hint's retryAfterMs and category to HTTP errors", async () => {
    const seen: ProviderHttpErrorHintInput[] = [];
    const body = '{"error":{"message":"BODY_MARKER","retry":"1.5s"}}';
    const stub = createFetchStub(
      () =>
        new Response(body, {
          status: 503,
          headers: { "retry-after": "10" },
        }),
    );
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "gemini",
      errorHint: (input) => {
        seen.push(input);
        return { retryAfterMs: 1_500, category: "rate_limit" };
      },
    });
    const context = createTestContext({ attempt: 2 });

    const error = await captureError(() =>
      transport.send(
        { url: "https://api.example.com/v1/chat" },
        context.context,
      ),
    );

    expect(seen).toEqual([{ status: 503, errorText: body }]);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 503,
      retryAfterMs: 1_500,
      provider: "gemini",
      attempt: 2,
    });
    expect((error as ProviderError).message).toContain("503");
    expect((error as ProviderError).message).toContain("rate_limit");
    expect(inspect(error)).not.toContain("BODY_MARKER");
  });

  it("falls back to Retry-After and status classification when hints are absent", async () => {
    const cases: Array<{
      name: string;
      hint?: ProviderHttpErrorHintParser;
      body?: string;
      status?: number;
      expectedCategory: string;
      expectedRetryable: boolean;
      expectedRetryAfterMs: number;
    }> = [
      {
        name: "no hook",
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 2_000,
      },
      {
        name: "undefined hint",
        hint: () => undefined,
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 2_000,
      },
      {
        name: "empty hint",
        hint: () => ({}),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 2_000,
      },
      {
        name: "retry-only hint",
        hint: () => ({ retryAfterMs: 1_500 }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 1_500,
      },
      {
        name: "category-only hint",
        hint: () => ({ category: "server" }),
        expectedCategory: "server",
        expectedRetryable: true,
        expectedRetryAfterMs: 2_000,
      },
      {
        name: "status text fallback",
        hint: () => ({ retryAfterMs: 500 }),
        body: '{"error":{"code":"insufficient_quota"}}',
        status: 429,
        expectedCategory: "quota",
        expectedRetryable: false,
        expectedRetryAfterMs: 500,
      },
    ];

    for (const testCase of cases) {
      const stub = createFetchStub(
        () =>
          new Response(testCase.body ?? "busy", {
            status: testCase.status ?? 503,
            headers: { "retry-after": "2" },
          }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
        ...(testCase.hint === undefined ? {} : { errorHint: testCase.hint }),
      });

      const error = await captureError(() =>
        transport.send(
          { url: "https://api.example.com/v1/chat" },
          createTestContext().context,
        ),
      );

      expect(error, testCase.name).toMatchObject({
        category: testCase.expectedCategory,
        retryable: testCase.expectedRetryable,
        retryAfterMs: testCase.expectedRetryAfterMs,
        status: testCase.status ?? 503,
      });
    }
  });

  it("ignores malformed error hints field by field without masking the HTTP error", async () => {
    const asParser = (value: unknown): ProviderHttpErrorHintParser => {
      return () => value as never;
    };
    const cases: Array<{
      name: string;
      hint: ProviderHttpErrorHintParser;
      expectedCategory: string;
      expectedRetryable: boolean;
      expectedRetryAfterMs: number;
    }> = [
      {
        name: "null",
        hint: asParser(null),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "string",
        hint: asParser("quota"),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "number",
        hint: asParser(1_000),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "array",
        hint: asParser([{ retryAfterMs: 100, category: "quota" }]),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "negative retryAfterMs",
        hint: asParser({ retryAfterMs: -1 }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "fractional retryAfterMs",
        hint: asParser({ retryAfterMs: 1.5 }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "NaN retryAfterMs",
        hint: asParser({ retryAfterMs: Number.NaN }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "infinite retryAfterMs",
        hint: asParser({ retryAfterMs: Number.POSITIVE_INFINITY }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "unsafe integer retryAfterMs",
        hint: asParser({ retryAfterMs: Number.MAX_SAFE_INTEGER + 1 }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "string retryAfterMs",
        hint: asParser({ retryAfterMs: "1000" }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "invalid category",
        hint: asParser({ category: "not-a-category" }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "non-string category",
        hint: asParser({ category: 42 }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "inherited fields",
        hint: asParser(
          Object.create({ retryAfterMs: 100, category: "quota" }) as object,
        ),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "valid retry with invalid category",
        hint: asParser({ retryAfterMs: 250, category: "bogus" }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 250,
      },
      {
        name: "valid category with invalid retry",
        hint: asParser({ retryAfterMs: -5, category: "quota" }),
        expectedCategory: "quota",
        expectedRetryable: false,
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "zero retryAfterMs is valid",
        hint: asParser({ retryAfterMs: 0 }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: 0,
      },
      {
        name: "max safe retryAfterMs is valid",
        hint: asParser({ retryAfterMs: Number.MAX_SAFE_INTEGER }),
        expectedCategory: "overloaded",
        expectedRetryable: true,
        expectedRetryAfterMs: Number.MAX_SAFE_INTEGER,
      },
    ];

    for (const testCase of cases) {
      const body = `BODY_MARKER ${testCase.name}`;
      const stub = createFetchStub(
        () =>
          new Response(body, {
            status: 503,
            headers: { "retry-after": "4", "x-request-id": "req_hint" },
          }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
        provider: "gemini",
        errorHint: testCase.hint,
      });

      const error = await captureError(() =>
        transport.send(
          { url: "https://api.example.com/v1/chat" },
          createTestContext({ attempt: 2 }).context,
        ),
      );

      expect(error, testCase.name).toBeInstanceOf(ProviderError);
      expect(error, testCase.name).toMatchObject({
        category: testCase.expectedCategory,
        retryable: testCase.expectedRetryable,
        status: 503,
        retryAfterMs: testCase.expectedRetryAfterMs,
        provider: "gemini",
        requestId: "req_hint",
      });
      expect(inspect(error), testCase.name).not.toContain("BODY_MARKER");
    }
  });

  it("ignores throwing error hints and getters without leaking bodies or masking status", async () => {
    const secret = "SECRET_HINT_BODY";
    const cases: Array<{
      name: string;
      hint: ProviderHttpErrorHintParser;
      expectedCategory: string;
      expectedRetryAfterMs: number;
    }> = [
      {
        name: "throwing parser",
        hint: () => {
          throw new Error(`parser failed with ${secret}`);
        },
        expectedCategory: "overloaded",
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "throwing retry getter keeps valid category",
        hint: () =>
          ({
            get retryAfterMs(): number {
              throw new Error(`getter failed with ${secret}`);
            },
            category: "quota",
          }) as never,
        expectedCategory: "quota",
        expectedRetryAfterMs: 4_000,
      },
      {
        name: "throwing category getter keeps valid retry",
        hint: () =>
          ({
            retryAfterMs: 1_250,
            get category(): never {
              throw new Error(`getter failed with ${secret}`);
            },
          }) as never,
        expectedCategory: "overloaded",
        expectedRetryAfterMs: 1_250,
      },
    ];

    for (const testCase of cases) {
      const stub = createFetchStub(
        () =>
          new Response(`{"error":{"message":"${secret}"}}`, {
            status: 503,
            headers: { "retry-after": "4" },
          }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
        errorHint: testCase.hint,
      });

      const error = await captureError(() =>
        transport.send(
          { url: "https://api.example.com/v1/chat" },
          createTestContext().context,
        ),
      );

      expect(error, testCase.name).toBeInstanceOf(ProviderError);
      expect(error, testCase.name).toMatchObject({
        category: testCase.expectedCategory,
        retryable: testCase.expectedCategory !== "quota",
        status: 503,
        retryAfterMs: testCase.expectedRetryAfterMs,
      });
      expect((error as ProviderError).message, testCase.name).not.toContain(
        secret,
      );
      expect(inspect(error), testCase.name).not.toContain(secret);
    }
  });

  it("only calls error hints for non-redirect error responses with bounded error text", async () => {
    const seen: ProviderHttpErrorHintInput[] = [];
    const errorHint: ProviderHttpErrorHintParser = (input) => {
      seen.push(input);
      return input.errorText === "SECRET_MORE"
        ? { category: "quota", retryAfterMs: 0 }
        : undefined;
    };

    const okStub = createFetchStub(() => new Response("{}", { status: 200 }));
    const okTransport = new ProviderHttpTransport({
      fetchImpl: okStub.fetchImpl,
      errorHint,
    });
    await okTransport.send(
      { url: "https://api.example.com/v1/chat" },
      createTestContext().context,
    );
    expect(seen).toHaveLength(0);

    const redirectStub = createFetchStub(
      () =>
        new Response("redirect body", {
          status: 302,
          headers: { location: "https://example.com/next" },
        }),
    );
    const redirectTransport = new ProviderHttpTransport({
      fetchImpl: redirectStub.fetchImpl,
      errorHint,
    });
    const redirectError = await captureError(() =>
      redirectTransport.send(
        { url: "https://api.example.com/v1/chat" },
        createTestContext().context,
      ),
    );
    expect(redirectError).toMatchObject({ category: "protocol", status: 302 });
    expect(seen).toHaveLength(0);

    const fetchFailureStub = createFetchStub(() => {
      throw new Error("connect failed");
    });
    const fetchFailureTransport = new ProviderHttpTransport({
      fetchImpl: fetchFailureStub.fetchImpl,
      errorHint,
    });
    const fetchError = await captureError(() =>
      fetchFailureTransport.send(
        { url: "https://api.example.com/v1/chat" },
        createTestContext().context,
      ),
    );
    expect(fetchError).toMatchObject({ category: "network" });
    expect(seen).toHaveLength(0);

    const boundedStub = createFetchStub(
      () =>
        new Response("SECRET_MOREEXTRA", {
          status: 429,
          headers: { "retry-after": "9" },
        }),
    );
    const boundedTransport = new ProviderHttpTransport({
      fetchImpl: boundedStub.fetchImpl,
      limits: { maxErrorBodyBytes: 11 },
      errorHint,
    });
    const boundedContext = createTestContext();
    const boundedError = await captureError(() =>
      boundedTransport.send(
        { url: "https://api.example.com/v1/chat" },
        boundedContext.context,
      ),
    );
    expect(seen).toEqual([{ status: 429, errorText: "SECRET_MORE" }]);
    expect(boundedError).toMatchObject({
      category: "quota",
      retryable: false,
      status: 429,
      retryAfterMs: 0,
    });
    expect(boundedContext.counts.activity).toBe(1);
  });

  it("keeps request-id and secret redaction while applying an error hint", async () => {
    const apiKey = "sk-live-hint-secret-123456";
    const bodySecret = "SECRET_UPSTREAM_BODY";
    const stub = createFetchStub(
      () =>
        new Response(
          JSON.stringify({
            error: { message: bodySecret, authorization: `Bearer ${apiKey}` },
          }),
          {
            status: 503,
            headers: {
              "x-request-id": `req_${apiKey}`,
              "retry-after": "30",
            },
          },
        ),
    );
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "gemini",
      knownSecrets: [apiKey, bodySecret],
      errorHint: () => ({ category: "overloaded", retryAfterMs: 750 }),
    });

    const error = (await captureError(() =>
      transport.send(
        {
          url: "https://user:pass@api.example.com/v1/chat?api_key=query-secret",
        },
        createTestContext({ attempt: 2 }).context,
      ),
    )) as ProviderError;

    expect(error).toMatchObject({
      category: "overloaded",
      retryable: true,
      status: 503,
      retryAfterMs: 750,
      provider: "gemini",
      requestId: "req_[REDACTED]",
      attempt: 2,
    });
    expect(error.message).toContain("req_[REDACTED]");
    for (const forbidden of [
      apiKey,
      bodySecret,
      "user:pass",
      "query-secret",
      "api_key=",
    ]) {
      expect(error.message).not.toContain(forbidden);
      expect(inspect(error)).not.toContain(forbidden);
    }
    expect(error.detail).toBeUndefined();
  });

  it("derives retry eligibility from the hook-supplied category", async () => {
    const cases: Array<{
      category: ProviderErrorCategory;
      retryable: boolean;
    }> = [
      { category: "quota", retryable: false },
      { category: "invalid_request", retryable: false },
      { category: "overloaded", retryable: true },
      { category: "timeout", retryable: true },
    ];

    for (const testCase of cases) {
      const stub = createFetchStub(
        () => new Response("error", { status: 500 }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
        errorHint: () => ({
          category: testCase.category,
          retryAfterMs: 2_500,
        }),
      });
      const error = await captureError(() =>
        transport.send(
          { url: "https://api.example.com/v1/chat" },
          createTestContext().context,
        ),
      );

      expect(error, testCase.category).toMatchObject({
        category: testCase.category,
        retryable: testCase.retryable,
        status: 500,
        retryAfterMs: 2_500,
      });
    }
  });

  it("reports activity for each error-body chunk and abort during error body read", async () => {
    const controller = new AbortController();
    const reason = new Error("abort error body");
    let releaseActivity: (() => void) | undefined;
    const sawActivity = new Promise<void>((resolve) => {
      releaseActivity = resolve;
    });
    const fixture = bytesStream(["partial"], { holdOpen: true });
    const stub = createFetchStub(
      () => new Response(fixture.stream, { status: 503 }),
    );
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const context = createTestContext({
      signal: controller.signal,
      onActivity: () => releaseActivity?.(),
    });

    const pending = captureError(() =>
      transport.send({ url: "https://api.example.com/v1" }, context.context),
    );
    await sawActivity;
    controller.abort(reason);

    expect(await pending).toBe(reason);
    expect(context.counts.responseStarts).toBe(1);
    expect(context.counts.activity).toBe(1);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });
});

describe("ProviderHttpTransport response reading", () => {
  it("reads fragmented JSON, ignores content-type, and reports activity per chunk", async () => {
    const order: string[] = [];
    const fixture = bytesStream(["{", '"message":"你好', "🙂", '"', "}"]);
    const { transport } = makeTransport(fixture, {
      provider: "custom-provider",
      model: "model-x",
    });
    const context = createTestContext({
      onResponseStart: () => order.push("responseStart"),
      onActivity: () => order.push("activity"),
    });

    const response = await transport.send(
      { url: "https://api.example.com/v1" },
      context.context,
    );
    const json = await transport.readJson<{ message: string }>(
      response,
      context.context,
    );

    expect(json).toEqual({ message: "你好🙂" });
    expect(order).toEqual([
      "responseStart",
      "activity",
      "activity",
      "activity",
      "activity",
      "activity",
    ]);
  });

  it("accepts missing or unexpected content-type headers", async () => {
    for (const headers of [
      undefined,
      { "content-type": "text/plain" },
      { "content-type": "text/event-stream" },
    ]) {
      const stub = createFetchStub(
        () =>
          new Response('{"ok":true}', {
            status: 200,
            ...(headers === undefined ? {} : { headers }),
          }),
      );
      const transport = new ProviderHttpTransport({
        fetchImpl: stub.fetchImpl,
      });
      const context = createTestContext();
      const response = await transport.send(
        { url: "https://api.example.com/v1" },
        context.context,
      );
      await expect(
        transport.readJson(response, context.context),
      ).resolves.toEqual({ ok: true });
    }
  });

  it("streams SSE events with comment activity and [DONE] pass-through", async () => {
    const fixture = bytesStream([
      ": keepalive\n",
      "data: one\n\n",
      "data: [DONE]\n\n",
    ]);
    const { transport } = makeTransport(fixture);
    const context = createTestContext();

    const response = await transport.send(
      { url: "https://api.example.com/v1" },
      context.context,
    );
    const events = await collectEvents(
      transport.streamSse(response, context.context),
    );

    expect(events).toEqual([{ data: "one" }, { data: "[DONE]" }]);
    expect(context.counts.responseStarts).toBe(1);
    expect(context.counts.activity).toBe(3);
  });

  it("returns nothing for an empty SSE response body", async () => {
    const stub = createFetchStub(() => new Response(null, { status: 200 }));
    const transport = new ProviderHttpTransport({ fetchImpl: stub.fetchImpl });
    const context = createTestContext();
    const response = await transport.send(
      { url: "https://api.example.com/v1" },
      context.context,
    );

    expect(
      await collectEvents(transport.streamSse(response, context.context)),
    ).toEqual([]);
  });

  it("rejects empty JSON bodies as non-retryable protocol errors", async () => {
    const stub = createFetchStub(() => new Response(null, { status: 200 }));
    const transport = new ProviderHttpTransport({
      fetchImpl: stub.fetchImpl,
      provider: "custom-provider",
      model: "model-x",
    });
    const context = createTestContext({ attempt: 2 });
    const response = await transport.send(
      { url: "https://api.example.com/v1" },
      context.context,
    );

    const error = await captureError(() =>
      transport.readJson(response, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "custom-provider",
      model: "model-x",
      attempt: 2,
    });
    expect((error as ProviderError).message).toContain("empty response body");
  });

  it("maps malformed JSON and oversized SSE frames to protocol errors with response metadata", async () => {
    const malformedFixture = bytesStream(['{"secret":"BODY_MARKER"']);
    const malformedStub = createFetchStub(
      () =>
        new Response(malformedFixture.stream, {
          status: 200,
          headers: { "x-request-id": "req_json" },
        }),
    );
    const malformedTransport = new ProviderHttpTransport({
      fetchImpl: malformedStub.fetchImpl,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
    });
    const malformedContext = createTestContext({ attempt: 2 });
    const malformedResponse = await malformedTransport.send(
      { url: "https://api.example.com/v1" },
      malformedContext.context,
    );
    const malformedError = await captureError(() =>
      malformedTransport.readJson(malformedResponse, malformedContext.context),
    );
    expect(malformedError).toBeInstanceOf(ProviderError);
    expect(malformedError).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
      requestId: "req_json",
      attempt: 2,
    });
    expect(inspect(malformedError)).not.toContain("BODY_MARKER");

    const oversizedFixture = bytesStream(["data: AAAAA_OVERSIZE_LINE"], {
      holdOpen: true,
    });
    const oversizedStub = createFetchStub(
      () =>
        new Response(oversizedFixture.stream, {
          status: 200,
          headers: { "x-request-id": "req_sse" },
        }),
    );
    const oversizedTransport = new ProviderHttpTransport({
      fetchImpl: oversizedStub.fetchImpl,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
      limits: { maxLineBytes: 16, maxEventBytes: 1_024 },
    });
    const oversizedContext = createTestContext({ attempt: 2 });
    const oversizedResponse = await oversizedTransport.send(
      { url: "https://api.example.com/v1" },
      oversizedContext.context,
    );
    const oversizedError = await captureError(() =>
      collectEvents(
        oversizedTransport.streamSse(
          oversizedResponse,
          oversizedContext.context,
        ),
      ),
    );
    expect(oversizedError).toBeInstanceOf(ProviderError);
    expect(oversizedError).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "custom-provider",
      connection: "conn",
      model: "model-x",
      requestId: "req_sse",
      attempt: 2,
    });
    expect(inspect(oversizedError)).not.toContain("AAAAA");
    expect(oversizedFixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("maps stream read failures to sanitized retryable network errors", async () => {
    const secret = "sk-live-stream-secret-123456";
    const fixture = bytesStream([], {
      error: new Error(`socket closed with ${secret}`),
    });
    const { transport } = makeTransport(fixture, {
      provider: "custom-provider",
      knownSecrets: [secret],
    });
    const context = createTestContext();
    const response = await transport.send(
      { url: "https://api.example.com/v1" },
      context.context,
    );

    const error = await captureError(() =>
      collectEvents(transport.streamSse(response, context.context)),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "network",
      retryable: true,
      provider: "custom-provider",
    });
    expect((error as ProviderError).message).toContain("stream failed");
    expect((error as ProviderError).message).not.toContain(secret);
    expect(inspect(error)).not.toContain(secret);
  });

  it("aborts SSE and JSON readers promptly with the exact abort reason", async () => {
    for (const mode of ["sse", "json"] as const) {
      const controller = new AbortController();
      const reason = new DOMException(
        `Provider ${mode} timeout`,
        "TimeoutError",
      );
      const fixture = bytesStream(
        [mode === "sse" ? "data: one\n\n" : '{"partial":'],
        { holdOpen: true },
      );
      const { transport } = makeTransport(fixture);
      const context = createTestContext({ signal: controller.signal });
      const response = await transport.send(
        { url: "https://api.example.com/v1" },
        context.context,
      );

      let outcome: unknown;
      if (mode === "sse") {
        const iterator = transport
          .streamSse(response, context.context)
          [Symbol.asyncIterator]();
        const first = await iterator.next();
        expect(first.value).toEqual({ data: "one" });
        const pending = iterator.next();
        await delay(0);
        controller.abort(reason);
        outcome = await pending.then(
          () => undefined,
          (error: unknown) => error,
        );
      } else {
        const pending = captureError(() =>
          transport.readJson(response, context.context),
        );
        await delay(0);
        controller.abort(reason);
        outcome = await pending;
      }

      expect(outcome).toBe(reason);
      expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
      expect(context.counts.activity).toBe(1);
    }
  });

  it("cancels the reader on early consumer return and explicit cancel", async () => {
    const earlyFixture = bytesStream(["data: a\n\n", "data: b\n\n"]);
    const early = makeTransport(earlyFixture);
    const context = createTestContext();
    const response = await early.transport.send(
      { url: "https://api.example.com/v1" },
      context.context,
    );
    const received: ProviderSseEvent[] = [];
    for await (const event of early.transport.streamSse(
      response,
      context.context,
    )) {
      received.push(event);
      break;
    }
    expect(received).toEqual([{ data: "a" }]);
    expect(earlyFixture.state.cancelCalls).toBe(1);

    const cancelFixture = bytesStream(["{}"], { holdOpen: true });
    const cancel = makeTransport(cancelFixture);
    const cancelContext = createTestContext();
    const cancelResponse = await cancel.transport.send(
      { url: "https://api.example.com/v1" },
      cancelContext.context,
    );
    await cancel.transport.cancel(cancelResponse);
    expect(cancelFixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });
});
