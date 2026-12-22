# Provider Gateway Stage 2: Shared Transport and Resilience Pipeline

- Status: accepted 2026-12-20 (grilling confirmed; implementation ticket #150, slices #172–#176). Program spec: #147. Parent contract: [provider-gateway.md](./provider-gateway.md). Decisions: [ADR-0025](../adr/0025-provider-execution-pipeline.md).
- Scope: shared provider execution pipeline in `@mini-agent/providers` (policy/runtime, attempt-aware adapter contract, HTTP/SSE/JSON transport, bounded parsing, timeouts, pre-output retry, per-connection permits/breaker, in-memory observations) and removing retry ownership from the core loop. Later stages (config/registry/credentials, full adapters, routing, hardening) are not implemented here.

## 1. Module map

```text
packages/providers/src/
  attempt.ts                 ProviderAttemptContext + optional streamAttempt contract
  execution/
    policy.ts                ProviderExecutionPolicy defaults/merge, retry delay formula
    runtime.ts               ProviderExecutionRuntime, injected ports, observer types
    admission.ts             per-connection FIFO concurrency/rate permits (#175)
    breaker.ts               per-connection circuit breaker state (#175)
    observations.ts          bounded observation field sanitization
    errors.ts                retryability classification, enrichment, timeout/Retry-After/breaker errors
    provider.ts              ResilientProvider decorator + timeout/retry/permit/breaker loop
  transport/                 HTTP/JSON/SSE transport and bounded parser (#173)
  testing/manual-clock.ts    deterministic clock/timer/random test helper
apps/cli/src/runtime.ts      per-runtime execution instance + wrapped provider factory (#176)
packages/core/src/loop.ts    single-attempt loop; no retry fields or loops (#176)
```

## 2. Policy and runtime

- `ProviderExecutionPolicy` sections: `timeouts`, `retry`, `limits`, `circuitBreaker`. Defaults:

| Section        | Defaults                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| timeouts       | `headersTimeoutMs: 30000`, `idleTimeoutMs: 60000`, `totalTimeoutMs: 600000`                               |
| retry          | `maxAttempts: 3` (including first), `baseDelayMs: 500`, `maxDelayMs: 10000`, `maxRetryAfterMs: 30000`     |
| limits         | `maxConcurrent: 8`, `maxQueued: 256`, `rateLimit: { maxRequests: 60, windowMs: 60000 }` (`null` disables) |
| circuitBreaker | `failureThreshold: 5`, `cooldownMs: 30000`, `halfOpenMaxProbes: 1`                                        |

- Invalid values fail closed with `ConfigError` naming the path. `resolveProviderExecutionPolicy` merges onto defaults; `mergeProviderExecutionPolicy` merges onto a base policy.
- `ProviderExecutionRuntime` owns policy, injectable `ProviderExecutionPorts` (`now`, `setTimer`, `clearTimer`, `random`), observer hooks, and later per-connection permit/breaker state. Connection state is keyed by connection name (legacy profile name until Stage 3); each CLI runtime instance owns one runtime so tests get isolated state.
- Defaults are bounded; production has no fault-injection switches. Deterministic tests inject a manual clock/ports, mock server faults, and scripted provider errors.

## 3. Attempt-aware contract and timeouts

- `ResilientProvider` implements `LLMProvider`, preserves the inner `name` and `capabilities`, and wraps an adapter with connection-independent resilience. It calls `streamAttempt(request, context)` when present, otherwise `stream(request)` with event-level timing.
- `ProviderAttemptContext`: 1-based `attempt`, linked `signal`, `reportResponseStart()`, `reportActivity()`.
- Exact timers per transport attempt: headers from attempt start until response start; idle only while awaiting provider reads/events after response start (paused while the caller processes between pulls); total wall-clock for the attempt (includes caller pause). Shared transport reports response start on headers and activity on every chunk (including SSE comments). Generic providers use the first event as response start and event gaps for idle timing.
- Internal timeouts abort the linked signal and map to `ProviderError(category: "timeout")`, retryable only before any event. Caller abort takes precedence and propagates its Error reason or `AbortError` unchanged. Every exit path clears timers, removes listeners, aborts the linked signal, and returns/closes the inner iterator.

## 4. Retry, backoff, and errors

- Retry only before any `ProviderEvent` is yielded (text, reasoning, citations, tool events, usage all count as emitted).
- Retryable categories are `rate_limit`, `network`, `timeout`, `server`, `overloaded` **and** `error.retryable === true`. Never retry `credential`, `authentication`, `quota`, `invalid_request`, `context_length`, `content_filter`, `unsupported_capability`, `protocol`, `cancelled`, `batch`, even when flagged retryable.
- `Retry-After`: wait exactly (no jitter) when `<= maxRetryAfterMs`; over the cap fails fast as `rate_limit` non-retryable preserving `retryAfterMs`, context, and the original error as cause.
- Backoff after failed attempt `n`: `base = min(maxDelayMs, baseDelayMs * 2^(n-1))`, `jitter = floor(random() * baseDelayMs)`, `wait = min(maxDelayMs, base + jitter)`; zero base means zero wait. Waits honor cancellation.
- Final errors preserve category/status/requestId/retryAfterMs/detail and fill attempt count, provider, connection, model. Unknown non-ProviderError becomes non-retryable `protocol`; preflight `ProviderRequestError` propagates untouched; generated errors never include bodies, headers, query strings, or secrets.

## 5. Per-connection flow control and breaker (#175)

- One FIFO admission queue per connection grants the head waiter atomically when both a concurrency slot and sliding-window rate capacity allow. Permits are acquired per transport attempt, held for the whole attempt, released on completion/error/abort; backoff occurs outside permits. Abort while queued removes the waiter without consuming capacity; full queue fails fast as non-retryable `overloaded`.
- Circuit breaker per connection: closed → open after `failureThreshold` consecutive retryable-category attempt failures → half-open after cooldown with at most `halfOpenMaxProbes` probes → clean probe closes and resets; any thrown probe error reopens and resets cooldown. Non-retryable errors and caller aborts neither increment nor reset. Open/half-open non-probe requests fail fast as `overloaded` non-retryable with remaining cooldown as `retryAfterMs`. Pipeline order: permit → breaker check → attempt.

## 6. Transport bounds and failure classification (#173–#174)

- Fetch defaults to `redirect: "manual"`; 3xx is non-retryable `protocol`. Incremental fatal UTF-8; SSE supports LF/CRLF, comments, `data`/`event`/`id`/`retry`, multi-line data.
- Bounds fail closed as non-retryable `protocol`: line 1 MiB, event 4 MiB, successful JSON body 16 MiB, error body 64 KiB read only for classification (never logged/echoed). Malformed JSON SSE data and truncated trailing line/event fail closed; clean EOF without terminal marker emits done with observed finish reason or `incomplete`. Pending tool-call state is bounded (512 indices, 4 MiB arguments per call).

## 7. Observations and Stage 8 boundary

- `ProviderExecutionObserver` receives `onAttempt` and `onCircuitChange`; exceptions (sync or async) are swallowed. Attempt observations are bounded/sanitized: connection, adapter, model, attempt, outcome, category/status/retryable, decision, waitMs, latencyMs, timeoutKind, usage, breakerState, operation, and content-free stream stats (Stage 4). No prompts, bodies, headers, URLs, or credentials.
- Stage 2 keeps observations in-memory only; Stage 8 persists attempt traces and budgets/costs.

## 8. Runtime integration and test plan (#176)

- CLI runtime creates one execution runtime per runtime instance and wraps orchestrator/compaction/subagent providers through it; interactive `/model` and TUI defaults reuse it. Evals/live providers wrap explicitly. Core loop drops retry loops, constants, and `maxAttempts`/`retryBaseDelayMs`; loop/tools/eval tests migrate to wrapped providers.
- Tests cover: policy defaults/validation/merge/backoff; headers/idle/total boundaries, pause/activity reset, generic fallback; pre/post-event retry gating, category matrix, Retry-After exact/fail-fast, backoff/jitter, error enrichment/redaction, abort reasons, cancellation, cleanup; transport fragmentation/CRLF/UTF-8/oversize/malformed/hang; permits/rate/breaker; CLI runtime and offline eval compatibility.
