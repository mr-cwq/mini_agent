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
  MAX_MESSAGE_PROVIDER_METADATA_BYTES,
  MAX_PROVIDER_IDENTITY_ADAPTER_LENGTH,
  MAX_PROVIDER_IDENTITY_CONNECTION_LENGTH,
  MAX_PROVIDER_IDENTITY_MODEL_LENGTH,
  MAX_PROVIDER_METADATA_ADAPTER_LENGTH,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  MAX_PROVIDER_METADATA_MODEL_LENGTH,
  MAX_PROVIDER_OPTIONS_JSON_DEPTH,
  MAX_REASONING_MESSAGE_BYTES,
} from "./limits.js";

/** Formats Zod validation issues as `path: message; ...` for error messages. */
export function formatZodIssues(issues: readonly z.ZodIssue[]): string {
  return issues
    .map((issue) => {
      const issuePath = issue.path.map((part) => String(part)).join(".");
      return issuePath ? `${issuePath}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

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
 * Cycle-safe validation for a plain JSON value. Returns a reason when the
 * value is not JSON-serializable, contains non-plain objects, or references an
 * ancestor. Reading this never evaluates values as code.
 */
export function findInvalidJsonValue(
  value: unknown,
  path = "",
  ancestors = new Set<object>(),
  depth = 0,
): string | undefined {
  if (value === null) {
    return undefined;
  }
  if (depth > MAX_PROVIDER_OPTIONS_JSON_DEPTH) {
    return `${path || "value"} exceeds the maximum JSON nesting depth of ${MAX_PROVIDER_OPTIONS_JSON_DEPTH}`;
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return undefined;
    case "number":
      return Number.isFinite(value)
        ? undefined
        : `${path || "value"} must be a finite number`;
    case "object": {
      if (Object.getOwnPropertySymbols(value).length > 0) {
        return `${path || "value"} has a symbol key, which is not valid JSON`;
      }
      if (ancestors.has(value)) {
        return `${path || "value"} contains a cyclic reference`;
      }
      if (Array.isArray(value)) {
        ancestors.add(value);
        for (let index = 0; index < value.length; index += 1) {
          const error = findInvalidJsonValue(
            value[index],
            `${path}[${index}]`,
            ancestors,
            depth + 1,
          );
          if (error !== undefined) {
            ancestors.delete(value);
            return error;
          }
        }
        ancestors.delete(value);
        return undefined;
      }
      if (!isPlainRecord(value)) {
        return `${path || "value"} is not a plain JSON object`;
      }
      ancestors.add(value);
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (child === undefined) {
          ancestors.delete(value);
          return `${path ? `${path}.` : ""}${key} is undefined`;
        }
        const error = findInvalidJsonValue(
          child,
          path ? `${path}.${key}` : key,
          ancestors,
          depth + 1,
        );
        if (error !== undefined) {
          ancestors.delete(value);
          return error;
        }
      }
      ancestors.delete(value);
      return undefined;
    }
    default:
      return `${path || "value"} is not valid JSON (${typeof value})`;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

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

/** Canonical capability fingerprint format: `cf1-` + 64 lowercase hex chars. */
export const CAPABILITY_FINGERPRINT_PATTERN = /^cf1-[0-9a-f]{64}$/;

function boundedProviderIdentityFieldSchema(max: number, label: string) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, `${label} must not be blank`)
    .refine(
      (value) => !hasNonPrintableCharacters(value),
      `${label} must contain printable characters without control characters`,
    );
}

/**
 * Provider identity persisted on `session_start` and `run_start` records and
 * validated on resume. Unknown additive fields are ignored; required fields
 * and types are strict.
 */
export const providerIdentitySchema = z.object({
  connection: boundedProviderIdentityFieldSchema(
    MAX_PROVIDER_IDENTITY_CONNECTION_LENGTH,
    "connection",
  ),
  adapter: boundedProviderIdentityFieldSchema(
    MAX_PROVIDER_IDENTITY_ADAPTER_LENGTH,
    "adapter",
  ),
  model: boundedProviderIdentityFieldSchema(
    MAX_PROVIDER_IDENTITY_MODEL_LENGTH,
    "model",
  ),
  capabilityFingerprint: z
    .string()
    .regex(
      CAPABILITY_FINGERPRINT_PATTERN,
      "capabilityFingerprint must match cf1-<64 lowercase hex characters>",
    ),
});
export type ProviderIdentity = z.infer<typeof providerIdentitySchema>;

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
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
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

function metadataIdentifierSchema(max: number, label: string) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => !hasControlCharacters(value),
      `${label} must not contain control characters`,
    );
}

function metadataConnectionSchema() {
  return metadataIdentifierSchema(
    MAX_PROVIDER_IDENTITY_CONNECTION_LENGTH,
    "connection",
  ).refine((value) => value.trim() !== "", "connection must not be blank");
}

const providerMetadataDataSchema = z.custom<JsonValue>(
  (value) => findInvalidJsonValue(value) === undefined,
  { message: "provider metadata data must be valid JSON" },
);

/**
 * Opaque adapter state bound to one exact adapter/model/connection triple.
 * Legacy entries without `connection` remain readable but are never replayed;
 * entries are validated JSON, never interpreted, and fail closed beyond the
 * per-entry cap.
 */
export const providerMetadataEntrySchema = z
  .strictObject({
    adapter: metadataIdentifierSchema(
      MAX_PROVIDER_METADATA_ADAPTER_LENGTH,
      "adapter",
    ),
    model: metadataIdentifierSchema(
      MAX_PROVIDER_METADATA_MODEL_LENGTH,
      "model",
    ),
    connection: metadataConnectionSchema().optional(),
    data: providerMetadataDataSchema,
  })
  .superRefine((entry, ctx) => {
    if (
      providerMetadataEntryByteLength(entry) > MAX_PROVIDER_METADATA_ENTRY_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["data"],
        message: `provider metadata entry exceeds ${MAX_PROVIDER_METADATA_ENTRY_BYTES} bytes`,
      });
    }
  });

export type ProviderMetadataEntry = z.infer<typeof providerMetadataEntrySchema>;

/** Serialized UTF-8 byte length of one provider metadata entry. */
export function providerMetadataEntryByteLength(
  entry: ProviderMetadataEntry,
): number {
  try {
    const serialized = JSON.stringify(entry);
    return serialized === undefined
      ? Number.POSITIVE_INFINITY
      : Buffer.byteLength(serialized, "utf8");
  } catch {
    // Cyclic or otherwise unserializable data fails closed as oversized.
    return Number.POSITIVE_INFINITY;
  }
}

/** Serialized UTF-8 byte length of a metadata array (sum of its entries). */
export function providerMetadataByteLength(
  metadata: readonly ProviderMetadataEntry[] | undefined,
): number {
  if (metadata === undefined) {
    return 0;
  }
  return metadata.reduce(
    (total, entry) => total + providerMetadataEntryByteLength(entry),
    0,
  );
}

/** Opaque provider metadata allowed on messages and content parts. */
export const providerMetadataSchema = z
  .array(providerMetadataEntrySchema)
  .superRefine((metadata, ctx) => {
    if (
      providerMetadataByteLength(metadata) > MAX_MESSAGE_PROVIDER_METADATA_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: `message provider metadata exceeds ${MAX_MESSAGE_PROVIDER_METADATA_BYTES} bytes`,
      });
    }
  });

export type ProviderMetadata = z.infer<typeof providerMetadataSchema>;

function mediaPartSchema<TType extends "image" | "document" | "audio">(
  type: TType,
) {
  return z.object({
    type: z.literal(type),
    source: mediaSourceSchema,
    providerMetadata: providerMetadataSchema.optional(),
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

export function hasNonPrintableCharacters(value: string): boolean {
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
      (value) => !hasNonPrintableCharacters(value),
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
  providerMetadata: providerMetadataSchema.optional(),
});

export const toolCallPartSchema = z.object({
  type: z.literal("tool_call"),
  id: z.string(),
  name: z.string(),
  arguments: z.string(),
  providerMetadata: providerMetadataSchema.optional(),
});

export const toolResultPartSchema = z.object({
  type: z.literal("tool_result"),
  toolCallId: z.string(),
  content: z.string(),
  isError: z.boolean(),
  attachments: z.array(mediaContentPartSchema).optional(),
  providerMetadata: providerMetadataSchema.optional(),
});

/** Serialized UTF-8 byte length of one reasoning part's text and summary. */
export function reasoningPartByteLength(part: {
  text?: string;
  summary?: string;
}): number {
  return (
    Buffer.byteLength(part.text ?? "", "utf8") +
    Buffer.byteLength(part.summary ?? "", "utf8")
  );
}

export const reasoningPartSchema = z
  .object({
    type: z.literal("reasoning"),
    text: z.string().optional(),
    summary: z.string().optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .superRefine((part, ctx) => {
    if (reasoningPartByteLength(part) > MAX_REASONING_MESSAGE_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `reasoning exceeds ${MAX_REASONING_MESSAGE_BYTES} bytes`,
        path: ["text"],
      });
    }
  });

export type ImagePart = z.infer<typeof imagePartSchema>;
export type DocumentPart = z.infer<typeof documentPartSchema>;
export type AudioPart = z.infer<typeof audioPartSchema>;
export type MediaContentPart = z.infer<typeof mediaContentPartSchema>;
export type TextPart = z.infer<typeof textPartSchema>;
export type ToolCallPart = z.infer<typeof toolCallPartSchema>;
export type ToolResultPart = z.infer<typeof toolResultPartSchema>;
export type ReasoningPart = z.infer<typeof reasoningPartSchema>;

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
  reasoning: reasoningPartSchema,
} as const;

export type KnownContentPartType = keyof typeof CONTENT_PART_SCHEMAS;

export const contentPartSchema = z.union([
  textPartSchema,
  toolCallPartSchema,
  toolResultPartSchema,
  imagePartSchema,
  documentPartSchema,
  audioPartSchema,
  reasoningPartSchema,
]);

export type ContentPart = z.infer<typeof contentPartSchema>;

export const roleSchema = z.enum(["user", "assistant", "tool"]);
export type Role = z.infer<typeof roleSchema>;

export const messageSchema = z
  .object({
    role: roleSchema,
    parts: z.array(contentPartSchema),
    providerMetadata: providerMetadataSchema.optional(),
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
    if (messageReasoningBytes(value) > MAX_REASONING_MESSAGE_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `message reasoning exceeds ${MAX_REASONING_MESSAGE_BYTES} bytes`,
        path: ["parts"],
      });
    }
    if (
      messageProviderMetadataByteLength(value) >
      MAX_MESSAGE_PROVIDER_METADATA_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        message: `message provider metadata exceeds ${MAX_MESSAGE_PROVIDER_METADATA_BYTES} bytes`,
        path: ["providerMetadata"],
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
    const toolCallIds = new Set<string>();
    for (const [index, part] of value.parts.entries()) {
      if (part.type !== "tool_call" || part.id === "") {
        continue;
      }
      if (toolCallIds.has(part.id)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate tool call id "${part.id}"`,
          path: ["parts", index, "id"],
        });
        break;
      }
      toolCallIds.add(part.id);
    }
  });

