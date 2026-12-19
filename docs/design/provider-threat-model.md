# Provider Gateway Threat Model

- Status: accepted 2026-12-19 (Stage 0). Verified in Stage 9.
- Scope: provider configuration, credentials, transport, adapters, gateway
  routing, diagnostics, session/transcript persistence.

## Trust boundaries

- Configuration and environment variables are user-controlled input.
- Provider responses, streams, model metadata, reasoning metadata, citations,
  batch results, and model-discovered names are untrusted data.
- The local workspace, sessions, transcripts, and `providers` runtime share a
  trust boundary with the user; logs and diagnostics may leave the machine.
- OS keychain is a credential store; its API may fail, lock, or be unavailable.
- Each provider endpoint is untrusted for redirects, malformed framing, and
  chosen error bodies even when the credential is valid.

## Threats and required mitigations

| Id | Threat | Required mitigation | Verification |
| --- | --- | --- | --- |
| PT1 | Credential leak in errors, logs, CLI output, session/transcripts, or argv | Never include keys/auth headers/request bodies/raw response bodies; sanitize URLs (no userinfo/query); bounded redacted details; `auth set` reads hidden TTY/stdin only; secret scan tests | Error/CLI/session redaction tests; argv inspection; Stage 9 scan |
| PT2 | Auth header override or header injection | Reject reserved auth/protocol headers and control chars in user `headers`; adapter owns auth; no raw CR/LF | Config/header validation tests; mock server request assertions |
| PT3 | SSRF/base-URL abuse, redirect credential forwarding, insecure transport | HTTPS required except explicit loopback HTTP; reject userinfo; refuse redirects by default; never follow cross-origin with auth; adapter-specific path/query validation | Base-URL validation, redirect, loopback/HTTP tests |
| PT4 | Keychain exfiltration or unsafe fallback | Environment > OS keychain > fail; no plaintext file fallback/cache; `status` reveals source only; locked/unavailable backend fails closed; fake backend only in tests | Keychain backend tests, failure injection, Windows/Linux checks |
| PT5 | Credential precedence spoof/config ambiguity | Deterministic resolution; legacy normalization cannot contain secret values; conflicting legacy/canonical config fails closed; missing credential names sources only | Config/migration tests |
| PT6 | Malformed/oversized stream or response DoS | Bounded frame/line/body/event size, bounded pending tool map, incremental UTF-8 parsing, stream idle/total timeouts, abort cleanup, fail closed on framing/protocol errors | Transport parser bounds, slow/oversized/hung server tests |
| PT7 | Malicious opaque provider metadata | Treat as untrusted JSON: size/schema cap, no execution, adapter-scoped round-trip, foreign metadata omitted on switch, reader never guesses | Persistence round-trip, corruption/oversize tests |
| PT8 | Multimodal exfiltration / local file access | Adapters never read local paths or fetch URLs; caller resolves files under workspace jail; explicit bytes/URL/file-id; media/size validation; URLs redacted in traces | Adapter tests with fetch/path spies; oversized/media tests |
| PT9 | Prompt injection via provider content/citations/reasoning | Reasonings/citations/tool results remain untrusted content; no policy or approval effect; display/metadata paths cannot enable tools or alter permissions | Injection fixtures through loop/compaction/diagnostics |
| PT10 | Batch artifact path traversal/overwrite/symlink | Explicit destination directory; safe generated names; no symlink following; bounded total bytes; no overwrite; reject path separators/NUL | Batch download security tests |
| PT11 | Retry/fallback cost amplification or retry storm | Pre-output only; bounded attempts, delays, total timeout, `Retry-After` cap; rate/concurrency limits; breaker; failed-attempt usage counted; no retry after semantic event | Fault-injection, budget/usage, breaker tests |
| PT12 | Cross-provider/foreign metadata leakage | Adapters send only their own metadata; strips foreign reasoning/signatures/options; headers scoped to connection; no credential reuse across connections | Adapter/gateway switch tests |
| PT13 | Model discovery/config poisoning | Discovered model names treated as untrusted bounded identifiers; cannot alter policies/limits/prices; capability overrides validated; unknown keys rejected | Discovery/malformed metadata tests |
| PT14 | Streaming tool-call ambiguity/duplicate ids | Stable index/id policy; reject/synthesize per contract without duplicate starts; unknown indices bounded; finish reason normalized; cancellation cleans reader | Contract suite per adapter |
| PT15 | Diagnostics/observability leakage | Offline checks touch no network; live probe explicit; outputs contain status/latency/capability only; attempt traces bounded and body-free; no secrets in stream-json/session | CLI redaction, live gate, trace audit tests |

## Residual boundaries

- The provider sees prompts and attachments sent to it; local data sent through
  provider tools is governed by the workspace jail and user-provided content.
- TLS, proxy, and DNS trust follow Node/OS configuration; adapters do not add
  custom TLS bypasses.
- Live provider behavior is nondeterministic; conformance uses mock servers and
  live runs are release evidence, not CI gates.
- Redaction is heuristic for free-form provider error text; bodies are not
  persisted by default, and tests cover known secret patterns and configured
  secret values.