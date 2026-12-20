import { ProviderError } from "@mini-agent/core";
import { createProtocolError, createStreamReadError } from "./errors.js";
import { resolveProviderTransportLimits } from "./limits.js";
import {
  abortReason,
  cancelReader,
  concatBytes,
  type ProviderStreamParseOptions,
  readChunkWithAbort,
  releaseReader,
  throwIfAborted,
} from "./streams.js";

export type { ProviderStreamParseOptions } from "./streams.js";

/**
 * Reads a JSON HTTP body with a strict byte bound and fatal UTF-8 decoding.
 *
 * The stream is cancelled promptly on oversize bodies, abort, or reader
 * failure. Empty, invalid UTF-8, and malformed JSON bodies fail closed as
 * non-retryable `protocol` errors whose messages never echo response data.
 * Content-Type headers are intentionally not inspected.
 */
export async function readProviderJsonStream<T = unknown>(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderStreamParseOptions = {},
): Promise<T> {
  const limits = resolveProviderTransportLimits(options.limits);
  if (stream === null) {
    throw createProtocolError(
      "Provider returned an empty response body.",
      options,
    );
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    if (options.signal?.aborted === true) {
      throw abortReason(options.signal);
    }
    throw createProtocolError(
      "Provider response stream is not readable.",
      options,
    );
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let done = false;

  try {
    while (true) {
      throwIfAborted(options.signal);
      const result = await readChunkWithAbort(reader, options.signal);
      if (result.done) {
        done = true;
        break;
      }
      const chunk = result.value;
      options.onActivity?.();
      if (chunk.byteLength === 0) {
        continue;
      }
      if (totalBytes + chunk.byteLength > limits.maxJsonBodyBytes) {
        throw createProtocolError(
          `Provider response body exceeded the maximum size of ${limits.maxJsonBodyBytes} bytes.`,
          options,
        );
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    }
    throwIfAborted(options.signal);
  } catch (error) {
    if (options.signal?.aborted === true) {
      throw abortReason(options.signal);
    }
    if (error instanceof ProviderError) {
      throw error;
    }
    throw createStreamReadError(error, options, "response");
  } finally {
    if (done) {
      releaseReader(reader);
    } else {
      await cancelReader(
        reader,
        options.signal?.aborted === true
          ? abortReason(options.signal)
          : undefined,
      );
    }
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      concatBytes(chunks, totalBytes),
    );
  } catch {
    throw createProtocolError(
      "Provider response body was not valid UTF-8.",
      options,
    );
  }
  if (text.trim() === "") {
    throw createProtocolError(
      "Provider returned an empty response body.",
      options,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw createProtocolError("Provider returned malformed JSON.", options);
  }
}
