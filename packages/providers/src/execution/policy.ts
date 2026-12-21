import { ConfigError } from "@mini-agent/core";

export interface ProviderTimeoutsPolicy {
  /** Time from request start until response headers arrive. */
  headersTimeoutMs: number;
  /** Maximum provider silence while awaiting stream reads/events. */
  idleTimeoutMs: number;
  /** Wall-clock limit for one transport attempt. */
  totalTimeoutMs: number;
}

export interface ProviderRetryPolicy {
  /** Total attempts including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  maxRetryAfterMs: number;
}

export interface ProviderRateLimitPolicy {
  maxRequests: number;
  windowMs: number;
}

export interface ProviderLimitsPolicy {
  maxConcurrent: number;
  maxQueued: number;
  /** `null` explicitly disables sliding-window rate limiting. */
  rateLimit: ProviderRateLimitPolicy | null;
}

export interface ProviderCircuitBreakerPolicy {
  failureThreshold: number;
  cooldownMs: number;
  halfOpenMaxProbes: number;
}

export interface ProviderExecutionPolicy {
  timeouts: ProviderTimeoutsPolicy;
  retry: ProviderRetryPolicy;
  limits: ProviderLimitsPolicy;
  circuitBreaker: ProviderCircuitBreakerPolicy;
}

/** Lifts a full connection execution policy into per-call policy overrides. */
export function providerConnectionExecutionPolicyInput(
  connection: ProviderExecutionPolicy,
): ProviderExecutionPolicyInput {
  return {
    timeouts: connection.timeouts,
    retry: connection.retry,
    limits: connection.limits,
    circuitBreaker: connection.circuitBreaker,
  };
}

export interface ProviderRateLimitPolicyInput {
  maxRequests?: number;
  windowMs?: number;
}

export interface ProviderLimitsPolicyInput {
  maxConcurrent?: number;
  maxQueued?: number;
  rateLimit?: ProviderRateLimitPolicyInput | null;
}

export interface ProviderExecutionPolicyInput {
  timeouts?: Partial<ProviderTimeoutsPolicy>;
  retry?: Partial<ProviderRetryPolicy>;
  limits?: ProviderLimitsPolicyInput;
  circuitBreaker?: Partial<ProviderCircuitBreakerPolicy>;
}

const DEFAULT_TIMEOUTS: ProviderTimeoutsPolicy = Object.freeze({
  headersTimeoutMs: 30_000,
  idleTimeoutMs: 60_000,
  totalTimeoutMs: 600_000,
});

const DEFAULT_RETRY: ProviderRetryPolicy = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  maxRetryAfterMs: 30_000,
});

const DEFAULT_RATE_LIMIT: ProviderRateLimitPolicy = Object.freeze({
  maxRequests: 60,
  windowMs: 60_000,
});

const DEFAULT_LIMITS: ProviderLimitsPolicy = Object.freeze({
  maxConcurrent: 8,
  maxQueued: 256,
  rateLimit: DEFAULT_RATE_LIMIT,
});

const DEFAULT_CIRCUIT_BREAKER: ProviderCircuitBreakerPolicy = Object.freeze({
  failureThreshold: 5,
  cooldownMs: 30_000,
  halfOpenMaxProbes: 1,
});

export const DEFAULT_PROVIDER_EXECUTION_POLICY: ProviderExecutionPolicy =
  Object.freeze({
    timeouts: DEFAULT_TIMEOUTS,
    retry: DEFAULT_RETRY,
    limits: DEFAULT_LIMITS,
    circuitBreaker: DEFAULT_CIRCUIT_BREAKER,
  });

/**
 * Resolves a complete execution policy from defaults and optional overrides.
 * Invalid values fail closed with `ConfigError`.
 */
export function resolveProviderExecutionPolicy(
  overrides: ProviderExecutionPolicyInput = {},
): ProviderExecutionPolicy {
  return mergeProviderExecutionPolicy(
    DEFAULT_PROVIDER_EXECUTION_POLICY,
    overrides,
  );
}

/**
 * Merges validated overrides onto a complete base policy. `rateLimit: null`
 * disables rate limiting; partial rate-limit objects keep unspecified base
 * fields (falling back to defaults when the base rate limit is disabled).
 */
