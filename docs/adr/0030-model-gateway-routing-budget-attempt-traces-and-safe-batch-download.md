# ADR-0030: Model gateway, run budgets, attempt traces, and safe batch downloads

- Status: accepted
- Date: 2027-01-01
- Spec: #147; Stage 8: #156, #263–#275. Builds on
  [ADR-0023](0023-provider-gateway-boundary.md),
  [ADR-0024](0024-provider-contract-and-persistence.md),
  [ADR-0025](0025-provider-execution-pipeline.md),
  [ADR-0026](0026-openai-compatible-dialects-and-provider-operations.md),
  [ADR-0027](0027-anthropic-messages-adapter-and-provider-contract-extensions.md),
  [ADR-0028](0028-openai-responses-adapter-and-stateless-reasoning-replay.md),
  and [ADR-0029](0029-google-gemini-adapter-and-api-version-profiles.md).
  Related: [provider-stage-8.md](../design/provider-stage-8.md).

## Context

Stages 1–7 delivered provider-neutral contracts, the shared resilient execution
pipeline, four built-in adapters, configuration/credentials, and provider
operations. Stage 8 must route requests across role candidate chains with
capability/modality/context/budget/health filtering, deterministic order,
pre-output fallback and run stickiness; enforce run-scoped token/cost budgets;
record bounded attempt traces through runtime/session/output surfaces; validate
session provider identity deterministically under role chains; expose a public
custom-adapter registration API with explicit registry injection; and extend the
provider CLI with embeddings, full batch management, and safe result downloads.
Routing and budget policy must stay in providers rather than the core loop or
adapters, and all delivery must remain offline-testable, redacted, and additive
to existing config/session contracts.

## Decision

- **GatewayRun boundary and pin lifecycle:** `ModelGateway` reuses one
  `ProviderFactory` and exposes `createRun(options?)`. A `GatewayRun` owns
  per-role pins, one budget ledger, and a trace sink; it is created once per
  top-level Run (one-shot prompt, interactive prompt, standalone `/compact`, and
  graph resume attempt) and shared by orchestrator, compaction, subagents, and
  graph nodes. Pins are never persisted. A pinned eligible candidate is tried
  first; a filtered pin is skipped and may be replaced after success even under
  `before-pin`; an attempted pre-output pin failure fails the call under
  `before-pin` and switches under `always`; a candidate pins at its first
  semantic output or successful completion; concurrent updates use pin-version
  compare-and-swap.
- **Routing, filtering, and fallback eligibility:** Roles accept 1–16 ordered
  candidates, optional `require`, and `fallback` (`off|before-pin|always`,
  default `before-pin`). Candidate filters run in fixed order capability →
  modality → context window → budget → breaker health; configuration order is
  the sole ordering. Context fit uses estimated input tokens (including tools)
  plus output reserve `request.maxOutputTokens ?? profile.maxOutputTokens ?? 0`.
  The gateway rewrites `request.model`, projects opaque metadata, and applies
  candidate profile defaults only when omitted; explicit `--model`/`/model`
  selection uses one profile provider with no fallback or pin (configured
  compact/subagent roles keep legacy precedence). Fallback is permitted only
  before the first semantic event for `rate_limit`, `network`, `timeout`,
  `server`, `overloaded`, `context_length`, `unsupported_capability`, and
  `quota`; `quota` is a gateway-only fallback addition and is never retried on
  the same candidate. Credential/authentication/invalid-request/content-filter/
  protocol/cancelled failures and local aborts do not fall back; post-output
  failures are terminal.
- **Aggregate errors:** Request-shape preflight remains `ProviderRequestError`
  before routing. Zero eligible candidates return one non-retryable sanitized
  `ProviderError` whose category maps filters by priority
  `unsupported_capability > context_length > quota > overloaded` and lists
  bounded candidate reasons. Exhausted attempts use the last attempted
  candidate's category/status/retryAfterMs/requestId/identity, force
  `retryable:false`, and bound the summary without bodies, headers, prompts, or
  secrets.
- **Budget ledger and reservation semantics:** Each `GatewayRun` owns one
  `RunBudgetLedger` configured from top-level app `budget` (`maxTokens`,
  `maxCostMicros`, `currency`) and env aliases; standalone embed/batch
  operations are unbudgeted. Projected tokens/cost are reserved atomically
  synchronously before credential resolution/provider I/O; candidate cost
  budgets require candidate pricing with matching currency, while token budgets
  work without pricing. Every candidate attempt settles to reported
  transport-attempt usage, including failed-attempt reported usage; no reported
  usage releases the reservation and charges zero (no synthetic estimate).
  Failed candidates settle before the next reservation. Over-budget actual
  usage lets the current success return and later calls fail closed with
  non-retryable `quota` before network. `AgentRunResult.usage`, session usage,
  and compaction tracking remain successful-response-only; traces carry attempt
  usage/cost and bounded per-currency cost groups without fabricating costs.
