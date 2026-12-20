import { Buffer } from "node:buffer";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export type MockLineEnding = "\n" | "\r\n";

export type MockResponseFault = "reset" | "truncated" | "hang";

/** Response body values. Strings and bytes are sent verbatim; all other values are JSON-encoded. */
export type MockResponseBody =
  string | Uint8Array | number | boolean | null | object;

export type MockChunkData = string | Uint8Array;

export interface MockChunk {
  data: MockChunkData;
  /** Delay before writing this chunk (ms). */
  delayMs?: number;
}

export type MockChunkInput = MockChunkData | MockChunk;

export interface MockSseEvent {
  /** Data payload. Strings are sent as-is; other values are JSON-encoded. */
  data?: string | number | boolean | null | object;
  event?: string;
  id?: string;
  comment?: string | readonly string[];
  /** Emit `data: [DONE]`. */
  done?: boolean;
  /** Delay before writing this event (ms). */
  delayMs?: number;
}

export interface MockSseScript {
  events: readonly MockSseEvent[];
  /** Line ending used for every SSE line and blank separator. Default `\n`. */
  lineEnding?: MockLineEnding;
  /** Append a final `data: [DONE]` event after `events`. Default false. */
  done?: boolean;
}

/** SSE input: a verbatim string, an array of events, or a script with framing options. */
export type MockSseInput = string | readonly MockSseEvent[] | MockSseScript;

export interface MockResponseScript {
  status?: number;
  headers?: Readonly<Record<string, string | readonly string[]>>;
  /** String/bytes sent verbatim; objects/numbers/booleans/null are JSON-encoded with content-type. */
  body?: MockResponseBody;
  /** Convenience JSON body: always JSON-encoded and content-typed. */
  json?: unknown;
  /** SSE script. A string is sent verbatim. */
  sse?: MockSseInput;
  /** Explicit raw chunks written in order; each may carry a per-chunk `delayMs`. */
  chunks?: readonly MockChunkInput[];
  /** Alias for `chunks`. */
  rawChunks?: readonly MockChunkInput[];
  /** Split every outgoing payload into byte fragments of this size. */
  fragmentSize?: number;
  /** Delay between fragments or chunks without an explicit per-chunk delay (ms). */
  chunkDelayMs?: number;
  /** Initial delay before any response bytes are written (ms). */
  delayMs?: number;
  /** Deterministic transport fault. */
  fault?: MockResponseFault;
  /** For `hang`: destroy the connection after this many ms. Omit to hold open until server close. */
  hangMs?: number;
  /** For `truncated`: payload bytes to send before destroying. Defaults to half, clamped below full length. */
  partialBytes?: number;
}

export interface MockCapturedRequest {
  readonly method: string;
  /** Raw request target, including the query string when present. */
  readonly url: string;
  readonly path: string;
  /** Query string without the leading `?` (empty when absent). */
  readonly query: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** Raw header name/value pairs in wire order. */
  readonly rawHeaders: readonly string[];
  /** Request body decoded as UTF-8 text. */
  readonly body: string;
  readonly bodyBytes: Uint8Array;
  /** Case-insensitive header lookup; repeated values are joined with `, `. */
  header(name: string): string | undefined;
  /** Parses the body as JSON; returns undefined for empty or invalid JSON. */
  json<T = unknown>(): T | undefined;
}

export interface MockRequestContext {
  request: MockCapturedRequest;
  /** Zero-based index of this request in `server.requests`. */
  index: number;
  server: MockProviderServer;
  /** Number of queued responses remaining after the handler was invoked. */
  pendingResponses: number;
}

export type MockRequestHandler = (
  request: MockCapturedRequest,
  context: MockRequestContext,
) => MockResponseScript | undefined | Promise<MockResponseScript | undefined>;

