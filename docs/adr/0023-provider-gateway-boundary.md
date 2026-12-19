# ADR-0023: Provider Gateway for v0.3.0

- Status: accepted
- Date: 2026-12-19
- Implementation: Stage 0 design gate. Implementation starts at Stage 1.
- Extends: [ADR-0002](0002-openai-chat-completions-wire-format.md) (v1 wire
  format), [ADR-0008](0008-secret-containment.md) (secret containment),
  [ADR-0014](0014-m5-distribution-eval-and-release.md)
  (deferred adapters). Replaces the v1-only acceptance of Chat Completions as
  the only adapter while retaining it as one adapter.

## Context

Through 0.2.0 mini-agent has one provider adapter (`openai-compatible`), one
literal provider value in configuration, hard-coded provider construction in
the CLI runtime, and retry handling inside the core loop. Request timeouts,
error classification/redaction, capabilities, credentials beyond environment
variables, model discovery, embeddings, batch jobs, structured outputs,
reasoning state, multimodal inputs, prompt caching, and cross-provider routing
are absent. Adding adapters by copying the current shape would spread
protocol differences, retry policy, and secret handling across core and CLI.

v0.3.0 deepens one module: the provider gateway. It builds the full platform
in one program, with no capability deferred out of the release.

## Decision

### Complete platform scope

- `@mini-agent/providers` owns adapter contracts, registry, configuration
  normalization, credentials, transport/resilience, four built-in adapters
  (`openai-compatible`, `anthropic`, `openai-responses`, `google-gemini`),
  custom adapter registration, embeddings, batch jobs, routing/fallback,
  diagnostics, and attempt observability.
- `@mini-agent/core` keeps provider-neutral contracts and consumes one
  `LLMProvider.stream` entry point. The core loop, compaction, subagents, and
  graph nodes do not own transport retries or protocol mapping.
- Deliver every capability listed in
  [provider-gateway.md](../design/provider-gateway.md): streaming, tools,
  structured outputs, reasoning with opaque round-trip state, multimodal
  inputs, citations, prompt caching, embeddings, batch, model listing, token
  counting, health checks, attempts/routing traces, and all CLI surfaces.

### Configuration and credentials

- Canonical config separates `providers` (connections), `models` (profiles
  referencing a connection), and `roles` (ordered candidate chains). Legacy
  inline profiles, role strings, and `MINI_AGENT_*` env alias load through one
  deterministic normalization and report migration; conflicts fail closed.
- Secrets never come from files, headers, argv, or logs. Resolution is explicit
  environment variable, then OS keychain, then a fail-closed credential error.
  Auth headers are adapter-owned and reserved; custom headers reject control
  characters.
- Base URLs require HTTPS except explicit loopback HTTP; userinfo is rejected;
  redirects are refused by default.

### Provider-owned resilience and gateway routing

- Adapters perform one attempt and normalize protocol events/errors/usage.
  The provider execution pipeline owns headers/idle/total timeouts, pre-output
  retry with `Retry-After`/backoff/jitter, per-connection concurrency and rate
  limits, process-local circuit breaker, and cancellation. Core loop retry is
  removed so all callers share one policy.
- A run resolves a role's ordered candidate chain, filters by required
  capabilities/modality/context/cost/health, routes deterministically, and
  falls back only before the first semantic event. After successful output the
  candidate is pinned for the run. No retry or switch occurs after semantic
  output.
- Attempt traces are bounded, sanitized, additive session facts; failed
  attempts count reported usage toward budgets and cost.

### Persistence and opaque state

- Messages gain additive content parts for reasoning, multimodal input,
  citations, tool-result attachments, and adapter-scoped opaque provider
  metadata. Sessions and transcripts persist them additively; old sessions
  load unchanged. Foreign metadata is never sent across adapters and is
  omitted when switching providers; reasoning is not treated as normal
  assistant text.
- Reasoning items/signatures round-trip only within the originating adapter.
  Readers validate and bound opaque metadata and never execute it.

### Delivery

- v0.3.0 is an eleven-stage program (Stage 0..10):
  design freeze; contracts/persistence; transport/resilience; config/registry/
  credentials/diagnostics; four adapter stages; gateway/extended CLI;
  hardening; docs/live/release.
- Stages 4–7 adapters may parallelize after Stages 2–3; Stage 8 follows all
  adapter gates. Each stage has a gate issue and explicit exit criteria in
  [provider-stage-plan.md](../design/provider-stage-plan.md).
- CI stays offline. Live probes/evals are explicit manual runs with
  environment-gated credentials and sanitized output.

## Alternatives considered

- **Keep one OpenAI-compatible adapter and harden it.** Rejected: does not
  deliver native Anthropic/Responses/Gemini semantics, reasoning state,
  multimodal, embeddings, or batch, and keeps provider policy in core/CLI.
- **Add adapters without moving resilience out of the loop.** Rejected:
  compaction/embeddings/batch would lack timeouts/retry, and protocol and retry
  policy would diverge per caller.
- **Keep retries and routing inside the core loop.** Rejected: the provider
  boundary cannot see semantic events before yield, and routing is provider
  policy, not agent-loop policy.
- **Add providers incrementally and defer some capabilities/adapters to later
  releases.** Rejected by the owner decision that 0.3.0 completes the full
  provider module; partial interfaces would be redesigned again before the
  next release.
- **Keep flat self-contained model profiles with duplicated connection fields.**
  Rejected: duplicating endpoints, credentials references, and execution policy
  across profiles obscures the connection boundary; legacy input is normalized
  for compatibility instead.
- **Allow plaintext key fallback or config secrets.** Rejected: violates the
  secret-containment boundary and widens leak surfaces.
- **Retry/fallback after partial output.** Rejected: duplicate text/tool
  effects and provider state drift; only pre-output retries are safe.
- **Load arbitrary adapter JavaScript from config.** Rejected: config-driven
  code execution and credential-access risk; custom adapters register
  programmatically through the package API.

## Consequences

- `LLMProvider`, `ProviderRequest`, `ProviderEvent`, `Message`, errors, usage,
  and session/transcript schemas become versioned public contracts; Stage 1
  must land contracts and compatibility before adapter work.
- Core loop loses retry ownership; tests and callers move to the shared
  provider wrapper. Existing config/session files remain readable through
  normalization and additive persistence.
- Four adapters multiply protocol, mock-server, and live-test surfaces; the
  shared contract harness and capability descriptor are mandatory to keep them
  consistent.
- OS keychain backends and live diagnostics introduce platform and credential
  handling requirements that Stage 9 must audit and test on Windows and Linux.
- Release `0.3.0` cannot ship until all eleven stage gates pass; partial
  implementations may merge behind stage gates only if earlier contract gates
  remain green.

## References

- Contract: [provider-gateway.md](../design/provider-gateway.md)
- Stage plan: [provider-stage-plan.md](../design/provider-stage-plan.md)
- Threat model: [provider-threat-model.md](../design/provider-threat-model.md)
- Conformance: [provider-conformance.md](../design/provider-conformance.md)
- Glossary: `GLOSSARY.md` section 三、模型