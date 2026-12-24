import {
  fileIdMediaSourceSchema,
  inlineMediaSourceSchema,
  type MediaContentPart,
  type ProviderValidationIssue,
  urlMediaSourceSchema,
} from "@mini-agent/core";
import { isJsonRecord } from "./json.js";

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

export type OpenAIResponsesAudioFormat = "wav" | "mp3";
export type OpenAIResponsesMediaPartType = "image" | "document" | "audio";

export interface OpenAIResponsesInputImagePart {
  readonly type: "input_image";
  readonly image_url?: string;
  readonly file_id?: string;
}

export interface OpenAIResponsesInputFilePart {
  readonly type: "input_file";
  readonly filename?: string;
  readonly file_data?: string;
  readonly file_id?: string;
  readonly file_url?: string;
}

export interface OpenAIResponsesInputAudioPart {
  readonly type: "input_audio";
  readonly input_audio: {
    readonly data: string;
    readonly format: OpenAIResponsesAudioFormat;
  };
}

export type OpenAIResponsesInputMediaPart =
  | OpenAIResponsesInputImagePart
  | OpenAIResponsesInputFilePart
  | OpenAIResponsesInputAudioPart;

/**
 * Normalizes a MIME type for allow-list matching and wire data URIs. Parameters
 * are stripped, surrounding whitespace trimmed, and case folded.
 */
export function normalizeOpenAIResponsesMediaType(mediaType: string): string {
  return (mediaType.split(";")[0] ?? mediaType).trim().toLowerCase();
}

function audioFormat(
  mediaType: string,
): OpenAIResponsesAudioFormat | undefined {
  const normalized = normalizeOpenAIResponsesMediaType(mediaType);
  if (
    normalized === "audio/wav" ||
    normalized === "audio/x-wav" ||
    normalized === "audio/wave"
  ) {
    return "wav";
  }
  if (normalized === "audio/mpeg" || normalized === "audio/mp3") {
    return "mp3";
  }
  return undefined;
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
  const normalized = normalizeOpenAIResponsesMediaType(mediaType);
  if (partType === "image") {
    if (!isSupportedImageMediaType(normalized)) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message:
          "The OpenAI Responses adapter supports only image/jpeg, image/png, image/gif, and image/webp images.",
        code: "unsupported_capability",
      });
    }
    return;
  }
  if (!isSupportedDocumentMediaType(normalized)) {
    issues.push({
      path: `${sourcePath}.mediaType`,
      message:
        "The OpenAI Responses adapter supports only application/pdf and text/plain documents.",
      code: "unsupported_capability",
    });
  }
}

function validateOpenAIResponsesMediaSource(
  rawSource: unknown,
  partType: OpenAIResponsesMediaPartType,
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
    const normalized = normalizeOpenAIResponsesMediaType(parsed.data.mediaType);
    if (partType === "image") {
      if (!isSupportedImageMediaType(normalized)) {
        issues.push({
          path: `${sourcePath}.mediaType`,
          message:
            "The OpenAI Responses adapter supports only image/jpeg, image/png, image/gif, and image/webp inline images.",
          code: "unsupported_capability",
        });
      }
      return;
    }
    if (partType === "document") {
      if (!isSupportedDocumentMediaType(normalized)) {
        issues.push({
          path: `${sourcePath}.mediaType`,
          message:
            "The OpenAI Responses adapter supports only application/pdf and text/plain inline documents.",
          code: "unsupported_capability",
        });
      }
      return;
    }
    if (audioFormat(normalized) === undefined) {
      issues.push({
        path: `${sourcePath}.mediaType`,
        message:
          "The OpenAI Responses adapter supports only audio/wav and audio/mpeg (or audio/mp3) inline audio.",
        code: "unsupported_capability",
      });
    }
    return;
  }
  if (partType === "audio") {
    issues.push({
      path: sourcePath,
      message:
        "The OpenAI Responses adapter supports only inline audio sources.",
      code: "unsupported_capability",
    });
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
 * Validates one normalized image/document/audio content part for Responses
 * preflight. Sources are validated by shape and supported combination only:
 * local files are never read and URLs are never fetched.
 */
export function validateOpenAIResponsesMediaPart(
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
  if (partType !== "image" && partType !== "document" && partType !== "audio") {
    issues.push({
      path,
      message:
        "OpenAI Responses supports only image, document, and audio media content parts.",
      code: "unsupported_capability",
    });
    return;
  }
  validateOpenAIResponsesMediaSource(
    rawPart.source,
    partType,
    `${path}.source`,
    issues,
  );
}

/**
 * Validates raw tool-result attachments: only image and document attachments
 * are accepted, audio is rejected as unsupported, and structural mistakes are
 * invalid requests. Each accepted attachment uses the media part rules.
 */
export function validateOpenAIResponsesToolResultAttachments(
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
    const attachmentType = rawAttachment.type;
    if (typeof attachmentType !== "string" || attachmentType.length === 0) {
      issues.push({
        path: `${attachmentPath}.type`,
        message:
          "Tool result attachments require a non-empty string type field.",
        code: "invalid_request",
      });
      continue;
    }
    if (attachmentType !== "image" && attachmentType !== "document") {
      issues.push({
        path: attachmentPath,
        message:
          attachmentType === "audio"
            ? "The OpenAI Responses adapter does not support audio tool-result attachments."
            : "OpenAI Responses tool results support only image and document attachments.",
        code: "unsupported_capability",
      });
      continue;
    }
    validateOpenAIResponsesMediaPart(rawAttachment, attachmentPath, issues);
  }
}

