import { describe, expect, it } from "vitest";
import {
  normalizeProviderAttemptTrace,
  parseProviderAttemptTrace,
  providerAttemptTraceAttemptSchema,
  providerAttemptTraceByteLength,
  providerAttemptTraceSchema,
  serializeProviderAttemptTrace,
  validateProviderAttemptTrace,
  validateProviderAttemptTraceResult,
} from "./attempt-trace.js";
import {
  MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS,
  MAX_PROVIDER_ATTEMPT_TRACE_BYTES,
  MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES,
  MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES,
  MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH,
  MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
} from "./limits.js";

const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

function attempt(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    profile: "main",
    connection: "openai",
    adapter: "openai-compatible",
    model: "gpt-test",
    attempt: 1,
    outcome: "success",
    decision: "completed",
    latencyMs: 25,
    ...overrides,
  };
}

function cost(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    currency: "USD",
    inputMicros: 10,
    outputMicros: 5,
    cacheReadMicros: 0,
    cacheWriteMicros: 0,
    totalMicros: 15,
    ...overrides,
  };
}

function trace(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    callId: "call_1",
    operation: "stream",
    outcome: "success",
    durationMs: 30,
    usage: USAGE,
    costs: [],
    attempts: [attempt()],
    filtered: [],
    ...overrides,
  };
}