export interface MockProviderServerOptions {
  /** Bind address; defaults to `127.0.0.1`. */
  host?: string;
  /** Bind port; defaults to `0` (ephemeral). */
  port?: number;
  handler?: MockRequestHandler;
  defaultResponse?: MockResponseScript;
  /** Initial sequential response queue. */
  responses?: readonly MockResponseScript[];
}

/** Anything exposing captured mock HTTP requests, including {@link MockProviderServer}. */
export interface MockRequestSource {
  readonly requests: readonly MockCapturedRequest[];
}

interface PayloadPiece {
  bytes: Uint8Array;
  delayBeforeMs?: number;
}

interface OutgoingChunk {
  bytes: Uint8Array;
  delayBeforeMs: number;
}

interface PreparedResponse {
  status: number;
  headers: Record<string, string | string[]>;
  chunks: OutgoingChunk[];
  fullBytes: Buffer;
  isSse: boolean;
}

type NormalizedHeaders = Record<string, string | string[]>;

const MOCK_FAULTS: readonly MockResponseFault[] = [
  "reset",
  "truncated",
  "hang",
];

/**
 * Deterministic loopback HTTP server for provider contract tests.
 *
 * Responses come from an optional handler, then a sequential queue, then
 * `defaultResponse`. Requests are captured before any scripted fault runs so
 * assertions can inspect the wire request even for reset/truncated/hang cases.
 */
export class MockProviderServer implements MockRequestSource {
  readonly host: string;
  readonly requests: MockCapturedRequest[] = [];
  defaultResponse: MockResponseScript | undefined;

  private readonly server: Server;
  private readonly queue: MockResponseScript[] = [];
  private readonly sockets = new Set<Socket>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly abortController = new AbortController();
  private handler: MockRequestHandler | undefined;
  private readonly requestedPort: number;
  private actualPort: number | undefined;
  private originValue: string | undefined;
  private listening = false;
  private closed = false;
  private startPromise: Promise<this> | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(options: MockProviderServerOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.handler = options.handler;
    this.defaultResponse = options.defaultResponse;
    if (options.responses !== undefined) {
      this.enqueue(...options.responses);
    }

    this.server = createServer((request, response) => {
      void this.handleRequest(request, response).catch(() => {
        if (!response.destroyed) {
          response.destroy();
        }
      });
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
  }

  /** Resolves once the server is listening on the loopback interface. */
  async start(): Promise<this> {
    if (this.listening) {
      return this;
    }
    if (this.closed) {
      throw new Error("MockProviderServer has been closed.");
    }
    if (this.startPromise !== undefined) {
      return this.startPromise;
    }
    this.startPromise = new Promise<this>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off("listening", onListening);
        this.startPromise = undefined;
        reject(error);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        const address = this.server.address();
        if (address === null || typeof address === "string") {
          this.startPromise = undefined;
          reject(
            new Error(
              "MockProviderServer did not report a TCP listen address.",
            ),
          );
          return;
        }
        this.actualPort = address.port;
        this.originValue = `http://${formatUrlHost(address.address)}:${address.port}`;
        this.listening = true;
        resolve(this);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen({ host: this.host, port: this.requestedPort });
    });
    try {
      return await this.startPromise;
    } catch (error) {
      this.startPromise = undefined;
      throw error;
    }
  }

  /** Loopback base URL, for example `http://127.0.0.1:54321`. Throws before start. */
  get url(): string {
    if (this.originValue === undefined) {
      throw new Error("MockProviderServer is not listening.");
    }
    return this.originValue;
  }

  /** Alias for {@link url}, convenient for adapter `baseURL` options. */
  get baseURL(): string {
    return this.url;
  }

  /** Actual bound port. Throws before start. */
  get port(): number {
    if (this.actualPort === undefined) {
      throw new Error("MockProviderServer is not listening.");
    }
    return this.actualPort;
  }

  /** Number of queued responses waiting to be consumed. */
  get pendingResponses(): number {
    return this.queue.length;
  }

