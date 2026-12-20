# ADR-0025: Shared provider execution pipeline and retry ownership

- Status: accepted
- Date: 2026-12-20
- Spec: #147; Stage 2: #150. Implements [ADR-0023](0023-provider-gateway-boundary.md) Stage 2 execution and resilience.
- Related: [provider-stage-2.md](../design/provider-stage-2.md), [provider-gateway.md](../design/provider-gateway.md).

## Context

0.2.0 owns pre-output retries inside the core loop, while adapters perform their own fetch/SSE parsing with no shared transport bounds, timeouts, permits, or breaker. Compaction calls `provider.stream` directly and subagents/graph nodes reuse `runAgent`; embeddings/batch/live diagnostics will add more model-call consumers. Retry policy in core cannot observe transport stages (response headers vs stream idle), cannot share per-connection limits/health, and duplicates secret handling across adapters. Stage 1 froze `LLMProvider.stream`, `ProviderEvent`, `ProviderError`, and usage shapes.

## Decision

- **Decorator boundary:** `@mini-agent/providers` owns a `ResilientProvider` decorator implementing `LLMProvider` and preserving the inner adapter's `name`/`capabilities`, plus a `ProviderExecutionRuntime` holding policy, injected ports, observer hooks, and per-connection state keyed by connection name. Core keeps provider-neutral contracts and consumes `provider.stream`; the core loop loses retry loops and `maxAttempts`/`retryBaseDelayMs`.
- **Attempt-aware contract:** providers may implement an optional `streamAttempt(request, context)` reporting response start and stream activity so the pipeline can enforce exact headers, stream-idle, and total timeouts per transport attempt. Generic `LLMProvider` adapters without it fall back to first-event/event-gap timing. Internal timeouts abort a linked signal and map to `ProviderError(category: "timeout")`; caller cancellation remains `AbortError` (or its Error reason) and takes precedence.
- **Retry and errors:** retries happen only before any `ProviderEvent` is yielded, only for `rate_limit|network|timeout|server|overloaded` marked retryable; all other categories never retry regardless of flags. `Retry-After` waits exactly up to `maxRetryAfterMs`, otherwise fails fast as `rate_limit` non-retryable. Exponential backoff with jitter is bounded by attempts/max delay; waits honor cancellation. Final errors are enriched with attempt/provider/connection/model while preserving sanitized fields; unknown errors become non-retryable `protocol`; preflight errors propagate untouched.
- **Flow control and health:** per-connection FIFO admission grants concurrency + sliding-window rate permits atomically per attempt; breaker transitions closed → open → half-open → closed with bounded cooldown/probes and fast-fail `overloaded` errors. Pipeline order is permit → breaker → attempt.
- **Transport:** a shared HTTP/SSE/JSON transport owns incremental fatal UTF-8 decoding, CRLF/fragmentation-safe framing, default manual redirect, and bounded line/event/body/error-body readers; malformed/oversized/truncated streams fail closed as non-retryable `protocol`. Built-in adapters use it; adapters perform one attempt and normalize events/errors/usage.
- **Observability boundary:** the runtime exposes bounded sanitized in-memory attempt/circuit observations with isolated callbacks. Stage 8 owns persisted attempt traces, budgets, and cost accounting.
- **Test seams:** deterministic tests inject ports (`now`, timers, `random`) through `ProviderExecutionRuntime`, with a manual clock in `@mini-agent/providers/testing`; mock server faults and scripted providers cover transport/retry/breaker cases. No production fault flags are added.

## Alternatives considered

- Keep retry in core and add per-adapter transports only: other consumers lack resilience, callers cannot see semantic event boundaries or response-start timing, and policy diverges.
- Wrapper-only event timing without attempt-aware adapters: cannot distinguish headers timeout from first-chunk idle timeout or keep idle timing accurate across slow callers and SSE comments.
- Adapter-owned retries/timeouts: duplicates policy and permits/breaker cannot span providers for the same connection.
- Throwing `AbortError` for internal timeouts: hides timeout classification and retryability from providers/gateway; conflates caller cancellation with provider failure.
- Persisting attempt traces in Stage 2: mixes pipeline concerns with routing/budget policy and expands persistence before Stage 8 contracts.

## Consequences

- All model-call consumers share one policy and state path; CLI/compaction/subagents/graph nodes/eval/live providers get identical timeout/retry/limit/breaker behavior.
- Built-in adapters implement a second optional attempt-aware method while remaining valid `LLMProvider`s; custom adapters remain simple but get approximate headers/idle timing until they opt in.
- Core loop becomes a single-attempt consumer; tests/evals configuring retry move policy to the provider wrapper.
- Legacy config schema is unchanged in Stage 2; Stage 3 maps canonical connection `timeouts/retry/limits/circuitBreaker` fields onto `ProviderExecutionPolicy`.
- New public provider exports (execution policy/runtime/wrapper/attempt contract/transport) become versioned contracts; observation hooks give Stage 8 a clean trace seam.
