# Provider Gateway Conformance

- Status: accepted 2026-12-19 (Stage 0 #148; gates Stages 1–10 #149–#158).
  Program spec: #147.
- Normative: [provider-gateway.md](./provider-gateway.md),
  [provider-threat-model.md](./provider-threat-model.md). Stage 4
  implementation details and live-manual probes:
  [provider-stage-4.md](./provider-stage-4.md). Stage 5 Anthropic
  implementation details and live-manual probes:
  [provider-stage-5.md](./provider-stage-5.md). Stage 6 OpenAI Responses
  implementation details and live-manual probes:
  [provider-stage-6.md](./provider-stage-6.md). Stage 7 Google Gemini
  implementation details and live-manual probes:
  [provider-stage-7.md](./provider-stage-7.md). Stage 8 model gateway, budgets,
  attempt traces, custom adapter API, embed/batch CLI, and offline gateway evals:
  [provider-stage-8.md](./provider-stage-8.md).

## Test layers

| Layer                       | Scope                                                                                                                                                                                                                                                                             | Runs                           |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Contract harness            | Adapter-independent suite for 4 built-ins + custom test adapter: request mapping, SSE/JSON framing (fragmentation, CRLF, UTF-8, comments, terminal), text/tools/structured/ reasoning/multimodal/caching/citations/usage/errors/retryability/cancellation/malformed/oversize/hung | Offline CI                     |
| Config/registry/credentials | Canonical schema, adapter schemas, legacy normalize/migrate, env precedence, keychain + fake, reserved headers, URL rules, unknown-key rejection                                                                                                                                  | Offline CI, Windows+Linux      |
| Resilience/fault            | Headers/idle/total timeouts, pre-output retry only, `Retry-After` clamp, jitter, concurrency/rate abort, breaker transitions, cancellation, deterministic test faults                                                                                                             | Offline CI                     |
| Gateway/routing             | Capability/modality/context/cost/budget/health filters, ordered pre-output fallback, no post-output switch, stickiness, metadata strip, attempt trace + usage/cost, budget ledger/reservation, deterministic baseline identity/resume validation, explicit profile no-fallback    | Offline CI                     |
| CLI/diagnostics             | `provider list/check/models/auth/embed/batch` text/JSON, exit codes, offline no-network, `--live` explicit, redaction, embed/batch strict bounds, batch download safety (`O_NOFOLLOW`/exclusive/0600/16 MiB/cleanup)                                                              | Offline CI + mock; live manual |
| Security                    | PT1–PT15, secret scan, injection, redirect/SSRF/header/URL, parser bounds, metadata corruption, batch paths                                                                                                                                                                       | Offline CI                     |
| Performance/memory          | Large streams, many chunks/tool calls, concurrent calls, batch manifest/download bounds, bounded memory/queues, no timeout cascade                                                                                                                                                | Offline CI                     |
| Evals                       | Offline structured/multimodal/fallback/routing/attempt-trace/custom-adapter/session compatibility, `gateway-routing-fallback`, `gateway-budget-trace`; live per adapter                                                                                                           | Offline CI; live manual gated  |
| Packed artifact             | Built CLI includes provider module; offline `provider list/check`; mock-server headless run; no workspace-package resolution at install                                                                                                                                           | CI packed smoke                |

## Adapter capability matrix

`✓` implemented; `—` upstream lacks it, declared false, fails preflight
`unsupported_capability`; `E` estimated count labeled `estimated`; `P`
provider-specific endpoint/variant.

| Capability                      | openai-compatible                                     | anthropic              | openai-responses            | google-gemini                     |
| ------------------------------- | ----------------------------------------------------- | ---------------------- | --------------------------- | --------------------------------- |
| Streaming text/tools            | ✓ (DeepSeek: no parallel calls)                       | ✓                      | ✓                           | ✓                                 |
| Structured output (JSON Schema) | ✓ standard/OpenRouter; DeepSeek `json_object` only    | ✓                      | ✓                           | ✓                                 |
| Reasoning + opaque round-trip   | P (request hint standard; blocks DeepSeek/OpenRouter) | ✓ thinking+signature   | ✓ reasoning items           | ✓ thought signatures/summaries    |
| Image / document / audio        | ✓ standard/OpenRouter; ✓/—/— DeepSeek                 | ✓ / ✓ / —              | ✓ / ✓ / ✓                   | ✓ / ✓ / ✓                         |
| Citations                       | ✓ standard/OpenRouter; — DeepSeek                     | ✓                      | ✓                           | ✓ grounding + legacy fallback     |
| Prompt caching                  | ✓ auto + explicit standard/OpenRouter; auto DeepSeek  | ✓ explicit breakpoints | ✓ auto                      | ✓ cachedContent; explicit —       |
| Embeddings                      | ✓ standard `/embeddings`; Azure deployment route      | —                      | ✓ `/embeddings`             | ✓ embedContent/batchEmbedContents |
| Batch                           | ✓ standard/Azure                                      | ✓                      | ✓ `/batches`                | ✓ inline + file results           |
| Model listing                   | ✓ `/models` (Azure `/openai/models`)                  | ✓                      | ✓ `/models`                 | ✓ models                          |
| Token counting                  | E (estimated, offline)                                | ✓ count_tokens         | P `/responses/input_tokens` | P countTokens; estimated —        |
| Usage detail                    | ✓ cache/reasoning when reported                       | ✓ cache tokens         | ✓ reasoning/cache           | ✓ cache/thought                   |
| Health/live probe               | ✓ model-listing probe                                 | ✓                      | ✓                           | ✓                                 |

All adapters also run shared error, cancellation, resilience, security, and CLI
suites plus adapter-specific protocol edge cases.

## Live policy and evidence

- Live runs are manual (`pnpm eval:live`, adapter live scenario, or explicit
  `mini-agent provider check --live`), require the adapter
  credential/endpoint, never run in CI. Missing credential prints the
  variable and exits without network for `pnpm eval:live`; `provider check
  --live` reports the live probe entry `skip` after a local credential failure
  with exit 2 and no network. Report as skipped, never passed.
- Stage 4 live-manual probe commands, config examples, redaction, and exit
  codes for standard, Azure, DeepSeek, and OpenRouter are in
  [provider-stage-4.md](./provider-stage-4.md#8-live-manual-probes).
- Stage 5 Anthropic live-manual probe commands/config, explicit `--live`
  model-listing scope, redaction, credential-missing skip, and offline CI
  guarantees are in
  [provider-stage-5.md](./provider-stage-5.md#8-live-manual-probes).
- Stage 6 OpenAI Responses live-manual probe commands/config, explicit `--live`
  model-listing scope, redaction, credential-missing skip, and offline CI
  guarantees are in
  [provider-stage-6.md](./provider-stage-6.md#8-live-manual-probes).
- Stage 7 Google Gemini live-manual probe commands/config, explicit `--live`
  model-listing scope, redaction, credential-missing skip, and offline CI
  guarantees are in
  [provider-stage-7.md](./provider-stage-7.md#8-live-manual-probes).
- Stage 8 adds manual `provider embed` and `provider batch` examples/probes and
  bounded download semantics in
  [provider-stage-8.md](./provider-stage-8.md); no new live scenarios are added,
  and CI remains fully offline and credential-free.
- Use minimal bounded prompts/requests, redacted output, honest pass/fail and
  usage; no auto-retry of failed evaluations; no secrets in repo/release notes.
- Each stage gate records evidence in the gate issue and updates the relevant
  design/release doc. `0.3.0` requires CI matrix, offline eval, packed smoke,
  security/conformance suites, live evidence per credentialed adapter
  (documented skips otherwise), and verified release assets/checksum.
