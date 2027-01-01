# Provider Gateway Stage Plan

- Status: accepted 2026-12-19 (v0.3.0). Contract: [provider-gateway.md](./provider-gateway.md).
- Program spec: #147; Stage 0 gate: #148; implementation stages: #149–#158.
- v0.3.0 delivers the complete provider module; no capability is deferred.

## Order and parallelism

`0 -> 1 -> 2 -> 3 -> {4,5,6,7 in parallel} -> 8 -> 9 -> 10`

Stages 4–7 may parallelize after Stage 3 using the shared contract harness and
mock-server utilities. Stage 8 requires all four adapter gates. Each stage has
a gate issue; sub-issues may parallelize after blockers close.

## Stages (ticket map)

| Stage | Issue | Scope                                                                                                                                                                                                                                                                                                                                                                          | Exit gate                                                                                                                                           |
| ----- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | #148  | Design freeze: gateway contract, stage plan, threat model, conformance, ADR-0023, glossary, ticket map                                                                                                                                                                                                                                                                         | Docs accepted/merged; issues linked; no code changes                                                                                                |
| 1     | #149  | Neutral contracts + additive persistence: content parts (reasoning, image/document/audio, citations, tool-result attachments, provider metadata), request options, events/finish reasons, capabilities, error taxonomy/redaction, detailed usage/cost, session/transcript readers, compaction/TUI/stream compatibility, contract harness skeleton                              | Existing tests green; contract/type tests; old sessions load; additive round-trip; corrupt/oversize metadata fail closed; foreign metadata stripped |
| 2     | #150  | Transport + resilience: HTTP/SSE/JSON with incremental UTF-8/bounded parsing, headers/idle/total timeouts, pre-output retry/`Retry-After`/backoff/jitter, concurrency/rate limits, circuit breaker, cancellation, shared wrapper, test-only fault injection, remove core-loop retry                                                                                            | Transport/resilience/fault tests pass; loop/compaction/subagents share wrapper; no post-event retry; existing eval green                            |
| 3     | #151  | Config + registry + credentials + diagnostics base: canonical schema/adapter schemas, legacy normalize/migrate/env compatibility (`provider migrate`), adapter registry, auth strategies/reserved headers, URL policy, env > OS keychain > fail with Windows/macOS/Linux backends + fake, `provider list/check/models/auth`, model discovery, offline/live probe framework     | Config/migration/CLI/keychain tests on Windows+Linux; no secret in output/argv; offline no network; live gated by `--live`                          |
| 4     | #152  | `openai-compatible` full adapter: SSE hardening, tools/tool choice, structured output, reasoning/metadata round-trip, multimodal, cache hints/usage, detailed usage, citations where exposed, Azure/local variants, models, token count, embeddings, batch                                                                                                                     | Shared contract + mock-server tests; Azure/local variants; unsupported fail preflight; live-manual probe documented                                 |
| 5     | #153  | `anthropic` full adapter: Messages streaming, tools/results, thinking + signatures, citations, image/PDF, prompt caching, token count, models, batches; unsupported declared false                                                                                                                                                                                             | Shared contract + mock-server tests; mapping/metadata strip; unsupported fail preflight; live-manual probe documented                               |
| 6     | #154  | `openai-responses` full adapter: streaming items, function calls, reasoning items + opaque metadata, structured output, multimodal, caching/usage, models, token count, embeddings, batches                                                                                                                                                                                    | Shared contract + mock-server tests; item ordering/metadata round-trip; unsupported fail preflight; live-manual probe documented                    |
| 7     | #155  | `google-gemini` full adapter: generateContent/streamGenerateContent, function calling, thought signatures, structured output, multimodal inline/file, context caching, embeddings, batches, models, token count                                                                                                                                                                | Shared contract + mock-server tests; signatures/metadata round-trip; unsupported fail preflight; live-manual probe documented                       |
| 8     | #156  | Model gateway + extended CLI: candidate chains, capability/modality/context/cost-budget/health filtering, deterministic routing, pre-output fallback, stickiness, attempt traces (events/sessions/stream), budget/cost accounting, resume fingerprint validation, custom adapter public API, `provider embed` + full `provider batch` with safe download, offline gateway eval | Gateway/routing/fallback/budget/resume tests; sanitized bounded traces; custom adapter contract pass; CLI/download safe; offline eval green         |
| 9     | #157  | Hardening: PT1–PT15 audit/tests, secret-redaction scan, parser/body/metadata/trace bounds, load/concurrency/memory checks, keychain failure + Windows/Linux behavior, deterministic faults across adapters, full conformance matrix, expanded offline eval                                                                                                                     | Security/perf/fault/cross-platform/conformance/offline-eval gates green                                                                             |
| 10    | #158  | Docs + live + release: architecture/config/CLI/README/CONTRIBUTING, provider guide/migration, ADR/glossary, `docs/releases/0.3.0.md`, manual env-gated live eval per adapter (honest pass/fail/skip), changesets/version `0.3.0`, tag/release workflow, asset verification, close #147                                                                                         | CI full matrix + packed smoke; live evidence; GitHub Release assets/checksum verified; all issues closed                                            |

Stage 8 implementation/evidence: [provider-stage-8.md](./provider-stage-8.md) and
[ADR-0030](../adr/0030-model-gateway-routing-budget-attempt-traces-and-safe-batch-download.md)
(#263–#275, gate #156).

## Invariants

- Stage 1 contracts are normative; later contract changes update Stage 1 tests
  and this document before adapter work.
- Adapters never own retry, timeout, credential, or routing policy (Stages 2, 8).
- Fault injection uses public test seams; production has no fault flags.
- CI is offline and keychain-free; live runs are manual, gated, redacted;
  missing credentials skip explicitly, never fake a pass.
- Every stage keeps old sessions/config loading and the offline eval green
  unless a tested, documented migration is part of that stage.
