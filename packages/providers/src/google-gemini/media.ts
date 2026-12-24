import {
  fileIdMediaSourceSchema,
  inlineMediaSourceSchema,
  type MediaContentPart,
  type ProviderValidationIssue,
} from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import {
  GOOGLE_GEMINI_DEFAULT_API_VERSION,
  GOOGLE_GEMINI_DEFAULT_BASE_URL,
} from "./constants.js";
import { isJsonRecord, type JsonRecord } from "./json.js";

export const GOOGLE_GEMINI_IMAGE_MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;
export const GOOGLE_GEMINI_DOCUMENT_MEDIA_TYPES = ["application/pdf"] as const;
export const GOOGLE_GEMINI_AUDIO_MEDIA_TYPES = [
  "audio/wav",
  "audio/mp3",
  "audio/aiff",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
] as const;

export type GoogleGeminiMediaPartType = "image" | "document" | "audio";

export interface GoogleGeminiInlineData {
  readonly mimeType: string;
  readonly data: string;
}

export interface GoogleGeminiFileData {
  readonly mimeType: string;
  readonly fileUri: string;
}

export interface GoogleGeminiInlineDataPart {
  readonly inlineData: GoogleGeminiInlineData;
}

export interface GoogleGeminiFileDataPart {
  readonly fileData: GoogleGeminiFileData;
}

export type GoogleGeminiMediaPart =
  GoogleGeminiInlineDataPart | GoogleGeminiFileDataPart;

export interface GoogleGeminiMediaMappingContext {
  readonly baseURL?: string;
  readonly apiVersion?: string;
}

const IMAGE_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(
  GOOGLE_GEMINI_IMAGE_MEDIA_TYPES,
);
const DOCUMENT_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(
  GOOGLE_GEMINI_DOCUMENT_MEDIA_TYPES,
);

/**
 * Documented Gemini audio MIME types plus safe common aliases mapped to the
 * canonical wire MIME type.
 */
const AUDIO_MEDIA_TYPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["audio/wav", "audio/wav"],
  ["audio/x-wav", "audio/wav"],
  ["audio/wave", "audio/wav"],
  ["audio/vnd.wave", "audio/wav"],
  ["audio/mp3", "audio/mp3"],
  ["audio/mpeg", "audio/mp3"],
  ["audio/mpg", "audio/mp3"],
  ["audio/x-mp3", "audio/mp3"],
  ["audio/aiff", "audio/aiff"],
  ["audio/x-aiff", "audio/aiff"],
  ["audio/aac", "audio/aac"],
  ["audio/x-aac", "audio/aac"],
  ["audio/ogg", "audio/ogg"],
  ["audio/x-ogg", "audio/ogg"],
  ["audio/flac", "audio/flac"],
  ["audio/x-flac", "audio/flac"],
]);

const FILE_RESOURCE_PATTERN = /^files\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GCS_URI_PATTERN =
  /^gs:\/\/[A-Za-z0-9][A-Za-z0-9._-]{1,62}\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/;
const MAX_GOOGLE_GEMINI_FILE_RESOURCE_LENGTH = 512;

/**
 * Normalizes a MIME type for allow-list matching and Gemini wire data:
 * parameters are stripped, surrounding whitespace trimmed, and case folded.
 */
export function normalizeGoogleGeminiMediaType(mediaType: string): string {
  return (mediaType.split(";")[0] ?? mediaType).trim().toLowerCase();
}

/**
 * Returns the canonical Gemini wire MIME type for a part type, or undefined
 * when the MIME type is outside the documented allow-list.
 */
export function canonicalGoogleGeminiMediaType(
  partType: GoogleGeminiMediaPartType,
  mediaType: string,
): string | undefined {
  const normalized = normalizeGoogleGeminiMediaType(mediaType);
  if (partType === "image") {
    return IMAGE_MEDIA_TYPE_SET.has(normalized) ? normalized : undefined;
  }
  if (partType === "document") {
    return DOCUMENT_MEDIA_TYPE_SET.has(normalized) ? normalized : undefined;
  }
  return AUDIO_MEDIA_TYPE_ALIASES.get(normalized);
}

function hasUnsafeGcsPath(uri: string): boolean {
  const path = uri.slice("gs://".length);
  const segments = path.split("/");
  if (segments.length < 2) {
    return true;
  }
  for (const [index, segment] of segments.entries()) {
    if (segment === "" && index < segments.length - 1) {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.trim() !== decoded ||
      hasControlCharacters(decoded)
    ) {
      return true;
    }
  }
  return false;
}