  /** Number of currently open client sockets, for cleanup assertions. */
  get socketCount(): number {
    return this.sockets.size;
  }

  /** Appends response scripts to the sequential queue. Validates eagerly. */
  enqueue(...responses: MockResponseScript[]): this {
    for (const response of responses) {
      validateResponseScript(response);
    }
    this.queue.push(...responses);
    return this;
  }

  /** Replaces or clears the request handler. */
  setHandler(handler: MockRequestHandler | undefined): this {
    this.handler = handler;
    return this;
  }

  /** Clears queued responses without touching captured requests or configuration. */
  clearQueue(): void {
    this.queue.length = 0;
  }

  /** Clears captured requests. */
  clearRequests(): void {
    this.requests.length = 0;
  }

  /** Clears queued responses and captured requests. */
  reset(): void {
    this.clearQueue();
    this.clearRequests();
  }

  /** Stops listening, aborts delayed writes, destroys open sockets, and clears timers. */
  async close(): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }
    this.closed = true;
    this.abortController.abort();
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  /** Alias for {@link close}. */
  async stop(): Promise<void> {
    await this.close();
  }

  private async performClose(): Promise<void> {
    if (!this.listening) {
      return;
    }
    this.listening = false;
    await new Promise<void>((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
      }
      this.server.closeAllConnections?.();
    });
  }

  private async resolveResponse(
    request: MockCapturedRequest,
    index: number,
  ): Promise<MockResponseScript | undefined> {
    if (this.handler !== undefined) {
      const result = await this.handler(request, {
        request,
        index,
        server: this,
        pendingResponses: this.queue.length,
      });
      if (result !== undefined) {
        return result;
      }
    }
    const queued = this.queue.shift();
    if (queued !== undefined) {
      return queued;
    }
    return this.defaultResponse;
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (this.closed) {
      response.destroy();
      return;
    }

    let bodyBytes: Buffer;
    try {
      bodyBytes = await readRequestBody(request);
    } catch {
      response.destroy();
      return;
    }
    if (this.closed) {
      response.destroy();
      return;
    }

    const captured = createCapturedRequest(request, bodyBytes);
    this.requests.push(captured);
    const index = this.requests.length - 1;

    let script: MockResponseScript | undefined;
    try {
      script = await this.resolveResponse(captured, index);
    } catch (error) {
      await sendInternalError(response, error);
      return;
    }

    if (script === undefined) {
      script = {
        status: 500,
        json: {
          error: "no_scripted_response",
          message:
            "MockProviderServer has no handler result, queued response, or defaultResponse.",
        },
      };
    }

    try {
      await this.sendResponse(request, response, script);
    } catch (error) {
      await sendInternalError(response, error);
    }
  }

  private async sendResponse(
    request: IncomingMessage,
    response: ServerResponse,
    script: MockResponseScript,
  ): Promise<void> {
    const signal = this.abortController.signal;
    const prepared = prepareResponse(script);

    if (script.delayMs !== undefined && script.delayMs > 0) {
      const completed = await waitDelay(script.delayMs, signal);
      if (!completed) {
        response.destroy();
        return;
      }
    }
    if (response.destroyed || request.socket.destroyed || this.closed) {
      response.destroy();
      return;
    }

    if (script.fault === "reset") {
      request.socket.destroy();
      return;
    }

    if (script.fault === "hang") {
      response.writeHead(prepared.status, prepared.headers);
      response.flushHeaders();
      if (script.hangMs !== undefined) {
        this.scheduleHangDestroy(request.socket, script.hangMs);
      }
      return;
    }

    if (script.fault === "truncated") {
      const headers: NormalizedHeaders = { ...prepared.headers };
      if (
        !hasHeader(headers, "content-length") &&
        !hasHeader(headers, "transfer-encoding")
      ) {
        headers["content-length"] = String(prepared.fullBytes.length);
      }
      response.writeHead(prepared.status, headers);
      const defaultPartial = Math.floor(prepared.fullBytes.length / 2);
      const clampedMax = Math.max(0, prepared.fullBytes.length - 1);
      const partialLength = Math.min(
        script.partialBytes ?? defaultPartial,
        clampedMax,
      );
      const partial = prepared.fullBytes.subarray(0, partialLength);
      if (partial.length > 0) {
        await writeResponseChunk(response, partial, signal);
      } else {
        response.flushHeaders();
        await immediate();
      }
      request.socket.destroy();
      return;
    }

    const headers: NormalizedHeaders = { ...prepared.headers };
    if (
      !prepared.isSse &&
      !hasHeader(headers, "content-length") &&
      !hasHeader(headers, "transfer-encoding")
    ) {
      headers["content-length"] = String(prepared.fullBytes.length);
    }
    response.writeHead(prepared.status, headers);

    for (const chunk of prepared.chunks) {
      if (response.destroyed || request.socket.destroyed || this.closed) {
        return;
      }
      if (chunk.delayBeforeMs > 0) {
        const completed = await waitDelay(chunk.delayBeforeMs, signal);
        if (!completed) {
          response.destroy();
          return;
        }
      }
      if (response.destroyed || request.socket.destroyed || this.closed) {
        return;
      }
      const written = await writeResponseChunk(response, chunk.bytes, signal);
      if (!written) {
        return;
      }
    }

    if (!response.writableEnded && !response.destroyed) {
      response.end();
    }
  }

  private scheduleHangDestroy(socket: Socket, hangMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, hangMs);
    this.timers.add(timer);
    socket.once("close", () => {
      clearTimeout(timer);
      this.timers.delete(timer);
    });
  }
}

