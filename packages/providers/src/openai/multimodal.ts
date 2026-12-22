import type {
  ContentPart,
  MediaContentPart,
  Message,
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import type { OpenAIContent, OpenAIContentPart } from "./messages.js";
import { isJsonRecord } from "./usage.js";

function normalizeMediaType(mediaType: string): string {
  return (mediaType.split(";")[0] ?? mediaType).trim().toLowerCase();
}

function audioFormat(mediaType: string): "wav" | "mp3" | undefined {
  const normalized = normalizeMediaType(mediaType);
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

export interface OpenAIMultimodalValidationOptions {
  /** Whether tool_result attachments are accepted for this dialect. */
  readonly allowToolResultAttachments?: boolean;
  /** When set, tool_result attachments are restricted to these part types. */
  readonly allowedToolResultAttachmentTypes?: readonly (
    | "image"
    | "document"
    | "audio"
  )[];
  /** Human-readable dialect label used in error messages. */
  readonly dialectLabel?: string;
}

/**
 * Standard multimodal preflight: artifact sources and unsupported tool-result
 * attachments fail closed before I/O, URLs pass through without fetching, and
 * only documented source/type combinations are accepted.
 */
export function validateOpenAIMultimodalRequest(
  request: ProviderRequest,
  options: OpenAIMultimodalValidationOptions = {},
): readonly ProviderValidationIssue[] {
  const dialectLabel = options.dialectLabel ?? "standard";
  const issues: ProviderValidationIssue[] = [];
  for (const [messageIndex, message] of request.messages.entries()) {
    if (!isJsonRecord(message) || !Array.isArray(message.parts)) {
      continue;
    }
    for (const [partIndex, rawPart] of message.parts.entries()) {
      if (!isJsonRecord(rawPart)) {
        continue;
      }
      const part = rawPart as ContentPart;
      const path = `messages.${messageIndex}.parts.${partIndex}`;
      if (part.type === "tool_result" && part.attachments?.length) {
        if (options.allowToolResultAttachments !== true) {
          issues.push({
            path: `${path}.attachments`,
            message: `The ${dialectLabel} dialect does not support media attachments inside tool results.`,
            code: "unsupported_capability",
          });
        } else {
          validateToolResultAttachments(
            part.attachments,
            path,
            options,
            issues,
          );
        }
      }
      if (
        part.type !== "image" &&
        part.type !== "document" &&
        part.type !== "audio"
      ) {
        continue;
      }
      if (message.role !== "user") {
        issues.push({
          path,
          message: `${part.type} input is only supported in user messages.`,
          code: "unsupported_capability",
        });
        continue;
      }
      validateMediaPart(part, path, dialectLabel, issues);
    }
  }
  return issues;
}

function validateToolResultAttachments(
  attachments: readonly MediaContentPart[],
  path: string,
  options: OpenAIMultimodalValidationOptions,
  issues: ProviderValidationIssue[],
): void {
  const dialectLabel = options.dialectLabel ?? "standard";
  const allowed = options.allowedToolResultAttachmentTypes;
  for (const [attachmentIndex, attachment] of attachments.entries()) {
    const attachmentPath = `${path}.attachments.${attachmentIndex}`;
    if (allowed !== undefined && !allowed.includes(attachment.type)) {
      issues.push({
        path: attachmentPath,
        message: `The ${dialectLabel} dialect supports only ${allowed.join(", ")} tool-result attachments.`,
        code: "unsupported_capability",
      });
      continue;
    }
    validateMediaPart(attachment, attachmentPath, dialectLabel, issues);
  }
}

function validateMediaPart(
  part: MediaContentPart,
  path: string,
  dialectLabel: string,
  issues: ProviderValidationIssue[],
): void {
  if (part.source.type === "artifact") {
    issues.push({
      path: `${path}.source`,
      message:
        "Artifact media sources must be hydrated to inline or URL sources before provider requests.",
      code: "unsupported_capability",
    });
    return;
  }
  if (part.type === "image" && part.source.type === "fileId") {
    issues.push({
      path: `${path}.source`,
      message: `The ${dialectLabel} dialect does not support fileId image sources.`,
      code: "unsupported_capability",
    });
  }
  if (part.type === "document" && part.source.type === "url") {
    issues.push({
      path: `${path}.source`,
      message: `The ${dialectLabel} dialect does not support URL document sources.`,
      code: "unsupported_capability",
    });
  }
  if (part.type === "audio") {
    if (part.source.type !== "inline") {
      issues.push({
        path: `${path}.source`,
        message: `The ${dialectLabel} dialect supports only inline audio sources.`,
        code: "unsupported_capability",
      });
    } else if (audioFormat(part.source.mediaType) === undefined) {
      issues.push({
        path: `${path}.source.mediaType`,
        message: `The ${dialectLabel} dialect supports only audio/wav and audio/mpeg (or audio/mp3) inline audio.`,
        code: "unsupported_capability",
      });
    }
  }
}

export function joinTextParts(message: Message): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

/** Maps standard user content: text-only stays a string, media becomes content parts. */
export function mapStandardUserContent(message: Message): OpenAIContent {
  const hasMedia = message.parts.some(
    (part) =>
      part.type === "image" ||
      part.type === "document" ||
      part.type === "audio",
  );
  if (!hasMedia) {
    return joinTextParts(message);
  }
  const parts: OpenAIContentPart[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      if (part.text !== "") {
        parts.push({ type: "text", text: part.text });
      }
      continue;
    }
    if (
      part.type === "image" ||
      part.type === "document" ||
      part.type === "audio"
    ) {
      parts.push(mapStandardMediaPart(part));
    }
  }
  return parts;
}

function dataUri(mediaType: string, base64: string): string {
  return `data:${mediaType};base64,${base64}`;
}

/** Maps tool result text plus any dialect-supported attachments to wire content. */
export function mapToolResultContent(
  content: string,
  attachments: readonly MediaContentPart[] | undefined,
): OpenAIContent {
  if (attachments === undefined || attachments.length === 0) {
    return content;
  }
  const parts: OpenAIContentPart[] = [];
  if (content !== "") {
    parts.push({ type: "text", text: content });
  }
  for (const attachment of attachments) {
    parts.push(mapStandardMediaPart(attachment));
  }
  return parts;
}

/** Maps one normalized media part to the standard Chat Completions shape. */
export function mapStandardMediaPart(
  part: MediaContentPart,
): OpenAIContentPart {
  switch (part.type) {
    case "image": {
      if (part.source.type === "inline") {
        return {
          type: "image_url",
          image_url: {
            url: dataUri(part.source.mediaType, part.source.base64),
          },
        };
      }
      if (part.source.type === "url") {
        return { type: "image_url", image_url: { url: part.source.url } };
      }
      throw new Error("Unsupported image source passed preflight.");
    }
    case "document": {
      if (part.source.type === "inline") {
        return {
          type: "file",
          file: {
            file_data: dataUri(part.source.mediaType, part.source.base64),
          },
        };
      }
      if (part.source.type === "fileId") {
        return {
          type: "file",
          file: { file_id: part.source.fileId },
        };
      }
      throw new Error("Unsupported document source passed preflight.");
    }
    case "audio": {
      if (part.source.type === "inline") {
        const format = audioFormat(part.source.mediaType);
        if (format === undefined) {
          throw new Error("Unsupported audio media type passed preflight.");
        }
        return {
          type: "input_audio",
          input_audio: { data: part.source.base64, format },
        };
      }
      throw new Error("Unsupported audio source passed preflight.");
    }
  }
}
