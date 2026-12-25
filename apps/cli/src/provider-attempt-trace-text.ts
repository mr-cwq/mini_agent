import {
  normalizeProviderAttemptTrace,
  type ProviderAttemptTrace,
} from "@mini-agent/core";

/**
 * True when a logical model call is anomalous enough for a headless text
 * diagnostic: multiple attempts, a non-success outcome, or filtered candidates.
 * Normal single-attempt successes stay quiet.
 */
export function shouldRenderProviderAttemptTraceText(
  trace: ProviderAttemptTrace,
): boolean {
  return (
    trace.attemptCount > 1 ||
    trace.outcome !== "success" ||
    trace.filtered.length > 0 ||
    (trace.filteredCount ?? 0) > 0
  );
}

/**
 * Compact stderr diagnostic for headless text output, or undefined when the
 * call is a normal single-attempt success. Only bounded normalized trace facts
 * are rendered; prompts, bodies, headers, and raw errors are not representable.
 */
export function formatProviderAttemptTraceTextLine(
  rawTrace: ProviderAttemptTrace,
): string | undefined {
  let trace: ProviderAttemptTrace;
  try {
    trace = normalizeProviderAttemptTrace(rawTrace);
  } catch {
    return undefined;
  }
  if (!shouldRenderProviderAttemptTraceText(trace)) {
    return undefined;
  }
  const parts = [
    `[provider] ${trace.callId}`,
    `outcome=${trace.outcome}`,
    `attempts=${trace.attemptCount}`,
    `durationMs=${Math.round(trace.durationMs)}`,
  ];
  const filteredCount = trace.filteredCount ?? trace.filtered.length;
  if (filteredCount > 0 || trace.filtered.length > 0) {
    parts.push(`filtered=${filteredCount}`);
    const reasons = [...new Set(trace.filtered.map((entry) => entry.reason))];
    if (reasons.length > 0) {
      parts.push(`reasons=${reasons.join(",")}`);
    }
  }
  const last = trace.attempts.at(-1);
  if (last !== undefined) {
    parts.push(
      `profile=${last.profile}`,
      `model=${last.model}`,
      `decision=${last.decision}`,
    );
    if (last.category !== undefined) {
      parts.push(`category=${last.category}`);
    }
    if (last.status !== undefined) {
      parts.push(`status=${last.status}`);
    }
    if (last.requestId !== undefined) {
      parts.push(`requestId=${last.requestId}`);
    }
  }
  return parts.join(" ");
}

/**
 * True when an interactive TUI system line should appear: only on candidate
 * fallback or call failure (including filtered-only and aborted calls).
 */
export function shouldRenderProviderAttemptTraceSystem(
  trace: ProviderAttemptTrace,
): boolean {
  return (
    trace.outcome !== "success" ||
    trace.filtered.length > 0 ||
    (trace.filteredCount ?? 0) > 0 ||
    trace.attempts.some((attempt) => attempt.decision === "fallback")
  );
}

/**
 * Compact TUI system line for fallback/failure traces, or undefined for normal
 * single-attempt successes and plain retries that stayed on the same candidate.
 */
export function formatProviderAttemptTraceSystemLine(
  rawTrace: ProviderAttemptTrace,
): string | undefined {
  let trace: ProviderAttemptTrace;
  try {
    trace = normalizeProviderAttemptTrace(rawTrace);
  } catch {
    return undefined;
  }
  if (!shouldRenderProviderAttemptTraceSystem(trace)) {
    return undefined;
  }
  const parts = [
    `provider: ${trace.outcome}`,
    `attempts=${trace.attemptCount}`,
  ];
  const filteredCount = trace.filteredCount ?? trace.filtered.length;
  if (filteredCount > 0 || trace.filtered.length > 0) {
    parts.push(`filtered=${filteredCount}`);
  }
  const fallbacks = trace.attempts.filter(
    (attempt) => attempt.decision === "fallback",
  ).length;
  if (fallbacks > 0) {
    parts.push(`fallbacks=${fallbacks}`);
  }
  const last = trace.attempts.at(-1);
  if (last !== undefined) {
    parts.push(`${last.profile}/${last.model}`, `decision=${last.decision}`);
    if (last.category !== undefined) {
      parts.push(`category=${last.category}`);
    }
    if (last.status !== undefined) {
      parts.push(`status=${last.status}`);
    }
    if (last.requestId !== undefined) {
      parts.push(`requestId=${last.requestId}`);
    }
  }
  return parts.join(" · ");
}