/** Starts a loopback mock provider server and resolves once it is listening. */
export async function startMockProviderServer(
  options: MockProviderServerOptions = {},
): Promise<MockProviderServer> {
  const server = new MockProviderServer(options);
  await server.start();
  return server;
}

/** Alias for {@link startMockProviderServer}. */
export async function createMockProviderServer(
  options: MockProviderServerOptions = {},
): Promise<MockProviderServer> {
  return startMockProviderServer(options);
}

/** Alias for {@link startMockProviderServer} using "HTTP server" terminology. */
export const startMockHttpServer = startMockProviderServer;

export { MockProviderServer as MockHttpServer };

function validateResponseScript(script: MockResponseScript): void {
  const bodyModes = [
    script.body !== undefined,
    script.json !== undefined,
    script.sse !== undefined,
    script.chunks !== undefined || script.rawChunks !== undefined,
  ].filter(Boolean).length;
  if (script.chunks !== undefined && script.rawChunks !== undefined) {
    throw new Error(
      "MockResponseScript cannot specify both chunks and rawChunks.",
    );
  }
  if (bodyModes > 1) {
    throw new Error(
      "MockResponseScript must specify only one of body, json, sse, chunks, or rawChunks.",
    );
  }
  if (
    script.status !== undefined &&
    (!Number.isInteger(script.status) ||
      script.status < 100 ||
      script.status > 999)
  ) {
    throw new Error(
      "MockResponseScript status must be an integer from 100 to 999.",
    );
  }
  if (script.fault !== undefined && !MOCK_FAULTS.includes(script.fault)) {
    throw new Error(
      `Unknown MockResponseScript fault: ${String(script.fault)}.`,
    );
  }
  assertOptionalNonNegativeFinite(script.delayMs, "delayMs");
  assertOptionalNonNegativeFinite(script.chunkDelayMs, "chunkDelayMs");
  assertOptionalNonNegativeFinite(script.hangMs, "hangMs");
  if (
    script.fragmentSize !== undefined &&
    (!Number.isInteger(script.fragmentSize) || script.fragmentSize < 1)
  ) {
    throw new Error(
      "MockResponseScript fragmentSize must be a positive integer.",
    );
  }
  if (
    script.partialBytes !== undefined &&
    (!Number.isInteger(script.partialBytes) || script.partialBytes < 0)
  ) {
    throw new Error(
      "MockResponseScript partialBytes must be a non-negative integer.",
    );
  }
  if (script.headers !== undefined) {
    for (const [name, value] of Object.entries(script.headers)) {
      if (
        typeof value !== "string" &&
        !(
          Array.isArray(value) &&
          value.every((item) => typeof item === "string")
        )
      ) {
        throw new Error(
          `MockResponseScript header "${name}" must be a string or string array.`,
        );
      }
    }
  }
  if (script.sse !== undefined) {
    validateSseInput(script.sse);
  }
  const chunks = script.chunks ?? script.rawChunks;
  if (chunks !== undefined) {
    for (const chunk of chunks) {
      if (isMockChunkObject(chunk)) {
        assertOptionalNonNegativeFinite(chunk.delayMs, "chunk.delayMs");
      }
    }
  }
}

