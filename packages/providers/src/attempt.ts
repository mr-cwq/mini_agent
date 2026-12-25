import type {
  LLMProvider,
  ProviderEvent,
  ProviderRequest,
} from "@mini-agent/core";

/**
 * Per-transport-attempt context passed to attempt-aware adapters.
 *
 * The linked signal aborts on caller cancellation or an internal pipeline
 * timeout. Adapters using the shared transport call `reportResponseStart()`
 * once response headers arrive and `reportActivity()` for every network read
 * (including SSE comments) so headers, stream-idle, and total timers stay
 * precise. `reportRequestId()` is optional so custom adapters built against
 * earlier contracts continue to compile and run unchanged.
 */
export interface ProviderAttemptContext {
  /** 1-based transport attempt number within the provider attempt. */
  readonly attempt: number;
  /** Linked abort signal: caller abort, headers/idle/total timeout, or cleanup. */
  readonly signal: AbortSignal;
  /** Stops the headers timer and starts stream-idle timing. Idempotent. */
  reportResponseStart(): void;
  /** Resets stream-idle timing after provider stream activity. */
  reportActivity(): void;
  /**
   * Reports the sanitized, bounded upstream request id once response headers
   * arrive. Attempt observations carry it for both success and failure.
   */
  reportRequestId?(value: string): void;
}

/**
 * Optional attempt-aware adapter contract. Built-in adapters implement this
 * alongside `LLMProvider.stream`; custom providers may implement only
 * `LLMProvider.stream` and receive the pipeline's event-level fallback timing.
 */
export interface AttemptAwareLLMProvider extends LLMProvider {
  streamAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncIterable<ProviderEvent>;
}

/** Type guard for adapters that implement the attempt-aware contract. */
export function isAttemptAwareProvider(
  provider: LLMProvider,
): provider is AttemptAwareLLMProvider {
  return (
    typeof (provider as Partial<AttemptAwareLLMProvider>).streamAttempt ===
    "function"
  );
}