describe("provider attempt trace normalization", () => {
  it("normalizes a full logical-call trace and records derived counts", () => {
    const normalized = normalizeProviderAttemptTrace({
      ...trace({
        role: "orchestrator",
        outcome: "error",
        durationMs: 42.5,
        costs: [cost()],
        attempts: [
          attempt({
            outcome: "error",
            category: "rate_limit",
            status: 429,
            retryable: true,
            decision: "retry",
            waitMs: 100,
            requestId: "req_1",
            usage: USAGE,
            cost: cost(),
          }),
          attempt({
            attempt: 2,
            profile: "backup",
            requestId: "req_2",
            decision: "completed",
          }),
        ],
        filtered: [
          {
            profile: "slow",
            reason: "context_window",
          },
          {
            profile: "vision",
            reason: "capability",
            missingCapabilities: ["inputModalities.image"],
          },
        ],
        filteredCount: 2,
      }),
    });

    expect(normalized).toMatchObject({
      callId: "call_1",
      role: "orchestrator",
      operation: "stream",
      outcome: "error",
      durationMs: 42.5,
      usage: USAGE,
      costs: [cost()],
      attemptCount: 2,
      filteredCount: 2,
      truncated: false,
    });
    expect(normalized.attempts).toHaveLength(2);
    expect(normalized.attempts[0]).toMatchObject({
      outcome: "error",
      category: "rate_limit",
      status: 429,
      retryable: true,
      decision: "retry",
      waitMs: 100,
      requestId: "req_1",
      usage: USAGE,
      cost: cost(),
    });
    expect(normalized.filtered[1]?.missingCapabilities).toEqual([
      "inputModalities.image",
    ]);
  });

  it("drops unknown fields and sanitizes or bounds strings and request ids", () => {
    const secret = "sk-live-attempt-trace-secret-1234567890";
    const normalized = normalizeProviderAttemptTrace(
      {
        ...trace({
          callId: `call_${"c".repeat(400)}`,
          role: `role ${secret} ${"r".repeat(400)}`,
          attempts: [
            attempt({
              profile: `profile ${secret} ${"p".repeat(400)}`,
              connection: `conn https://user:pass@host.test/v1?key=${secret}`,
              adapter: `adapter\u0000${"a".repeat(400)}`,
              model: `model ${"m".repeat(400)}`,
              requestId: `req_${"x".repeat(400)}_${secret}`,
              rawError: "RAW_ERROR_BODY",
            }),
          ],
          filtered: [
            {
              profile: `filtered ${secret}`,
              reason: "capability",
              missingCapabilities: Array.from(
                { length: MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES + 4 },
                (_, index) => `cap_${index}_${"z".repeat(300)}`,
              ),
            },
          ],
          prompt: "PROMPT_SECRET_TEXT",
          responseBody: "RESPONSE_BODY_SECRET",
          headers: { authorization: "Bearer HEADER_SECRET" },
          errorMessage: "RAW_ERROR_SECRET",
        }),
      },
      { knownSecrets: [secret] },
    );

    const serialized = serializeProviderAttemptTrace(normalized);
    for (const forbidden of [
      secret,
      "PROMPT_SECRET_TEXT",
      "RESPONSE_BODY_SECRET",
      "HEADER_SECRET",
      "RAW_ERROR_SECRET",
      "RAW_ERROR_BODY",
      "user:pass",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).not.toContain("prompt");
    expect(serialized).not.toContain("headers");

    expect(Array.from(normalized.callId).length).toBeLessThanOrEqual(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
    );
    expect(Array.from(normalized.role ?? "").length).toBeLessThanOrEqual(
      MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
    );
    const entry = normalized.attempts[0];
    expect(entry).toBeDefined();
    for (const value of [
      entry?.profile ?? "",
      entry?.connection ?? "",
      entry?.adapter ?? "",
      entry?.model ?? "",
    ]) {
      expect(Array.from(value).length).toBeLessThanOrEqual(
        MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
      );
      expect(value).not.toContain("\u0000");
    }
    expect(entry?.requestId).toBeDefined();
    expect(Array.from(entry?.requestId ?? "").length).toBeLessThanOrEqual(
      MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH,
    );
    expect(normalized.filtered[0]?.missingCapabilities).toHaveLength(
      MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES,
    );
    expect(normalized.filtered[0]?.missingCapabilities?.[0]).not.toContain(
      "\u0000",
    );
    expect(normalized.truncated).toBe(true);
  });

  it("omits blank optional role and strips unknown nested entry fields", () => {
    const normalized = normalizeProviderAttemptTrace({
      ...trace({
        role: " \u0000 ",
        attempts: [attempt({ extra: "ignored" })],
      }),
    });

    expect("role" in normalized).toBe(false);
    expect("filteredCount" in normalized).toBe(false);
    expect("extra" in (normalized.attempts[0] ?? {})).toBe(false);
  });

  it("keeps the first 16 and last 16 attempts with total count and truncated flag", () => {
    const attempts = Array.from({ length: 40 }, (_, index) =>
      attempt({ attempt: index + 1, profile: `profile_${index + 1}` }),
    );

    const normalized = normalizeProviderAttemptTrace(
      trace({ attempts, attemptCount: 45 }),
    );

    expect(normalized.attempts).toHaveLength(
      MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS,
    );
    expect(normalized.attempts[0]?.profile).toBe("profile_1");
    expect(normalized.attempts[15]?.profile).toBe("profile_16");
    expect(normalized.attempts[16]?.profile).toBe("profile_25");
    expect(normalized.attempts.at(-1)?.profile).toBe("profile_40");
    expect(normalized.attemptCount).toBe(45);
    expect(normalized.truncated).toBe(true);
  });

  it("trims oldest attempts until the serialized trace fits 16 KiB and keeps the final attempt", () => {
    const attempts = Array.from({ length: 32 }, (_, index) =>
      attempt({
        attempt: index + 1,
        profile: `p${index + 1}_${"x".repeat(240)}`,
        connection: `c${index + 1}_${"x".repeat(240)}`,
        adapter: `a${index + 1}_${"x".repeat(240)}`,
        model: `m${index + 1}_${"x".repeat(240)}`,
        requestId: `r${index + 1}_${"x".repeat(120)}`,
        decision: index === 31 ? "completed" : "retry",
        usage: USAGE,
      }),
    );
    const input = trace({ attempts, attemptCount: 32 });

    const normalized = normalizeProviderAttemptTrace(input);
    const serialized = serializeProviderAttemptTrace(input);

    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
      MAX_PROVIDER_ATTEMPT_TRACE_BYTES,
    );
    expect(providerAttemptTraceByteLength(normalized)).toBeLessThanOrEqual(
      MAX_PROVIDER_ATTEMPT_TRACE_BYTES,
    );
    expect(normalized.attemptCount).toBe(32);
    expect(normalized.truncated).toBe(true);
    expect(normalized.attempts.length).toBeGreaterThanOrEqual(1);
    expect(normalized.attempts.length).toBeLessThan(32);
    expect(normalized.attempts.at(-1)).toMatchObject({
      attempt: 32,
      decision: "completed",
    });
    expect(normalized.attempts.at(-1)?.profile).toBe(attempts[31]?.profile);
    expect(JSON.parse(serialized)).toEqual(normalized);
    expect(() => validateProviderAttemptTrace(normalized)).not.toThrow();
  });

  it("bounds filtered entries and missing capability lists", () => {
    const filtered = Array.from({ length: 40 }, (_, index) => ({
      profile: `filtered_${index + 1}`,
      reason: index % 2 === 0 ? "budget" : "health",
      missingCapabilities: Array.from(
        { length: 20 },
        (_, capIndex) => `cap_${capIndex}`,
      ),
    }));

    const normalized = normalizeProviderAttemptTrace(
      trace({ attempts: [], filtered, filteredCount: 44 }),
    );

    expect(normalized.filtered).toHaveLength(
      MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES,
    );
    expect(normalized.filtered[0]?.profile).toBe("filtered_1");
    expect(normalized.filtered[15]?.profile).toBe("filtered_16");
    expect(normalized.filtered[16]?.profile).toBe("filtered_25");
    expect(normalized.filtered.at(-1)?.profile).toBe("filtered_40");
    expect(normalized.filteredCount).toBe(44);
    expect(normalized.truncated).toBe(true);
    expect(normalized.filtered[0]?.missingCapabilities).toHaveLength(
      MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES,
    );
  });

  it("preserves the total filtered count when trimming without an explicit count", () => {
    const filtered = Array.from({ length: 40 }, (_, index) => ({
      profile: `filtered_${index + 1}`,
      reason: "budget",
    }));

    const normalized = normalizeProviderAttemptTrace(
      trace({ attempts: [], filtered }),
    );

    expect(normalized.filtered).toHaveLength(
      MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES,
    );
    expect(normalized.filteredCount).toBe(40);
    expect(normalized.truncated).toBe(true);
    expect(() => validateProviderAttemptTrace(normalized)).not.toThrow();
  });

  it("merges per-currency cost groups and validates totals", () => {
    const normalized = normalizeProviderAttemptTrace(
      trace({
        attempts: [],
        costs: [
          cost({
            currency: "USD",
            inputMicros: 100,
            outputMicros: 20,
            totalMicros: 120,
          }),
          cost({
            currency: "EUR",
            inputMicros: 5,
            outputMicros: 1,
            totalMicros: 6,
          }),
          cost({
            currency: "USD",
            inputMicros: 1,
            outputMicros: 2,
            totalMicros: 3,
          }),
        ],
      }),
    );

    expect(normalized.costs).toEqual([
      {
        currency: "USD",
        inputMicros: 101,
        outputMicros: 22,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 123,
      },
      {
        currency: "EUR",
        inputMicros: 5,
        outputMicros: 1,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 6,
      },
    ]);

    expect(() =>
      normalizeProviderAttemptTrace(
        trace({
          attempts: [],
          costs: [cost({ totalMicros: 99 })],
        }),
      ),
    ).toThrow(/totalMicros/);
    expect(() =>
      normalizeProviderAttemptTrace(
        trace({
          attempts: [],
          costs: [cost({ currency: " " })],
        }),
      ),
    ).toThrow(/currency/);
  });

  it("rejects invalid enums and malformed shapes", () => {
    expect(() =>
      normalizeProviderAttemptTrace(trace({ outcome: "unknown" })),
    ).toThrow(/Invalid provider attempt trace/);
    expect(() =>
      normalizeProviderAttemptTrace(
        trace({ attempts: [attempt({ decision: "mystery" })] }),
      ),
    ).toThrow(/Invalid provider attempt trace/);
    expect(() =>
      normalizeProviderAttemptTrace(
        trace({ filtered: [{ profile: "p", reason: "pricing" }] }),
      ),
    ).toThrow(/Invalid provider attempt trace/);
    expect(() =>
      normalizeProviderAttemptTrace({
        callId: "call_1",
        operation: "embed",
        outcome: "success",
        durationMs: 1,
        usage: USAGE,
        attempts: [],
      }),
    ).toThrow(/Invalid provider attempt trace/);
    expect(parseProviderAttemptTrace({ not: "a trace" })).toBeUndefined();
  });

  it("validates canonical traces strictly and rejects out-of-bounds shapes", () => {
    const valid = normalizeProviderAttemptTrace(trace());
    expect(validateProviderAttemptTrace(valid)).toEqual(valid);
    expect(validateProviderAttemptTraceResult(valid)).toEqual({
      ok: true,
      trace: valid,
    });

    expect(
      providerAttemptTraceSchema.safeParse({ ...valid, prompt: "x" }).success,
    ).toBe(false);
    expect(
      providerAttemptTraceAttemptSchema.safeParse({
        ...valid.attempts[0],
        rawError: "x",
      }).success,
    ).toBe(false);
    expect(
      providerAttemptTraceSchema.safeParse({
        ...valid,
        attemptCount: 0,
        attempts: valid.attempts,
      }).success,
    ).toBe(false);
    expect(
      providerAttemptTraceSchema.safeParse({
        ...valid,
        attempts: Array.from({ length: 33 }, (_, index) =>
          attempt({ attempt: index + 1 }),
        ),
      }).success,
    ).toBe(false);
    expect(
      providerAttemptTraceSchema.safeParse({
        ...valid,
        attempts: [
          attempt({
            requestId: "r".repeat(
              MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH + 1,
            ),
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      providerAttemptTraceSchema.safeParse({
        ...valid,
        attempts: [
          attempt({
            profile: "p".repeat(MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH + 1),
          }),
        ],
      }).success,
    ).toBe(false);
    const result = validateProviderAttemptTraceResult({ ...valid, extra: 1 });
    expect(result.ok).toBe(false);
    expect(() => validateProviderAttemptTrace({ ...valid, extra: 1 })).toThrow(
      /Invalid provider attempt trace/,
    );
  });

  it("is idempotent and keeps aggregate usage and cost facts intact", () => {
    const first = normalizeProviderAttemptTrace(
      trace({
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          cacheReadInputTokens: 4,
          source: "provider",
        },
        costs: [cost()],
        attempts: [attempt({ usage: USAGE, cost: cost() })],
      }),
    );
    const second = normalizeProviderAttemptTrace(first);
    expect(second).toEqual(first);
    expect(second.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cacheReadInputTokens: 4,
      source: "provider",
    });
    expect(serializeProviderAttemptTrace(second)).toBe(JSON.stringify(first));
  });
});
