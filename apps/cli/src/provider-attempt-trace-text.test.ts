import {
  normalizeProviderAttemptTrace,
  type ProviderAttemptTrace,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  formatProviderAttemptTraceSystemLine,
  formatProviderAttemptTraceTextLine,
  shouldRenderProviderAttemptTraceSystem,
  shouldRenderProviderAttemptTraceText,
} from "./provider-attempt-trace-text.js";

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
    latencyMs: 20,
    ...overrides,
  };
}

function trace(overrides: Record<string, unknown> = {}): ProviderAttemptTrace {
  return normalizeProviderAttemptTrace({
    callId: "call_1",
    operation: "stream",
    outcome: "success",
    durationMs: 25,
    usage: USAGE,
    costs: [],
    attempts: [attempt()],
    filtered: [],
    ...overrides,
  });
}

describe("provider attempt trace text rendering", () => {
  it("stays quiet for a normal single-attempt success", () => {
    const normal = trace();

    expect(shouldRenderProviderAttemptTraceText(normal)).toBe(false);
    expect(shouldRenderProviderAttemptTraceSystem(normal)).toBe(false);
    expect(formatProviderAttemptTraceTextLine(normal)).toBeUndefined();
    expect(formatProviderAttemptTraceSystemLine(normal)).toBeUndefined();
  });

  it("renders a compact text diagnostic for retries, failures, and filtered calls", () => {
    const retrySuccess = trace({
      callId: "call_retry",
      attemptCount: 2,
      attempts: [
        attempt({
          outcome: "error",
          category: "timeout",
          retryable: true,
          decision: "retry",
        }),
        attempt({ attempt: 2, requestId: "req_ok" }),
      ],
    });
    const failed = trace({
      callId: "call_failed",
      outcome: "error",
      attempts: [
        attempt({
          outcome: "error",
          category: "server",
          status: 503,
          retryable: false,
          decision: "fail",
          requestId: "req_fail",
        }),
      ],
    });
    const filtered = trace({
      callId: "call_filtered",
      outcome: "error",
      attempts: [],
      attemptCount: 0,
      filtered: [
        {
          profile: "vision",
          reason: "capability",
          missingCapabilities: ["input.image"],
        },
        { profile: "slow", reason: "health" },
      ],
      filteredCount: 2,
    });
    const aborted = trace({
      callId: "call_aborted",
      outcome: "aborted",
      attempts: [
        attempt({
          outcome: "error",
          decision: "aborted",
          retryable: false,
          latencyMs: 5,
        }),
      ],
    });

    const retryLine = formatProviderAttemptTraceTextLine(retrySuccess);
    expect(retryLine).toContain(
      "[provider] call_retry outcome=success attempts=2",
    );
    expect(retryLine).toContain("decision=completed");
    expect(retryLine).toContain("requestId=req_ok");

    const failedLine = formatProviderAttemptTraceTextLine(failed);
    expect(failedLine).toContain(
      "[provider] call_failed outcome=error attempts=1",
    );
    expect(failedLine).toContain("category=server");
    expect(failedLine).toContain("status=503");
    expect(failedLine).toContain("requestId=req_fail");

    const filteredLine = formatProviderAttemptTraceTextLine(filtered);
    expect(filteredLine).toContain(
      "[provider] call_filtered outcome=error attempts=0",
    );
    expect(filteredLine).toContain("filtered=2");
    expect(filteredLine).toContain("reasons=capability,health");

    expect(formatProviderAttemptTraceTextLine(aborted)).toContain(
      "outcome=aborted",
    );
  });

  it("shows the TUI system line only on fallback, filtered routing, or failure", () => {
    const retryOnly = trace({
      attemptCount: 2,
      attempts: [
        attempt({ outcome: "error", category: "timeout", decision: "retry" }),
        attempt({ attempt: 2 }),
      ],
    });
    expect(shouldRenderProviderAttemptTraceSystem(retryOnly)).toBe(false);
    expect(formatProviderAttemptTraceSystemLine(retryOnly)).toBeUndefined();

    const filteredSuccess = trace({
      callId: "call_filtered_success",
      outcome: "success",
      filtered: [{ profile: "vision", reason: "capability" }],
      filteredCount: 1,
      attempts: [attempt()],
    });
    expect(shouldRenderProviderAttemptTraceSystem(filteredSuccess)).toBe(true);
    expect(formatProviderAttemptTraceSystemLine(filteredSuccess)).toContain(
      "provider: success",
    );

    const fallbackSuccess = trace({
      callId: "call_fallback",
      outcome: "success",
      attemptCount: 2,
      attempts: [
        attempt({
          outcome: "error",
          category: "overloaded",
          decision: "fallback",
        }),
        attempt({
          attempt: 1,
          profile: "backup",
          connection: "anthropic",
          adapter: "anthropic",
          model: "claude-test",
          decision: "completed",
          requestId: "req_backup",
        }),
      ],
    });
    expect(shouldRenderProviderAttemptTraceSystem(fallbackSuccess)).toBe(true);
    const fallbackLine = formatProviderAttemptTraceSystemLine(fallbackSuccess);
    expect(fallbackLine).toContain("provider: success");
    expect(fallbackLine).toContain("attempts=2");
    expect(fallbackLine).toContain("fallbacks=1");
    expect(fallbackLine).toContain("backup/claude-test");
    expect(fallbackLine).toContain("requestId=req_backup");

    const failed = trace({
      callId: "call_fail",
      outcome: "error",
      filtered: [{ profile: "vision", reason: "capability" }],
      filteredCount: 1,
      attempts: [
        attempt({
          outcome: "error",
          category: "authentication",
          status: 401,
          decision: "fail_fast",
        }),
      ],
    });
    const failedLine = formatProviderAttemptTraceSystemLine(failed);
    expect(failedLine).toContain("provider: error");
    expect(failedLine).toContain("filtered=1");
    expect(failedLine).toContain("decision=fail_fast");
    expect(failedLine).toContain("category=authentication");
    expect(failedLine).toContain("status=401");

    const filteredOnly = trace({
      callId: "call_filtered",
      outcome: "error",
      attempts: [],
      attemptCount: 0,
      filtered: [{ profile: "vision", reason: "capability" }],
      filteredCount: 1,
    });
    expect(formatProviderAttemptTraceSystemLine(filteredOnly)).toContain(
      "provider: error · attempts=0",
    );

    const aborted = trace({
      outcome: "aborted",
      attempts: [attempt({ outcome: "error", decision: "aborted" })],
    });
    expect(formatProviderAttemptTraceSystemLine(aborted)).toContain(
      "provider: aborted",
    );
  });

  it("sanitizes unexpected extra fields before formatting", () => {
    const withExtra = {
      ...trace(),
      outcome: "error",
      attempts: [
        attempt({
          outcome: "error",
          category: "network",
          decision: "fail",
          prompt: "PROMPT_SECRET",
          rawError: "RAW_ERROR_SECRET",
        }),
      ],
      prompt: "TRACE_PROMPT_SECRET",
      responseBody: "TRACE_BODY_SECRET",
    } as unknown as ProviderAttemptTrace;

    const line = formatProviderAttemptTraceTextLine(withExtra);
    expect(line).toBeDefined();
    expect(line).not.toContain("PROMPT_SECRET");
    expect(line).not.toContain("RAW_ERROR_SECRET");
    expect(line).not.toContain("TRACE_BODY_SECRET");
  });
});
