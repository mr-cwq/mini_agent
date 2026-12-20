import { ConfigError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import * as providers from "../index.js";
import {
  computeProviderRetryDelay,
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  mergeProviderExecutionPolicy,
  resolveProviderExecutionPolicy,
} from "./policy.js";
import { ResilientProvider } from "./provider.js";

describe("provider execution policy", () => {
  it("exposes documented defaults and re-exports from the main entry", () => {
    expect(DEFAULT_PROVIDER_EXECUTION_POLICY).toEqual({
      timeouts: {
        headersTimeoutMs: 30_000,
        idleTimeoutMs: 60_000,
        totalTimeoutMs: 600_000,
      },
      retry: {
        maxAttempts: 3,
        baseDelayMs: 500,
        maxDelayMs: 10_000,
        maxRetryAfterMs: 30_000,
      },
      limits: {
        maxConcurrent: 8,
        maxQueued: 256,
        rateLimit: { maxRequests: 60, windowMs: 60_000 },
      },
      circuitBreaker: {
        failureThreshold: 5,
        cooldownMs: 30_000,
        halfOpenMaxProbes: 1,
      },
    });
    expect(DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts).not.toBe(
      resolveProviderExecutionPolicy().timeouts,
    );
    expect(providers.DEFAULT_PROVIDER_EXECUTION_POLICY).toBe(
      DEFAULT_PROVIDER_EXECUTION_POLICY,
    );
    expect(providers.ResilientProvider).toBe(ResilientProvider);
  });

  it("merges partial overrides onto defaults without mutating them", () => {
    const resolved = resolveProviderExecutionPolicy({
      timeouts: { headersTimeoutMs: 100 },
      retry: { maxAttempts: 1, baseDelayMs: 0 },
      limits: { maxConcurrent: 2, rateLimit: { maxRequests: 10 } },
      circuitBreaker: { cooldownMs: 0 },
    });

    expect(resolved).toEqual({
      timeouts: {
        headersTimeoutMs: 100,
        idleTimeoutMs: 60_000,
        totalTimeoutMs: 600_000,
      },
      retry: {
        maxAttempts: 1,
        baseDelayMs: 0,
        maxDelayMs: 10_000,
        maxRetryAfterMs: 30_000,
      },
      limits: {
        maxConcurrent: 2,
        maxQueued: 256,
        rateLimit: { maxRequests: 10, windowMs: 60_000 },
      },
      circuitBreaker: {
        failureThreshold: 5,
        cooldownMs: 0,
        halfOpenMaxProbes: 1,
      },
    });
    expect(DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts.headersTimeoutMs).toBe(
      30_000,
    );
    expect(DEFAULT_PROVIDER_EXECUTION_POLICY.limits.maxConcurrent).toBe(8);
  });

  it("supports disabling rate limiting explicitly and overriding a disabled base", () => {
    const disabled = resolveProviderExecutionPolicy({
      limits: { rateLimit: null },
    });
    expect(disabled.limits.rateLimit).toBeNull();
    expect(disabled.limits.maxConcurrent).toBe(8);

    const merged = mergeProviderExecutionPolicy(disabled, {
      limits: { rateLimit: { maxRequests: 5 } },
    });
    expect(merged.limits.rateLimit).toEqual({
      maxRequests: 5,
      windowMs: 60_000,
    });
  });

  it("rejects invalid values with ConfigError naming the path", () => {
    const cases: Array<
      [Parameters<typeof resolveProviderExecutionPolicy>[0], RegExp]
    > = [
      [{ timeouts: { headersTimeoutMs: 0 } }, /timeouts\.headersTimeoutMs/],
      [{ timeouts: { idleTimeoutMs: -1 } }, /timeouts\.idleTimeoutMs/],
      [{ timeouts: { totalTimeoutMs: 1.5 } }, /timeouts\.totalTimeoutMs/],
      [{ retry: { maxAttempts: 0 } }, /retry\.maxAttempts/],
      [{ retry: { baseDelayMs: -1 } }, /retry\.baseDelayMs/],
      [{ retry: { maxDelayMs: Number.NaN } }, /retry\.maxDelayMs/],
      [{ retry: { maxRetryAfterMs: -1 } }, /retry\.maxRetryAfterMs/],
      [{ limits: { maxConcurrent: 0 } }, /limits\.maxConcurrent/],
      [{ limits: { maxQueued: -1 } }, /limits\.maxQueued/],
      [
        { limits: { rateLimit: { maxRequests: 0 } } },
        /limits\.rateLimit\.maxRequests/,
      ],
      [
        { limits: { rateLimit: { windowMs: 0 } } },
        /limits\.rateLimit\.windowMs/,
      ],
      [{ circuitBreaker: { failureThreshold: 0 } }, /failureThreshold/],
      [{ circuitBreaker: { cooldownMs: -1 } }, /cooldownMs/],
      [{ circuitBreaker: { halfOpenMaxProbes: 0 } }, /halfOpenMaxProbes/],
    ];

    for (const [input, pattern] of cases) {
      let caught: unknown;
      try {
        resolveProviderExecutionPolicy(input);
      } catch (error) {
        caught = error;
      }
      expect(caught, String(pattern)).toBeInstanceOf(ConfigError);
      expect((caught as Error).message, String(pattern)).toMatch(pattern);
    }
  });

  it("computes deterministic exponential backoff with jitter bounds", () => {
    const retry = { baseDelayMs: 500, maxDelayMs: 10_000 };
    expect(computeProviderRetryDelay(retry, 1, 0)).toBe(500);
    expect(computeProviderRetryDelay(retry, 1, 0.5)).toBe(750);
    expect(computeProviderRetryDelay(retry, 2, 0)).toBe(1_000);
    expect(computeProviderRetryDelay(retry, 2, 0.999)).toBe(1_499);
    expect(computeProviderRetryDelay(retry, 10, 0.5)).toBe(10_000);
    expect(
      computeProviderRetryDelay({ baseDelayMs: 0, maxDelayMs: 10_000 }, 3, 0.9),
    ).toBe(0);
    expect(
      computeProviderRetryDelay({ baseDelayMs: 500, maxDelayMs: 0 }, 1, 0.9),
    ).toBe(0);
    expect(() => computeProviderRetryDelay(retry, 0, 0.5)).toThrow(RangeError);
  });
});