export function mergeProviderExecutionPolicy(
  base: ProviderExecutionPolicy,
  overrides: ProviderExecutionPolicyInput = {},
): ProviderExecutionPolicy {
  const normalizedBase = normalizeFullPolicy(base);
  const patch = readRecord(overrides, "(policy)");

  const timeoutsPatch = readNestedRecord(patch.timeouts, "timeouts");
  const retryPatch = readNestedRecord(patch.retry, "retry");
  const limitsPatch = readNestedRecord(patch.limits, "limits");
  const breakerPatch = readNestedRecord(patch.circuitBreaker, "circuitBreaker");

  const timeouts: ProviderTimeoutsPolicy = {
    headersTimeoutMs: readPositiveInteger(
      timeoutsPatch.headersTimeoutMs,
      "timeouts.headersTimeoutMs",
      normalizedBase.timeouts.headersTimeoutMs,
    ),
    idleTimeoutMs: readPositiveInteger(
      timeoutsPatch.idleTimeoutMs,
      "timeouts.idleTimeoutMs",
      normalizedBase.timeouts.idleTimeoutMs,
    ),
    totalTimeoutMs: readPositiveInteger(
      timeoutsPatch.totalTimeoutMs,
      "timeouts.totalTimeoutMs",
      normalizedBase.timeouts.totalTimeoutMs,
    ),
  };

  const retry: ProviderRetryPolicy = {
    maxAttempts: readPositiveInteger(
      retryPatch.maxAttempts,
      "retry.maxAttempts",
      normalizedBase.retry.maxAttempts,
    ),
    baseDelayMs: readNonNegativeInteger(
      retryPatch.baseDelayMs,
      "retry.baseDelayMs",
      normalizedBase.retry.baseDelayMs,
    ),
    maxDelayMs: readNonNegativeInteger(
      retryPatch.maxDelayMs,
      "retry.maxDelayMs",
      normalizedBase.retry.maxDelayMs,
    ),
    maxRetryAfterMs: readNonNegativeInteger(
      retryPatch.maxRetryAfterMs,
      "retry.maxRetryAfterMs",
      normalizedBase.retry.maxRetryAfterMs,
    ),
  };

  const rateLimit = resolveRateLimit(
    limitsPatch.rateLimit,
    normalizedBase.limits.rateLimit,
  );
  const limits: ProviderLimitsPolicy = {
    maxConcurrent: readPositiveInteger(
      limitsPatch.maxConcurrent,
      "limits.maxConcurrent",
      normalizedBase.limits.maxConcurrent,
    ),
    maxQueued: readNonNegativeInteger(
      limitsPatch.maxQueued,
      "limits.maxQueued",
      normalizedBase.limits.maxQueued,
    ),
    rateLimit,
  };

  const circuitBreaker: ProviderCircuitBreakerPolicy = {
    failureThreshold: readPositiveInteger(
      breakerPatch.failureThreshold,
      "circuitBreaker.failureThreshold",
      normalizedBase.circuitBreaker.failureThreshold,
    ),
    cooldownMs: readNonNegativeInteger(
      breakerPatch.cooldownMs,
      "circuitBreaker.cooldownMs",
      normalizedBase.circuitBreaker.cooldownMs,
    ),
    halfOpenMaxProbes: readPositiveInteger(
      breakerPatch.halfOpenMaxProbes,
      "circuitBreaker.halfOpenMaxProbes",
      normalizedBase.circuitBreaker.halfOpenMaxProbes,
    ),
  };

  return { timeouts, retry, limits, circuitBreaker };
}

export interface ProviderRetryDelayInput {
  baseDelayMs: number;
  maxDelayMs: number;
}

/**
 * Computes the exponential backoff with jitter after failed attempt `n`
 * (1-based): `base = min(maxDelayMs, baseDelayMs * 2^(n-1))`,
 * `jitter = floor(randomValue * baseDelayMs)`,
 * `wait = min(maxDelayMs, base + jitter)`. A zero base delay yields zero wait.
 */
export function computeProviderRetryDelay(
  retry: ProviderRetryDelayInput,
  failedAttempt: number,
  randomValue: number,
): number {
  if (!Number.isInteger(failedAttempt) || failedAttempt < 1) {
    throw new RangeError("failedAttempt must be a positive integer.");
  }
  const baseDelayMs = Math.max(0, retry.baseDelayMs);
  const maxDelayMs = Math.max(0, retry.maxDelayMs);
  const exponential = baseDelayMs * 2 ** (failedAttempt - 1);
  const base = Math.min(maxDelayMs, exponential);
  const random = Number.isFinite(randomValue) ? Math.max(0, randomValue) : 0;
  const jitter = Math.floor(random * baseDelayMs);
  return Math.min(maxDelayMs, base + jitter);
}

