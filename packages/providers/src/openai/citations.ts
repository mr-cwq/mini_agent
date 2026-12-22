import {
  type Citation,
  MAX_CITATIONS_PER_MESSAGE,
  normalizeCitations,
} from "@mini-agent/core";
import { isJsonRecord, isNonNegativeSafeInteger } from "./usage.js";

/**
 * Maps OpenAI Chat Completions `annotations` arrays (`url_citation` entries)
 * to bounded normalized citations. Unknown or malformed annotations are
 * dropped; URLs are treated as opaque data and never fetched.
 */
export function normalizeOpenAIAnnotations(
  raw: unknown,
  options: { readonly limit?: number } = {},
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

  const citations: Citation[] = [];
  for (const entry of raw) {
    if (citations.length >= limit) {
      break;
    }
    const candidate = mapUrlCitationAnnotation(entry);
    if (candidate === undefined) {
      continue;
    }
    const normalized = normalizeCitations([candidate], { limit: 1 });
    if (normalized[0] !== undefined) {
      citations.push(normalized[0]);
    }
  }
  return citations;
}

function mapUrlCitationAnnotation(
  entry: unknown,
): Record<string, unknown> | undefined {
  if (!isJsonRecord(entry) || entry.type !== "url_citation") {
    return undefined;
  }
  const annotation = entry.url_citation;
  if (!isJsonRecord(annotation)) {
    return undefined;
  }
  if (typeof annotation.url !== "string" || annotation.url === "") {
    return undefined;
  }
  const candidate: Record<string, unknown> = { url: annotation.url };
  if (annotation.title !== undefined) {
    if (typeof annotation.title !== "string") {
      return undefined;
    }
    if (annotation.title !== "") {
      candidate.title = annotation.title;
    }
  }
  if (annotation.start_index !== undefined) {
    if (!isNonNegativeSafeInteger(annotation.start_index)) {
      return undefined;
    }
    candidate.startIndex = annotation.start_index;
  }
  if (annotation.end_index !== undefined) {
    if (!isNonNegativeSafeInteger(annotation.end_index)) {
      return undefined;
    }
    candidate.endIndex = annotation.end_index;
  }
  return candidate;
}