export function isSafeGoogleGeminiFileId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_GOOGLE_GEMINI_FILE_RESOURCE_LENGTH &&
    value.trim() === value &&
    !hasControlCharacters(value) &&
    (FILE_RESOURCE_PATTERN.test(value) ||
      (GCS_URI_PATTERN.test(value) && !hasUnsafeGcsPath(value)))
  );
}

function supportedMediaTypeMessage(
  partType: GoogleGeminiMediaPartType,
  sourceKind: "inline" | "file",
): string {
  if (partType === "image") {
    return `Google Gemini supports only image/jpeg, image/png, image/webp, image/heic, and image/heif ${sourceKind} images.`;
  }
  if (partType === "document") {
    return `Google Gemini supports only application/pdf ${sourceKind} documents.`;
  }
  return `Google Gemini supports only audio/wav, audio/mp3, audio/aiff, audio/aac, audio/ogg, and audio/flac ${sourceKind} audio.`;
}

function normalizeRawMediaSource(rawSource: JsonRecord): JsonRecord {
  if (typeof rawSource.mediaType !== "string") {
    return rawSource;
  }
  return {
    ...rawSource,
    mediaType: normalizeGoogleGeminiMediaType(rawSource.mediaType),
  };
}

function pushSchemaIssues(
  schemaIssues: readonly {
    readonly path: readonly PropertyKey[];
    readonly message: string;
  }[],
  basePath: string,
  issues: ProviderValidationIssue[],
): void {
  for (const issue of schemaIssues) {
    const suffix = issue.path.map((segment) => String(segment)).join(".");
    issues.push({
      path: suffix === "" ? basePath : `${basePath}.${suffix}`,
      message: issue.message,
      code: "invalid_request",
    });
  }
}

function validateMediaSource(
  rawSource: unknown,
  partType: GoogleGeminiMediaPartType,
  sourcePath: string,
  issues: ProviderValidationIssue[],
): void {
  if (!isJsonRecord(rawSource)) {
    issues.push({
      path: sourcePath,
      message: "Media content parts require a source object.",
      code: "invalid_request",
    });
    return;
  }
  const sourceType = rawSource.type;
  if (sourceType === "artifact") {
    issues.push({
      path: sourcePath,
      message:
        "Artifact media sources must be hydrated to inline or fileId sources before provider requests.",
      code: "unsupported_capability",
    });
    return;
  }
  if (sourceType === "url") {
    issues.push({
      path: sourcePath,
      message:
        "Google Gemini does not accept URL media sources; use inline data, a files/{id} resource, or a gs:// URI.",
      code: "unsupported_capability",
    });
    return;
  }
  if (sourceType === "inline") {
    const parsed = inlineMediaSourceSchema.safeParse(
      normalizeRawMediaSource(rawSource),
    );
    if (!parsed.success) {
      pushSchemaIssues(parsed.error.issues, sourcePath, issues);
      return;
    }
    if (
      canonicalGoogleGeminiMediaType(partType, parsed.data.mediaType) ===
      undefined
    ) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message: supportedMediaTypeMessage(partType, "inline"),
        code: "unsupported_capability",
      });
    }
    return;
  }
  if (sourceType === "fileId") {
    const parsed = fileIdMediaSourceSchema.safeParse(
      normalizeRawMediaSource(rawSource),
    );
    if (!parsed.success) {
      pushSchemaIssues(parsed.error.issues, sourcePath, issues);
      return;
    }
    if (parsed.data.mediaType === undefined) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message: "File media sources require a mediaType.",
        code: "invalid_request",
      });
    } else if (
      canonicalGoogleGeminiMediaType(partType, parsed.data.mediaType) ===
      undefined
    ) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message: supportedMediaTypeMessage(partType, "file"),
        code: "unsupported_capability",
      });
    }
    if (!isSafeGoogleGeminiFileId(parsed.data.fileId)) {
      issues.push({
        path: `${sourcePath}.fileId`,
        message:
          "fileId must be a bounded safe files/{id} resource name or gs:// URI.",
        code: "invalid_request",
      });
    }
    return;
  }
  issues.push({
    path: `${sourcePath}.type`,
    message: "Media source type must be inline, fileId, url, or artifact.",
    code: "invalid_request",
  });
}

function isMediaPartType(value: unknown): value is GoogleGeminiMediaPartType {
  return value === "image" || value === "document" || value === "audio";
}

/**
 * Validates one normalized image/document/audio content part for Gemini
 * preflight. Only structure, allow-listed MIME types, and safe file resource
 * references are checked: local files are never read and URLs are never
 * fetched.
 */
