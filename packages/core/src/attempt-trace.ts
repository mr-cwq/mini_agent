import { z } from "zod";
import {
  PROVIDER_ERROR_CATEGORIES,
  type ProviderErrorCategory,
  type RedactionOptions,
  sanitizeProviderErrorText,
  sanitizeProviderRequestId,
} from "./errors.js";
import {
  MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS,
  MAX_PROVIDER_ATTEMPT_TRACE_BYTES,
  MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS,
  MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES,
  MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES,
  MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH,
  MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
  PROVIDER_ATTEMPT_TRACE_HEAD_ATTEMPTS,
  PROVIDER_ATTEMPT_TRACE_TAIL_ATTEMPTS,
} from "./limits.js";
import { formatZodIssues, usageSchema } from "./provider-schemas.js";
import type { Usage } from "./types.js";
import { type UsageCost, validateUsageCost } from "./usage.js";

export const PROVIDER_ATTEMPT_TRACE_OPERATIONS = ["stream"] as const;

export type ProviderAttemptTraceOperation =
  (typeof PROVIDER_ATTEMPT_TRACE_OPERATIONS)[number];

export const PROVIDER_ATTEMPT_TRACE_OUTCOMES = [
  "success",
  "error",
  "aborted",
] as const;

export type ProviderAttemptTraceOutcome =
  (typeof PROVIDER_ATTEMPT_TRACE_OUTCOMES)[number];

export const PROVIDER_ATTEMPT_TRACE_ATTEMPT_OUTCOMES = [
  "success",
  "error",
] as const;

export type ProviderAttemptTraceAttemptOutcome =
  (typeof PROVIDER_ATTEMPT_TRACE_ATTEMPT_OUTCOMES)[number];

export const PROVIDER_ATTEMPT_TRACE_DECISIONS = [
  "completed",
  "retry",
  "fallback",
  "fail",
  "fail_fast",
  "breaker_open",
  "queue_full",
  "aborted",
] as const;

export type ProviderAttemptTraceDecision =
  (typeof PROVIDER_ATTEMPT_TRACE_DECISIONS)[number];

export const PROVIDER_ATTEMPT_TRACE_FILTER_REASONS = [
  "capability",
  "modality",
  "context_window",
  "budget",
  "health",
] as const;

export type ProviderAttemptTraceFilterReason =
  (typeof PROVIDER_ATTEMPT_TRACE_FILTER_REASONS)[number];

/** One bounded transport-attempt entry within a logical-call trace. */
export interface ProviderAttemptTraceAttempt {
  /** Candidate model profile that was attempted. */
  profile: string;
  connection: string;
  adapter: string;
  model: string;
  /** 1-based transport attempt number within the candidate attempt. */
  attempt: number;
  outcome: ProviderAttemptTraceAttemptOutcome;
  category?: ProviderErrorCategory;
  status?: number;
  retryable?: boolean;
  decision: ProviderAttemptTraceDecision;
  /** Wait before the next attempt when the decision is `retry`. */
  waitMs?: number;
  /** Sanitized, bounded upstream request id when reported. */
  requestId?: string;
  latencyMs: number;
  usage?: Usage;
  cost?: UsageCost;
}

/** One candidate excluded before any provider request was attempted. */
export interface ProviderAttemptTraceFilteredEntry {
  profile: string;
  reason: ProviderAttemptTraceFilterReason;
  missingCapabilities?: string[];
}

/**
 * Provider-neutral attempt trace for one logical model call. It is a
 * sanitized audit fact: no prompts, response bodies, headers, or raw error
 * messages are representable in this shape.
 */
export interface ProviderAttemptTrace {
  callId: string;
  /** Optional model role that selected the candidate chain. */
  role?: string;
  operation: ProviderAttemptTraceOperation;
  outcome: ProviderAttemptTraceOutcome;
  durationMs: number;
  /** Aggregate usage across every attempt in the logical call. */
  usage: Usage;
  /** Aggregate cost groups, at most one entry per currency. */
  costs: UsageCost[];
  attempts: ProviderAttemptTraceAttempt[];
  filtered: ProviderAttemptTraceFilteredEntry[];
  /** Total attempts before bounded trimming, including dropped attempts. */
  attemptCount: number;
  /** Total filtered candidates before bounded trimming. */
  filteredCount?: number;
  /** True when attempts, filtered entries, costs, or fields were trimmed. */
  truncated: boolean;
}

