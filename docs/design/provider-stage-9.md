# Provider Gateway Stage 9: Security, Bounds, Fault, Performance, and Cross-Platform Hardening

- Status: design accepted 2027-01-01 (Stage 9 #157; parent #147). Normative
  links: [provider-gateway.md](./provider-gateway.md),
  [provider-threat-model.md](./provider-threat-model.md),
  [provider-conformance.md](./provider-conformance.md),
  [provider-stage-plan.md](./provider-stage-plan.md), [ADR-0031](../adr/0031-provider-gateway-hardening-boundaries.md).
- Scope: audit and harden the complete provider gateway against PT1–PT15:
  security contract tightening, fixed resource/call bounds, deterministic
  fault/contract/performance suites, secret scanning, cross-platform keychain
  and CLI coverage, and expanded offline evals.
- Stage 9 adds no user commands or configurable security limits. Live evidence
  and release work remain Stage 10 (#158).

## 1. Confirmed decisions

- **Delivery boundary:** fix findings at their owning boundary; keep documented
  valid configuration, legacy sessions/transcripts readable, CLI contracts, and
  offline evals compatible. Unsafe/unbounded input may be tightened fail-closed
  without a new migration. Public contract changes update Stage 1/2/8 additive
  notes and ADR-0031.
- **Operator visibility:** `provider list` adds an additive resolved
  `execution` policy summary (timeouts, retry, limits, breaker defaults merged)
  per connection in text/JSON; no secrets. Internal fixed bounds stay out of
  CLI contracts.
- **Traceability:** tests carry `[PTn]` title markers; the Stage 9 design doc
  holds the PT1–PT15 evidence matrix; an evidence guard test verifies complete
  coverage and referenced files/markers exist.
- **Secret scan:** zero-dependency `scan:secrets` scans tracked files, build
  output, and temporary artifact roots using high-precision rules; reports only
  rule ID and path/line. No git history scan, no generic entropy scan. Existing
  synthetic key literals become runtime-constructed values; no path allowlist.
- **Keychain-free CI:** CI stays offline and keychain-free. Platform backends
  run deterministic contract/failure matrices through injected platform/process
  seams; real OS keychain probes are opt-in manual; macOS stays best-effort.
- **No production fault switches:** deterministic faults live in mock server and
  testing exports only.

## 2. Owning boundaries and modules

| Area               | Owning boundary                                                                                                    | Stage 9 changes                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Core contracts     | `packages/core/src/provider-schemas.ts`, `errors.ts`, `attempt-trace.ts`, `limits.ts`                              | connection-scoped metadata, URL media policy, duplicate tool-id validation, trace/known-secret redaction, bounds         |
| Transport/security | `packages/providers/src/transport/*`, `adapters/security.ts`                                                       | manual-only redirects, Unicode control rejection, SSE frame/stream caps, request-capture and error-body bounds           |
| Execution/gateway  | `execution/{admission,attempt-engine,policy}.ts`, `gateway/model-gateway.ts`                                       | call deadline/attempt cap, pending pre-semantic buffer cap, known-secret propagation                                     |
| Adapters           | `openai`, `anthropic`, `openai-responses`, `google-gemini` streams/batch                                           | output-text cap, duplicate id rejection, incremental batch parsing, metadata connection stamping                         |
| Credentials/CLI    | `credentials/*`, `diagnostics/*`, `apps/cli/src/provider-*.ts`, `config.ts`, `render.ts`                           | keychain fixes, discovery/trace redaction, bounded config/migration reads, identity-checked downloads, execution summary |
| Verification       | `packages/providers/src/testing/*`, `evals/src/scenarios/*`, `scripts/secret-scan.mjs`, `.github/workflows/ci.yml` | fault primitives/matrix, shared conformance runner, perf suites, canaries, scan job, offline evals                       |

## 3. Security contract hardening

- **Connection-scoped opaque metadata (PT12):** new metadata entries carry
  `connection`; selection/sending requires exact
  `adapter + model + connection` match. Legacy entries without `connection`
  remain readable but are never replayed. Session format version stays 2.
- **Multimodal URL policy (PT8/PT3):** `url` media sources allow `https:` only,
  reject userinfo, control characters, fragments, and literal
  localhost/loopback/private/link-local hosts (including IPv4/IPv6 forms).
  Signed query parameters stay allowed but are stripped from errors/logs.
  Runtime/CLI never synthesize `url` sources from model or tool output.
  Adapters still never fetch URLs; provider-side DNS/redirect policy is a
  documented residual boundary.
- **Duplicate tool-call ids (PT14):** duplicate non-empty tool-call ids within
  one response are a non-retryable `protocol` failure across all adapters and
  core validation; omitted-id synthesis/requirements remain adapter-specific.
- **Redirects/headers (PT2/PT3):** shared transport is fixed manual (3xx is
  non-retryable `protocol`); the public `"follow"` redirect mode is removed.
  Header/credential/URL validation rejects all Unicode control/line-separator
  characters (`Cc`, `Zl`, `Zp`), not only ASCII C0/DEL.
- **Known-secret redaction (PT1/PT15):** capture/serialization-level redaction
  receives runtime `knownSecrets` for attempt traces (including request ids,
  call/profile fields), trace text/TUI/stream renderers, and model discovery
  display/normalization. Provider-supplied model ids/display names are
  untrusted and redacted.
- **Untrusted content (PT9):** malicious text, reasoning, citations, metadata,
  and tool arguments never alter policy, permissions, approval rules, limits,
  or tool enablement; dedicated injection fixtures cover core/stream/session
  paths.
- **Batch download (PT10):** destination directory identity (`realpath` and
  `dev/ino`) is revalidated before every create/write/cleanup; mismatches fail
  closed without deleting paths not created by this invocation. Existing
  missing-directory or real-empty-directory contract stays. Deterministic swap
  seams test detection; same-user directory rename TOCTOU remains documented
  residual.

## 4. Fixed resource and call bounds

All production bounds are fixed constants owned by their boundary. Programmatic
transport limit overrides may only tighten values, never exceed production
maxima. Response-side violations fail as non-retryable `protocol`; local input
violations fail as `ProviderRequestError`/`invalid_request`.

| Bound                                          | Value                                                                            | Owner                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------- |
| SSE line / event                               | 1 MiB / 4 MiB                                                                    | transport limits       |
| SSE frames / total stream bytes                | 100,000 (including comment/heartbeat frames) / 64 MiB                            | transport SSE parser   |
| JSON response / error body                     | 16 MiB / 64 KiB                                                                  | transport              |
| Adapter accumulated output text per message    | 4 MiB (all four adapters)                                                        | adapter streams        |
| Tool-call arguments / indices / items / blocks | 4 MiB / existing per-adapter caps (512/1024 etc.)                                | adapters               |
| Reasoning / citations / metadata / media       | 1 MiB / 256 / 256 KiB entry, 1 MiB message / 32 MiB item, 64 MiB message         | core limits            |
| Gateway pre-semantic pending buffer            | 256 events / 1 MiB                                                               | gateway                |
| Batch line / JSONL / results / items / list    | 1 MiB / 16 MiB / 16 MiB / 50,000 / 100                                           | core limits + adapters |
| Attempt trace                                  | 16 KiB / 32 attempts / 32 filtered / 16 cost groups; request id 128, strings 256 | core attempt trace     |
| CLI bounded reads                              | config/migration 4 MiB, embed 4 MiB, batch input 16 MiB, download 16 MiB         | CLI + core limits      |
| Mock server request capture                    | default 128 MiB, test-configurable lower                                         | testing mock server    |
| Logical call attempts / wall-clock deadline    | 64 transport attempts / 30 minutes                                               | execution + gateway    |

Every bound has cap-1 pass and cap reject coverage; streaming violations cancel
the reader promptly and never echo payloads.

### Call-scoped deadline and attempt cap

The deadline starts when a logical provider call begins (gateway or direct
execution), includes admission queue wait, permits, backoff, retries, and all
gateway fallback candidates, and is independent of per-attempt headers/idle/
total timeouts. Existing per-attempt timeouts remain unchanged. Exceeding the
deadline returns a non-retryable aggregate `timeout`; exceeding 64 total
transport attempts returns a non-retryable aggregate `overloaded`. Both release
permits/budget reservations and emit trace entries.

## 5. Verification architecture

- **PT evidence:** `[PTn]` test markers + Stage 9 evidence matrix + guard test
  verifying PT1–PT15 coverage and file/marker references.
- **Secret scan:** `scripts/secret-scan.mjs` rules cover provider key prefixes,
  PEM private keys, auth headers, and URL userinfo; runtime canary tests use
  generated synthetic secrets across session/transcript/trace/CLI/log outputs;
  CI runs the scan on Windows and Linux. Synthetic literals in existing tests
  are replaced with runtime-constructed values.
- **Fault injection:** `@mini-agent/providers/testing` mock server gains bounded
  request capture and generator/malformed-framing/slow/upload-abort/
  connection-refusal primitives; a shared fault matrix runs against all four
  built-ins and a custom adapter, asserting normalized category, retryability,
  attempt count, no duplicate semantic events, trace, and no timeout cascade.
- **Conformance:** capability-driven shared contract suite runs across four
  built-ins plus the custom adapter; unsupported capabilities assert preflight
  rejection; coverage checks ensure every well-known capability/matrix row has
  cases and descriptors match conformance documentation.
- **Performance/memory:** normal `pnpm test` suites use structural counters
  (peak buffered bytes, pending events, queue length, permits released,
  request/retry counts) plus generous wall-clock/heap ceilings and opt-in
  `MINI_AGENT_PERF_REPORT=1` JSON lines. Workloads cover large fragmented SSE and
  tool-call streams, cap rejection, gateway concurrency/budget/permit/breaker
  behavior, hung/slow timeout cascades, batch/download bounds, and repeated
  bounded traces/sessions.
- **Cross-platform:** win32/linux/darwin keychain backends run full failure
  matrices via injected platform/runner (unavailable, locked, timeout, nonzero,
  malformed/oversize output, start failure, missing delete); Windows PowerShell
  output encoding and locale-independent Linux classification are fixed. Pure
  path/CLI tests run on Windows/Linux; real symlink/junction cases run only
  where supported with fail-closed coverage; opt-in manual keychain probe
  documented outside CI.
- **Offline evals:** add `provider-security-canary`, `provider-fault-bounds`,
  and `provider-batch-safe-download`; exhaustive protocol/fault combinations
  stay in unit/contract suites. No live scenarios or credentials added.

## 6. PT1–PT15 evidence plan

Exact test titles and files are finalized by the Stage 9 closeout once suites
land; every PT must carry at least one `[PTn]` marker.

| PT   | Primary evidence                                                                  |
| ---- | --------------------------------------------------------------------------------- |
| PT1  | secret scan, synthetic canary tests, redaction/discovery/trace knownSecrets tests |
| PT2  | header/credential Unicode control tests, adapter mock-server auth tests           |
| PT3  | URL/redirect/loopback transport tests, URL media policy tests                     |
| PT4  | keychain backend failure/cross-platform matrix, opt-in manual probe               |
| PT5  | config precedence/ambiguity/migration tests and bounded config reads              |
| PT6  | transport/adapter/pending/batch/CLI bound tests and perf suites                   |
| PT7  | metadata corruption/oversize/connection-scope tests                               |
| PT8  | URL media policy tests, adapter no-fetch spies, runtime synthesis tests           |
| PT9  | injection fixtures across text/reasoning/citations/metadata/tool inputs           |
| PT10 | identity-safe download tests, symlink/junction/overwrite/limits/cleanup           |
| PT11 | call deadline/attempt cap, breaker/queue/retry/fallback fault tests               |
| PT12 | connection-scoped metadata and cross-adapter switch/strip tests                   |
| PT13 | discovery redaction/bounds/policy-isolation tests                                 |
| PT14 | duplicate tool-id rejection and shared contract matrix                            |
| PT15 | diagnostics/live/stream/trace redaction tests and offline live-gate tests         |

## 7. Residual boundaries

- Providers still see sent prompts/attachments; TLS/DNS/proxy follow Node/OS
  settings; provider-side URL fetching has DNS/rebinding/redirect policy outside
  the local boundary.
- Same-user filesystem directory rename race remains a reduced/detected TOCTOU
  residual, never silently followed.
- Free-form error redaction is heuristic while bodies are never persisted.
- Live provider behavior is nondeterministic and manual-only; macOS keychain is
  best-effort; CI remains offline and keychain-free; git history is not scanned.

## 8. Handoff

- Stage 9 closeout adds exact evidence, updates threat model/conformance/Stage
  1/2/8 additive notes/architecture/changeset, runs full verification, and
  records results on gate #157.
- Stage 10 owns provider guide/migration docs, live evidence per credentialed
  adapter, version 0.3.0, release assets, and closing #147.
