import { ProviderError } from "@mini-agent/core";
import {
  createProtocolError,
  createStreamReadError,
  type ProviderTransportErrorMetadata,
} from "./errors.js";
import type { ProviderTransportLimits } from "./limits.js";

/** Shared options for raw HTTP body stream parsers. */
export interface ProviderStreamParseOptions
  extends ProviderTransportErrorMetadata {
  limits?: Partial<ProviderTransportLimits>;
  /** Aborting cancels the underlying reader and rethrows the abort reason. */
  signal?: AbortSignal;
  /** Invoked after every non-EOF chunk read, including SSE comment chunks. */
  onActivity?: () => void;
}

export function abortReason(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  if (reason !== undefined) {
    return reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortReason(signal);
  }
}

/**
 * Reads one chunk while racing the reader against the abort signal. On abort
 * the underlying reader is cancelled promptly and the exact abort reason is
 * rejected so callers can distinguish caller cancellation and internal
 * timeout errors from network failures.
 */
type ChunkReadResult = Awaited<
  ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>
>;

export function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ChunkReadResult> {
  if (signal === undefined) {
    return reader.read();
  }
  if (signal.aborted) {
    const reason = abortReason(signal);
    void reader.cancel(reason).catch(() => undefined);
    return Promise.reject(reason);
  }
  return new Promise<ChunkReadResult>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const reason = abortReason(signal);
      void reader.cancel(reason).catch(() => undefined);
      reject(reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): Promise<void> {
  try {
    await reader.cancel(reason);
  } catch {
    // Cancellation is best-effort; the stream may already be errored/closed.
  }
  releaseReader(reader);
}

export function releaseReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): void {
  try {
    reader.releaseLock();
  } catch {
    // The lock may already be released or still have a pending read request.
  }
}

export function concatBytes(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  if (chunks.length === 0 || totalBytes === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    const only = chunks[0];
    if (only !== undefined) {
      return only;
    }
  }
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export interface ProviderBoundedBodyOptions extends ProviderStreamParseOptions {
  /** Maximum accumulated raw response bytes. */
  readonly maxBytes: number;
}

/**
 * Reads a successful provider response body with a strict byte bound, abort
 * handling, reader cleanup, and no body echo in errors.
 */
export async function readProviderBoundedBodyBytes(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderBoundedBodyOptions,
): Promise<Uint8Array> {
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
      if (totalBytes + chunk.byteLength > options.maxBytes) {
        throw createProtocolError(
          `Provider response body exceeded the maximum size of ${options.maxBytes} bytes.`,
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

  return concatBytes(chunks, totalBytes);
}
