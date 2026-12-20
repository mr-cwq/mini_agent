import { inspect } from "node:util";
import { ProviderError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  type ProviderStreamParseOptions,
  readProviderJsonStream,
} from "./json.js";
import {
  bytesStream,
  delay,
  encodeText,
  splitBytesAt,
} from "./test-helpers.js";

async function captureFailure(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderStreamParseOptions = {},
): Promise<unknown> {
  try {
    await readProviderJsonStream(stream, options);
  } catch (error) {
    return error;
  }
  throw new Error("Expected readProviderJsonStream to reject.");
}

describe("readProviderJsonStream", () => {
  it("parses fragmented JSON with multibyte characters split across chunks", async () => {
    const payload = {
      message: "你好🙂",
      nested: [1, true, null, { ok: "yes" }],
    };
    const bytes = encodeText(JSON.stringify(payload));
    const chunks = splitBytesAt(
      bytes,
      Array.from({ length: bytes.byteLength - 1 }, (_, index) => index + 1),
    );
    const fixture = bytesStream(chunks);
    let activity = 0;

    const result = await readProviderJsonStream(fixture.stream, {
      onActivity: () => {
        activity += 1;
      },
    });

    expect(result).toEqual(payload);
    expect(activity).toBe(chunks.length);
  });

  it("rejects null, empty, and whitespace-only bodies as protocol errors", async () => {
    for (const stream of [
      null,
      bytesStream([]).stream,
      bytesStream(["   \n\t"]).stream,
    ]) {
      const error = await captureFailure(stream, {
        provider: "test-provider",
        connection: "conn",
        model: "model-x",
        attempt: 2,
        requestId: "req_empty",
      });
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "test-provider",
        connection: "conn",
        model: "model-x",
        attempt: 2,
        requestId: "req_empty",
      });
      expect((error as ProviderError).message).toContain("empty response body");
    }
  });

  it("rejects malformed and clean-EOF-truncated JSON without echoing body data", async () => {
    const bodyMarker = "SECRET_BODY_MARKER";
    for (const input of [
      `{"error":"${bodyMarker}"`,
      `{not-json: ${bodyMarker}}`,
    ]) {
      const error = await captureFailure(bytesStream([input]).stream);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ category: "protocol", retryable: false });
      expect((error as ProviderError).message).toContain("malformed JSON");
      expect((error as ProviderError).message).not.toContain(bodyMarker);
      expect((error as ProviderError).detail).toBeUndefined();
      expect(inspect(error)).not.toContain(bodyMarker);
    }
  });

  it("rejects invalid UTF-8 fatally without echoing bytes", async () => {
    const secret = "SECRET_JSON_BYTES";
    const prefix = encodeText(`{"error":"${secret}","bad":"`);
    const bytes = new Uint8Array([...prefix, 0xff, 0x22, 0x7d]);
    const error = await captureFailure(bytesStream([bytes]).stream, {
      knownSecrets: [secret],
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toContain("UTF-8");
    expect((error as ProviderError).message).not.toContain(secret);
    expect(inspect(error)).not.toContain(secret);
    expect(inspect(error)).not.toContain("�");
  });

  it("enforces maxJsonBodyBytes promptly, cancels the reader, and never echoes clipped data", async () => {
    const fixture = bytesStream(
      ['{"secret":"AAAA_SECRET_BODY', '","ok":true}'],
      { holdOpen: true },
    );

    const error = await captureFailure(fixture.stream, {
      limits: { maxJsonBodyBytes: 16 },
      provider: "test-provider",
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "test-provider",
    });
    expect((error as ProviderError).message).toContain("maximum size");
    expect((error as ProviderError).message).not.toContain("SECRET_BODY");
    expect(inspect(error)).not.toContain("SECRET_BODY");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);

    const boundaryStream = bytesStream(['{"a":1}']);
    await expect(
      readProviderJsonStream(boundaryStream.stream, {
        limits: { maxJsonBodyBytes: 7 },
      }),
    ).resolves.toEqual({ a: 1 });
  });

  it("rejects once chunked bytes exceed the JSON cap", async () => {
    const fixture = bytesStream(['{"aaaa":1', ',"bbbb":2', ',"cccc":3', "}"], {
      holdOpen: true,
    });

    const error = await captureFailure(fixture.stream, {
      limits: { maxJsonBodyBytes: 20 },
    });

    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(fixture.state.readChunks).toBeLessThan(4);
  });

  it("maps reader failures to sanitized retryable network or timeout errors", async () => {
    const secret = "sk-live-response-secret-123456";
    const networkError = await captureFailure(
      bytesStream([], { error: new Error(`socket reset ${secret}`) }).stream,
      {
        provider: "test-provider",
        connection: "conn",
        model: "model-x",
        attempt: 4,
        requestId: "req_read",
        knownSecrets: [secret],
      },
    );

    expect(networkError).toBeInstanceOf(ProviderError);
    expect(networkError).toMatchObject({
      category: "network",
      retryable: true,
      provider: "test-provider",
      connection: "conn",
      model: "model-x",
      attempt: 4,
      requestId: "req_read",
    });
    const network = networkError as ProviderError;
    expect(network.message).toContain("response failed");
    expect(network.message).not.toContain(secret);
    expect(String(network.cause)).not.toContain(secret);
    expect(inspect(networkError)).not.toContain(secret);

    const timeoutError = Object.assign(new Error("timed out"), {
      name: "TimeoutError",
    });
    const timeout = await captureFailure(
      bytesStream([], { error: timeoutError }).stream,
    );
    expect(timeout).toMatchObject({ category: "timeout", retryable: true });
  });

  it("propagates abort reasons unchanged and cancels the reader promptly", async () => {
    const fixture = bytesStream(['{"partial":'], { holdOpen: true });
    const controller = new AbortController();
    const reason = new DOMException("Provider idle timeout", "TimeoutError");

    const pending = readProviderJsonStream(fixture.stream, {
      signal: controller.signal,
    });
    await delay(0);
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("propagates a pre-aborted signal reason", async () => {
    const controller = new AbortController();
    const reason = new Error("caller aborted");
    controller.abort(reason);
    const fixture = bytesStream(['{"a":1}']);

    await expect(
      readProviderJsonStream(fixture.stream, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("fails closed as protocol when the response stream is already locked", async () => {
    const fixture = bytesStream(['{"ok":true}']);
    const lock = fixture.stream.getReader();
    const error = await captureFailure(fixture.stream);
    lock.releaseLock();

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
  });
});
