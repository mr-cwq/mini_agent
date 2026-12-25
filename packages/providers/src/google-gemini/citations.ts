import {
  type Citation,
  MAX_CITATIONS_PER_MESSAGE,
  normalizeCitations,
} from "@mini-agent/core";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
} from "./json.js";

export type GoogleGeminiCitationResponsePart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "thought" }
  | { readonly kind: "functionCall" };

export type GoogleGeminiCitationResponsePartKind =
  GoogleGeminiCitationResponsePart["kind"];

interface GoogleGeminiGroundingChunk {
  readonly url: string;
  readonly title?: string;
}

interface GoogleGeminiGroundingSupport {
  readonly chunkIndices: readonly unknown[];
  readonly segment: unknown;
}

interface GoogleGeminiLegacyCitationSource {
  readonly url: string;
  readonly title?: string;
  readonly startIndex: unknown;
  readonly endIndex: unknown;
}

/**
 * Accumulated citation evidence for one Gemini response. Grounding chunks keep
 * their original slots (malformed/unknown entries are represented by undefined
 * placeholders) so accumulated groundingChunkIndices continue to address the
 * same positions as the wire payload.
 */
export interface GoogleGeminiCitationState {
  readonly responseParts: GoogleGeminiCitationResponsePart[];
  readonly groundingChunks: Array<GoogleGeminiGroundingChunk | undefined>;
  readonly groundingSupports: GoogleGeminiGroundingSupport[];
  readonly legacySources: GoogleGeminiLegacyCitationSource[];
}

export function createGoogleGeminiCitationState(): GoogleGeminiCitationState {
  return {
    responseParts: [],
    groundingChunks: [],
    groundingSupports: [],
    legacySources: [],
  };
}

export function recordGoogleGeminiCitationResponsePart(
  state: GoogleGeminiCitationState,
  part: GoogleGeminiCitationResponsePart,
): void {
  state.responseParts.push(part);
}

export function appendGoogleGeminiCitationTextPart(
  state: GoogleGeminiCitationState,
  partIndex: number,
  text: string,
): void {
  const part = state.responseParts[partIndex];
  if (part?.kind !== "text") {
    throw new Error(
      "Google Gemini citation text cannot append to a non-text response part.",
    );
  }
  state.responseParts[partIndex] = { kind: "text", text: part.text + text };
}

function groundingChunksEqual(
  left: GoogleGeminiGroundingChunk | undefined,
  right: GoogleGeminiGroundingChunk | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return left.url === right.url && left.title === right.title;
}

function parseGroundingChunk(
  raw: unknown,
): GoogleGeminiGroundingChunk | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  const web = raw.web;
  if (!isJsonRecord(web)) {
    return undefined;
  }
  if (typeof web.uri !== "string" || web.uri === "") {
    return undefined;
  }
  let title: string | undefined;
  if (web.title !== undefined && web.title !== null) {
    if (typeof web.title !== "string") {
      return undefined;
    }
    if (web.title !== "") {
      title = web.title;
    }
  }
  return {
    url: web.uri,
    ...(title !== undefined ? { title } : {}),
  };
}

function parseGroundingSupport(
  raw: unknown,
): GoogleGeminiGroundingSupport | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  const chunkIndices = raw.groundingChunkIndices;
  if (!Array.isArray(chunkIndices) || chunkIndices.length === 0) {
    return undefined;
  }
  return {
    chunkIndices,
    segment: raw.segment,
  };
}

function parseLegacyCitationSource(
  raw: unknown,
): GoogleGeminiLegacyCitationSource | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  let url: string | undefined;
  for (const key of ["uri", "url"] as const) {
    const value = raw[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== "string" || value === "") {
      return undefined;
    }
    url = value;
    break;
  }
  if (url === undefined) {
    return undefined;
  }
  let title: string | undefined;
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== "string") {
      return undefined;
    }
    if (raw.title !== "") {
      title = raw.title;
    }
  }
  return {
    url,
    ...(title !== undefined ? { title } : {}),
    startIndex: raw.startIndex,
    endIndex: raw.endIndex,
  };
}

