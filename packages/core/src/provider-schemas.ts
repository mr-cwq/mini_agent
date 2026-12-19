import { z } from "zod";
import {
  MAX_MEDIA_FILE_ID_LENGTH,
  MAX_MEDIA_ITEM_BYTES,
  MAX_MEDIA_TYPE_LENGTH,
  MAX_MEDIA_URL_LENGTH,
  MAX_MESSAGE_MEDIA_BYTES,
} from "./limits.js";

export const ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/;

const MEDIA_TYPE_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[^"\r\n]*"))*$/;
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const mediaByteSchema = z
  .number()
  .refine(
    (value) => Number.isSafeInteger(value) && value >= 0,
    "bytes must be a non-negative safe integer",
  );

const boundedMediaByteSchema = mediaByteSchema.refine(
  (value) => value <= MAX_MEDIA_ITEM_BYTES,
  `media item exceeds ${MAX_MEDIA_ITEM_BYTES} bytes`,
);

export const mediaTypeSchema = z
  .string()
  .min(1)
  .max(MAX_MEDIA_TYPE_LENGTH)
  .refine(
    (value) => !hasControlCharacters(value),
    "mediaType must not contain control characters",
  )
  .regex(MEDIA_TYPE_PATTERN, "mediaType must be a valid MIME type");

function boundedStringSchema(max: number, label: string) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => !hasControlCharacters(value),
      `${label} must not contain control characters`,
    );
}

/**
 * Returns the decoded byte length for strict standard base64 without
 * allocating the decoded buffer. Returns undefined when the string is not
 * valid base64.
 */
export function base64DecodedByteLength(value: string): number | undefined {
  if (
    value.length % 4 !== 0 ||
    hasControlCharacters(value) ||
    !BASE64_PATTERN.test(value)
  ) {
    return undefined;
  }
  if (value.length === 0) {
    return 0;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/** Strictly decodes standard base64, returning undefined on malformed input. */
export function decodeBase64Strict(value: string): Buffer | undefined {
  const length = base64DecodedByteLength(value);
  if (length === undefined) {
    return undefined;
  }
  return Buffer.from(value, "base64");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Inline media accepts the canonical `base64` field and the `data` alias, then
 * normalizes to the single stored shape. Unknown fields are ignored.
 */
export const inlineMediaSourceSchema = z
  .object({
    type: z.literal("inline"),
    base64: z.string().optional(),
    data: z.string().optional(),
    mediaType: mediaTypeSchema,
    bytes: boundedMediaByteSchema,
  })
  .superRefine((value, ctx) => {
    const payload = value.base64 ?? value.data;
    if (payload === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "inline media requires a base64 payload",
        path: ["base64"],
      });
      return;
    }
    if (
      value.base64 !== undefined &&
      value.data !== undefined &&
      value.base64 !== value.data
    ) {
      ctx.addIssue({
        code: "custom",
        message: "inline media base64 and data fields disagree",
        path: ["base64"],
      });
      return;
    }
    const decodedLength = base64DecodedByteLength(payload);
    if (decodedLength === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "inline media base64 payload is invalid",
        path: ["base64"],
      });
      return;
    }
    if (decodedLength > MAX_MEDIA_ITEM_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `media item exceeds ${MAX_MEDIA_ITEM_BYTES} bytes`,
        path: ["bytes"],
      });
      return;
    }
    if (decodedLength !== value.bytes) {
      ctx.addIssue({
        code: "custom",
        message: "inline media bytes does not match the base64 payload length",
        path: ["bytes"],
      });
    }
  })
  .transform((value) => ({
    type: "inline" as const,
    base64: (value.base64 ?? value.data) as string,
    mediaType: value.mediaType,
    bytes: value.bytes,
  }));

export const artifactMediaSourceSchema = z.object({
  type: z.literal("artifact"),
  sha256: z
    .string()
    .length(64)
    .regex(ARTIFACT_SHA256_PATTERN, "sha256 must be 64 lowercase hex chars"),
  mediaType: mediaTypeSchema,
  bytes: boundedMediaByteSchema,
});

export const urlMediaSourceSchema = z.object({
  type: z.literal("url"),
  url: boundedStringSchema(MAX_MEDIA_URL_LENGTH, "url"),
  mediaType: mediaTypeSchema.optional(),
});

export const fileIdMediaSourceSchema = z.object({
  type: z.literal("fileId"),
  fileId: boundedStringSchema(MAX_MEDIA_FILE_ID_LENGTH, "fileId"),
  mediaType: mediaTypeSchema.optional(),
});

export const mediaSourceSchema = z.union([
  inlineMediaSourceSchema,
  artifactMediaSourceSchema,
  urlMediaSourceSchema,
  fileIdMediaSourceSchema,
]);

export type InlineMediaSource = z.infer<typeof inlineMediaSourceSchema>;
export type ArtifactMediaSource = z.infer<typeof artifactMediaSourceSchema>;
export type UrlMediaSource = z.infer<typeof urlMediaSourceSchema>;
export type FileIdMediaSource = z.infer<typeof fileIdMediaSourceSchema>;
export type MediaSource = z.infer<typeof mediaSourceSchema>;

function mediaPartSchema<TType extends "image" | "document" | "audio">(
  type: TType,
) {
  return z.object({
    type: z.literal(type),
    source: mediaSourceSchema,
  });
}

export const imagePartSchema = mediaPartSchema("image");
export const documentPartSchema = mediaPartSchema("document");
export const audioPartSchema = mediaPartSchema("audio");

