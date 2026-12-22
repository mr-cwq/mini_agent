import { createProtocolError } from "./errors.js";
import { resolveProviderTransportLimits } from "./limits.js";
import {
  type ProviderStreamParseOptions,
  readProviderBoundedBodyBytes,
} from "./streams.js";

export interface ProviderTextParseOptions extends ProviderStreamParseOptions {
  /** Explicit byte bound; defaults to the resolved transport JSON body limit. */
  readonly maxBytes?: number;
}

/**
 * Reads a provider text response (for example a batch JSONL file) with a
 * strict byte bound, fatal UTF-8 decoding, abort handling, and no body echo in
 * errors. Empty bodies decode to an empty string.
 */
export async function readProviderTextStream(
  stream: ReadableStream<Uint8Array> | null,
  options: ProviderTextParseOptions = {},
): Promise<string> {
  const limits = resolveProviderTransportLimits(options.limits);
  const maxBytes = options.maxBytes ?? limits.maxJsonBodyBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw createProtocolError(
      "Provider text response byte limit must be a positive safe integer.",
      options,
    );
  }
  const bytes = await readProviderBoundedBodyBytes(stream, {
    ...options,
    maxBytes,
  });
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw createProtocolError(
      "Provider response body was not valid UTF-8.",
      options,
    );
  }
}