function accumulateGroundingMetadata(
  state: GoogleGeminiCitationState,
  metadata: unknown,
): void {
  if (!isJsonRecord(metadata)) {
    return;
  }
  if (Array.isArray(metadata.groundingChunks)) {
    const incoming = metadata.groundingChunks.map(parseGroundingChunk);
    const current = state.groundingChunks;
    if (current.length === 0) {
      current.push(...incoming);
    } else if (
      incoming.length >= current.length &&
      current.every((chunk, index) =>
        groundingChunksEqual(chunk, incoming[index]),
      )
    ) {
      current.push(...incoming.slice(current.length));
    } else if (
      incoming.length < current.length &&
      incoming.every((chunk, index) =>
        groundingChunksEqual(chunk, current[index]),
      )
    ) {
      // A provider repeated an already accumulated groundingChunks prefix.
    } else {
      current.push(...incoming);
    }
  }
  if (Array.isArray(metadata.groundingSupports)) {
    for (const rawSupport of metadata.groundingSupports) {
      const support = parseGroundingSupport(rawSupport);
      if (support !== undefined) {
        state.groundingSupports.push(support);
      }
    }
  }
}

function accumulateLegacyCitationMetadata(
  state: GoogleGeminiCitationState,
  metadata: unknown,
): void {
  if (!isJsonRecord(metadata)) {
    return;
  }
  if (!Array.isArray(metadata.citationSources)) {
    return;
  }
  for (const rawSource of metadata.citationSources) {
    const source = parseLegacyCitationSource(rawSource);
    if (source !== undefined) {
      state.legacySources.push(source);
    }
  }
}

/**
 * Accumulates grounding and legacy citation metadata from one candidate (or
 * top-level response object). Unknown and malformed entries are dropped
 * without failing the response.
 */
export function accumulateGoogleGeminiCitationMetadata(
  state: GoogleGeminiCitationState,
  record: JsonRecord,
): void {
  accumulateGroundingMetadata(state, record.groundingMetadata);
  accumulateLegacyCitationMetadata(state, record.citationMetadata);
}

function codePointLength(value: string): number {
  let add = 0;
  for (const _character of value) {
    add += 1;
  }
  return add;
}

/**
 * Converts a UTF-8 byte offset in `text` strictly to a Unicode code-point
 * offset. Offsets outside the text or splitting a multibyte sequence return
 * undefined instead of a fabricated position.
 */
export function convertGoogleGeminiByteOffsetToCodePointIndex(
  text: string,
  byteOffset: number,
): number | undefined {
  if (!isNonNegativeSafeInteger(byteOffset)) {
    return undefined;
  }
  if (byteOffset === 0) {
    return 0;
  }
  let bytes = 0;
  let codePoints = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character, "utf8");
    codePoints += 1;
    if (bytes === byteOffset) {
      return codePoints;
    }
    if (bytes > byteOffset) {
      return undefined;
    }
  }
  return undefined;
}

function precedingTextCodePoints(
  parts: readonly GoogleGeminiCitationResponsePart[],
  partIndex: number,
): number {
  let total = 0;
  for (let index = 0; index < partIndex; index += 1) {
    const part = parts[index];
    if (part?.kind === "text" && typeof part.text === "string") {
      total += codePointLength(part.text);
    }
  }
  return total;
}

interface CitationOffsets {
  readonly startIndex: number;
  readonly endIndex: number;
}

function parseSegmentIndex(
  value: unknown,
  fallback: number,
): number | undefined {
  if (value === undefined || value === null) {
    return fallback;
  }
  return isNonNegativeSafeInteger(value) ? value : undefined;
}