export function validateGoogleGeminiMediaPart(
  rawPart: unknown,
  path: string,
  issues: ProviderValidationIssue[],
): void {
  if (!isJsonRecord(rawPart)) {
    issues.push({
      path,
      message: "Media content part must be an object.",
      code: "invalid_request",
    });
    return;
  }
  const partType = rawPart.type;
  if (!isMediaPartType(partType)) {
    issues.push({
      path,
      message:
        "Google Gemini supports only image, document, and audio media content parts.",
      code: "unsupported_capability",
    });
    return;
  }
  validateMediaSource(rawPart.source, partType, `${path}.source`, issues);
}

/** Validates raw tool-result media attachments before I/O. */
export function validateGoogleGeminiToolResultAttachments(
  rawAttachments: unknown,
  path: string,
  issues: ProviderValidationIssue[],
): void {
  if (!Array.isArray(rawAttachments)) {
    issues.push({
      path,
      message: "Tool result attachments must be an array.",
      code: "invalid_request",
    });
    return;
  }
  for (const [attachmentIndex, rawAttachment] of rawAttachments.entries()) {
    const attachmentPath = `${path}.${attachmentIndex}`;
    if (!isJsonRecord(rawAttachment)) {
      issues.push({
        path: attachmentPath,
        message: "Tool result attachments must be objects.",
        code: "invalid_request",
      });
      continue;
    }
    if (!isMediaPartType(rawAttachment.type)) {
      issues.push({
        path: `${attachmentPath}.type`,
        message:
          "Google Gemini tool result attachments support only image, document, and audio parts.",
        code: "unsupported_capability",
      });
      continue;
    }
    validateMediaSource(
      rawAttachment.source,
      rawAttachment.type,
      `${attachmentPath}.source`,
      issues,
    );
  }
}

function inlineMediaPayload(source: {
  readonly base64?: unknown;
  readonly data?: unknown;
}): string {
  const payload =
    typeof source.base64 === "string" ? source.base64 : source.data;
  if (typeof payload !== "string") {
    throw new Error("Inline media requires a base64 payload passed preflight.");
  }
  return payload;
}

/**
 * Expands a safe Gemini file resource or GCS URI into the wire fileUri.
 * `files/{id}` resources expand against the configured service root and API
 * version; `gs://` URIs pass through unchanged.
 */
export function resolveGoogleGeminiFileUri(
  fileId: string,
  context: GoogleGeminiMediaMappingContext = {},
): string {
  if (!isSafeGoogleGeminiFileId(fileId)) {
    throw new Error("Unsupported Google Gemini fileId passed preflight.");
  }
  if (fileId.startsWith("gs://")) {
    return fileId;
  }
  const baseURL = context.baseURL ?? GOOGLE_GEMINI_DEFAULT_BASE_URL;
  const root = baseURL.replace(/\/+$/, "");
  const apiVersion = context.apiVersion ?? GOOGLE_GEMINI_DEFAULT_API_VERSION;
  return `${root}/${apiVersion}/${fileId}`;
}

/**
 * Maps one preflight-validated media part to a Gemini `inlineData` or
 * `fileData` content part. No local file is read and no URL is fetched.
 */
export function mapGoogleGeminiMediaPart(
  part: MediaContentPart,
  context: GoogleGeminiMediaMappingContext = {},
): GoogleGeminiMediaPart {
  const { source } = part;
  if (source.type === "artifact") {
    throw new Error(
      "Artifact media sources must be hydrated before Google Gemini mapping.",
    );
  }
  if (source.type === "url") {
    throw new Error("Google Gemini does not support URL media sources.");
  }
  if (source.type === "inline") {
    const mimeType = canonicalGoogleGeminiMediaType(
      part.type,
      source.mediaType,
    );
    if (mimeType === undefined) {
      throw new Error("Unsupported Google Gemini media type passed preflight.");
    }
    return {
      inlineData: {
        mimeType,
        data: inlineMediaPayload(source),
      },
    };
  }
  if (source.type === "fileId") {
    if (source.mediaType === undefined) {
      throw new Error(
        "Google Gemini file media requires mediaType passed preflight.",
      );
    }
    const mimeType = canonicalGoogleGeminiMediaType(
      part.type,
      source.mediaType,
    );
    if (mimeType === undefined) {
      throw new Error("Unsupported Google Gemini media type passed preflight.");
    }
    return {
      fileData: {
        mimeType,
        fileUri: resolveGoogleGeminiFileUri(source.fileId, context),
      },
    };
  }
  throw new Error("Unsupported Google Gemini media source passed preflight.");
}