export type Message = z.infer<typeof messageSchema>;

/** Total UTF-8 bytes of reasoning text/summary across a message's parts. */
export function messageReasoningBytes(message: Pick<Message, "parts">): number {
  return message.parts.reduce(
    (total, part) =>
      total + (part.type === "reasoning" ? reasoningPartByteLength(part) : 0),
    0,
  );
}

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

function partProviderMetadataByteLength(part: ContentPart): number {
  let total = providerMetadataByteLength(part.providerMetadata);
  if (part.type === "tool_result" && part.attachments !== undefined) {
    for (const attachment of part.attachments) {
      total += providerMetadataByteLength(attachment.providerMetadata);
    }
  }
  return total;
}

/** Total serialized provider metadata bytes across a message and its parts. */
export function messageProviderMetadataByteLength(
  message: Pick<Message, "parts" | "providerMetadata">,
): number {
  return (
    providerMetadataByteLength(message.providerMetadata) +
    message.parts.reduce(
      (total, part) => total + partProviderMetadataByteLength(part),
      0,
    )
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

  const checked = messageSchema.safeParse({
    role: value.role,
    parts,
    ...(value.providerMetadata !== undefined
      ? { providerMetadata: value.providerMetadata }
      : {}),
  });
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

/** Adapter/model/connection target that opaque metadata is bound to. */
export interface ProviderMetadataTarget {
  adapter: string;
  model: string;
  connection: string;
}

/**
 * Selects the metadata entries that may be sent to the exact target
 * adapter/model/connection. Entries missing a connection (legacy) and foreign
 * entries are dropped; matching keeps order. Returns the original array when
 * nothing is stripped and `undefined` when no entries remain.
 */
export function selectProviderMetadata(
  metadata: readonly ProviderMetadataEntry[] | undefined,
  target: ProviderMetadataTarget,
): ProviderMetadata | undefined {
  if (metadata === undefined || metadata.length === 0) {
    return undefined;
  }
  const matching = metadata.filter(
    (entry) =>
      entry.adapter === target.adapter &&
      entry.model === target.model &&
      entry.connection === target.connection,
  );
  if (matching.length === metadata.length) {
    return metadata as ProviderMetadata;
  }
  return matching.length > 0 ? matching : undefined;
}

/** Alias for selecting metadata bound to one adapter/model/connection target. */
export function bindProviderMetadata(
  metadata: readonly ProviderMetadataEntry[] | undefined,
  target: ProviderMetadataTarget,
): ProviderMetadata | undefined {
  return selectProviderMetadata(metadata, target);
}

function stripPartProviderMetadata(
  part: ContentPart,
  target: ProviderMetadataTarget,
): ContentPart {
  let next = part;
  if (next.providerMetadata !== undefined) {
    const selected = selectProviderMetadata(next.providerMetadata, target);
    if (selected !== next.providerMetadata) {
      if (selected === undefined) {
        const { providerMetadata: _removed, ...rest } = next;
        next = rest as ContentPart;
      } else {
        next = { ...next, providerMetadata: selected } as ContentPart;
      }
    }
  }
  if (next.type === "tool_result" && next.attachments !== undefined) {
    const currentAttachments = next.attachments;
    const attachments = currentAttachments.map((attachment) =>
      stripPartProviderMetadata(attachment, target),
    ) as MediaContentPart[];
    const changed = attachments.some(
      (attachment, index) => attachment !== currentAttachments[index],
    );
    if (changed) {
      next = { ...next, attachments };
    }
  }
  return next;
}

/**
 * Returns a copy of the message with every provider metadata entry not bound
 * to the target adapter, model, and connection removed from the message and
 * its parts. Text, reasoning, and tool content remain untouched.
 */
export function stripForeignProviderMetadata(
  message: Message,
  target: ProviderMetadataTarget,
): Message {
  let result = message;
  if (message.providerMetadata !== undefined) {
    const selected = selectProviderMetadata(message.providerMetadata, target);
    if (selected !== message.providerMetadata) {
      if (selected === undefined) {
        const { providerMetadata: _removed, ...rest } = result;
        result = rest as Message;
      } else {
        result = { ...result, providerMetadata: selected };
      }
    }
  }
  const parts = result.parts.map((part) =>
    stripPartProviderMetadata(part, target),
  );
  const partsChanged = parts.some(
    (part, index) => part !== result.parts[index],
  );
  if (partsChanged) {
    result = { ...result, parts };
  }
  return result;
}

/** Applies {@link stripForeignProviderMetadata} to every message in order. */
export function stripForeignProviderMetadataFromMessages(
  messages: readonly Message[],
  target: ProviderMetadataTarget,
): Message[] {
  return messages.map((message) =>
    stripForeignProviderMetadata(message, target),
  );
}

/**
 * Projects conversation messages for a provider adapter/model request: strips
 * foreign metadata and drops reasoning blocks whose metadata belonged only to
 * another adapter/model. Portable text and tool content remains.
 */
export interface ProjectMessagesOptions {
  /**
   * When true, reasoning blocks are retained only when their effective
   * metadata (part-level when present, falling back to message-level) has an
   * entry bound to the target adapter and model. Unbound reasoning is dropped.
   * Used by compaction to enforce strict same-adapter/model retention.
   */
  requireBoundReasoning?: boolean;
}

export function projectMessagesForProvider(
  messages: readonly Message[],
  target: ProviderMetadataTarget,
  options: ProjectMessagesOptions = {},
): Message[] {
  const requireBoundReasoning = options.requireBoundReasoning === true;
  const projected: Message[] = [];
  for (const message of messages) {
    const stripped = stripForeignProviderMetadata(message, target);
    const parts = stripped.parts.filter((part, index) => {
      if (part.type !== "reasoning") {
        return true;
      }
      const original = message.parts[index];
      if (original?.type !== "reasoning") {
        return part.providerMetadata !== undefined;
      }
      if (!requireBoundReasoning) {
        return (
          original.providerMetadata === undefined ||
          part.providerMetadata !== undefined
        );
      }
      const partMetadata = original.providerMetadata;
      const entries =
        partMetadata !== undefined && partMetadata.length > 0
          ? partMetadata
          : (message.providerMetadata ?? []);
      return entries.some(
        (entry) =>
          entry.adapter === target.adapter &&
          entry.model === target.model &&
          entry.connection === target.connection,
      );
    });
    if (parts.length === 0 && message.parts.length > 0) {
      continue;
    }
    projected.push(
      parts.length === stripped.parts.length
        ? stripped
        : { ...stripped, parts },
    );
  }
  return projected;
}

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