export interface NormalizeProviderAttemptTraceOptions
  extends RedactionOptions {}

export type ProviderAttemptTraceValidationResult =
  { ok: true; trace: ProviderAttemptTrace } | { ok: false; issues: string[] };

const nonNegativeSafeIntSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);
const positiveSafeIntSchema = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER);
const nonNegativeFiniteSchema = z.number().finite().min(0);
const statusSchema = z.number().int().min(0).max(999);

function hasNonPrintableCharacters(value: string): boolean {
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

function boundedTraceStringSchema(max: number, label: string) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.trim().length > 0,
      `${label} must be a non-blank string`,
    )
    .refine(
      (value) => !hasNonPrintableCharacters(value),
      `${label} must contain printable characters without control characters`,
    );
}

const requestIdSchema = boundedTraceStringSchema(
  MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH,
  "requestId",
);

const usageCostSchema = z
  .strictObject({
    currency: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "currency",
    ),
    inputMicros: nonNegativeSafeIntSchema,
    outputMicros: nonNegativeSafeIntSchema,
    cacheReadMicros: nonNegativeSafeIntSchema,
    cacheWriteMicros: nonNegativeSafeIntSchema,
    totalMicros: nonNegativeSafeIntSchema,
  })
  .superRefine((cost, ctx) => {
    try {
      validateUsageCost(cost);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message:
          error instanceof Error ? error.message : "Invalid usage cost group.",
        path: [],
      });
    }
  });

/** Canonical schema for one normalized attempt entry. */
export const providerAttemptTraceAttemptSchema: z.ZodType<ProviderAttemptTraceAttempt> =
  z.strictObject({
    profile: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "profile",
    ),
    connection: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "connection",
    ),
    adapter: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "adapter",
    ),
    model: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "model",
    ),
    attempt: positiveSafeIntSchema,
    outcome: z.enum(PROVIDER_ATTEMPT_TRACE_ATTEMPT_OUTCOMES),
    category: z.enum(PROVIDER_ERROR_CATEGORIES).optional(),
    status: statusSchema.optional(),
    retryable: z.boolean().optional(),
    decision: z.enum(PROVIDER_ATTEMPT_TRACE_DECISIONS),
    waitMs: nonNegativeFiniteSchema.optional(),
    requestId: requestIdSchema.optional(),
    latencyMs: nonNegativeFiniteSchema,
    usage: usageSchema.optional(),
    cost: usageCostSchema.optional(),
  });

/** Canonical schema for one pre-attempt candidate filter entry. */
export const providerAttemptTraceFilteredEntrySchema: z.ZodType<ProviderAttemptTraceFilteredEntry> =
  z.strictObject({
    profile: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "profile",
    ),
    reason: z.enum(PROVIDER_ATTEMPT_TRACE_FILTER_REASONS),
    missingCapabilities: z
      .array(
        boundedTraceStringSchema(
          MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
          "missingCapabilities",
        ),
      )
      .max(MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES)
      .optional(),
  });

