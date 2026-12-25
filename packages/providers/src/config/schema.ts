import {
  type CapabilityOverrides,
  capabilityOverridesSchema,
  type GenerationOptions,
  generationOptionsSchema,
} from "@mini-agent/core";
import { z } from "zod";
import { hasControlCharacters } from "../adapters/security.js";
import type {
  ProviderCircuitBreakerPolicy,
  ProviderLimitsPolicy,
  ProviderRetryPolicy,
  ProviderTimeoutsPolicy,
} from "../execution/policy.js";

/** Safe identifier for connection, model-profile, and role names. */
export const PROVIDER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_PROVIDER_NAME_LENGTH = 64;
export const PROVIDER_ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_PROVIDER_ENV_VAR_LENGTH = 128;
export const MAX_PROVIDER_MODEL_ID_LENGTH = 256;

/** Canonical capability-descriptor leaf paths accepted in role `require`. */
export const PROVIDER_CAPABILITY_REQUIREMENT_PATHS = [
  "streaming",
  "tools",
  "toolChoice",
  "parallelToolCalls",
  "structuredOutput",
  "reasoning.blocks",
  "reasoning.signatures",
  "reasoning.summaries",
  "inputModalities.text",
  "inputModalities.image",
  "inputModalities.document",
  "inputModalities.audio",
  "citations",
  "promptCaching.auto",
  "promptCaching.explicitBreakpoints",
  "embeddings",
  "batch",
  "modelListing",
  "tokenCounting.provider",
  "tokenCounting.estimated",
  "usageDetails.cacheRead",
  "usageDetails.cacheWrite",
  "usageDetails.reasoningTokens",
] as const;

export type ProviderCapabilityRequirementPath =
  (typeof PROVIDER_CAPABILITY_REQUIREMENT_PATHS)[number];

export function isProviderCapabilityRequirementPath(
  value: unknown,
): value is ProviderCapabilityRequirementPath {
  return (
    typeof value === "string" &&
    (PROVIDER_CAPABILITY_REQUIREMENT_PATHS as readonly string[]).includes(value)
  );
}

export const providerNameSchema = z
  .string()
  .min(1)
  .max(MAX_PROVIDER_NAME_LENGTH)
  .regex(
    PROVIDER_NAME_PATTERN,
    "Name must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens (max 64 characters).",
  );

export const providerEnvVarNameSchema = z
  .string()
  .min(1)
  .max(MAX_PROVIDER_ENV_VAR_LENGTH)
  .regex(
    PROVIDER_ENV_VAR_PATTERN,
    "Expected an environment variable name matching [A-Za-z_][A-Za-z0-9_]*.",
  );

export const providerModelIdSchema = z
  .string()
  .min(1)
  .max(MAX_PROVIDER_MODEL_ID_LENGTH)
  .refine(
    (value) => !hasControlCharacters(value),
    "Model id must not contain control characters.",
  )
  .refine((value) => value.trim() !== "", "Model id must not be blank.");

const positiveSafeIntSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const nonNegativeSafeIntSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const contextWindowSchema = positiveSafeIntSchema;
export const temperatureSchema = z.number().finite().min(0).max(2);
export const maxOutputTokensSchema = positiveSafeIntSchema;

export const providerPricingSchema = z.strictObject({
  inputPerMillion: z.number().finite().nonnegative(),
  outputPerMillion: z.number().finite().nonnegative(),
  cacheReadPerMillion: z.number().finite().nonnegative().optional(),
  cacheWritePerMillion: z.number().finite().nonnegative().optional(),
  currency: z
    .string()
    .min(1)
    .max(16)
    .refine(
      (value) => !hasControlCharacters(value) && value.trim() !== "",
      "Currency must be a non-blank string without control characters.",
    ),
});

export type ProviderPricing = z.infer<typeof providerPricingSchema>;

const capabilityRequirementPathSchema = z
  .string()
  .refine(
    isProviderCapabilityRequirementPath,
    `Unknown capability requirement. Expected one of: ${PROVIDER_CAPABILITY_REQUIREMENT_PATHS.join(", ")}.`,
  );

const timeoutsPolicyInputSchema = z.strictObject({
  headersTimeoutMs: positiveSafeIntSchema.optional(),
  idleTimeoutMs: positiveSafeIntSchema.optional(),
  totalTimeoutMs: positiveSafeIntSchema.optional(),
});

const retryPolicyInputSchema = z.strictObject({
  maxAttempts: positiveSafeIntSchema.optional(),
  baseDelayMs: nonNegativeSafeIntSchema.optional(),
  maxDelayMs: nonNegativeSafeIntSchema.optional(),
  maxRetryAfterMs: nonNegativeSafeIntSchema.optional(),
});

const rateLimitPolicyInputSchema = z.strictObject({
  maxRequests: positiveSafeIntSchema.optional(),
  windowMs: positiveSafeIntSchema.optional(),
});

const limitsPolicyInputSchema = z.strictObject({
  maxConcurrent: positiveSafeIntSchema.optional(),
  maxQueued: nonNegativeSafeIntSchema.optional(),
  rateLimit: z.union([rateLimitPolicyInputSchema, z.null()]).optional(),
});

