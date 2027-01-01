---
"@mini-agent/core": minor
"@mini-agent/providers": minor
"mini-agent": minor
---

Add Stage 8 model gateway routing/fallback, attempt traces, run budgets, and
extended provider CLI. `ModelGateway.createRun` creates a run-scoped
`GatewayRun` with per-role candidate pins, deterministic
capability/modality/context/budget/health filtering, pre-output fallback
(`off`/`before-pin`/`always`), gateway-only `quota` fallback, sanitized
aggregate errors, and candidate request model/metadata/default shaping; runtime
wires one scope per top-level Run across orchestrator, compaction, subagents,
and graph resume, with deterministic baseline identity/resume validation and
additive bounded `provider_attempt_trace` session/event facts (stream-json full,
text/TUI anomalies, json quiet). Run-scoped token/cost budget ledgers use
`budget` config/env aliases with atomic reservation/settlement, failed-attempt
reported usage accounting, pricing/currency filtering, and bounded per-currency
cost groups. Add the public `defineProviderAdapter` API and explicit registry
injection, plus `provider embed` and full `provider batch
submit|status|list|cancel|download` CLI with bounded strict inputs, redacted
outputs, stable exit codes, and exclusive symlink-safe fixed-name downloads.
