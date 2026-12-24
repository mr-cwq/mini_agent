import {
  type Citation,
  MAX_CITATIONS_PER_MESSAGE,
  normalizeCitations,
} from "@mini-agent/core";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";

/**
 * Options for normalizing Responses citation annotations. `limit` bounds the
 * number of citations returned by one call (typically the remaining
 * per-response budget); `seen` carries dedupe keys across calls so the same
 * citation is never emitted twice for one assistant response.
 */
export interface OpenAIResponsesCitationNormalizeOptions {
  readonly limit?: number;
  readonly seen?: Set<string>;
}

/**
 * Maps one flat Responses `url_citation` annotation onto the supported core
 * citation subset (`url`, `title`, `startIndex`, `endIndex`). Unknown annotation
 * types and malformed entries return `undefined`. Offsets must be present as
 * non-negative safe integers and, when both are supplied, satisfy start <= end.
 * URLs are opaque untrusted data and are never fetched.
 */
export function mapOpenAIResponsesCitationAnnotation(
  entry: unknown,
): Record<string, unknown> | undefined {
  if (!isJsonRecord(entry) || entry.type !== "url_citation") {
    return undefined;
  }
  const rawUrl = entry.url;
  if (typeof rawUrl !== "string" || rawUrl === "") {
    return undefined;
  }
  const candidate: Record<string, unknown> = { url: rawUrl };
  if (entry.title !== undefined) {
    if (typeof entry.title !== "string") {
      return undefined;
    }
    if (entry.title !== "") {
      candidate.title = entry.title;
    }
  }
  let startIndex: number | undefined;
  let endIndex: number | undefined;
  if (entry.start_index !== undefined) {
    if (!isNonNegativeSafeInteger(entry.start_index)) {
      return undefined;
    }
    startIndex = entry.start_index;
    candidate.startIndex = startIndex;
  }
  if (entry.end_index !== undefined) {
    if (!isNonNegativeSafeInteger(entry.end_index)) {
      return undefined;
    }
    endIndex = entry.end_index;
    candidate.endIndex = endIndex;
  }
  if (
    startIndex !== undefined &&
    endIndex !== undefined &&
    startIndex > endIndex
  ) {
    return undefined;
  }
  return candidate;
}

/**
 * Builds the per-response dedupe key from mapped citation fields only:
 * `url`, `title`, `startIndex`, and `endIndex`.
 */
export function createOpenAIResponsesCitationKey(citation: Citation): string {
  return JSON.stringify([
    citation.url ?? null,
    citation.title ?? null,
    citation.startIndex ?? null,
    citation.endIndex ?? null,
  ]);
}

/**
 * Normalizes one Responses citation annotation into a core citation, dropping
 * unknown, malformed, invalid-offset, or overlong entries.
 */
export function normalizeOpenAIResponsesCitation(
  entry: unknown,
): Citation | undefined {
  const candidate = mapOpenAIResponsesCitationAnnotation(entry);
  if (candidate === undefined) {
    return undefined;
  }
  return normalizeCitations([candidate], { limit: 1 })[0];
}

/**
 * Normalizes Responses annotation arrays into bounded core citations. Order is
 * preserved, malformed or unknown entries are dropped, duplicates within the
 * array and against an optional shared `seen` set are removed, and at most
 * `limit` citations are returned.
 */
export function normalizeOpenAIResponsesAnnotations(
  raw: unknown,
  options: OpenAIResponsesCitationNormalizeOptions = {},
): Citation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const limit = Math.min(
    options.limit ?? MAX_CITATIONS_PER_MESSAGE,
    MAX_CITATIONS_PER_MESSAGE,
  );
  if (limit <= 0) {
    return [];
  }
  const seen = options.seen ?? new Set<string>();
  const citations: Citation[] = [];
  for (const entry of raw) {
    if (citations.length >= limit) {
      break;
    }
    const citation = normalizeOpenAIResponsesCitation(entry);
    if (citation === undefined) {
      continue;
    }
    const key = createOpenAIResponsesCitationKey(citation);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    citations.push(citation);
  }
  return citations;
}