function validateSseInput(input: MockSseInput): void {
  if (typeof input === "string") {
    return;
  }
  if (isSseEventArray(input)) {
    for (const event of input) {
      validateSseEvent(event);
    }
    return;
  }
  if (
    input.lineEnding !== undefined &&
    input.lineEnding !== "\n" &&
    input.lineEnding !== "\r\n"
  ) {
    throw new Error('MockSseScript lineEnding must be "\\n" or "\\r\\n".');
  }
  if (!Array.isArray(input.events)) {
    throw new Error("MockSseScript events must be an array.");
  }
  for (const event of input.events) {
    validateSseEvent(event);
  }
}

function validateSseEvent(event: MockSseEvent): void {
  assertOptionalNonNegativeFinite(event.delayMs, "sse.delayMs");
}

function isSseEventArray(
  input: MockSseInput,
): input is readonly MockSseEvent[] {
  return Array.isArray(input);
}

function assertOptionalNonNegativeFinite(
  value: number | undefined,
  label: string,
): void {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isFinite(value) || value < 0)
  ) {
    throw new Error(`${label} must be a non-negative finite number.`);
  }
}

function prepareResponse(script: MockResponseScript): PreparedResponse {
  validateResponseScript(script);
  const status = script.status ?? 200;
  const headers: NormalizedHeaders = {};
  for (const [name, value] of Object.entries(script.headers ?? {})) {
    headers[name] = typeof value === "string" ? value : [...value];
  }

  let chunks: OutgoingChunk[];
  let isSse = false;
  let hasJsonBody = false;

  if (script.sse !== undefined) {
    isSse = true;
    chunks = fragmentPieces(
      compileSse(script.sse),
      script.fragmentSize,
      script.chunkDelayMs,
    );
  } else if (script.chunks !== undefined || script.rawChunks !== undefined) {
    const rawChunks = script.chunks ?? script.rawChunks ?? [];
    chunks = fragmentPieces(
      rawChunks.map(toPayloadPiece),
      script.fragmentSize,
      script.chunkDelayMs,
    );
  } else if (script.json !== undefined) {
    const serialized = JSON.stringify(script.json);
    if (serialized === undefined) {
      throw new Error("MockResponseScript json body is not JSON-serializable.");
    }
    hasJsonBody = true;
    chunks = fragmentPieces(
      [{ bytes: Buffer.from(serialized, "utf8") }],
      script.fragmentSize,
      script.chunkDelayMs,
    );
  } else if (script.body !== undefined) {
    const body = script.body;
    let bytes: Buffer;
    if (typeof body === "string") {
      bytes = Buffer.from(body, "utf8");
    } else if (body instanceof Uint8Array) {
      bytes = Buffer.from(body);
    } else {
      hasJsonBody = true;
      const serialized = JSON.stringify(body);
      if (serialized === undefined) {
        throw new Error("MockResponseScript body is not JSON-serializable.");
      }
      bytes = Buffer.from(serialized, "utf8");
    }
    chunks = fragmentPieces(
      [{ bytes }],
      script.fragmentSize,
      script.chunkDelayMs,
    );
  } else {
    chunks = [];
  }

  if (!hasHeader(headers, "content-type")) {
    if (isSse) {
      headers["content-type"] = "text/event-stream; charset=utf-8";
    } else if (hasJsonBody) {
      headers["content-type"] = "application/json; charset=utf-8";
    }
  }

  const fullBytes = Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk.bytes)),
  );
  return { status, headers, chunks, fullBytes, isSse };
}

