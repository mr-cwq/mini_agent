import { z } from "zod";
import {
  MAX_CITATION_QUOTE_LENGTH,
  MAX_CITATION_TITLE_LENGTH,
  MAX_CITATION_URL_LENGTH,
  MAX_CITATIONS_PER_MESSAGE,
  MAX_MEDIA_FILE_ID_LENGTH,
  MAX_MEDIA_ITEM_BYTES,
  MAX_MEDIA_TYPE_LENGTH,
  MAX_MEDIA_URL_LENGTH,
  MAX_MESSAGE_MEDIA_BYTES,
} from "./limits.js";
import type { JsonSchema, Usage } from "./types.js";

/** A value that can be represented losslessly in JSON. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const jsonObjectSchema: z.ZodType<JsonObject> = z.record(
  z.string(),
  jsonValueSchema,
);

/**
 * Adapter-keyed provider options. Each entry is a JSON object. During
 * preflight only the entry for the receiving adapter is validated; foreign
 * adapter keys are ignored.
 */
export const providerOptionsSchema = z.record(z.string(), jsonObjectSchema);
export type ProviderOptions = z.infer<typeof providerOptionsSchema>;

export const toolChoiceSchema = z.union([
  z.enum(["auto", "none", "required"]),
  z.strictObject({ name: z.string().min(1) }),
]);
export type ToolChoice = z.infer<typeof toolChoiceSchema>;

const jsonSchemaObjectSchema = z
  .object({ type: z.literal("object") })
  .catchall(jsonValueSchema);

/** Normalized JSON Schema for structured output (object root). */
export const jsonSchemaSchema =
  jsonSchemaObjectSchema as unknown as z.ZodType<JsonSchema>;

export const responseFormatSchema = z.union([
  z.literal("text"),
  z.literal("json_object"),
  z.strictObject({
    type: z.literal("json_schema"),
    name: z.string().min(1),
    schema: jsonSchemaSchema,
    strict: z.boolean().optional(),
  }),
]);
export type ResponseFormat = z.infer<typeof responseFormatSchema>;

export const reasoningOptionsSchema = z.strictObject({
  effort: z.enum(["low", "medium", "high"]).optional(),
  budgetTokens: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});
export type ReasoningOptions = z.infer<typeof reasoningOptionsSchema>;