function resolveRateLimit(
  override: unknown,
  base: ProviderRateLimitPolicy | null,
): ProviderRateLimitPolicy | null {
  if (override === null) {
    return null;
  }
  if (override === undefined) {
    return base === null ? null : { ...base };
  }
  const record = readRecord(override, "limits.rateLimit");
  const fallback = base ?? DEFAULT_RATE_LIMIT;
  return {
    maxRequests: readPositiveInteger(
      record.maxRequests,
      "limits.rateLimit.maxRequests",
      fallback.maxRequests,
    ),
    windowMs: readPositiveInteger(
      record.windowMs,
      "limits.rateLimit.windowMs",
      fallback.windowMs,
    ),
  };
}

function normalizeFullPolicy(
  policy: ProviderExecutionPolicy,
): ProviderExecutionPolicy {
  const record = readRecord(policy, "(policy)");
  const timeouts = readRecord(record.timeouts, "timeouts");
  const retry = readRecord(record.retry, "retry");
  const limits = readRecord(record.limits, "limits");
  const breaker = readRecord(record.circuitBreaker, "circuitBreaker");
  return {
    timeouts: {
      headersTimeoutMs: requirePositiveInteger(
        timeouts.headersTimeoutMs,
        "timeouts.headersTimeoutMs",
      ),
      idleTimeoutMs: requirePositiveInteger(
        timeouts.idleTimeoutMs,
        "timeouts.idleTimeoutMs",
      ),
      totalTimeoutMs: requirePositiveInteger(
        timeouts.totalTimeoutMs,
        "timeouts.totalTimeoutMs",
      ),
    },
    retry: {
      maxAttempts: requirePositiveInteger(
        retry.maxAttempts,
        "retry.maxAttempts",
      ),
      baseDelayMs: requireNonNegativeInteger(
        retry.baseDelayMs,
        "retry.baseDelayMs",
      ),
      maxDelayMs: requireNonNegativeInteger(
        retry.maxDelayMs,
        "retry.maxDelayMs",
      ),
      maxRetryAfterMs: requireNonNegativeInteger(
        retry.maxRetryAfterMs,
        "retry.maxRetryAfterMs",
      ),
    },
    limits: {
      maxConcurrent: requirePositiveInteger(
        limits.maxConcurrent,
        "limits.maxConcurrent",
      ),
      maxQueued: requireNonNegativeInteger(
        limits.maxQueued,
        "limits.maxQueued",
      ),
      rateLimit:
        limits.rateLimit === null ? null : normalizeRateLimit(limits.rateLimit),
    },
    circuitBreaker: {
      failureThreshold: requirePositiveInteger(
        breaker.failureThreshold,
        "circuitBreaker.failureThreshold",
      ),
      cooldownMs: requireNonNegativeInteger(
        breaker.cooldownMs,
        "circuitBreaker.cooldownMs",
      ),
      halfOpenMaxProbes: requirePositiveInteger(
        breaker.halfOpenMaxProbes,
        "circuitBreaker.halfOpenMaxProbes",
      ),
    },
  };
}

function normalizeRateLimit(value: unknown): ProviderRateLimitPolicy {
  const record = readRecord(value, "limits.rateLimit");
  return {
    maxRequests: requirePositiveInteger(
      record.maxRequests,
      "limits.rateLimit.maxRequests",
    ),
    windowMs: requirePositiveInteger(
      record.windowMs,
      "limits.rateLimit.windowMs",
    ),
  };
}

function readRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      `Invalid provider execution policy at ${path}: expected an object.`,
    );
  }
  return value as Record<string, unknown>;
}

function readNestedRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  return readRecord(value, path);
}

function readPositiveInteger(
  value: unknown,
  path: string,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  return requirePositiveInteger(value, path);
}

function requirePositiveInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ConfigError(
      `Invalid provider execution policy at ${path}: expected a positive integer.`,
    );
  }
  return value;
}

function readNonNegativeInteger(
  value: unknown,
  path: string,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  return requireNonNegativeInteger(value, path);
}

function requireNonNegativeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ConfigError(
      `Invalid provider execution policy at ${path}: expected a non-negative integer.`,
    );
  }
  return value;
}