const providerAttemptTraceCanonicalShape = z
  .strictObject({
    callId: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "callId",
    ),
    role: boundedTraceStringSchema(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "role",
    ).optional(),
    operation: z.enum(PROVIDER_ATTEMPT_TRACE_OPERATIONS),
    outcome: z.enum(PROVIDER_ATTEMPT_TRACE_OUTCOMES),
    durationMs: nonNegativeFiniteSchema,
    usage: usageSchema,
    costs: z.array(usageCostSchema).max(MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS),
    attempts: z
      .array(providerAttemptTraceAttemptSchema)
      .max(MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS),
    filtered: z
      .array(providerAttemptTraceFilteredEntrySchema)
      .max(MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES),
    attemptCount: nonNegativeSafeIntSchema,
    filteredCount: nonNegativeSafeIntSchema.optional(),
    truncated: z.boolean(),
  })
  .superRefine((trace, ctx) => {
    const totalFiltered = trace.filteredCount ?? trace.filtered.length;
    const seenCurrencies = new Set<string>();
    trace.costs.forEach((cost, index) => {
      if (seenCurrencies.has(cost.currency)) {
        ctx.addIssue({
          code: "custom",
          path: ["costs", index, "currency"],
          message: "cost groups must have unique currencies",
        });
      }
      seenCurrencies.add(cost.currency);
    });
    if (trace.attemptCount < trace.attempts.length) {
      ctx.addIssue({
        code: "custom",
        path: ["attemptCount"],
        message: "attemptCount must be at least the number of attempts",
      });
    }
    if (totalFiltered < trace.filtered.length) {
      ctx.addIssue({
        code: "custom",
        path: ["filteredCount"],
        message:
          "filteredCount must be at least the number of filtered entries",
      });
    }
    if (
      (trace.attemptCount > trace.attempts.length ||
        totalFiltered > trace.filtered.length) &&
      !trace.truncated
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["truncated"],
        message: "truncated must be true when entries were omitted",
      });
    }
    if (
      providerAttemptTraceByteLength(trace) > MAX_PROVIDER_ATTEMPT_TRACE_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: `serialized attempt trace exceeds ${MAX_PROVIDER_ATTEMPT_TRACE_BYTES} bytes`,
      });
    }
  });

/** Canonical schema for one normalized logical-call attempt trace. */
export const providerAttemptTraceSchema: z.ZodType<ProviderAttemptTrace> =
  providerAttemptTraceCanonicalShape;

