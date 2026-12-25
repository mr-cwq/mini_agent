import {
  ProviderError,
  type ProviderErrorCategory,
  ProviderRequestError,
  sanitizeProviderErrorText,
} from "@mini-agent/core";
import type { ResolvedProviderProfile } from "../config/resolve.js";
import {
  type GatewayFilteredCandidate,
  gatewayFilteredCategory,
} from "./candidates.js";

/** Final error categories that permit gateway fallback before output. */
export const GATEWAY_FALLBACK_CATEGORIES: ReadonlySet<ProviderErrorCategory> =
  new Set([
    "rate_limit",
    "network",
    "timeout",
    "server",
    "overloaded",
    "context_length",
    "unsupported_capability",
    "quota",
  ]);

/** Classified pre-output failure of one attempted candidate. */
export interface ClassifiedGatewayError {
  readonly category: ProviderErrorCategory;
  readonly fallbackEligible: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly message: string;
}

/** One attempted candidate failure retained for aggregate error summaries. */
export interface GatewayAttemptFailure {
  readonly candidate: ResolvedProviderProfile;
  readonly classification: ClassifiedGatewayError;
}

/**
 * Classifies a candidate failure for fallback decisions and aggregate errors.
 * Adapter preflight `ProviderRequestError` is fallback-eligible only when
 * every issue is `unsupported_capability`; other preflight failures are
 * terminal `invalid_request` failures.
 */
export function classifyGatewayCandidateError(
  error: unknown,
): ClassifiedGatewayError {
  if (error instanceof ProviderError) {
    return {
      category: error.category,
      fallbackEligible: GATEWAY_FALLBACK_CATEGORIES.has(error.category),
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
      ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
      message: error.message,
    };
  }
  if (error instanceof ProviderRequestError) {
    const capabilityOnly =
      error.issues.length > 0 &&
      error.issues.every((issue) => issue.code === "unsupported_capability");
    return {
      category: capabilityOnly ? "unsupported_capability" : "invalid_request",
      fallbackEligible: capabilityOnly,
      message: error.message,
    };
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return {
    category: "protocol",
    fallbackEligible: false,
    message: message === "" ? "Provider request failed." : message,
  };
}

/**
 * Aggregate error for a call where every configured candidate was filtered out
 * before any attempt. Category follows unsupported_capability >
 * context_length > quota > overloaded; the message lists bounded sanitized
 * per-candidate filter reasons.
 */
export function createNoEligibleCandidatesError(
  targetLabel: string,
  filtered: readonly GatewayFilteredCandidate[],
): ProviderError {
  if (filtered.length === 0) {
    return new ProviderError(
      `No eligible model candidate for ${targetLabel}.`,
      { category: gatewayFilteredCategory(filtered), retryable: false },
    );
  }
  const prefix = `No eligible model candidate for ${targetLabel}: `;
  const message = composeBoundedSummary(
    prefix,
    filtered.map((entry) => formatFilteredEntry(entry, true)),
    filtered.map((entry) => formatFilteredEntry(entry, false)),
  );
  return new ProviderError(message, {
    category: gatewayFilteredCategory(filtered),
    retryable: false,
  });
}

/**
 * Aggregate error after at least one candidate attempt failed without
 * semantic output. Uses the last attempted candidate's category, status,
 * retryAfterMs, requestId, and identity; always non-retryable.
 */
export function createExhaustedCandidatesError(
  targetLabel: string,
  failures: readonly GatewayAttemptFailure[],
): ProviderError {
  const last = failures.at(-1);
  if (last === undefined) {
    return new ProviderError(
      `No model candidate was attempted for ${targetLabel}.`,
      { category: "protocol", retryable: false },
    );
  }
  const prefix = `All attempted model candidates failed for ${targetLabel}: `;
  const message = composeBoundedSummary(
    prefix,
    failures.map((failure) => formatAttemptFailure(failure, true)),
    failures.map((failure) => formatAttemptFailure(failure, false)),
  );
  const classification = last.classification;
  return new ProviderError(message, {
    category: classification.category,
    retryable: false,
    ...(classification.status !== undefined
      ? { status: classification.status }
      : {}),
    ...(classification.retryAfterMs !== undefined
      ? { retryAfterMs: classification.retryAfterMs }
      : {}),
    ...(classification.requestId !== undefined
      ? { requestId: classification.requestId }
      : {}),
    provider: last.candidate.adapter.id,
    connection: last.candidate.connectionName,
    model: last.candidate.profile.model,
  });
}

const MAX_AGGREGATE_SUMMARY_LENGTH = 1_900;

/**
 * Composes detailed entries when they fit, otherwise falls back to compact
 * entries, and finally trims each entry evenly so every candidate remains
 * represented inside the bounded message.
 */
function composeBoundedSummary(
  prefix: string,
  detailed: readonly string[],
  compact: readonly string[],
): string {
  const compose = (entries: readonly string[]): string =>
    `${prefix}${entries.join("; ")}.`;
  const detailedMessage = compose(detailed);
  if (detailedMessage.length <= MAX_AGGREGATE_SUMMARY_LENGTH) {
    return detailedMessage;
  }
  const compactMessage = compose(compact);
  if (compactMessage.length <= MAX_AGGREGATE_SUMMARY_LENGTH) {
    return compactMessage;
  }
  const separators = Math.max(0, compact.length - 1) * 2;
  const available = Math.max(
    1,
    MAX_AGGREGATE_SUMMARY_LENGTH - prefix.length - 1 - separators,
  );
  const perEntry = Math.max(
    1,
    Math.floor(available / Math.max(1, compact.length)),
  );
  return compose(compact.map((entry) => truncateText(entry, perEntry)));
}

function formatFilteredEntry(
  entry: GatewayFilteredCandidate,
  includeMissingCapabilities: boolean,
): string {
  const profile = summaryText(entry.profile, 96) || "unknown";
  const missing = entry.missingCapabilities;
  const detail =
    includeMissingCapabilities && missing !== undefined && missing.length > 0
      ? `${entry.reason}: ${compactCapabilityList(missing)}`
      : entry.reason;
  return `"${profile}" (${detail})`;
}

function formatAttemptFailure(
  failure: GatewayAttemptFailure,
  includeMessage: boolean,
): string {
  const profile = summaryText(failure.candidate.profileName, 96) || "unknown";
  const classification = failure.classification;
  const details: string[] = [classification.category];
  if (classification.status !== undefined) {
    details.push(`status ${classification.status}`);
  }
  if (classification.retryAfterMs !== undefined) {
    details.push(`retryAfterMs ${classification.retryAfterMs}`);
  }
  const head = `"${profile}" (${details.join(", ")})`;
  if (!includeMessage) {
    return head;
  }
  const message = summaryText(classification.message, 120);
  return message === "" ? head : `${head}: ${message}`;
}

function compactCapabilityList(capabilities: readonly string[]): string {
  const shown = capabilities
    .slice(0, 4)
    .map((capability) => summaryText(capability, 64));
  const remaining = capabilities.length - shown.length;
  return remaining > 0
    ? `${shown.join(", ")}, +${remaining} more`
    : shown.join(", ");
}

function summaryText(value: string, maxLength: number): string {
  const sanitized = sanitizeProviderErrorText(value).trim();
  return truncateText(sanitized, maxLength);
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  let end = maxLength - 1;
  const previous = value.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}…`;
}