const circuitBreakerPolicyInputSchema = z.strictObject({
  failureThreshold: positiveSafeIntSchema.optional(),
  cooldownMs: nonNegativeSafeIntSchema.optional(),
  halfOpenMaxProbes: positiveSafeIntSchema.optional(),
});

/** Strict partial execution policy accepted on a provider connection. */
export const providerExecutionPolicyInputSchema = z.strictObject({
  timeouts: timeoutsPolicyInputSchema.optional(),
  retry: retryPolicyInputSchema.optional(),
  limits: limitsPolicyInputSchema.optional(),
  circuitBreaker: circuitBreakerPolicyInputSchema.optional(),
});

export type ParsedProviderExecutionPolicyInput = z.infer<
  typeof providerExecutionPolicyInputSchema
>;

export const modelProfileSchema = z.strictObject({
  connection: providerNameSchema,
  model: providerModelIdSchema,
  contextWindow: contextWindowSchema.optional(),
  temperature: temperatureSchema.optional(),
  maxOutputTokens: maxOutputTokensSchema.optional(),
  generation: generationOptionsSchema.optional(),
  pricing: providerPricingSchema.optional(),
  capabilityOverrides: capabilityOverridesSchema.optional(),
});

export type ModelProfile = z.infer<typeof modelProfileSchema>;

/** Legacy inline provider profile normalized into a canonical connection. */
export const legacyModelProfileSchema = z.strictObject({
  provider: z.literal("openai-compatible").optional(),
  baseURL: z.string().min(1),
  model: providerModelIdSchema,
  apiKeyEnv: providerEnvVarNameSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  contextWindow: contextWindowSchema.optional(),
  temperature: temperatureSchema.optional(),
  maxOutputTokens: maxOutputTokensSchema.optional(),
  pricing: providerPricingSchema.optional(),
});

export type LegacyModelProfile = z.infer<typeof legacyModelProfileSchema>;

export const ROLE_FALLBACK_POLICIES = ["off", "before-pin", "always"] as const;

export type RoleFallbackPolicy = (typeof ROLE_FALLBACK_POLICIES)[number];

/** Semantic default for roles that omit `fallback`. */
export const DEFAULT_ROLE_FALLBACK: RoleFallbackPolicy = "before-pin";

/** Maximum number of candidates accepted in one role chain. */
export const MAX_ROLE_CANDIDATES = 16;

export const modelRoleSchema = z
  .strictObject({
    candidates: z.array(providerNameSchema).min(1).max(MAX_ROLE_CANDIDATES),
    require: z.array(capabilityRequirementPathSchema).optional(),
    fallback: z.enum(ROLE_FALLBACK_POLICIES).optional(),
  })
  .superRefine((role, ctx) => {
    const seenCandidates = new Set<string>();
    for (const [index, candidate] of role.candidates.entries()) {
      if (seenCandidates.has(candidate)) {
        ctx.addIssue({
          code: "custom",
          path: ["candidates", index],
          message: `Duplicate candidate profile "${candidate}".`,
        });
        continue;
      }
      seenCandidates.add(candidate);
    }
    if (role.require !== undefined) {
      const seenRequirements = new Set<string>();
      for (const [index, requirement] of role.require.entries()) {
        if (seenRequirements.has(requirement)) {
          ctx.addIssue({
            code: "custom",
            path: ["require", index],
            message: `Duplicate capability requirement "${requirement}".`,
          });
          continue;
        }
        seenRequirements.add(requirement);
      }
    }
  });

export type ModelRole = z.infer<typeof modelRoleSchema>;

/** Returns a role's fallback policy, defaulting to `before-pin`. */
export function resolveRoleFallbackPolicy(
  role: Pick<ModelRole, "fallback">,
): RoleFallbackPolicy {
  return role.fallback ?? DEFAULT_ROLE_FALLBACK;
}

export interface ProviderConnectionConfig {
  readonly adapter: string;
  readonly baseURL: string;
  readonly apiKeyEnv: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly auth?: unknown;
  readonly timeouts: ProviderTimeoutsPolicy;
  readonly retry: ProviderRetryPolicy;
  readonly limits: ProviderLimitsPolicy;
  readonly circuitBreaker: ProviderCircuitBreakerPolicy;
  /** Adapter-validated adapter-specific fields for provider construction. */
  readonly fields: object;
}

export interface ProviderConfig {
  readonly providers: Readonly<Record<string, ProviderConnectionConfig>>;
  readonly models: Readonly<Record<string, ModelProfile>>;
  readonly roles: Readonly<Record<string, ModelRole>>;
}

export type ProviderConfigWarningCode =
  | "legacy_profile_normalized"
  | "legacy_role_normalized"
  | "legacy_env_normalized";

export interface ProviderConfigWarning {
  readonly code: ProviderConfigWarningCode;
  readonly path: string;
  readonly message: string;
}

export interface NormalizeProviderConfigOptions {
  /** Explicit adapter registry; defaults to the Stage 3 built-in registry. */
  registry?: import("../adapters/registry.js").ProviderAdapterRegistry;
  /** Environment used for legacy MINI_AGENT_* aliases. */
  env?: Record<string, string | undefined>;
}

export interface NormalizedProviderConfigResult {
  readonly config: ProviderConfig;
  readonly warnings: readonly ProviderConfigWarning[];
}

export type { CapabilityOverrides, GenerationOptions };
