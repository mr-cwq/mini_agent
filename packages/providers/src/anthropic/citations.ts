import {
  type Citation,
  MAX_CITATIONS_PER_MESSAGE,
  normalizeCitations,
} from "@mini-agent/core";
import { isJsonRecord, type JsonRecord } from "./usage.js";

/**
 * Options for normalizing Anthropic citation payloads. `limit` bounds the
 * number of citations returned by one call (typically the remaining
 * per-message budget); `seen` carries dedupe keys across calls so the same
 * citation is never emitted twice for one assistant message.
 */
export interface AnthropicCitationNormalizeOptions {
  readonly limit?: number;
  readonly seen?: Set<string>;
}

function readCitationText(
  entry: JsonRecord,
  keys: readonly string[],
): { readonly ok: boolean; readonly value?: string } {
  for (const key of keys) {
    const raw = entry[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    if (typeof raw !== "string") {
      return { ok: false };
    }
    if (raw !== "") {
      return { ok: true, value: raw };
    }
  }
  return { ok: true };
}

/**
 * Maps one Anthropic citation payload onto the supported core citation subset
 * (`url`, `title`, `quote`). Source-document offsets (`start_char_index`,
 * page numbers, block indices, etc.) are intentionally omitted because core
 * offsets refer to assembled assistant text. Unknown additive fields are
 * ignored; malformed or empty entries return `undefined`. URLs are opaque
 * untrusted data and are never fetched.
 */
export function mapAnthropicCitation(
  entry: unknown,
): Record<string, unknown> | undefined {
  if (!isJsonRecord(entry)) {
    return undefined;
  }
  const candidate: Record<string, unknown> = {};
  const rawUrl = entry.url;
  if (rawUrl !== undefined && rawUrl !== null) {
    if (typeof rawUrl !== "string" || rawUrl === "") {
      return undefined;
    }
    candidate.url = rawUrl;
  }
  const title = readCitationText(entry, ["title", "document_title"]);
  if (!title.ok) {
    return undefined;
  }
  if (title.value !== undefined) {
    candidate.title = title.value;
  }
  const quote = readCitationText(entry, ["cited_text", "quote"]);
  if (!quote.ok) {
    return undefined;
  }
  if (quote.value !== undefined) {
    candidate.quote = quote.value;
  }
  return Object.keys(candidate).length > 0 ? candidate : undefined;
}

/**
 * Builds the per-message dedupe key from the mapped citation fields only.
 * Provider offsets are never part of the key because they are never mapped.
 */
export function createAnthropicCitationKey(citation: Citation): string {
  return JSON.stringify([
    citation.url ?? null,
    citation.title ?? null,
    citation.quote ?? null,
  ]);
}

/** Normalizes one Anthropic citation payload, dropping malformed entries. */
export function normalizeAnthropicCitation(
  entry: unknown,
): Citation | undefined {
  const candidate = mapAnthropicCitation(entry);
  if (candidate === undefined) {
    return undefined;
  }
  return normalizeCitations([candidate], { limit: 1 })[0];
}

/**
 * Normalizes an Anthropic citation array into bounded core citations. Order is
 * preserved, malformed or oversized entries are dropped, duplicates within the
 * array and against an optional shared `seen` set are removed, and at most
 * `limit` citations are returned.
 */
export function normalizeAnthropicCitations(
  raw: unknown,
  options: AnthropicCitationNormalizeOptions = {},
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
    const citation = normalizeAnthropicCitation(entry);
    if (citation === undefined) {
      continue;
    }
    const key = createAnthropicCitationKey(citation);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    citations.push(citation);
  }
  return citations;
}

/**
 * Returns true when normalized history contains a document content part,
 * including document attachments inside tool results. Used to detect the
 * Anthropic structured-output/document-citations incompatibility.
 */
export function messagesContainDocumentParts(messages: unknown): boolean {
  if (!Array.isArray(messages)) {
    return false;
  }
  for (const message of messages) {
    if (!isJsonRecord(message) || !Array.isArray(message.parts)) {
      continue;
    }
    for (const part of message.parts) {
      if (!isJsonRecord(part)) {
        continue;
      }
      if (part.type === "document") {
        return true;
      }
      if (part.type === "tool_result" && Array.isArray(part.attachments)) {
        for (const attachment of part.attachments) {
          if (isJsonRecord(attachment) && attachment.type === "document") {
            return true;
          }
        }
      }
    }
  }
  return false;
}
