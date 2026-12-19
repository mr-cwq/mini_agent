# Provider Gateway Stage Plan

- Status: accepted 2026-12-19. Program: v0.3.0.
- Normative contract: [provider-gateway.md](./provider-gateway.md).
- Rule: v0.3.0 delivers the complete provider module in this program. No
  capability is deferred out of 0.3.0; stages order the work and define gates.

## Dependency and parallelism

```text
Stage 0 (design gate)
  -> Stage 1 (contracts + persistence)
  -> Stage 2 (transport + resilience)
  -> Stage 3 (config + registry + credentials + diagnostics base)
       -> Stages 4, 5, 6, 7 (adapters; parallel frontier after 2 + 3)
            -> Stage 8 (gateway + extended CLI)
                 -> Stage 9 (hardening)
                      -> Stage 10 (docs + live + 0.3.0 release)
```

Stages 4–7 may run in parallel once Stages 2 and 3 gates pass, provided each
uses the shared contract harness and mock-server test utilities. Stage 8
starts only after all four adapter gates pass. Every stage has a gate issue;
its sub-issues may run in parallel only after their blockers close.

## Stages

| Stage | Scope | Deliverables | Exit gate |
| --- | --- | --- | --- |
| 0 | Design freeze | `provider-gateway.md`, this plan, `provider-threat-model.md`, `provider-conformance.md`, ADR-0023, glossary terms, ticket map | User confirms shared understanding; docs merged; parent/sub-issues created |
| 1 | Neutral contracts and persistence | Extended `Message`/content parts (reasoning, image/document/audio, citations, tool-result attachments, opaque provider metadata), request options, normalized events/finish reasons, capability descriptor, error taxonomy/redaction contract, detailed usage/cost, session/transcript additive schema and tolerant readers, compaction/TUI/stream compatibility, contract-test harness skeleton | Existing suite green; contract/type tests; old-session fixtures load; additive persistence round-trip; no adapter/resilience behavior duplicated in core |
| 2 | Transport and resilience | HTTP/SSE/JSON transport with incremental UTF-8 and bounded parsing; headers/stream-idle/total timeouts; pre-output retry with `Retry-After`/backoff/jitter; per-connection concurrency and rate limiting; process-local circuit breaker; cancellation propagation; shared `LLMProvider` execution wrapper; deterministic fault-injection seams (test-only); removal of core-loop retry ownership | Transport/resilience/fault tests pass; loop/compaction/subagent callers share wrapper; existing eval suite green |
| 3 | Config, registry, credentials, diagnostics base | Canonical `providers/models/roles` schema with adapter schemas; legacy normalization/migration and env compatibility; adapter registry and custom registration API skeleton; auth strategies/reserved headers; env > OS keychain > fail resolver; Windows/macOS/Linux keychain backends with fake test backend; `provider list/check/models/auth`; model discovery; offline/live probe framework; redacted text/JSON output | Config/migration/CLI/keychain tests on Windows and Linux; no secret in output; offline checks never touch network; live probes gated by `--live` |
| 4 | `openai-compatible` adapter | Full Chat Completions streaming: SSE hardening, text/tools/structured output, reasoning where exposed with metadata round-trip, multimodal inputs, prompt caching hints/usage, detailed usage, Azure/local variants, model list, token count (provider/estimated), embeddings, batch jobs | Shared contract suite + mock-server tests; live-manual probe documented; capability preflight rejects unsupported requests |
| 5 | `anthropic` adapter | Full Messages API: streaming events, tool use/results, thinking blocks + signatures, citations, images/PDF, prompt caching breakpoints/usage, token counting, model listing, batches; unsupported upstream features declared false and rejected preflight | Shared contract suite + mock-server tests; live-manual probe documented |
| 6 | `openai-responses` adapter | Full Responses API: streaming items, function calls/outputs, reasoning items + encrypted/opaque metadata, structured outputs, multimodal inputs, prompt caching/usage, model listing, token counting, embeddings/models endpoints, batches | Shared contract suite + mock-server tests; live-manual probe documented |
| 7 | `google-gemini` adapter | Full generateContent/streamGenerateContent: function calling, thought signatures, structured output, multimodal inline/file inputs, context caching, embeddings, batches, models, token counting | Shared contract suite + mock-server tests; live-manual probe documented |
| 8 | Model gateway and extended CLI | Role candidate chains; capability/modality/context/cost-budget filtering; health/breaker-aware routing; pre-output fallback; run stickiness; attempt traces in events/session/stream output; resume validation with provider identity; custom adapter registration public API; `provider embed` and `provider batch submit/status/list/cancel/download`; safe batch download; offline gateway eval scenarios | Gateway/routing/fallback/budget/session-resume tests; CLI API tests; offline eval green; no post-output retry/switch |
| 9 | Hardening | Threat-model PT1–PT15 audit and tests; secret-redaction scan; oversized/malformed stream and parser bounds; load/concurrency/memory checks; keychain failure/cross-platform behavior; deterministic fault injection across adapters; full conformance matrix; offline eval expansion; performance and soak checks | All security/perf/fault/cross-platform/conformance/offline-eval gates green |
| 10 | Docs, live evidence, release | Update architecture/configuration/CLI/README/CONTRIBUTING; provider guide and migration notes; release notes `docs/releases/0.3.0.md`; ADR/glossary final; manual live eval per adapter (env-gated, no retry, honest pass/fail record); changesets and version bump to `0.3.0`; tag/release workflow and asset verification; close parent issue | CI full matrix (Ubuntu/Windows verify, crash, eval, packed smoke); packed artifact smoke; live evidence recorded; GitHub Release assets/checksum verified; all program issues closed |

## Stage invariants

- Stage 1 contracts are the source of truth for later stages; a later stage
  that needs a contract change updates the Stage 1 tests and this document
  before implementing adapter-specific behavior.
- Adapters never own retry, timeout, credential, or routing policy; resilience
  and gateway semantics live in Stages 2 and 8.
- Test-only fault injection uses public seams; production has no fault flags or
  environment switches.
- CI never accesses a real provider or keychain; live probes and live evals are
  manual, explicitly gated, and redacted. Missing credentials skip with a
  documented message, never a fabricated pass.
- Every stage must keep old sessions/config loading and the existing offline
  eval suite green unless a migration is explicitly tested and documented.

## Requirement coverage

| Requirement | Stages |
| --- | --- |
| Four built-in adapters + custom adapters | 4–7, 8 |
| Reasoning/opaque state, citations, multimodal | 1, 4–7 |
| Structured output, prompt caching, token count, models | 1, 4–7 |
| Embeddings and batch | 1, 4–8 |
| Timeouts, retries, rate limits, concurrency, circuit breaker | 2, 8 |
| Provider connection/model/role config, legacy migration | 3 |
| Env + OS keychain credentials | 3, 9 |
| Routing, fallback, sticky run, attempt traces | 8 |
| CLI surface and diagnostics | 3, 8 |
| Security, performance, cross-platform, offline eval | 9 |
| Live evals, docs, release 0.3.0 | 10 |