function compileSse(input: MockSseInput): PayloadPiece[] {
  if (typeof input === "string") {
    return input === "" ? [] : [{ bytes: Buffer.from(input, "utf8") }];
  }

  const events = isSseEventArray(input) ? input : input.events;
  const lineEnding: MockLineEnding = isSseEventArray(input)
    ? "\n"
    : (input.lineEnding ?? "\n");
  const appendDone = isSseEventArray(input) ? false : (input.done ?? false);
  const pieces: PayloadPiece[] = [];

  for (const event of events) {
    const lines: string[] = [];
    if (event.comment !== undefined) {
      const comments =
        typeof event.comment === "string" ? [event.comment] : event.comment;
      for (const comment of comments) {
        for (const line of comment.split(/\r?\n/)) {
          lines.push(`: ${line}`);
        }
      }
    }
    if (event.event !== undefined) {
      lines.push(`event: ${event.event}`);
    }
    if (event.id !== undefined) {
      lines.push(`id: ${event.id}`);
    }
    if (event.data !== undefined) {
      const serialized =
        typeof event.data === "string"
          ? event.data
          : JSON.stringify(event.data);
      if (serialized === undefined) {
        throw new Error("MockSseEvent data is not JSON-serializable.");
      }
      for (const line of serialized.split(/\r?\n/)) {
        lines.push(`data: ${line}`);
      }
    }
    if (event.done) {
      lines.push("data: [DONE]");
    }
    if (lines.length === 0) {
      continue;
    }
    const payload = `${lines.join(lineEnding)}${lineEnding}${lineEnding}`;
    pieces.push({
      bytes: Buffer.from(payload, "utf8"),
      ...(event.delayMs !== undefined ? { delayBeforeMs: event.delayMs } : {}),
    });
  }

  if (appendDone) {
    pieces.push({
      bytes: Buffer.from(`data: [DONE]${lineEnding}${lineEnding}`, "utf8"),
    });
  }
  return pieces;
}

function toPayloadPiece(chunk: MockChunkInput): PayloadPiece {
  if (typeof chunk === "string") {
    return { bytes: Buffer.from(chunk, "utf8") };
  }
  if (chunk instanceof Uint8Array) {
    return { bytes: Buffer.from(chunk) };
  }
  const { data, delayMs } = chunk;
  assertOptionalNonNegativeFinite(delayMs, "chunk.delayMs");
  const bytes =
    typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return {
    bytes,
    ...(delayMs !== undefined ? { delayBeforeMs: delayMs } : {}),
  };
}

function isMockChunkObject(value: MockChunkInput): value is MockChunk {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Uint8Array)
  );
}

function fragmentPieces(
  pieces: readonly PayloadPiece[],
  fragmentSize: number | undefined,
  chunkDelayMs: number | undefined,
): OutgoingChunk[] {
  const defaultChunkDelay = chunkDelayMs ?? 0;
  const chunks: OutgoingChunk[] = [];

  for (const piece of pieces) {
    const fragments =
      fragmentSize === undefined
        ? piece.bytes.length === 0
          ? []
          : [piece.bytes]
        : splitBytes(piece.bytes, fragmentSize);
    for (const [index, fragment] of fragments.entries()) {
      let delayBeforeMs = 0;
      if (index === 0) {
        if (piece.delayBeforeMs !== undefined) {
          delayBeforeMs = piece.delayBeforeMs;
        } else if (chunks.length > 0) {
          delayBeforeMs = defaultChunkDelay;
        }
      } else {
        delayBeforeMs = defaultChunkDelay;
      }
      chunks.push({ bytes: fragment, delayBeforeMs });
    }
  }
  return chunks;
}

