# Provider Gateway Conformance

- Status: accepted 2026-12-19 (Stage 0). Gates Stages 1–10.
- Normative behavior: [provider-gateway.md](./provider-gateway.md),
  [provider-threat-model.md](./provider-threat-model.md).

## Test layers

| Layer | Scope | Runs |
| --- | --- | --- |
| Contract harness | One adapter-independent suite over all four built-in adapters plus a custom test adapter: request mapping, SSE/JSON framing (fragmentation, CRLF, UTF-8 boundaries, comments, `[DONE]`/terminal signals), text/tools/structured outputs, reasoning round-trip, multimodal, caching, detailed usage, citations, errors/retryability, cancellation, malformed/oversized/hung streams | Offline CI (`pnpm test`) |
| Config/registry/credentials | Canonical `providers/models/roles`, adapter schemas, legacy normalization/migration, env precedence, OS keychain resolver and fake backend, reserved headers, URL rules, unknown-key rejection | Offline CI, Windows + Linux |
| Resilience/fault | Headers/idle/total timeouts, pre-output retry only, `Retry-After` clamp, jitter bounds, concurrency/rate permits with abort, breaker transitions, cancellation across all layers, deterministic test-only faults | Offline CI |
| Gateway/routing | Candidate filtering by capability/modality/context/cost/budget/health; ordered fallback only pre-output; no retry/switch after semantic output; run stickiness; metadata stripping on switch; attempt trace + usage/cost accounting; resume validation | Offline CI |
| CLI/diagnostics | `provider list/check/models/auth/embed/batch` text/JSON, exit codes, offline no-network, `--live` explicit, redaction, batch download safety | Offline CI + mock server; live manual |
| Security | PT1–PT15 mitigations, secret scan, injection fixtures, redirect/SSRF/header/URL tests, parser bounds, metadata corruption, batch paths | Offline CI |
| Performance/memory | Large streamed responses, many chunks/tool calls, concurrent calls, batch manifest/download bounds, bounded memory/queues, no timeout cascade | Offline CI (bounded thresholds) |
| Evals | Offline scenarios for structured outputs, multimodal/tool flows, fallback/routing/attempt trace, custom adapter registration, session compatibility; live scenarios per adapter | Offline CI; live manual env-gated |
| Packed artifact | Built CLI includes provider module, runs `provider list/check` offline and a mock-server headless run; no internal package resolution at install time | CI packed smoke |

## Adapter capability matrix (expected upstream behavior)

`✓` implemented; `—` upstream does not provide it, declared false, and fails
preflight with `unsupported_capability`; `E` estimated token count labeled
`estimated`; `P` provider-specific endpoint/variant.

| Capability | openai-compatible | anthropic | openai-responses | google-gemini |
| --- | --- | --- | --- | --- |
| Streaming text/tools | ✓ | ✓ | ✓ | ✓ |
| Structured outputs (JSON Schema) | ✓ (adapter-specific strictness) | ✓ | ✓ | ✓ |
| Reasoning blocks + opaque round-trip | ✓ (when vendor exposes) | ✓ (thinking + signature) | ✓ (reasoning items) | ✓ (thought signature) |
| Multimodal: image/document/audio | ✓ / P / P | ✓ / ✓ / — | ✓ / ✓ / ✓ | ✓ / ✓ / ✓ |
| Citations | P | ✓ | ✓ | ✓ |
| Prompt caching | P | ✓ explicit breakpoints | ✓ auto | ✓ context cache |
| Embeddings | ✓ `/embeddings` | — | ✓ `/embeddings` | ✓ embedContent/batchEmbedContents |
| Batch jobs | ✓ (when endpoint supports) | ✓ | ✓ | ✓ |
| Model listing | ✓ `/models` | ✓ | ✓ `/models` | ✓ models |
| Token counting | P | ✓ count_tokens | ✓ | ✓ countTokens |
| Usage detail | ✓ cache/reasoning when reported | ✓ cache tokens | ✓ reasoning/cache | ✓ cache/thought |
| Health/live probe | ✓ | ✓ | ✓ | ✓ |

Every adapter also runs the shared error, cancellation, resilience, security,
and CLI test suites. Adapter-specific tests cover protocol edge cases and
upstream quirks documented in its stage design.

## Live evaluation policy

- Live runs are manual (`pnpm eval:live` or provider live scenario), require
  the adapter's credential and endpoint, and never run in CI.
- A missing credential prints the required environment variable and exits
  without a network call; it is reported as skipped, never passed.
- Live runs use minimal bounded prompts/requests, redact outputs, record honest
  pass/fail and usage, and do not auto-retry failed evaluations.
- Provider model names and endpoints in release notes come from environment
  configuration, never from committed secrets.

## Evidence

Each stage records evidence in its gate issue and updates the relevant design
or release document. Release `0.3.0` requires: CI matrix green, offline eval
green, packed smoke green, security/conformance suites green, live evidence for
each adapter that has configured credentials (with documented skips
otherwise), and release asset checksum verification.