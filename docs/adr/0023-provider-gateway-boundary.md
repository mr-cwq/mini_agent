# ADR-0023: Provider Gateway for v0.3.0

- Status: accepted
- Date: 2026-12-19
- Spec: #147; Stage 0 gate: #148; implementation stages: #149–#158.
- Implementation: Stage 0 design gate; implementation starts Stage 1.
- Extends: [ADR-0002](0002-openai-chat-completions-wire-format.md),
  [ADR-0008](0008-secret-containment.md),
  [ADR-0014](0014-m5-distribution-eval-and-release.md). Chat Completions stays
  one adapter, not the only wire format.
- Provider Gateway = complete provider module; Model gateway = its
  routing/fallback policy layer.

## Context

0.2.0 has one `openai-compatible` adapter, literal provider config, runtime
hard-coded construction, and retries in the core loop. It lacks timeouts, error
classification/redaction, capabilities, keychain credentials, discovery,
embeddings, batch, structured output, reasoning state, multimodal input, prompt
caching, and routing. Copying this shape per adapter spreads protocol,
resilience, and secret handling across core and CLI. v0.3.0 deepens the provider
module into a complete gateway with nothing deferred.

## Decision

- **Boundary/scope:** `@mini-agent/providers` owns adapter contracts/registry,
  config normalization, credentials, transport/resilience, four built-in
  adapters (`openai-compatible`, `anthropic`, `openai-responses`,
  `google-gemini`), programmatic custom registration, embeddings, batch,
  routing/fallback, diagnostics, attempt traces. `@mini-agent/core` keeps
  provider-neutral contracts and consumes one `LLMProvider.stream` entry point;
  loop/compaction/subagents/graph nodes own neither retries nor protocol mapping.
  Deliver every capability in [provider-gateway.md](../design/provider-gateway.md).
- **Config/credentials:** canonical `providers` (connections), `models`
  (profiles referencing a connection), `roles` (ordered candidate chains);
  legacy inline profiles/roles and `MINI_AGENT_*` aliases normalize with
  warnings, conflicts fail closed. Secrets never from files/headers/argv/logs:
  env var -> OS keychain -> fail. Auth/URL/header policy is owned by
  [provider-gateway.md](../design/provider-gateway.md) §2/§6.
- **Resilience/gateway:** adapters do one attempt and normalize events/errors/
  usage; provider pipeline owns timeouts, pre-output retry/`Retry-After`,
  concurrency/rate limits, breaker, cancellation (gateway §4). Core-loop retry
  removed. Role candidates filtered by capability/modality/context/cost/health;
  fallback only pre-first-semantic-event; successful output pins candidate for
  the Run; post-output failure is terminal. Attempt traces bounded/sanitized/
  additive session facts; failed-attempt usage counts toward budgets/cost.
- **Persistence:** messages gain additive reasoning, multimodal, citations,
  tool-result attachments, adapter-scoped opaque metadata. Sessions/transcripts
  persist additively; old sessions load unchanged; foreign metadata stripped on
  switch; metadata validated/bounded/never executed. New sessions persist
  provider/model identity + capability fingerprint for resume validation.
- **Delivery:** eleven gated stages with issues #148–#158; four adapters form
  a parallel frontier after Stage 3. See
  [provider-stage-plan.md](../design/provider-stage-plan.md). CI offline; live
  probes/evals manual, env-gated, redacted.

## Alternatives considered

- Harden one OpenAI-compatible adapter only: misses native protocols/full
  capabilities and leaves policy in core/CLI.
- Add adapters with retry still in core: other callers lack resilience, policy
  diverges.
- Put routing/retry in core loop: loop cannot see semantic events before yield;
  routing is provider policy.
- Defer capabilities/adapters: rejected by owner decision that 0.3.0 completes
  the full provider module.
- Flat self-contained profiles: duplicates connection/auth fields; legacy
  normalized instead.
- Config secret fallback, post-output retry/fallback, config-loaded adapter JS:
  rejected for secret containment, duplicate effects/state drift, and
  code-execution/credential risk.

## Consequences

Provider contracts, message/session schemas, errors, usage, and CLI surfaces
become versioned public contracts; Stage 1 lands contracts/compatibility first.
Core loop loses retry ownership; old config/sessions remain readable. Four
adapters require the shared contract harness/capability descriptor. Keychain and
live diagnostics require cross-platform security testing in Stage 9; `0.3.0`
ships only after all 11 stage gates pass.

## References

[Contract](../design/provider-gateway.md) ·
[Stage plan](../design/provider-stage-plan.md) ·
[Threat model](../design/provider-threat-model.md) ·
[Conformance](../design/provider-conformance.md) ·
`GLOSSARY.md` 三、模型
