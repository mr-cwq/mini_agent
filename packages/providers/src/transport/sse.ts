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

/** One dispatched SSE event block with at least one `data` line. */
export interface ProviderSseEvent {
  /** UTF-8 `data` field values joined with `\n`. */
  readonly data: string;
  /** Explicit `event` field value when the block supplied one. */
  readonly event?: string;
  /** Explicit `id` field value when the block supplied one. */
  readonly id?: string;
  /** Parsed `retry` delay in milliseconds when present and valid. */
  readonly retryMs?: number;
}

const LF = 0x0a;
const CR = 0x0d;
const BOM = "\uFEFF";

/**
 * Incrementally parses an SSE byte stream with fatal UTF-8 decoding and
 * bounded line/event framing.
 *
 * Supports LF, CRLF, and lone CR line endings (including terminators split
 * across chunks), comments, `data`/`event`/`id`/`retry` fields, and multi-line
 * data joined with `\n`. Events dispatch only on blank lines when at least one
 * `data` line was seen. `[DONE]` is passed through as ordinary event data;
 * adapters decide terminal semantics. Truncated trailing lines and pending
 * event fields at EOF fail closed as non-retryable `protocol` errors.
 */
export async function* parseProviderSseStream(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderStreamParseOptions = {},
): AsyncGenerator<ProviderSseEvent, void, unknown> {
  if (stream === null) {
    return;
  }

  const limits = resolveProviderTransportLimits(options.limits);
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    if (options.signal?.aborted === true) {
      throw abortReason(options.signal);
    }
    throw createProtocolError(
      "Provider SSE response stream is not readable.",
      options,
    );
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });

  let lineParts: Uint8Array[] = [];
  let lineBytes = 0;
  let pendingCr = false;
  let firstLine = true;
  let blockDirty = false;
  let eventBytes = 0;
  let frameCount = 0;
  let streamBytes = 0;
  let dataLines: string[] = [];
  let pendingEvent: string | undefined;
  let pendingId: string | undefined;
  let pendingRetryMs: number | undefined;
  let done = false;

  const consumeLine = (): Uint8Array => {
    const bytes = concatBytes(lineParts, lineBytes);
    lineParts = [];
    lineBytes = 0;
    return bytes;
  };

  const resetPending = (): void => {
    dataLines = [];
    pendingEvent = undefined;
    pendingId = undefined;
    pendingRetryMs = undefined;
    blockDirty = false;
    eventBytes = 0;
  };

  const countFrame = (): void => {
    frameCount += 1;
    if (frameCount > limits.maxEvents) {
      throw createProtocolError(
        `Provider SSE stream exceeded the maximum of ${limits.maxEvents} frames.`,
        options,
      );
    }
  };

  const processLine = (
    lineBytesArray: Uint8Array,
  ): ProviderSseEvent | undefined => {
    let line: string;
    try {
      line = decoder.decode(lineBytesArray);
    } catch {
      throw createProtocolError(
        "Provider SSE stream contained invalid UTF-8.",
        options,
      );
    }
    if (firstLine) {
      firstLine = false;
      if (line.startsWith(BOM)) {
        line = line.slice(1);
      }
    }
    if (line === "") {
      let event: ProviderSseEvent | undefined;
      if (dataLines.length > 0) {
        event = {
          data: dataLines.join("\n"),
          ...(pendingEvent !== undefined ? { event: pendingEvent } : {}),
          ...(pendingId !== undefined ? { id: pendingId } : {}),
          ...(pendingRetryMs !== undefined ? { retryMs: pendingRetryMs } : {}),
        };
      }
      if (blockDirty) {
        countFrame();
      }
      resetPending();
      return event;
    }
    if (line.startsWith(":")) {
      countFrame();
      return undefined;
    }

    eventBytes += lineBytesArray.byteLength;
    if (eventBytes > limits.maxEventBytes) {
      throw createProtocolError(
        `Provider SSE event exceeded the maximum size of ${limits.maxEventBytes} bytes.`,
        options,
      );
    }
    blockDirty = true;

    const colonIndex = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIndex === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        pendingEvent = value === "" ? undefined : value;
        break;
      case "id":
        if (!value.includes("\u0000")) {
          pendingId = value;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          const parsed = Number(value);
          if (Number.isSafeInteger(parsed) && parsed >= 0) {
            pendingRetryMs = parsed;
          }
        }
        break;
      default:
        break;
    }
    return undefined;
  };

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
      streamBytes += chunk.byteLength;
      if (streamBytes > limits.maxStreamBytes) {
        throw createProtocolError(
          `Provider SSE response stream exceeded the maximum of ${limits.maxStreamBytes} bytes.`,
          options,
        );
      }

      let index = 0;
      while (index < chunk.byteLength) {
        const byte = chunk[index] as number;
        if (pendingCr) {
          pendingCr = false;
          if (byte === LF) {
            index += 1;
            continue;
          }
        }
        if (byte === LF) {
          index += 1;
          const event = processLine(consumeLine());
          if (event !== undefined) {
            yield event;
          }
          continue;
        }
        if (byte === CR) {
          index += 1;
          pendingCr = true;
          const event = processLine(consumeLine());
          if (event !== undefined) {
            yield event;
          }
          continue;
        }

        let runEnd = index;
        while (
          runEnd < chunk.byteLength &&
          chunk[runEnd] !== LF &&
          chunk[runEnd] !== CR
        ) {
          runEnd += 1;
        }
        const runLength = runEnd - index;
        if (lineBytes + runLength > limits.maxLineBytes) {
          throw createProtocolError(
            `Provider SSE line exceeded the maximum size of ${limits.maxLineBytes} bytes.`,
            options,
          );
        }
        lineParts.push(chunk.subarray(index, runEnd));
        lineBytes += runLength;
        index = runEnd;
      }
    }

    throwIfAborted(options.signal);
    if (lineParts.length > 0 || lineBytes > 0) {
      throw createProtocolError(
        "Provider SSE stream ended with a truncated line.",
        options,
      );
    }
    if (
      blockDirty ||
      dataLines.length > 0 ||
      pendingEvent !== undefined ||
      pendingId !== undefined ||
      pendingRetryMs !== undefined
    ) {
      throw createProtocolError(
        "Provider SSE stream ended with an incomplete event.",
        options,
      );
    }
  } catch (error) {
    if (options.signal?.aborted === true) {
      throw abortReason(options.signal);
    }
    if (error instanceof ProviderError) {
      throw error;
    }
    throw createStreamReadError(error, options, "stream");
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
}
