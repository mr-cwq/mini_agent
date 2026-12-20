import { inspect } from "node:util";
import {
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  ProviderError,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  type ProviderHttpRequest,
  ProviderHttpTransport,
  type ProviderHttpTransportOptions,
} from "./http.js";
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