function resolveGroundingSegmentOffsets(
  state: GoogleGeminiCitationState,
  segment: unknown,
): CitationOffsets | undefined {
  if (!isJsonRecord(segment)) {
    return undefined;
  }
  const partIndex =
    segment.partIndex === undefined || segment.partIndex === null
      ? 0
      : isNonNegativeSafeInteger(segment.partIndex)
        ? segment.partIndex
        : undefined;
  if (partIndex === undefined) {
    return undefined;
  }
  const startIndex = parseSegmentIndex(segment.startIndex, Number.NaN);
  const endIndex = parseSegmentIndex(segment.endIndex, Number.NaN);
  if (
    !isNonNegativeSafeInteger(startIndex) ||
    !isNonNegativeSafeInteger(endIndex) ||
    endIndex < startIndex
  ) {
    return undefined;
  }
  const part = state.responseParts[partIndex];
  if (part?.kind !== "text" || typeof part.text !== "string") {
    return undefined;
  }
  const relativeStart = convertGoogleGeminiByteOffsetToCodePointIndex(
    part.text,
    startIndex,
  );
  const relativeEnd = convertGoogleGeminiByteOffsetToCodePointIndex(
    part.text,
    endIndex,
  );
  if (relativeStart === undefined || relativeEnd === undefined) {
    return undefined;
  }
  const base = precedingTextCodePoints(state.responseParts, partIndex);
  return {
    startIndex: base + relativeStart,
    endIndex: base + relativeEnd,
  };
}

function resolveLegacyOffsets(
  source: GoogleGeminiLegacyCitationSource,
  singleTextPart: string | undefined,
): CitationOffsets | undefined {
  if (singleTextPart === undefined) {
    return undefined;
  }
  if (
    !isNonNegativeSafeInteger(source.startIndex) ||
    !isNonNegativeSafeInteger(source.endIndex) ||
    source.endIndex < source.startIndex
  ) {
    return undefined;
  }
  const startIndex = convertGoogleGeminiByteOffsetToCodePointIndex(
    singleTextPart,
    source.startIndex,
  );
  const endIndex = convertGoogleGeminiByteOffsetToCodePointIndex(
    singleTextPart,
    source.endIndex,
  );
  if (startIndex === undefined || endIndex === undefined) {
    return undefined;
  }
  return { startIndex, endIndex };
}

function appendMappedCitation(
  citations: Citation[],
  seen: Set<string>,
  candidate: Record<string, unknown>,
): void {
  if (citations.length >= MAX_CITATIONS_PER_MESSAGE) {
    return;
  }
  const citation = normalizeCitations([candidate], { limit: 1 })[0];
  if (citation === undefined) {
    return;
  }
  const key = JSON.stringify([
    citation.url ?? null,
    citation.title ?? null,
    citation.quote ?? null,
    citation.startIndex ?? null,
    citation.endIndex ?? null,
  ]);
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  citations.push(citation);
}

/**
 * Finalizes accumulated Gemini citation evidence. Grounding web citations are
 * the primary source (with strict UTF-8 byte-to-code-point offsets); legacy
 * citationSources are used only when grounding yields no valid citations and
 * only carry offsets when the response has exactly one text part. Order is
 * preserved, mapped-field duplicates are removed, and the result is capped at
 * 256 citations.
 */
export function finalizeGoogleGeminiCitations(
  state: GoogleGeminiCitationState,
): Citation[] {
  const citations: Citation[] = [];
  const seen = new Set<string>();

  for (const support of state.groundingSupports) {
    if (citations.length >= MAX_CITATIONS_PER_MESSAGE) {
      break;
    }
    const offsets = resolveGroundingSegmentOffsets(state, support.segment);
    for (const rawIndex of support.chunkIndices) {
      if (citations.length >= MAX_CITATIONS_PER_MESSAGE) {
        break;
      }
      if (!isNonNegativeSafeInteger(rawIndex)) {
        continue;
      }
      const chunk = state.groundingChunks[rawIndex];
      if (chunk === undefined) {
        continue;
      }
      appendMappedCitation(citations, seen, {
        url: chunk.url,
        ...(chunk.title !== undefined ? { title: chunk.title } : {}),
        ...(offsets ?? {}),
      });
    }
  }

  if (citations.length === 0) {
    const textParts = state.responseParts.filter(
      (part): part is { readonly kind: "text"; readonly text: string } =>
        part.kind === "text",
    );
    const singleTextPart =
      textParts.length === 1 ? textParts[0]?.text : undefined;
    for (const source of state.legacySources) {
      if (citations.length >= MAX_CITATIONS_PER_MESSAGE) {
        break;
      }
      const offsets = resolveLegacyOffsets(source, singleTextPart);
      appendMappedCitation(citations, seen, {
        url: source.url,
        ...(source.title !== undefined ? { title: source.title } : {}),
        ...(offsets ?? {}),
      });
    }
  }

  return citations;
}
