import { ConfigError } from "@mini-agent/core";

/**
 * Hard byte bounds applied by the shared provider transport and stream
 * parsers. Defaults are the Stage 2 production values; tests may tighten them.
 */
export interface ProviderTransportLimits {
  /** Maximum raw bytes in one SSE line (excluding its line terminator). */
  readonly maxLineBytes: number;
  /** Maximum raw bytes accumulated across one SSE event block. */
  readonly maxEventBytes: number;
  /** Maximum SSE frames including comment/heartbeat frames. */
  readonly maxEvents: number;
  /** Maximum raw bytes consumed across one SSE response stream. */
  readonly maxStreamBytes: number;
  /** Maximum bytes retained for a successful JSON response body. */
  readonly maxJsonBodyBytes: number;
  /**
   * Maximum bytes read from a non-2xx response body for error classification
   * only. The decoded text is never logged or included in errors.
   */
  readonly maxErrorBodyBytes: number;
}

/** Production transport bounds: 1 MiB line, 4 MiB event, 100k frames, 64 MiB stream, 16 MiB JSON, 64 KiB error body. */
export const DEFAULT_PROVIDER_TRANSPORT_LIMITS: ProviderTransportLimits =
  Object.freeze({
    maxLineBytes: 1_048_576,
    maxEventBytes: 4_194_304,
    maxEvents: 100_000,
    maxStreamBytes: 67_108_864,
    maxJsonBodyBytes: 16_777_216,
    maxErrorBodyBytes: 65_536,
  });

/**
 * Merges overrides onto production defaults. Overrides may only tighten the
 * fixed production maxima; malformed or broader values fail closed.
 */
export function resolveProviderTransportLimits(
  overrides?: Partial<ProviderTransportLimits>,
): ProviderTransportLimits {
  if (overrides === undefined) {
    return DEFAULT_PROVIDER_TRANSPORT_LIMITS;
  }
  return {
    maxLineBytes: resolveLimit(
      "maxLineBytes",
      overrides.maxLineBytes,
      DEFAULT_PROVIDER_TRANSPORT_LIMITS.maxLineBytes,
    ),
    maxEventBytes: resolveLimit(
      "maxEventBytes",
      overrides.maxEventBytes,
      DEFAULT_PROVIDER_TRANSPORT_LIMITS.maxEventBytes,
    ),
    maxEvents: resolveLimit(
      "maxEvents",
      overrides.maxEvents,
      DEFAULT_PROVIDER_TRANSPORT_LIMITS.maxEvents,
    ),
    maxStreamBytes: resolveLimit(
      "maxStreamBytes",
      overrides.maxStreamBytes,
      DEFAULT_PROVIDER_TRANSPORT_LIMITS.maxStreamBytes,
    ),
    maxJsonBodyBytes: resolveLimit(
      "maxJsonBodyBytes",
      overrides.maxJsonBodyBytes,
      DEFAULT_PROVIDER_TRANSPORT_LIMITS.maxJsonBodyBytes,
    ),
    maxErrorBodyBytes: resolveLimit(
      "maxErrorBodyBytes",
      overrides.maxErrorBodyBytes,
      DEFAULT_PROVIDER_TRANSPORT_LIMITS.maxErrorBodyBytes,
    ),
  };
}

function resolveLimit(
  name: keyof ProviderTransportLimits,
  override: number | undefined,
  fallback: number,
): number {
  if (override === undefined) {
    return fallback;
  }
  if (
    typeof override !== "number" ||
    !Number.isSafeInteger(override) ||
    override < 1
  ) {
    throw new ConfigError(
      `Provider transport limit "${name}" must be a positive safe integer.`,
    );
  }
  if (override > fallback) {
    throw new ConfigError(
      `Provider transport limit "${name}" must not exceed the production maximum of ${fallback}.`,
    );
  }
  return override;
}