function splitBytes(bytes: Uint8Array, size: number): Uint8Array[] {
  const fragments: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    fragments.push(
      bytes.subarray(offset, Math.min(offset + size, bytes.length)),
    );
  }
  return fragments;
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const value: unknown = chunk;
    if (typeof value === "string") {
      chunks.push(Buffer.from(value, "utf8"));
    } else if (value instanceof Uint8Array) {
      chunks.push(Buffer.from(value));
    } else if (value !== undefined && value !== null) {
      chunks.push(Buffer.from(String(value), "utf8"));
    }
  }
  return Buffer.concat(chunks);
}

function createCapturedRequest(
  request: IncomingMessage,
  bodyBytes: Buffer,
): MockCapturedRequest {
  const url = request.url ?? "/";
  let path = url;
  let query = "";
  try {
    const parsed = new URL(url, "http://127.0.0.1");
    path = parsed.pathname;
    query = parsed.search.startsWith("?")
      ? parsed.search.slice(1)
      : parsed.search;
  } catch {
    const queryIndex = url.indexOf("?");
    if (queryIndex >= 0) {
      path = url.slice(0, queryIndex);
      query = url.slice(queryIndex + 1);
    }
  }

  const headers = cloneIncomingHeaders(request.headers);
  const rawHeaders = [...request.rawHeaders];
  const body = bodyBytes.toString("utf8");

  return {
    method: request.method ?? "GET",
    url,
    path,
    query,
    headers,
    rawHeaders,
    body,
    bodyBytes: new Uint8Array(bodyBytes),
    header(name: string): string | undefined {
      const value = headers[name.toLowerCase()];
      if (value === undefined) {
        return undefined;
      }
      return Array.isArray(value) ? value.join(", ") : value;
    },
    json<T = unknown>(): T | undefined {
      const trimmed = body.trim();
      if (trimmed === "") {
        return undefined;
      }
      try {
        return JSON.parse(trimmed) as T;
      } catch {
        return undefined;
      }
    },
  };
}

function cloneIncomingHeaders(
  headers: IncomingHttpHeaders,
): Record<string, string | string[] | undefined> {
  const copy: Record<string, string | string[] | undefined> = {};
  for (const key of Object.keys(headers)) {
    copy[key] = headers[key];
  }
  return copy;
}

function hasHeader(
  headers: Readonly<Record<string, unknown>>,
  name: string,
): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

async function waitDelay(
  millis: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (millis <= 0) {
    return !signal.aborted;
  }
  if (signal.aborted) {
    return false;
  }
  try {
    await sleep(millis, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}

function writeResponseChunk(
  response: ServerResponse,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = (): void => {
      finish(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (response.destroyed || response.writableEnded) {
      finish(false);
      return;
    }
    try {
      response.write(bytes, (error) => {
        finish(error === null || error === undefined);
      });
    } catch {
      finish(false);
    }
  });
}

function immediate(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function sendInternalError(
  response: ServerResponse,
  error: unknown,
): Promise<void> {
  if (response.destroyed) {
    return;
  }
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  const body = JSON.stringify({
    error: "mock_provider_server_error",
    message,
  });
  try {
    response.writeHead(500, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body, "utf8")),
    });
    response.end(body);
  } catch {
    response.destroy();
  }
}

function formatUrlHost(address: string): string {
  if (address.includes(":") && !address.startsWith("[")) {
    return `[${address}]`;
  }
  return address;
}
