import { Buffer } from "node:buffer";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMockProviderServer,
  MockHttpServer,
  MockProviderServer,
  type MockProviderServerOptions,
  startMockProviderServer,
} from "./index.js";

const startedServers: MockProviderServer[] = [];

async function startServer(
  options: MockProviderServerOptions = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  startedServers.push(server);
  return server;
}

afterEach(async () => {
  const servers = startedServers.splice(0);
  await Promise.all(servers.map((server) => server.close()));
});

async function withTimeout<T>(
  promise: Promise<T>,
  millis: number,
  label: string,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${millis}ms`));
    }, millis);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function settle<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("condition was not met before timeout");
    }
    await delay(5);
  }
}

interface RawResult {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  chunks: Buffer[];
  complete: boolean;
  error: Error | undefined;
}

function rawHttpRequest(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<RawResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RawResult): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const request = httpRequest(
      url,
      {
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let ended = false;
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on("end", () => {
          ended = true;
          finish({
            status: response.statusCode,
            headers: response.headers,
            chunks,
            complete: true,
            error: undefined,
          });
        });
        response.on("error", (error) => {
          finish({
            status: response.statusCode,
            headers: response.headers,
            chunks,
            complete: false,
            error,
          });
        });
        response.on("aborted", () => {
          finish({
            status: response.statusCode,
            headers: response.headers,
            chunks,
            complete: false,
            error: new Error("response aborted"),
          });
        });
        response.on("close", () => {
          if (!ended) {
            finish({
              status: response.statusCode,
              headers: response.headers,
              chunks,
              complete: false,
              error: new Error("response closed before end"),
            });
          }
        });
      },
    );
    request.on("error", (error) => {
      finish({
        status: undefined,
        headers: {},
        chunks: [],
        complete: false,
        error,
      });
    });
    if (options.body !== undefined) {
      request.write(options.body);
    }
    request.end();
  });
}

describe("MockProviderServer", () => {
  it("serves queued JSON responses and captures request metadata", async () => {
    const server = await startServer({
      responses: [
        {
          status: 201,
          headers: { "x-test": "yes" },
          json: { ok: true },
        },
      ],
    });

    expect(new URL(server.url).hostname).toBe("127.0.0.1");
    expect(server.baseURL).toBe(server.url);
    expect(server.port).toBeGreaterThan(0);

    const response = await fetch(`${server.url}/v1/echo?x=1&y=two`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-token",
      },
      body: JSON.stringify({ hello: "world" }),
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("x-test")).toBe("yes");
    expect(await response.json()).toEqual({ ok: true });
    expect(server.pendingResponses).toBe(0);

    expect(server.requests).toHaveLength(1);
    const captured = server.requests[0];
    expect(captured).toBeDefined();
    if (captured === undefined) {
      return;
    }
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/v1/echo?x=1&y=two");
    expect(captured.path).toBe("/v1/echo");
    expect(captured.query).toBe("x=1&y=two");
    expect(captured.header("content-type")).toContain("application/json");
    expect(captured.header("authorization")).toBe("Bearer test-token");
    expect(captured.headers.authorization).toBe("Bearer test-token");
    expect(captured.rawHeaders).toContain("Bearer test-token");
    expect(captured.rawHeaders.length % 2).toBe(0);
    expect(captured.body).toBe('{"hello":"world"}');
    expect(captured.json<{ hello: string }>()).toEqual({ hello: "world" });
    expect(Buffer.from(captured.bodyBytes).toString("utf8")).toBe(
      '{"hello":"world"}',
    );
  });

  it("supports defaultResponse, later enqueue, string/bytes/object bodies", async () => {
    const server = await createMockProviderServer({
      defaultResponse: { status: 200, body: "default" },
    });
    startedServers.push(server);
    expect(MockHttpServer).toBe(MockProviderServer);

    const fromDefault = await fetch(`${server.url}/default`);
    expect(fromDefault.status).toBe(200);
    expect(await fromDefault.text()).toBe("default");

    server.enqueue(
      { status: 202, body: new Uint8Array([0x68, 0x69]) },
      { body: { auto: "json" } },
    );
    expect(server.pendingResponses).toBe(2);

    const bytesResponse = await fetch(`${server.url}/bytes`);
    expect(bytesResponse.status).toBe(202);
    expect(await bytesResponse.text()).toBe("hi");

    const jsonResponse = await fetch(`${server.url}/json`);
    expect(jsonResponse.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await jsonResponse.json()).toEqual({ auto: "json" });
    expect(server.pendingResponses).toBe(0);

    server.enqueue({ status: 200, body: "queued" });
    server.clearQueue();
    expect(server.pendingResponses).toBe(0);
    expect(server.requests).toHaveLength(3);
    server.clearRequests();
    expect(server.requests).toHaveLength(0);
  });

  it("resolves handler responses first, then queued scripts, then defaultResponse", async () => {
    const observed: Array<{ index: number; path: string; pending: number }> =
      [];
    const server = await startServer({
      handler: (request, context) => {
        observed.push({
          index: context.index,
          path: request.path,
          pending: context.pendingResponses,
        });
        if (request.path === "/handled") {
          return {
            json: { source: "handler", method: request.method },
          };
        }
        return undefined;
      },
      responses: [{ json: { source: "queue" } }],
      defaultResponse: { json: { source: "default" } },
    });

    const handled = await fetch(`${server.url}/handled`, { method: "POST" });
    expect(await handled.json()).toEqual({
      source: "handler",
      method: "POST",
    });

    const queued = await fetch(`${server.url}/queued`);
    expect(await queued.json()).toEqual({ source: "queue" });

    const fallback = await fetch(`${server.url}/fallback`);
    expect(await fallback.json()).toEqual({ source: "default" });

    expect(observed).toEqual([
      { index: 0, path: "/handled", pending: 1 },
      { index: 1, path: "/queued", pending: 1 },
      { index: 2, path: "/fallback", pending: 0 },
    ]);

    server.setHandler(undefined);
    server.enqueue({ json: { source: "queue-again" } });
    const queuedAgain = await fetch(`${server.url}/queued-again`);
    expect(await queuedAgain.json()).toEqual({ source: "queue-again" });
  });

  it("streams SSE with CRLF, comments, ids, events, DONE, and UTF-8-safe fragments", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            lineEnding: "\r\n",
            done: true,
            events: [
              { comment: "keep-alive" },
              {
                event: "message",
                id: "1",
                data: { choices: [{ delta: { content: "héllo 🌍" } }] },
              },
              { comment: ["note a", "note b"] },
              { data: "line1\nline2" },
            ],
          },
          fragmentSize: 7,
          chunkDelayMs: 1,
        },
      ],
    });

    const response = await fetch(`${server.url}/sse`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const body = await response.text();
    const expected = [
      ": keep-alive\r\n\r\n",
      'event: message\r\nid: 1\r\ndata: {"choices":[{"delta":{"content":"héllo 🌍"}}]}\r\n\r\n',
      ": note a\r\n: note b\r\n\r\n",
      "data: line1\r\ndata: line2\r\n\r\n",
      "data: [DONE]\r\n\r\n",
    ].join("");
    expect(body).toBe(expected);
  });

  it("supports SSE event arrays with event-level done and default LF framing", async () => {
    const server = await startServer({
      responses: [
        {
          sse: [
            { data: "hello" },
            { event: "ping", id: "7", comment: "c" },
            { done: true },
          ],
        },
      ],
    });

    const response = await fetch(`${server.url}/sse`);
    expect(await response.text()).toBe(
      "data: hello\n\n: c\nevent: ping\nid: 7\n\ndata: [DONE]\n\n",
    );
  });

  it("fragments multi-byte UTF-8 bodies without corrupting the byte stream", async () => {
    const original = "start-é-🌍-end";
    const expectedBytes = Buffer.from(original, "utf8");
    const server = await startServer({
      responses: [
        {
          body: original,
          fragmentSize: 1,
          chunkDelayMs: 1,
        },
      ],
    });

    const response = await fetch(`${server.url}/utf8`);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (reader === undefined) {
      return;
    }
    const received: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined) {
        received.push(value);
      }
    }
    expect(received.length).toBeGreaterThan(1);
    expect(Buffer.concat(received.map((part) => Buffer.from(part)))).toEqual(
      expectedBytes,
    );
  });

  it("honors initial delayMs, chunkDelayMs, and explicit per-chunk delays", async () => {
    const server = await startServer({
      responses: [
        {
          delayMs: 30,
          body: "abc",
          fragmentSize: 1,
          chunkDelayMs: 15,
        },
        {
          chunks: [
            { data: "x", delayMs: 20 },
            { data: "y", delayMs: 20 },
          ],
        },
      ],
    });

    const firstStarted = Date.now();
    const first = await fetch(`${server.url}/delayed`);
    expect(await first.text()).toBe("abc");
    expect(Date.now() - firstStarted).toBeGreaterThanOrEqual(40);

    const secondStarted = Date.now();
    const second = await fetch(`${server.url}/chunk-delayed`);
    expect(await second.text()).toBe("xy");
    expect(Date.now() - secondStarted).toBeGreaterThanOrEqual(25);
  });

  it("records the captured request and resets the connection on reset fault", async () => {
    const server = await startServer({
      responses: [{ fault: "reset" }],
    });

    const result = await rawHttpRequest(`${server.url}/reset`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "payload",
    });

    expect(result.status).toBeUndefined();
    expect(result.complete).toBe(false);
    expect(result.error).toBeDefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.method).toBe("POST");
    expect(server.requests[0]?.path).toBe("/reset");
    expect(server.requests[0]?.body).toBe("payload");
  });

  it("sends headers and a partial body then destroys on truncated fault", async () => {
    const server = await startServer({
      responses: [
        {
          fault: "truncated",
          headers: { "content-type": "text/plain" },
          body: "0123456789",
        },
      ],
    });

    const result = await rawHttpRequest(`${server.url}/truncated`, {
      method: "POST",
      body: "request-body",
    });

    expect(result.status).toBe(200);
    expect(result.headers["content-length"]).toBe("10");
    expect(result.complete).toBe(false);
    expect(result.error).toBeDefined();
    expect(Buffer.concat(result.chunks).toString("utf8")).toBe("01234");
    expect(server.requests[0]?.body).toBe("request-body");
  });

  it("leaves a hang fault open until hangMs elapses", async () => {
    const server = await startServer({
      responses: [
        {
          fault: "hang",
          hangMs: 80,
          headers: { "content-type": "text/event-stream" },
        },
      ],
    });

    const started = Date.now();
    const response = await fetch(`${server.url}/hang`, {
      method: "POST",
      body: "x",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");

    const outcome = await settle(response.text());
    expect(outcome.ok).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  it("closes promptly while a hang fault holds a socket open", async () => {
    const server = await startServer({
      responses: [{ fault: "hang" }],
    });

    const pending = settle(
      fetch(`${server.url}/hang`, { method: "POST", body: "x" }).then(
        (response) => response.text(),
      ),
    );
    await waitFor(() => server.requests.length === 1);

    const started = Date.now();
    await withTimeout(server.close(), 3_000, "server close");
    expect(Date.now() - started).toBeLessThan(2_500);

    const outcome = await withTimeout(pending, 3_000, "hung request settle");
    expect(outcome.ok).toBe(false);
  });

  it("is idempotent on close and rejects requests and restarts after closing", async () => {
    const server = await startServer({
      defaultResponse: { body: "ok" },
    });
    expect(await (await fetch(server.url)).text()).toBe("ok");

    await server.close();
    await server.close();
    await server.stop();

    await expect(fetch(server.url)).rejects.toThrow();
    await expect(server.start()).rejects.toThrow(/closed/);
  });

  it("validates response scripts eagerly", async () => {
    const server = await startServer();
    expect(() =>
      server.enqueue({ body: "text", json: { also: "json" } }),
    ).toThrow(/only one/);
    expect(() => server.enqueue({ fragmentSize: 0 })).toThrow(/fragmentSize/);
    expect(() => server.enqueue({ chunks: ["a"], rawChunks: ["b"] })).toThrow(
      /chunks and rawChunks/,
    );
    expect(() => server.enqueue({ delayMs: -1 })).toThrow(/delayMs/);
  });
});
