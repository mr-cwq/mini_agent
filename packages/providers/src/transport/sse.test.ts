import { inspect } from "node:util";
import { ProviderError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  type ProviderSseEvent,
  type ProviderStreamParseOptions,
  parseProviderSseStream,
} from "./sse.js";
import {
  bytesStream,
  createTestContext,
  delay,
  encodeText,
  splitBytesAt,
} from "./test-helpers.js";

async function collectEvents(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderStreamParseOptions = {},
): Promise<ProviderSseEvent[]> {
  const events: ProviderSseEvent[] = [];
  for await (const event of parseProviderSseStream(stream, options)) {
    events.push(event);
  }
  return events;
}

async function captureFailure(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderStreamParseOptions = {},
): Promise<{
  events: ProviderSseEvent[];
  error: unknown;
}> {
  const events: ProviderSseEvent[] = [];
  try {
    for await (const event of parseProviderSseStream(stream, options)) {
      events.push(event);
    }
  } catch (error) {
    return { events, error };
  }
  throw new Error("Expected parseProviderSseStream to reject.");
}

describe("parseProviderSseStream", () => {
  it("parses fields, comments, unknown fields, single leading spaces, and multi-line data", async () => {
    const input = [
      ": keepalive",
      "event: delta",
      "id: evt_1",
      "retry: 1500",
      "data: first line",
      "data:  second line",
      "unknown: ignored",
      "data:no-leading-space",
      "data: [DONE]",
      "",
      "",
      ": trailing comment",
      "",
    ].join("\n");

    const events = await collectEvents(bytesStream([input]).stream);

    expect(events).toEqual([
      {
        data: "first line\n second line\nno-leading-space\n[DONE]",
        event: "delta",
        id: "evt_1",
        retryMs: 1500,
      },
    ]);
  });

  it("dispatches [DONE] and multiple events while ignoring comment-only blocks", async () => {
    const events = await collectEvents(
      bytesStream([
        ": comment only\n\n",
        "data: [DONE]\n\n",
        'data: {"a":1}\n\n',
        "data: a\n: inline comment\nid: 2\ndata: b\n\n",
      ]).stream,
    );

    expect(events).toEqual([
      { data: "[DONE]" },
      { data: '{"a":1}' },
      { data: "a\nb", id: "2" },
    ]);
  });

  it("supports LF, CRLF, lone CR, and CRLF split across chunks", async () => {
    const events = await collectEvents(
      bytesStream(["data: one\r", "\n", "data: two\r\n\r", "\ndata: three\r\r"])
        .stream,
    );

    expect(events).toEqual([{ data: "one\ntwo" }, { data: "three" }]);
  });

  it("decodes multibyte UTF-8 split across chunk boundaries and reports activity per chunk", async () => {
    const bytes = encodeText("data: 你好🙂\n\ndata: ok\n\n");
    const chunks = splitBytesAt(
      bytes,
      Array.from({ length: bytes.byteLength - 1 }, (_, index) => index + 1),
    );
    const fixture = bytesStream(chunks);
    let activity = 0;

    const events = await collectEvents(fixture.stream, {
      onActivity: () => {
        activity += 1;
      },
    });

    expect(events).toEqual([{ data: "你好🙂" }, { data: "ok" }]);
    expect(activity).toBe(chunks.length);
  });

  it("reports activity for comment-only chunks", async () => {
    const fixture = bytesStream([": ping\n", ": pong\n", "data: x\n\n"]);
    const context = createTestContext();

    const events = await collectEvents(fixture.stream, {
      onActivity: () => context.context.reportActivity(),
    });

    expect(events).toEqual([{ data: "x" }]);
    expect(context.counts.activity).toBe(3);
  });

  it("dispatches empty data lines and colonless data fields", async () => {
    const events = await collectEvents(
      bytesStream(["data:\n\n", "data\n\n"]).stream,
    );

    expect(events).toEqual([{ data: "" }, { data: "" }]);
  });

  it("validates retry digits and ignores ids containing NUL", async () => {
    const events = await collectEvents(
      bytesStream([
        "retry: 12a\ndata: a\n\n",
        "retry: 250\ndata: b\n\n",
        `id: bad${String.fromCharCode(0)}id\ndata: c\n\n`,
        "retry: 999999999999999999999999\ndata: d\n\n",
        "id: ok\ndata: e\n\n",
      ]).stream,
    );

    expect(events).toEqual([
      { data: "a" },
      { data: "b", retryMs: 250 },
      { data: "c" },
      { data: "d" },
      { data: "e", id: "ok" },
    ]);
  });

  it("treats clean EOF after complete events as a normal end without a terminal marker", async () => {
    expect(await collectEvents(bytesStream(["data: a\n\n"]).stream)).toEqual([
      { data: "a" },
    ]);
    expect(await collectEvents(bytesStream([]).stream)).toEqual([]);
    expect(await collectEvents(bytesStream([": comment\n"]).stream)).toEqual(
      [],
    );
    expect(await collectEvents(null)).toEqual([]);
  });

  it("fails closed on a truncated trailing line", async () => {
    const context = createTestContext({ attempt: 2 });
    const fixture = bytesStream(["data: a\n\ndata: partial"]);

    const { events, error } = await captureFailure(fixture.stream, {
      provider: "test-provider",
      connection: "conn",
      model: "model-x",
      attempt: 2,
      requestId: "req_1",
      onActivity: () => context.context.reportActivity(),
    });

    expect(events).toEqual([{ data: "a" }]);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "test-provider",
      connection: "conn",
      model: "model-x",
      attempt: 2,
      requestId: "req_1",
    });
    expect((error as ProviderError).message).toContain("truncated line");
    expect(fixture.stream.locked).toBe(false);

    const commentOnly = await captureFailure(
      bytesStream([": no newline"]).stream,
    );
    expect(commentOnly.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
  });

  it("fails closed on pending event fields without a blank separator at EOF", async () => {
    for (const input of [
      "data: x\n",
      "event: foo\n",
      "id: 1\n",
      "retry: 5\n",
    ]) {
      const { error } = await captureFailure(bytesStream([input]).stream);
      expect(error, JSON.stringify(input)).toBeInstanceOf(ProviderError);
      expect(error, JSON.stringify(input)).toMatchObject({
        category: "protocol",
        retryable: false,
      });
      expect((error as ProviderError).message).toContain("incomplete event");
    }
  });

  it("enforces maxLineBytes promptly, cancels the reader, and never echoes line data", async () => {
    const fixture = bytesStream(["data: AAAAA_SECRET_LINE"], {
      holdOpen: true,
    });

    const { error } = await captureFailure(fixture.stream, {
      limits: { maxLineBytes: 16, maxEventBytes: 1_024 },
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toContain("line exceeded");
    expect((error as ProviderError).message).not.toContain("AAAAA");
    expect(inspect(error)).not.toContain("AAAAA");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);

    const boundary = await collectEvents(
      bytesStream(["data: 1234567890\n\n"]).stream,
      { limits: { maxLineBytes: 16, maxEventBytes: 1_024 } },
    );
    expect(boundary).toEqual([{ data: "1234567890" }]);
  });

  it("enforces maxEventBytes promptly across lines and cancels the reader", async () => {
    const fixture = bytesStream(["data: 1234567890\ndata: 1234567890\n"], {
      holdOpen: true,
    });

    const { error } = await captureFailure(fixture.stream, {
      limits: { maxLineBytes: 64, maxEventBytes: 20 },
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toContain("event exceeded");
    expect((error as ProviderError).message).not.toContain("1234567890");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("bounds SSE frames including comment/heartbeat lines", async () => {
    const allowed = await collectEvents(
      bytesStream([": keepalive\n: keepalive\n\n"]).stream,
      {
        limits: {
          maxLineBytes: 64,
          maxEventBytes: 1_024,
          maxEvents: 3,
          maxStreamBytes: 1_024,
        },
      },
    );
    expect(allowed).toEqual([]);

    const fixture = bytesStream(
      [": SECRET_COMMENT_ONE\n", ": SECRET_COMMENT_TWO\n: SECRET_THIRD\n"],
      { holdOpen: true },
    );
    const { error } = await captureFailure(fixture.stream, {
      limits: {
        maxLineBytes: 64,
        maxEventBytes: 1_024,
        maxEvents: 2,
        maxStreamBytes: 1_024,
      },
    });
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toMatch(/frame/i);
    expect((error as ProviderError).message).not.toContain("SECRET");
    expect(inspect(error)).not.toContain("SECRET");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);

    const eventFixture = bytesStream(["data: a\n\ndata: b\n\ndata: c\n\n"], {
      holdOpen: true,
    });
    const eventFailure = await captureFailure(eventFixture.stream, {
      limits: {
        maxLineBytes: 64,
        maxEventBytes: 1_024,
        maxEvents: 2,
        maxStreamBytes: 1_024,
      },
    });
    expect(eventFailure.events).toEqual([{ data: "a" }, { data: "b" }]);
    expect(eventFailure.error).toMatchObject({
      category: "protocol",
      retryable: false,
    });
    expect((eventFailure.error as ProviderError).message).toMatch(/frame/i);
  });

  it("enforces maxStreamBytes at the exact boundary and cancels over-limit streams", async () => {
    const input = "data: 1234567890\n\n";
    const exactBytes = encodeText(input).byteLength;
    const allowed = await collectEvents(bytesStream([input]).stream, {
      limits: {
        maxLineBytes: 64,
        maxEventBytes: 1_024,
        maxEvents: 10,
        maxStreamBytes: exactBytes,
      },
    });
    expect(allowed).toEqual([{ data: "1234567890" }]);

    const secret = "STREAM_SECRET_MARKER";
    const fixture = bytesStream([`data: ${secret}\n\n`, "data: overflow\n\n"], {
      holdOpen: true,
    });
    const { error } = await captureFailure(fixture.stream, {
      limits: {
        maxLineBytes: 64,
        maxEventBytes: 1_024,
        maxEvents: 10,
        maxStreamBytes: exactBytes,
      },
    });
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toMatch(/stream/i);
    expect((error as ProviderError).message).not.toContain(secret);
    expect(inspect(error)).not.toContain(secret);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("fails closed on invalid UTF-8 without echoing raw bytes", async () => {
    const secret = "SECRET_BYTES_MARKER";
    const validPrefix = encodeText(`data: ${secret} `);
    const invalid = new Uint8Array([...validPrefix, 0xff, 0x0a, 0x0a]);
    const fixture = bytesStream([invalid]);

    const { error } = await captureFailure(fixture.stream, {
      provider: "test-provider",
      knownSecrets: [secret],
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "test-provider",
    });
    expect((error as ProviderError).message).toContain("UTF-8");
    expect((error as ProviderError).message).not.toContain(secret);
    expect(inspect(error)).not.toContain(secret);
    expect(inspect(error)).not.toContain("�");
  });

  it("rejects an invalid UTF-8 sequence split across chunks", async () => {
    const prefix = encodeText("data: ");
    const fixture = bytesStream([
      new Uint8Array([...prefix, 0xc3]),
      new Uint8Array([0x28, 0x0a, 0x0a]),
    ]);

    const { error } = await captureFailure(fixture.stream);

    expect(error).toMatchObject({ category: "protocol", retryable: false });
  });

  it("maps reader failures to sanitized retryable network or timeout errors", async () => {
    const secret = "sk-live-sse-secret-123456";
    const networkFixture = bytesStream([], {
      error: new Error(`socket reset with ${secret}`),
    });

    const network = await captureFailure(networkFixture.stream, {
      provider: "test-provider",
      connection: "conn",
      model: "model-x",
      attempt: 3,
      requestId: "req_net",
      knownSecrets: [secret],
    });

    expect(network.error).toBeInstanceOf(ProviderError);
    expect(network.error).toMatchObject({
      category: "network",
      retryable: true,
      provider: "test-provider",
      connection: "conn",
      model: "model-x",
      attempt: 3,
      requestId: "req_net",
    });
    expect((network.error as ProviderError).message).toContain("stream failed");
    expect((network.error as ProviderError).message).not.toContain(secret);
    expect(String((network.error as ProviderError).cause)).not.toContain(
      secret,
    );
    expect(inspect(network.error)).not.toContain(secret);

    const timeoutError = new Error("upstream timed out");
    timeoutError.name = "TimeoutError";
    const timeout = await captureFailure(
      bytesStream([], { error: timeoutError }).stream,
    );
    expect(timeout.error).toMatchObject({
      category: "timeout",
      retryable: true,
    });

    const codeError = Object.assign(new Error("connect failed"), {
      code: "UND_ERR_CONNECT_TIMEOUT",
    });
    const codedTimeout = await captureFailure(
      bytesStream([], { error: codeError }).stream,
    );
    expect(codedTimeout.error).toMatchObject({
      category: "timeout",
      retryable: true,
    });
  });

  it("propagates abort reasons unchanged and cancels the reader promptly", async () => {
    const fixture = bytesStream(["data: first\n\n"], { holdOpen: true });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");

    const iterator = parseProviderSseStream(fixture.stream, {
      signal: controller.signal,
    })[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first).toEqual({ done: false, value: { data: "first" } });

    const pending = iterator.next();
    await delay(0);
    controller.abort(reason);

    const outcome = await pending.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    expect(outcome).toEqual({ ok: false, error: reason });
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("propagates a pre-aborted signal reason without reading", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Provider idle timeout", "TimeoutError");
    controller.abort(reason);
    const fixture = bytesStream(["data: never\n\n"]);

    const { error, events } = await captureFailure(fixture.stream, {
      signal: controller.signal,
    });

    expect(events).toEqual([]);
    expect(error).toBe(reason);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("cancels the reader when the consumer stops early", async () => {
    const fixture = bytesStream(["data: a\n\n", "data: b\n\n"]);
    const received: ProviderSseEvent[] = [];

    for await (const event of parseProviderSseStream(fixture.stream)) {
      received.push(event);
      break;
    }

    expect(received).toEqual([{ data: "a" }]);
    expect(fixture.state.cancelCalls).toBe(1);
    expect(fixture.state.readChunks).toBe(1);
  });

  it("fails closed as protocol when the SSE stream is already locked", async () => {
    const fixture = bytesStream(["data: a\n\n"]);
    const lock = fixture.stream.getReader();
    const { events, error } = await captureFailure(fixture.stream);
    lock.releaseLock();

    expect(events).toEqual([]);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
  });
});
