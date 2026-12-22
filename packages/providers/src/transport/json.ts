import { createProtocolError } from "./errors.js";
import { resolveProviderTransportLimits } from "./limits.js";
import {
  type ProviderStreamParseOptions,
  readProviderBoundedBodyBytes,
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
  const bytes = await readProviderBoundedBodyBytes(stream, {
    ...options,
    maxBytes: limits.maxJsonBodyBytes,
  });

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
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