/** Serialized UTF-8 byte length of one trace, or Infinity when unserializable. */
export function providerAttemptTraceByteLength(trace: unknown): number {
  try {
    const serialized = JSON.stringify(trace);
    return serialized === undefined
      ? Number.POSITIVE_INFINITY
      : Buffer.byteLength(serialized, "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// Input schemas are intentionally non-strict for unknown keys: normalization
// keeps only the whitelisted trace fields, so extra prompt/body/header/error
// content can never survive into a normalized or serialized trace.
const traceCostInputSchema = z.object({
  currency: z.string(),
  inputMicros: nonNegativeSafeIntSchema,
  outputMicros: nonNegativeSafeIntSchema,
  cacheReadMicros: nonNegativeSafeIntSchema,
  cacheWriteMicros: nonNegativeSafeIntSchema,
  totalMicros: nonNegativeSafeIntSchema,
});

const attemptInputSchema = z.object({
  profile: z.string(),
  connection: z.string(),
  adapter: z.string(),
  model: z.string(),
  attempt: positiveSafeIntSchema,
  outcome: z.enum(PROVIDER_ATTEMPT_TRACE_ATTEMPT_OUTCOMES),
  category: z.enum(PROVIDER_ERROR_CATEGORIES).optional(),
  status: statusSchema.optional(),
  retryable: z.boolean().optional(),
  decision: z.enum(PROVIDER_ATTEMPT_TRACE_DECISIONS),
  waitMs: z.number().finite().optional(),
  requestId: z.string().optional(),
  latencyMs: z.number().finite(),
  usage: usageSchema.optional(),
  cost: traceCostInputSchema.optional(),
});

const filteredEntryInputSchema = z.object({
  profile: z.string(),
  reason: z.enum(PROVIDER_ATTEMPT_TRACE_FILTER_REASONS),
  missingCapabilities: z.array(z.string()).optional(),
});

const providerAttemptTraceInputSchema = z.object({
  callId: z.string(),
  role: z.string().optional(),
  operation: z.enum(PROVIDER_ATTEMPT_TRACE_OPERATIONS),
  outcome: z.enum(PROVIDER_ATTEMPT_TRACE_OUTCOMES),
  durationMs: z.number().finite(),
  usage: usageSchema,
  costs: z.array(traceCostInputSchema).optional(),
  attempts: z.array(attemptInputSchema),
  filtered: z.array(filteredEntryInputSchema).optional(),
  attemptCount: nonNegativeSafeIntSchema.optional(),
  filteredCount: nonNegativeSafeIntSchema.optional(),
  truncated: z.boolean().optional(),
});

/**
 * Runtime validation for a canonical attempt trace. Unlike normalization this
 * does not trim or sanitize; it fails closed on unknown fields, out-of-bounds
 * values, malformed costs, or an oversized serialized trace.
 */
export function validateProviderAttemptTrace(
  value: unknown,
): ProviderAttemptTrace {
  const parsed = providerAttemptTraceSchema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError(
      `Invalid provider attempt trace: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

/** Non-throwing validation result for untrusted persisted/external traces. */
export function validateProviderAttemptTraceResult(
  value: unknown,
): ProviderAttemptTraceValidationResult {
  const parsed = providerAttemptTraceSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      issues: formatZodIssues(parsed.error.issues).split("; "),
    };
  }
  return { ok: true, trace: parsed.data };
}

/**
 * Normalizes an untrusted attempt trace: whitelists fields, sanitizes and
 * bounds strings, enforces entry caps, merges cost groups per currency,
 * records truncation facts, and trims oldest attempts until the serialized
 * trace fits the 16 KiB cap while keeping at least the final attempt.
 */
export function normalizeProviderAttemptTrace(
  value: unknown,
  options: NormalizeProviderAttemptTraceOptions = {},
): ProviderAttemptTrace {
  const parsed = providerAttemptTraceInputSchema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError(
      `Invalid provider attempt trace: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  const input = parsed.data;
  const knownSecrets = options.knownSecrets ?? [];
  let truncated = input.truncated === true;

  const normalizedAttempts = input.attempts.map((attempt) =>
    normalizeAttempt(attempt, knownSecrets),
  );
  let attempts = normalizedAttempts;
  if (attempts.length > MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS) {
    attempts = [
      ...attempts.slice(0, PROVIDER_ATTEMPT_TRACE_HEAD_ATTEMPTS),
      ...attempts.slice(attempts.length - PROVIDER_ATTEMPT_TRACE_TAIL_ATTEMPTS),
    ];
    truncated = true;
  }
  const attemptCount = Math.max(
    input.attemptCount ?? normalizedAttempts.length,
    normalizedAttempts.length,
  );
  if (attemptCount > attempts.length) {
    truncated = true;
  }

  const normalizedFiltered = (input.filtered ?? []).map((entry) => {
    const result = normalizeFilteredEntry(entry, knownSecrets);
    if (result.missingCapabilitiesTruncated) {
      truncated = true;
    }
    return result.entry;
  });
  let filtered = normalizedFiltered;
  if (filtered.length > MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES) {
    filtered = [
      ...filtered.slice(0, PROVIDER_ATTEMPT_TRACE_HEAD_ATTEMPTS),
      ...filtered.slice(filtered.length - PROVIDER_ATTEMPT_TRACE_TAIL_ATTEMPTS),
    ];
    truncated = true;
  }
  const filteredCount =
    input.filteredCount === undefined
      ? undefined
      : Math.max(input.filteredCount, normalizedFiltered.length);
  if (filteredCount !== undefined && filteredCount > filtered.length) {
    truncated = true;
  }

  let costs = mergeCostGroups(input.costs ?? [], knownSecrets);
  if (costs.length > MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS) {
    costs = costs.slice(0, MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS);
    truncated = true;
  }

  const callId = requiredTraceString(
    input.callId,
    MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
    "callId",
    knownSecrets,
  );
  const role =
    input.role === undefined
      ? undefined
      : optionalTraceString(
          input.role,
          MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
          knownSecrets,
        );

  let trace: ProviderAttemptTrace = {
    callId,
    ...(role === undefined ? {} : { role }),
    operation: input.operation,
    outcome: input.outcome,
    durationMs: Math.max(0, input.durationMs),
    usage: { ...input.usage },
    costs,
    attempts,
    filtered,
    attemptCount,
    ...(filteredCount === undefined ? {} : { filteredCount }),
    truncated,
  };

  trace = trimSerializedTrace(trace);
  return validateProviderAttemptTrace(trace);
}

/** Tolerant parser returning undefined instead of throwing on invalid input. */
export function parseProviderAttemptTrace(
  value: unknown,
  options: NormalizeProviderAttemptTraceOptions = {},
): ProviderAttemptTrace | undefined {
  try {
    return normalizeProviderAttemptTrace(value, options);
  } catch {
    return undefined;
  }
}

/**
 * Normalizes and serializes an attempt trace as canonical JSON. The returned
 * UTF-8 string is guaranteed to fit within the 16 KiB trace bound.
 */
export function serializeProviderAttemptTrace(
  value: unknown,
  options: NormalizeProviderAttemptTraceOptions = {},
): string {
  const trace = normalizeProviderAttemptTrace(value, options);
  const serialized = JSON.stringify(trace);
  if (
    Buffer.byteLength(serialized, "utf8") > MAX_PROVIDER_ATTEMPT_TRACE_BYTES
  ) {
    throw new RangeError(
      `Serialized provider attempt trace exceeds ${MAX_PROVIDER_ATTEMPT_TRACE_BYTES} bytes.`,
    );
  }
  return serialized;
}

function normalizeAttempt(
  attempt: z.infer<typeof attemptInputSchema>,
  knownSecrets: readonly string[],
): ProviderAttemptTraceAttempt {
  const normalized: ProviderAttemptTraceAttempt = {
    profile: requiredTraceString(
      attempt.profile,
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "profile",
      knownSecrets,
    ),
    connection: requiredTraceString(
      attempt.connection,
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "connection",
      knownSecrets,
    ),
    adapter: requiredTraceString(
      attempt.adapter,
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "adapter",
      knownSecrets,
    ),
    model: requiredTraceString(
      attempt.model,
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "model",
      knownSecrets,
    ),
    attempt: attempt.attempt,
    outcome: attempt.outcome,
    decision: attempt.decision,
    latencyMs: Math.max(0, attempt.latencyMs),
  };
  if (attempt.category !== undefined) {
    normalized.category = attempt.category;
  }
  if (attempt.status !== undefined) {
    normalized.status = attempt.status;
  }
  if (attempt.retryable !== undefined) {
    normalized.retryable = attempt.retryable;
  }
  if (attempt.waitMs !== undefined) {
    normalized.waitMs = Math.max(0, attempt.waitMs);
  }
  if (attempt.requestId !== undefined) {
    const requestId = sanitizeProviderRequestId(attempt.requestId, {
      knownSecrets,
    });
    if (requestId !== undefined) {
      normalized.requestId = requestId;
    }
  }
  if (attempt.usage !== undefined) {
    normalized.usage = { ...attempt.usage };
  }
  if (attempt.cost !== undefined) {
    normalized.cost = normalizeCost(attempt.cost, knownSecrets);
  }
  return normalized;
}

function normalizeFilteredEntry(
  entry: z.infer<typeof filteredEntryInputSchema>,
  knownSecrets: readonly string[],
): {
  entry: ProviderAttemptTraceFilteredEntry;
  missingCapabilitiesTruncated: boolean;
} {
  const normalized: ProviderAttemptTraceFilteredEntry = {
    profile: requiredTraceString(
      entry.profile,
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "profile",
      knownSecrets,
    ),
    reason: entry.reason,
  };
  let missingCapabilitiesTruncated = false;
  if (entry.missingCapabilities !== undefined) {
    const names: string[] = [];
    for (const rawName of entry.missingCapabilities) {
      const name = optionalTraceString(
        rawName,
        MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
        knownSecrets,
      );
      if (name !== undefined) {
        names.push(name);
      }
    }
    if (names.length > MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES) {
      missingCapabilitiesTruncated = true;
      names.length = MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES;
    }
    if (names.length > 0) {
      normalized.missingCapabilities = names;
    }
  }
  return { entry: normalized, missingCapabilitiesTruncated };
}

function normalizeCost(
  cost: z.infer<typeof traceCostInputSchema>,
  knownSecrets: readonly string[],
): UsageCost {
  const normalized: UsageCost = {
    currency: requiredTraceString(
      cost.currency,
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      "currency",
      knownSecrets,
    ),
    inputMicros: cost.inputMicros,
    outputMicros: cost.outputMicros,
    cacheReadMicros: cost.cacheReadMicros,
    cacheWriteMicros: cost.cacheWriteMicros,
    totalMicros: cost.totalMicros,
  };
  try {
    validateUsageCost(normalized);
  } catch (error) {
    throw new TypeError(
      `Invalid provider attempt trace cost: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return normalized;
}

function mergeCostGroups(
  costs: readonly z.infer<typeof traceCostInputSchema>[],
  knownSecrets: readonly string[],
): UsageCost[] {
  const byCurrency = new Map<string, UsageCost>();
  const order: string[] = [];
  for (const rawCost of costs) {
    const cost = normalizeCost(rawCost, knownSecrets);
    const existing = byCurrency.get(cost.currency);
    if (existing === undefined) {
      byCurrency.set(cost.currency, cost);
      order.push(cost.currency);
      continue;
    }
    const merged: UsageCost = {
      currency: existing.currency,
      inputMicros: addSafeMicros(existing.inputMicros, cost.inputMicros),
      outputMicros: addSafeMicros(existing.outputMicros, cost.outputMicros),
      cacheReadMicros: addSafeMicros(
        existing.cacheReadMicros,
        cost.cacheReadMicros,
      ),
      cacheWriteMicros: addSafeMicros(
        existing.cacheWriteMicros,
        cost.cacheWriteMicros,
      ),
      totalMicros: addSafeMicros(existing.totalMicros, cost.totalMicros),
    };
    try {
      validateUsageCost(merged);
    } catch (error) {
      throw new TypeError(
        `Invalid provider attempt trace cost: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    byCurrency.set(cost.currency, merged);
  }
  return order.map((currency) => byCurrency.get(currency) as UsageCost);
}

function addSafeMicros(left: number, right: number): number {
  const sum = BigInt(left) + BigInt(right);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      "Provider attempt trace cost exceeds the maximum safe integer micro-unit value.",
    );
  }
  return Number(sum);
}

function trimSerializedTrace(
  initial: ProviderAttemptTrace,
): ProviderAttemptTrace {
  let trace = initial;
  const needsTrim = (): boolean =>
    providerAttemptTraceByteLength(trace) > MAX_PROVIDER_ATTEMPT_TRACE_BYTES;

  while (needsTrim() && trace.attempts.length > 1) {
    trace = {
      ...trace,
      attempts: trace.attempts.slice(1),
      truncated: true,
    };
  }
  while (needsTrim() && trace.filtered.length > 0) {
    trace = {
      ...trace,
      filtered: trace.filtered.slice(1),
      truncated: true,
    };
  }
  while (needsTrim() && trace.costs.length > 0) {
    trace = {
      ...trace,
      costs: trace.costs.slice(0, -1),
      truncated: true,
    };
  }
  if (needsTrim()) {
    throw new RangeError(
      `Provider attempt trace cannot fit within ${MAX_PROVIDER_ATTEMPT_TRACE_BYTES} bytes.`,
    );
  }
  return trace;
}

function requiredTraceString(
  value: string,
  max: number,
  label: string,
  knownSecrets: readonly string[],
): string {
  const normalized = optionalTraceString(value, max, knownSecrets);
  if (normalized === undefined) {
    throw new TypeError(
      `Provider attempt trace ${label} must be a non-blank string.`,
    );
  }
  return normalized;
}

function optionalTraceString(
  value: string,
  max: number,
  knownSecrets: readonly string[],
): string | undefined {
  const sanitized = sanitizeProviderErrorText(value, { knownSecrets }).trim();
  if (sanitized === "") {
    return undefined;
  }
  return truncateTraceString(sanitized, max);
}

function truncateTraceString(value: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (value.length <= max) {
    return value;
  }
  let end = max - 1;
  const previous = value.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}…`;
}
