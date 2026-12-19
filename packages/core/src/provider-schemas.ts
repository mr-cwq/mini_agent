import { z } from "zod";
import type { JsonSchema } from "./types.js";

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
