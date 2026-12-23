import {
  decodeBase64Strict,
  fileIdMediaSourceSchema,
  inlineMediaSourceSchema,
  type MediaContentPart,
  type ProviderValidationIssue,
  urlMediaSourceSchema,
} from "@mini-agent/core";
import type { AnthropicCacheControl } from "./caching.js";
import { isJsonRecord } from "./usage.js";

const SUPPORTED_IMAGE_MEDIA_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];

const SUPPORTED_DOCUMENT_MEDIA_TYPES: readonly string[] = [
  "application/pdf",
  "text/plain",
];

export interface AnthropicBase64MediaSource {
  readonly type: "base64";
  readonly media_type: string;
  readonly data: string;
}

export interface AnthropicTextMediaSource {
  readonly type: "text";
  readonly media_type: string;
  readonly data: string;
}

export interface AnthropicUrlMediaSource {
  readonly type: "url";
  readonly url: string;
}

export interface AnthropicFileMediaSource {
  readonly type: "file";
  readonly file_id: string;
}

export type AnthropicMediaSource =
  | AnthropicBase64MediaSource
  | AnthropicTextMediaSource
  | AnthropicUrlMediaSource
  | AnthropicFileMediaSource;

export interface AnthropicImageBlock {
  readonly type: "image";
  readonly source: AnthropicMediaSource;
  readonly cache_control?: AnthropicCacheControl;
}

export interface AnthropicDocumentCitationConfig {
  readonly enabled: boolean;
}

export interface AnthropicDocumentBlock {
  readonly type: "document";
  readonly source: AnthropicMediaSource;
  readonly cache_control?: AnthropicCacheControl;
  /** Anthropic citations are enabled for document blocks unless narrowed off. */
  readonly citations?: AnthropicDocumentCitationConfig;
}

export type AnthropicMediaBlock = AnthropicImageBlock | AnthropicDocumentBlock;

/**
 * Normalizes a MIME type for allow-list matching and Anthropic `media_type`.
 * Parameters are stripped, surrounding whitespace trimmed, and case folded.
 */
export function normalizeAnthropicMediaType(mediaType: string): string {
  return (mediaType.split(";")[0] ?? mediaType).trim().toLowerCase();
}

function decodeAnthropicPlainText(base64: string): string | undefined {
  const bytes = decodeBase64Strict(base64);
  if (bytes === undefined) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isSupportedImageMediaType(normalized: string): boolean {
  return SUPPORTED_IMAGE_MEDIA_TYPES.includes(normalized);
}

function isSupportedDocumentMediaType(normalized: string): boolean {
  return SUPPORTED_DOCUMENT_MEDIA_TYPES.includes(normalized);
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

function validateRemoteMediaType(
  mediaType: string | undefined,
  partType: "image" | "document",
  sourcePath: string,
  issues: ProviderValidationIssue[],
): void {
  if (mediaType === undefined) {
    return;
  }
  const normalized = normalizeAnthropicMediaType(mediaType);
  if (partType === "image") {
    if (!isSupportedImageMediaType(normalized)) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message:
          "The Anthropic adapter supports only image/jpeg, image/png, image/gif, and image/webp images.",
        code: "unsupported_capability",
      });
    }
    return;
  }
  if (normalized === "text/plain") {
    issues.push({
      path: sourcePath,
      message:
        "The Anthropic adapter supports text/plain documents only as inline sources.",
      code: "unsupported_capability",
    });
    return;
  }
  if (!isSupportedDocumentMediaType(normalized)) {
    issues.push({
      path: `${sourcePath}.mediaType`,
      message:
        "The Anthropic adapter supports only application/pdf and text/plain documents.",
      code: "unsupported_capability",
    });
  }
}

function validateAnthropicMediaSource(
  rawSource: unknown,
  partType: "image" | "document",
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
        "Artifact media sources must be hydrated to inline, URL, or fileId sources before provider requests.",
      code: "unsupported_capability",
    });
    return;
  }
  if (sourceType === "inline") {
    const parsed = inlineMediaSourceSchema.safeParse(rawSource);
    if (!parsed.success) {
      pushSchemaIssues(parsed.error.issues, sourcePath, issues);
      return;
    }
    const normalized = normalizeAnthropicMediaType(parsed.data.mediaType);
    if (partType === "image") {
      if (!isSupportedImageMediaType(normalized)) {
        issues.push({
          path: `${sourcePath}.mediaType`,
          message:
            "The Anthropic adapter supports only image/jpeg, image/png, image/gif, and image/webp inline images.",
          code: "unsupported_capability",
        });
      }
      return;
    }
    if (!isSupportedDocumentMediaType(normalized)) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message:
          "The Anthropic adapter supports only application/pdf and text/plain inline documents.",
        code: "unsupported_capability",
      });
    } else if (
      normalized === "text/plain" &&
      decodeAnthropicPlainText(parsed.data.base64) === undefined
    ) {
      issues.push({
        path: `${sourcePath}.data`,
        message:
          "Inline text/plain document payloads must decode to valid UTF-8 text.",
        code: "invalid_request",
      });
    }
    return;
  }
  if (sourceType === "url") {
    const parsed = urlMediaSourceSchema.safeParse(rawSource);
    if (!parsed.success) {
      pushSchemaIssues(parsed.error.issues, sourcePath, issues);
      return;
    }
    validateRemoteMediaType(
      parsed.data.mediaType,
      partType,
      sourcePath,
      issues,
    );
    return;
  }
  if (sourceType === "fileId") {
    const parsed = fileIdMediaSourceSchema.safeParse(rawSource);
    if (!parsed.success) {
      pushSchemaIssues(parsed.error.issues, sourcePath, issues);
      return;
    }
    validateRemoteMediaType(
      parsed.data.mediaType,
      partType,
      sourcePath,
      issues,
    );
    return;
  }
  issues.push({
    path: `${sourcePath}.type`,
    message: "Media source type must be inline, url, fileId, or artifact.",
    code: "invalid_request",
  });
}

