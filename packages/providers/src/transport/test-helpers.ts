import type { ProviderAttemptContext } from "../attempt.js";

export interface TestAttemptContext {
  readonly context: ProviderAttemptContext;
  readonly controller: AbortController;
  readonly counts: {
    responseStarts: number;
    activity: number;
    requestIds: string[];
  };
}

export interface CreateTestContextOptions {
  attempt?: number;
  signal?: AbortSignal;
  onResponseStart?: () => void;
  onActivity?: () => void;
  onRequestId?: (value: string) => void;
}

/** Minimal attempt context that counts reporting callbacks. */
export function createTestContext(
  options: CreateTestContextOptions = {},
): TestAttemptContext {
  const controller = new AbortController();
  const counts = { responseStarts: 0, activity: 0, requestIds: [] as string[] };
  const context: ProviderAttemptContext = {
    attempt: options.attempt ?? 1,
    signal: options.signal ?? controller.signal,
    reportResponseStart: () => {
      counts.responseStarts += 1;
      options.onResponseStart?.();
    },
    reportActivity: () => {
      counts.activity += 1;
      options.onActivity?.();
    },
    reportRequestId: (value) => {
      counts.requestIds.push(value);
      options.onRequestId?.(value);
    },
  };
  return { context, controller, counts };
}

export interface BytesStreamOptions {
  /** Fail the stream after delivering every chunk. */
  error?: unknown;
  /** Keep the stream open after delivering every chunk (next pull never settles). */
  holdOpen?: boolean;
  onCancel?: (reason: unknown) => void;
}

export interface FixtureStream {
  readonly stream: ReadableStream<Uint8Array>;
  readonly state: {
    pulls: number;
    cancelCalls: number;
    cancelReasons: unknown[];
    readChunks: number;
  };
}

export function encodeText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Pull-driven byte stream so tests observe exact chunk boundaries, pending
 * reads, cancellation, and failure timing without pre-buffering chunks.
 */
export function bytesStream(
  chunks: readonly (string | Uint8Array)[],
  options: BytesStreamOptions = {},
): FixtureStream {
  const encoded = chunks.map((chunk) =>
    typeof chunk === "string" ? encodeText(chunk) : chunk,
  );
  const state = {
    pulls: 0,
    cancelCalls: 0,
    cancelReasons: [] as unknown[],
    readChunks: 0,
  };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls += 1;
        if (index < encoded.length) {
          const chunk = encoded[index];
          index += 1;
          if (chunk !== undefined) {
            state.readChunks += 1;
            controller.enqueue(chunk);
          }
          return;
        }
        if (options.error !== undefined) {
          controller.error(options.error);
          return;
        }
        if (options.holdOpen === true) {
          return new Promise<void>(() => {
            // Intentionally pending until the reader cancels.
          });
        }
        controller.close();
      },
      cancel(reason) {
        state.cancelCalls += 1;
        state.cancelReasons.push(reason);
        options.onCancel?.(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

/** Splits raw UTF-8 bytes at the exact given byte offsets. */
export function splitBytesAt(
  bytes: Uint8Array,
  offsets: readonly number[],
): Uint8Array[] {
  const pieces: Uint8Array[] = [];
  let start = 0;
  for (const offset of offsets) {
    pieces.push(bytes.subarray(start, offset));
    start = offset;
  }
  pieces.push(bytes.subarray(start));
  return pieces.filter((piece) => piece.byteLength > 0);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
