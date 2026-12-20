import { inspect } from "node:util";
import { ProviderError } from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type MockProviderServer,
  type MockProviderServerOptions,
  startMockProviderServer,
} from "../testing/mock-server.js";
import { ProviderHttpTransport } from "./http.js";
import type { ProviderSseEvent } from "./sse.js";
import { createTestContext, delay } from "./test-helpers.js";

const servers: MockProviderServer[] = [];

async function startServer(
  options: MockProviderServerOptions = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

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

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await delay(10);
  }
  return predicate();
}

describe("ProviderHttpTransport over loopback fetch", () => {
  it("reads fragmented JSON responses with multibyte UTF-8 split across chunks", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_loopback_json" },
          json: { message: "你好🙂", items: [1, 2, 3] },
          fragmentSize: 1,
        },
      ],
    });
    const transport = new ProviderHttpTransport({
      provider: "loopback",
      connection: "conn",
      model: "model-x",
    });
    const context = createTestContext({ attempt: 1 });

    const response = await transport.send(
      {
        url: `${server.url}/chat?api_key=query-secret`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"stream":false}',
        model: "model-x",
      },
      context.context,
    );
    const json = await transport.readJson<{
      message: string;
      items: number[];
    }>(response, context.context);

    expect(json).toEqual({ message: "你好🙂", items: [1, 2, 3] });
    expect(response.requestId).toBe("req_loopback_json");
    expect(response.url).toBe(`${server.url}/chat`);
    expect(context.counts.responseStarts).toBe(1);
    expect(context.counts.activity).toBeGreaterThanOrEqual(1);

    expect(server.requests).toHaveLength(1);
    const captured = server.requests[0];
    expect(captured?.method).toBe("POST");
    expect(captured?.path).toBe("/chat");
    expect(captured?.query).toBe("api_key=query-secret");
    expect(captured?.header("content-type")).toBe("application/json");
    expect(captured?.body).toBe('{"stream":false}');
  });

  it("accepts JSON without a content-type header", async () => {
    const server = await startServer({
      responses: [{ status: 200, chunks: ['{"ok":true}'] }],
    });
    const transport = new ProviderHttpTransport();
    const context = createTestContext();
    const response = await transport.send(
      { url: `${server.url}/no-content-type` },
      context.context,
    );
    await expect(
      transport.readJson(response, context.context),
    ).resolves.toEqual({ ok: true });
  });

  it("streams fragmented CRLF SSE with comments, multi-line data, and [DONE]", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          sse: {
            events: [
              { comment: "keepalive" },
              { event: "delta", id: "evt_1", data: "你好🙂" },
              { data: "line1\nline2" },
            ],
            lineEnding: "\r\n",
            done: true,
          },
          fragmentSize: 2,
        },
      ],
    });
    const transport = new ProviderHttpTransport();
    const context = createTestContext();
    const response = await transport.send(
      { url: `${server.url}/sse` },
      context.context,
    );

    const events = await collectEvents(
      transport.streamSse(response, context.context),
    );

    expect(events).toEqual([
      { data: "你好🙂", event: "delta", id: "evt_1" },
      { data: "line1\nline2" },
      { data: "[DONE]" },
    ]);
    expect(context.counts.responseStarts).toBe(1);
    expect(context.counts.activity).toBeGreaterThan(0);
  });

  it("fails closed on malformed JSON over loopback without leaking body data", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_bad_json" },
          body: '{"broken":"LOOPBACK_JSON_BODY_MARKER"',
        },
      ],
    });
    const transport = new ProviderHttpTransport({ provider: "loopback" });
    const context = createTestContext();
    const response = await transport.send(
      { url: `${server.url}/bad-json` },
      context.context,
    );

    const error = await captureError(() =>
      transport.readJson(response, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "loopback",
      requestId: "req_bad_json",
    });
    expect((error as ProviderError).message).not.toContain(
      "LOOPBACK_JSON_BODY_MARKER",
    );
    expect(inspect(error)).not.toContain("LOOPBACK_JSON_BODY_MARKER");
  });

  it("fails closed on oversized SSE lines over loopback", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          sse: `data: ${"z".repeat(200)}\n\n`,
          fragmentSize: 5,
        },
      ],
    });
    const transport = new ProviderHttpTransport({
      provider: "loopback",
      limits: { maxLineBytes: 32, maxEventBytes: 1_024 },
    });
    const context = createTestContext();
    const response = await transport.send(
      { url: `${server.url}/oversized-sse` },
      context.context,
    );

    const error = await captureError(() =>
      collectEvents(transport.streamSse(response, context.context)),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "loopback",
    });
    expect((error as ProviderError).message).toContain("line exceeded");
    expect(inspect(error)).not.toContain("zzzz");
    expect(context.counts.activity).toBeGreaterThanOrEqual(1);
  });

  it("rejects a 302 redirect as protocol without following it", async () => {
    const server = await startServer({
      responses: [
        {
          status: 302,
          headers: { location: "/redirected" },
          body: "redirect body marker",
        },
        { status: 200, json: { followed: true } },
      ],
    });
    const transport = new ProviderHttpTransport();
    const context = createTestContext();

    const error = await captureError(() =>
      transport.send({ url: `${server.url}/start` }, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      status: 302,
    });
    expect((error as ProviderError).message).toContain("302");
    expect((error as ProviderError).message).not.toContain(
      "redirect body marker",
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/start");
    expect(context.counts.responseStarts).toBe(1);
  });

  it("bounds error bodies read over the network and never echoes them", async () => {
    const bodyMarker = "NETWORK_BODY_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 500,
          headers: {
            "x-request-id": "req_err_loopback",
            "retry-after": "1",
            "x-secret-header": "HEADER_SECRET_MARKER",
          },
          body: `${"B".repeat(70_000)}${bodyMarker}`,
        },
      ],
    });
    const transport = new ProviderHttpTransport({
      provider: "loopback",
      model: "model-x",
    });
    const context = createTestContext();

    const error = await captureError(() =>
      transport.send({ url: `${server.url}/fail` }, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "server",
      status: 500,
      retryable: true,
      retryAfterMs: 1_000,
      requestId: "req_err_loopback",
      provider: "loopback",
      model: "model-x",
    });
    expect(inspect(error)).not.toContain(bodyMarker);
    expect(inspect(error)).not.toContain("HEADER_SECRET_MARKER");
    expect((error as ProviderError).message).not.toContain("BBBB");
    expect((error as ProviderError).detail).toBeUndefined();
  });

  it("treats a truncated network body as a sanitized retryable network failure", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: { message: "PARTIAL_BODY_MARKER", other: "value" },
          fault: "truncated",
          partialBytes: 12,
        },
      ],
    });
    const transport = new ProviderHttpTransport({ provider: "loopback" });
    const context = createTestContext();
    const response = await transport.send(
      { url: `${server.url}/truncated` },
      context.context,
    );

    const error = await captureError(() =>
      transport.readJson(response, context.context),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "network",
      retryable: true,
      provider: "loopback",
    });
    expect((error as ProviderError).message).not.toContain("PARTIAL_BODY");
    expect(inspect(error)).not.toContain("PARTIAL_BODY");
  });

  it("maps a connection reset to a sanitized retryable network error", async () => {
    const server = await startServer({
      responses: [{ status: 200, fault: "reset" }],
    });
    const transport = new ProviderHttpTransport({ provider: "loopback" });
    const context = createTestContext();

    const error = await captureError(() =>
      transport.send(
        { url: `${server.url}/reset?api_key=query-secret` },
        context.context,
      ),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "network",
      retryable: true,
      provider: "loopback",
    });
    expect((error as ProviderError).message).toContain(`${server.url}/reset`);
    expect((error as ProviderError).message).not.toContain("query-secret");
    expect((error as ProviderError).message).not.toContain("api_key=");
    expect(inspect(error)).not.toContain("query-secret");
    expect(context.counts.responseStarts).toBe(0);
    expect(server.requests).toHaveLength(1);
  });

  it("reports response start on hung headers and aborts the pending read promptly", async () => {
    const server = await startServer({
      responses: [{ status: 200, fault: "hang" }],
    });
    const transport = new ProviderHttpTransport({ provider: "loopback" });
    const controller = new AbortController();
    const reason = new Error("caller cancelled hung stream");
    const context = createTestContext({ signal: controller.signal });

    const response = await transport.send(
      { url: `${server.url}/hang` },
      context.context,
    );
    expect(context.counts.responseStarts).toBe(1);
    expect(response.status).toBe(200);

    const iterator = transport
      .streamSse(response, context.context)
      [Symbol.asyncIterator]();
    const pending = iterator.next();
    await delay(20);
    controller.abort(reason);

    const outcome = await Promise.race([
      pending.then(
        () => "resolved",
        (error: unknown) => (error === reason ? "reason" : "other"),
      ),
      delay(1_000).then(() => "timeout"),
    ]);
    expect(outcome).toBe("reason");
    expect(context.counts.activity).toBe(0);
    const sockets = (server as unknown as { sockets: Set<unknown> }).sockets;
    expect(await waitUntil(() => sockets.size === 0, 1_000)).toBe(true);
  });

  it("aborts a hung JSON read with the exact reason", async () => {
    const server = await startServer({
      responses: [{ status: 200, fault: "hang" }],
    });
    const transport = new ProviderHttpTransport();
    const controller = new AbortController();
    const reason = new DOMException("Provider total timeout", "TimeoutError");
    const context = createTestContext({ signal: controller.signal });

    const response = await transport.send(
      { url: `${server.url}/hang-json` },
      context.context,
    );
    const pending = captureError(() =>
      transport.readJson(response, context.context),
    );
    await delay(20);
    controller.abort(reason);

    const outcome = await Promise.race([
      pending.then((error) => (error === reason ? "reason" : "other")),
      delay(1_000).then(() => "timeout"),
    ]);
    expect(outcome).toBe("reason");
  });
});