/**
 * Validates one normalized image/document/audio content part for Anthropic
 * preflight. Sources are validated by shape and supported combination only:
 * local files are never read and URLs are never fetched.
 */
export function validateAnthropicMediaPart(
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
  if (partType === "audio") {
    issues.push({
      path,
      message: "The Anthropic adapter does not support audio content parts.",
      code: "unsupported_capability",
    });
    return;
  }
  if (partType !== "image" && partType !== "document") {
    issues.push({
      path,
      message:
        "Anthropic supports only image and document media content parts.",
      code: "unsupported_capability",
    });
    return;
  }
  validateAnthropicMediaSource(
    rawPart.source,
    partType,
    `${path}.source`,
    issues,
  );
}

function assertSupportedInlineMediaType(
  partType: "image" | "document",
  normalized: string,
): void {
  if (partType === "image") {
    if (!isSupportedImageMediaType(normalized)) {
      throw new Error(
        "Unsupported Anthropic image media type passed preflight.",
      );
    }
    return;
  }
  if (!isSupportedDocumentMediaType(normalized)) {
    throw new Error(
      "Unsupported Anthropic document media type passed preflight.",
    );
  }
}

function assertSupportedRemoteMediaType(
  partType: "image" | "document",
  mediaType: string | undefined,
): void {
  if (mediaType === undefined) {
    return;
  }
  const normalized = normalizeAnthropicMediaType(mediaType);
  if (partType === "image") {
    if (!isSupportedImageMediaType(normalized)) {
      throw new Error(
        "Unsupported Anthropic image media type passed preflight.",
      );
    }
    return;
  }
  if (normalized === "text/plain") {
    throw new Error(
      "Anthropic text/plain documents require an inline source passed preflight.",
    );
  }
  if (!isSupportedDocumentMediaType(normalized)) {
    throw new Error(
      "Unsupported Anthropic document media type passed preflight.",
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

function createMediaBlock(
  partType: "image" | "document",
  source: AnthropicMediaSource,
  citationsEnabled: boolean,
): AnthropicMediaBlock {
  return partType === "image"
    ? { type: "image", source }
    : {
        type: "document",
        source,
        ...(citationsEnabled ? { citations: { enabled: true } } : {}),
      };
}

export interface AnthropicMediaMappingOptions {
  /** Emit document `citations: { enabled: true }` unless narrowed off. */
  readonly citationsEnabled?: boolean;
}

/**
 * Maps one preflight-validated media part to Anthropic wire shape. Inline
 * payloads are forwarded verbatim with a normalized media type; URL and file-id
 * sources pass through without any local read or fetch.
 */
export function mapAnthropicMediaPart(
  part: MediaContentPart,
  options: AnthropicMediaMappingOptions = {},
): AnthropicMediaBlock {
  const citationsEnabled = options.citationsEnabled !== false;
  if (part.type === "audio") {
    throw new Error(
      "The Anthropic adapter does not support audio content parts.",
    );
  }
  const { source } = part;
  if (source.type === "artifact") {
    throw new Error(
      "Artifact media sources must be hydrated before Anthropic mapping.",
    );
  }
  if (source.type === "inline") {
    const mediaType = normalizeAnthropicMediaType(source.mediaType);
    assertSupportedInlineMediaType(part.type, mediaType);
    const payload = inlineMediaPayload(source);
    if (part.type === "document" && mediaType === "text/plain") {
      const text = decodeAnthropicPlainText(payload);
      if (text === undefined) {
        throw new Error(
          "Inline text/plain document payload passed preflight must be valid UTF-8.",
        );
      }
      return createMediaBlock(
        part.type,
        {
          type: "text",
          media_type: "text/plain",
          data: text,
        },
        citationsEnabled,
      );
    }
    return createMediaBlock(
      part.type,
      {
        type: "base64",
        media_type: mediaType,
        data: payload,
      },
      citationsEnabled,
    );
  }
  if (source.type === "url") {
    assertSupportedRemoteMediaType(part.type, source.mediaType);
    return createMediaBlock(
      part.type,
      { type: "url", url: source.url },
      citationsEnabled,
    );
  }
  if (source.type === "fileId") {
    assertSupportedRemoteMediaType(part.type, source.mediaType);
    return createMediaBlock(
      part.type,
      {
        type: "file",
        file_id: source.fileId,
      },
      citationsEnabled,
    );
  }
  throw new Error("Unsupported Anthropic media source passed preflight.");
}