- **Attempt trace boundary and additive persistence:** Core defines one
  `ProviderAttemptTrace` per logical call (callId, optional role, stream
  outcome, duration, aggregate usage, costs, attempts, filtered entries,
  counts/truncation) with hard bounds (32 attempts keeping first/last 16, 32
  filtered entries, 16 cost groups, 16 KiB serialized, requestId ≤128, other
  strings ≤256) and no representable prompt/body/header/raw-error fields. A
  per-call provider attempt observation hook supplies transport attempts,
  decisions, request ids, latency, and usage. Gateway emits exactly one trace
  per success/fallback/exhausted/filtered-only/aborted logical call (preflight
  failures emit none); sink failures are isolated. Runtime binds a per-Run sink
  that appends additive `provider_attempt_trace` session records best-effort and
  emits `AgentEvent.provider_attempt_trace`; session format stays version 2 and
  readers ignore traces for resume/messages/usage. Renderers: stream-json emits
  full normalized traces; text prints anomalies only; TUI shows fallback/failure
  lines; json stays answer-only.
- **Deterministic identity and resume validation:** Session and run starts
  persist the configuration-time baseline identity resolved from `role.require`
  - candidate order or explicit profile, ignoring request filters, context,
    budget, and breaker health; fallback/pinned candidates live only in traces.
    Resume recomputes the baseline and applies existing connection/adapter/model/
    capability-fingerprint mismatch and `--force`/legacy-session rules; graph
    resume uses the same expected-identity path. Health/budget transients do not
    mismatch; candidate order/baseline profile/capability/adapter changes do.
    Resuming starts a fresh top-level Run scope.
- **Custom adapter public API:** `defineProviderAdapter` is a typed pass-through
  preserving the adapter SPI as the single definition shape. Registry
  registration validates ids, optional SPI members, credential env, reserved
  headers, and capability descriptors, rejecting malformed/duplicate/built-in
  ids. Explicit registry injection flows through factory, diagnostics, provider
  CLI, and runtime options; there is no global mutable registration and config
  never loads JavaScript.
- **Extended CLI and safe batch downloads:** `provider embed` requires an
  explicit profile and either repeatable `--input` or one `--input-file <path|->`
  with bounded 4 MiB reads and core embedding preflight. `provider batch
  submit|status|list|cancel` require explicit profiles, bounded/strict input
  (`{items:[...]}`, ≤16 MiB), paging conflict validation, redacted outputs, and
  stable exit codes. `provider batch download` resolves a safe result reference
  (file output when present, else batch; paired `--result-kind`/`--result-id`
  override), never fetches provider-supplied URLs, requires an explicit missing
  directory with real ancestors or an existing empty real directory, rejects
  symlinks/non-directories/non-empty destinations (including ancestor symlink
  components), writes fixed `manifest.json`/`results.jsonl` with exclusive
  no-follow creation, private `0600` permissions where supported, no overwrite,
  16 MiB result bound, and invocation-scoped cleanup on failure. Result content
  is untrusted provider output and is not post-redacted; CLI diagnostics remain
  redacted.

## Alternatives considered

- Keeping routing/fallback in the core loop: the loop cannot observe transport
  attempts or semantic boundaries without leaking provider policy; the gateway
  wrapper keeps core neutral and covers compaction/subagents/graphs uniformly.
- Persisting successful/pinned candidates as session identity: would make
  resume depend on transient routing outcomes and trigger false mismatches;
  configuration-time baseline identity plus trace facts is deterministic.
- Retrying `quota` on the same candidate or falling back after semantic output:
  quota is not transient for a candidate and post-output switching duplicates
  effects/state; both are rejected.
- Estimating failed-attempt usage or pre-billing projected usage: would
  fabricate charges; settlement uses only reported usage and releases
  zero-usage reservations.
- Global mutable adapter registry or config-loaded adapter code: rejected for
  isolation, auditability, and code-execution risk; explicit injection keeps
  composition at the program boundary.
- Fulfilling batch downloads from provider-supplied URLs or provider-controlled
  filenames: rejected for SSRF/path-traversal/overwrite risk; fixed routes,
  fixed names, exclusive no-follow writes, and cleanup bound the filesystem
  effect.

## Consequences

- Runtime model calls now go through run-scoped gateways; one-shot, interactive,
  compaction, subagent, graph, and graph-resume paths share pins, ledger, and
  traces. Legacy programmatic runtimes retain pre-resolved provider fields.
- Session records gain additive `provider_attempt_trace` entries and the event
  stream gains `provider_attempt_trace`; old sessions and readers remain
  compatible. Existing session provider fingerprints may mismatch after
  candidate-chain/config changes and require `--force` per existing rules.
- `provider embed` and full `provider batch` are available on every adapter
  implementing the operations; offline CI covers embed/batch/download safety
  and two new gateway eval scenarios without network or credentials.
- Stage 8 implementation tickets (#263–#275) are complete; remaining release
  work belongs to later Stage 9/10 gates.