export const mediaContentPartSchema = z.union([
  imagePartSchema,
  documentPartSchema,
  audioPartSchema,
]);

export const textPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

export const toolCallPartSchema = z.object({
  type: z.literal("tool_call"),
  id: z.string(),
  name: z.string(),
  arguments: z.string(),
});

export const toolResultPartSchema = z.object({
  type: z.literal("tool_result"),
  toolCallId: z.string(),
  content: z.string(),
  isError: z.boolean(),
  attachments: z.array(mediaContentPartSchema).optional(),
});

export type ImagePart = z.infer<typeof imagePartSchema>;
export type DocumentPart = z.infer<typeof documentPartSchema>;
export type AudioPart = z.infer<typeof audioPartSchema>;
export type MediaContentPart = z.infer<typeof mediaContentPartSchema>;
export type TextPart = z.infer<typeof textPartSchema>;
export type ToolCallPart = z.infer<typeof toolCallPartSchema>;
export type ToolResultPart = z.infer<typeof toolResultPartSchema>;

/**
 * Table-driven part parsers. Adding a part type extends this table plus the
 * union below; readers automatically skip unknown types at the extension seam.
 */
export const CONTENT_PART_SCHEMAS = {
  text: textPartSchema,
  tool_call: toolCallPartSchema,
  tool_result: toolResultPartSchema,
  image: imagePartSchema,
  document: documentPartSchema,
  audio: audioPartSchema,
} as const;

export type KnownContentPartType = keyof typeof CONTENT_PART_SCHEMAS;

export const contentPartSchema = z.union([
  textPartSchema,
  toolCallPartSchema,
  toolResultPartSchema,
  imagePartSchema,
  documentPartSchema,
  audioPartSchema,
]);

export type ContentPart = z.infer<typeof contentPartSchema>;

export const roleSchema = z.enum(["user", "assistant", "tool"]);
export type Role = z.infer<typeof roleSchema>;

export const messageSchema = z
  .object({
    role: roleSchema,
    parts: z.array(contentPartSchema),
  })
  .superRefine((value, ctx) => {
    const total = messageMediaBytes(value);
    if (total > MAX_MESSAGE_MEDIA_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `message media exceeds ${MAX_MESSAGE_MEDIA_BYTES} bytes`,
        path: ["parts"],
      });
    }
  });

export type Message = z.infer<typeof messageSchema>;

export function isMediaContentPart(
  part: ContentPart | { type?: unknown },
): part is MediaContentPart {
  if (typeof part !== "object" || part === null) {
    return false;
  }
  return (
    part.type === "image" || part.type === "document" || part.type === "audio"
  );
}

/** Declared byte length of one media source; remote sources have no local bytes. */
export function mediaSourceByteLength(source: MediaSource): number {
  if (source.type === "inline" || source.type === "artifact") {
    return source.bytes;
  }
  return 0;
}

function partMediaBytes(part: ContentPart): number {
  if (isMediaContentPart(part)) {
    return mediaSourceByteLength(part.source);
  }
  if (part.type === "tool_result" && part.attachments !== undefined) {
    return part.attachments.reduce(
      (total, attachment) => total + mediaSourceByteLength(attachment.source),
      0,
    );
  }
  return 0;
}

/** Total media bytes across a message's parts and tool-result attachments. */
export function messageMediaBytes(message: Pick<Message, "parts">): number {
  return message.parts.reduce((total, part) => total + partMediaBytes(part), 0);
}

export interface ParsedPersistedMessage {
  readonly ok: boolean;
  readonly message?: Message;
  readonly skippedPartTypes: readonly string[];
}

/**
 * Tolerant persisted-message parser: unknown part types are skipped with their
 * type reported for a warning; malformed known parts fail closed for the whole
 * message, matching the existing session reader behavior.
 */
export function parsePersistedMessage(value: unknown): ParsedPersistedMessage {
  if (!isRecord(value)) {
    return { ok: false, skippedPartTypes: [] };
  }
  if (
    value.role !== "user" &&
    value.role !== "assistant" &&
    value.role !== "tool"
  ) {
    return { ok: false, skippedPartTypes: [] };
  }
  if (!Array.isArray(value.parts)) {
    return { ok: false, skippedPartTypes: [] };
  }

  const parts: ContentPart[] = [];
  const skippedPartTypes: string[] = [];
  for (const rawPart of value.parts) {
    if (!isRecord(rawPart) || typeof rawPart.type !== "string") {
      return { ok: false, skippedPartTypes };
    }
    if (rawPart.type === "") {
      return { ok: false, skippedPartTypes };
    }
    const schema = Object.hasOwn(CONTENT_PART_SCHEMAS, rawPart.type)
      ? CONTENT_PART_SCHEMAS[rawPart.type as KnownContentPartType]
      : undefined;
    if (schema === undefined) {
      skippedPartTypes.push(rawPart.type);
      continue;
    }
    const parsed = schema.safeParse(rawPart);
    if (!parsed.success) {
      return { ok: false, skippedPartTypes };
    }
    parts.push(parsed.data as ContentPart);
  }

  const checked = messageSchema.safeParse({ role: value.role, parts });
  if (!checked.success) {
    return { ok: false, skippedPartTypes };
  }
  return {
    ok: true,
    message: stripUndefined(checked.data),
    skippedPartTypes,
  };
}

/** Alias for callers that read message records out of sessions/transcripts. */
export const parseMessageValue = parsePersistedMessage;

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => stripUndefined(entry)) as T;
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        output[key] = stripUndefined(entry);
      }
    }
    return output as T;
  }
  return value;
}