function assertSupportedInlineMediaType(
  partType: OpenAIResponsesMediaPartType,
  normalized: string,
): void {
  if (partType === "image") {
    if (!isSupportedImageMediaType(normalized)) {
      throw new Error(
        "Unsupported OpenAI Responses image media type passed preflight.",
      );
    }
    return;
  }
  if (partType === "document") {
    if (!isSupportedDocumentMediaType(normalized)) {
      throw new Error(
        "Unsupported OpenAI Responses document media type passed preflight.",
      );
    }
    return;
  }
  if (audioFormat(normalized) === undefined) {
    throw new Error(
      "Unsupported OpenAI Responses audio media type passed preflight.",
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
  const normalized = normalizeOpenAIResponsesMediaType(mediaType);
  if (partType === "image") {
    if (!isSupportedImageMediaType(normalized)) {
      throw new Error(
        "Unsupported OpenAI Responses image media type passed preflight.",
      );
    }
    return;
  }
  if (!isSupportedDocumentMediaType(normalized)) {
    throw new Error(
      "Unsupported OpenAI Responses document media type passed preflight.",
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

function dataUri(mediaType: string, base64: string): string {
  return `data:${mediaType};base64,${base64}`;
}

function documentFilename(normalized: string): string {
  return normalized === "text/plain" ? "document.txt" : "document.pdf";
}

/**
 * Maps one preflight-validated media part to Responses wire shape. Inline
 * payloads are forwarded with a normalized MIME type; URL and file-id sources
 * pass through without any local read or fetch.
 */
export function mapOpenAIResponsesMediaPart(
  part: MediaContentPart,
): OpenAIResponsesInputMediaPart {
  const { source } = part;
  if (source.type === "artifact") {
    throw new Error(
      "Artifact media sources must be hydrated before OpenAI Responses mapping.",
    );
  }
  if (part.type === "image") {
    if (source.type === "inline") {
      const mediaType = normalizeOpenAIResponsesMediaType(source.mediaType);
      assertSupportedInlineMediaType("image", mediaType);
      return {
        type: "input_image",
        image_url: dataUri(mediaType, inlineMediaPayload(source)),
      };
    }
    if (source.type === "url") {
      assertSupportedRemoteMediaType("image", source.mediaType);
      return { type: "input_image", image_url: source.url };
    }
    if (source.type === "fileId") {
      assertSupportedRemoteMediaType("image", source.mediaType);
      return { type: "input_image", file_id: source.fileId };
    }
    throw new Error(
      "Unsupported OpenAI Responses image source passed preflight.",
    );
  }
  if (part.type === "document") {
    if (source.type === "inline") {
      const mediaType = normalizeOpenAIResponsesMediaType(source.mediaType);
      assertSupportedInlineMediaType("document", mediaType);
      return {
        type: "input_file",
        filename: documentFilename(mediaType),
        file_data: dataUri(mediaType, inlineMediaPayload(source)),
      };
    }
    if (source.type === "url") {
      assertSupportedRemoteMediaType("document", source.mediaType);
      return { type: "input_file", file_url: source.url };
    }
    if (source.type === "fileId") {
      assertSupportedRemoteMediaType("document", source.mediaType);
      return { type: "input_file", file_id: source.fileId };
    }
    throw new Error(
      "Unsupported OpenAI Responses document source passed preflight.",
    );
  }
  if (source.type === "inline") {
    const format = audioFormat(source.mediaType);
    if (format === undefined) {
      throw new Error(
        "Unsupported OpenAI Responses audio media type passed preflight.",
      );
    }
    return {
      type: "input_audio",
      input_audio: { data: inlineMediaPayload(source), format },
    };
  }
  throw new Error(
    "The OpenAI Responses adapter supports only inline audio sources.",
  );
}