export const generationOptionsSchema = z.strictObject({
  topP: z.number().finite().min(0).max(1).optional(),
  topK: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  stop: z.array(z.string().min(1)).optional(),
  seed: z
    .number()
    .int()
    .min(Number.MIN_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  reasoning: reasoningOptionsSchema.optional(),
});
export type GenerationOptions = z.infer<typeof generationOptionsSchema>;

export const cacheBreakpointSchema = z.strictObject({
  target: z.enum(["system", "message", "tool"]),
  index: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  ttlMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type CacheBreakpoint = z.infer<typeof cacheBreakpointSchema>;

export const cacheOptionsSchema = z.strictObject({
  mode: z.enum(["auto", "off", "explicit"]),
  breakpoints: z.array(cacheBreakpointSchema).optional(),
});
export type CacheOptions = z.infer<typeof cacheOptionsSchema>;
export type CacheMode = CacheOptions["mode"];

/** Namespaced extra capability names, e.g. `vendor.feature` or `vendor:feature`. */
export const CAPABILITY_EXTRA_PATTERN =
  /^[A-Za-z][A-Za-z0-9_-]*(?:[.:/][A-Za-z0-9][A-Za-z0-9_.-]*)+$/;

export function isNamespacedCapabilityExtra(name: string): boolean {
  return CAPABILITY_EXTRA_PATTERN.test(name);
}

const capabilityExtrasSchema = z
  .record(z.string(), z.boolean())
  .superRefine((extras, ctx) => {
    for (const key of Object.keys(extras)) {
      if (!isNamespacedCapabilityExtra(key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Capability extra "${key}" must be namespaced (for example "vendor.feature").`,
        });
      }
    }
  });

const reasoningCapabilitiesSchema = z.strictObject({
  blocks: z.boolean(),
  signatures: z.boolean(),
  summaries: z.boolean(),
});
export type ReasoningCapabilities = z.infer<typeof reasoningCapabilitiesSchema>;

const inputModalitiesSchema = z.strictObject({
  text: z.boolean(),
  image: z.boolean(),
  document: z.boolean(),
  audio: z.boolean(),
});
export type InputModalities = z.infer<typeof inputModalitiesSchema>;

const promptCachingCapabilitiesSchema = z.strictObject({
  auto: z.boolean(),
  explicitBreakpoints: z.boolean(),
});
export type PromptCachingCapabilities = z.infer<
  typeof promptCachingCapabilitiesSchema
>;

const tokenCountingCapabilitiesSchema = z.strictObject({
  provider: z.boolean(),
  estimated: z.boolean(),
});
export type TokenCountingCapabilities = z.infer<
  typeof tokenCountingCapabilitiesSchema
>;

const usageDetailCapabilitiesSchema = z.strictObject({
  cacheRead: z.boolean(),
  cacheWrite: z.boolean(),
  reasoningTokens: z.boolean(),
});
export type UsageDetailCapabilities = z.infer<
  typeof usageDetailCapabilitiesSchema
>;

export const capabilityDescriptorSchema = z.strictObject({
  streaming: z.boolean(),
  tools: z.boolean(),
  toolChoice: z.boolean(),
  parallelToolCalls: z.boolean(),
  structuredOutput: z.boolean(),
  reasoning: reasoningCapabilitiesSchema,
  inputModalities: inputModalitiesSchema,
  citations: z.boolean(),
  promptCaching: promptCachingCapabilitiesSchema,
  embeddings: z.boolean(),
  batch: z.boolean(),
  modelListing: z.boolean(),
  tokenCounting: tokenCountingCapabilitiesSchema,
  usageDetails: usageDetailCapabilitiesSchema,
  extras: capabilityExtrasSchema.optional(),
});
export type CapabilityDescriptor = z.infer<typeof capabilityDescriptorSchema>;

const reasoningCapabilitiesOverridesSchema = z.strictObject({
  blocks: z.boolean().optional(),
  signatures: z.boolean().optional(),
  summaries: z.boolean().optional(),
});
const inputModalitiesOverridesSchema = z.strictObject({
  text: z.boolean().optional(),
  image: z.boolean().optional(),
  document: z.boolean().optional(),
  audio: z.boolean().optional(),
});
const promptCachingCapabilitiesOverridesSchema = z.strictObject({
  auto: z.boolean().optional(),
  explicitBreakpoints: z.boolean().optional(),
});
const tokenCountingCapabilitiesOverridesSchema = z.strictObject({
  provider: z.boolean().optional(),
  estimated: z.boolean().optional(),
});
const usageDetailCapabilitiesOverridesSchema = z.strictObject({
  cacheRead: z.boolean().optional(),
  cacheWrite: z.boolean().optional(),
  reasoningTokens: z.boolean().optional(),
});

/** Partial descriptor accepted by capability resolution layers. */
export const capabilityOverridesSchema = z.strictObject({
  streaming: z.boolean().optional(),
  tools: z.boolean().optional(),
  toolChoice: z.boolean().optional(),
  parallelToolCalls: z.boolean().optional(),
  structuredOutput: z.boolean().optional(),
  reasoning: reasoningCapabilitiesOverridesSchema.optional(),
  inputModalities: inputModalitiesOverridesSchema.optional(),
  citations: z.boolean().optional(),
  promptCaching: promptCachingCapabilitiesOverridesSchema.optional(),
  embeddings: z.boolean().optional(),
  batch: z.boolean().optional(),
  modelListing: z.boolean().optional(),
  tokenCounting: tokenCountingCapabilitiesOverridesSchema.optional(),
  usageDetails: usageDetailCapabilitiesOverridesSchema.optional(),
  extras: capabilityExtrasSchema.optional(),
});
export type CapabilityOverrides = z.infer<typeof capabilityOverridesSchema>;

const singleChoiceSchema = z
  .number()
  .int()
  .min(1)
  .refine((value) => value <= 1, {
    message: "Single-choice requests reject n > 1.",
  });

/**
 * Runtime schema for the provider-neutral request options, excluding the
 * non-serializable call wiring (`messages`, `tools`, `signal`). Strict so an
 * unsupported option is rejected instead of silently dropped.
 */
export const providerRequestOptionsSchema = z.strictObject({
  model: z.string().min(1),
  system: z.string().optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxOutputTokens: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  n: singleChoiceSchema.optional(),
  toolChoice: toolChoiceSchema.optional(),
  parallelToolCalls: z.boolean().optional(),
  responseFormat: responseFormatSchema.optional(),
  providerOptions: providerOptionsSchema.optional(),
  generation: generationOptionsSchema.optional(),
  cache: cacheOptionsSchema.optional(),
});
export type ProviderRequestOptions = z.infer<
  typeof providerRequestOptionsSchema
>;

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

function hasNonPrintableCitationCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function boundedCitationStringSchema(max: number, label: string) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => !hasNonPrintableCitationCharacters(value),
      `${label} must contain printable characters without terminal control characters`,
    );
}

const citationOffsetSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);

/**
 * Normalized model citation. Offsets are Unicode code-point offsets into the
 * assembled assistant text; absent offsets describe source-level citations.
 * URLs are untrusted data and are sanitized before terminal display.
 */
export const citationSchema = z
  .object({
    url: boundedCitationStringSchema(
      MAX_CITATION_URL_LENGTH,
      "citation url",
    ).optional(),
    title: boundedCitationStringSchema(
      MAX_CITATION_TITLE_LENGTH,
      "citation title",
    ).optional(),
    quote: boundedCitationStringSchema(
      MAX_CITATION_QUOTE_LENGTH,
      "citation quote",
    ).optional(),
    startIndex: citationOffsetSchema.optional(),
    endIndex: citationOffsetSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.startIndex !== undefined &&
      value.endIndex !== undefined &&
      value.startIndex > value.endIndex
    ) {
      ctx.addIssue({
        code: "custom",
        message: "citation startIndex must not exceed endIndex",
        path: ["endIndex"],
      });
    }
  });

export type Citation = z.infer<typeof citationSchema>;

/**
 * Parses untrusted citation lists for provider/agent event normalization:
 * malformed entries are dropped, order is preserved, and at most `limit`
 * valid citations are kept.
 */
export function normalizeCitations(
  value: unknown,
  options: { limit?: number } = {},
): Citation[] {
  if (!Array.isArray(value)) {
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
  for (const entry of value) {
    if (citations.length >= limit) {
      break;
    }
    const parsed = citationSchema.safeParse(entry);
    if (parsed.success) {
      citations.push(stripUndefined(parsed.data));
    }
  }
  return citations;
}

export const textPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  citations: z.array(citationSchema).max(MAX_CITATIONS_PER_MESSAGE).optional(),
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
    const citations = messageCitationCount(value);
    if (citations > MAX_CITATIONS_PER_MESSAGE) {
      ctx.addIssue({
        code: "custom",
        message: `message citations exceed ${MAX_CITATIONS_PER_MESSAGE}`,
        path: ["parts"],
      });
    }
  });

export type Message = z.infer<typeof messageSchema>;

/** Total citations carried by text parts of the given message. */
export function messageCitationCount(message: Pick<Message, "parts">): number {
  return message.parts.reduce(
    (total, part) =>
      part.type === "text" && part.citations !== undefined
        ? total + part.citations.length
        : total,
    0,
  );
}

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

const usageTokenSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Additive token usage shape shared by sessions, transcripts, and providers. */
export const usageSchema: z.ZodType<Usage> = z.object({
  inputTokens: usageTokenSchema,
  outputTokens: usageTokenSchema,
  totalTokens: usageTokenSchema,
  cacheReadInputTokens: usageTokenSchema.optional(),
  cacheWriteInputTokens: usageTokenSchema.optional(),
  reasoningTokens: usageTokenSchema.optional(),
  source: z.enum(["provider", "estimated"]).optional(),
});

/** Parses persisted usage; malformed known fields fail closed. */
export function parseUsageValue(value: unknown): Usage | undefined {
  const parsed = usageSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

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
