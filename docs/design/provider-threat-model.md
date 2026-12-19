# Provider Gateway Threat Model

- Status: accepted 2026-12-19 (Stage 0 #148; verified Stage 9 #157). Program
  spec: #147.
- Boundaries: config/env are user input; provider responses, streams, metadata,
  citations, model discovery, and batch results are untrusted; logs/diagnostics
  may leave the machine; OS keychain may be unavailable/locked; endpoints are
  untrusted for redirects and malformed/chosen error bodies.

| Id   | Threat                                                      | Required mitigation                                                                                                                                   | Verification                                   |
| ---- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| PT1  | Credential leak in errors/logs/CLI/session/transcripts/argv | No keys, auth headers, request/response bodies; URLs omit userinfo/query; bounded redacted detail; `auth set` reads TTY/stdin only; secret scan       | Redaction/CLI/session/argv tests; Stage 9 scan |
| PT2  | Auth header override / injection                            | Reject reserved auth/protocol headers and CR/LF/control chars; adapter owns auth                                                                      | Config/header/mock-server tests                |
| PT3  | SSRF/base-URL/redirect/insecure transport                   | HTTPS except explicit loopback HTTP; reject userinfo; refuse redirects by default; adapter path/query validation                                      | URL/redirect/loopback tests                    |
| PT4  | Keychain exfiltration/unsafe fallback                       | Env > keychain > fail; no plaintext cache/file; status source-only; locked/unavailable fails; fake backend only in tests                              | Keychain/failure/cross-platform tests          |
| PT5  | Credential precedence spoof/config ambiguity                | Deterministic resolution; legacy never holds secrets; legacy/canonical conflicts fail; missing error names sources only                               | Config/migration tests                         |
| PT6  | Malformed/oversized stream DoS                              | Bounded frame/line/body/event/pending map, incremental UTF-8, idle/total timeouts, abort cleanup, fail closed                                         | Parser bounds + hung/slow/oversize tests       |
| PT7  | Malicious opaque metadata                                   | Untrusted JSON; size/schema cap; never execute; adapter-scoped; foreign stripped; readers never guess                                                 | Round-trip/corruption/oversize tests           |
| PT8  | Multimodal exfiltration/local file access                   | Adapters never read local paths or fetch URLs; caller resolves under workspace jail; explicit bytes/URL/file-id; media/size validation; URLs redacted | Adapter spies + media/size tests               |
| PT9  | Prompt injection via provider content/citations/reasoning   | Treated as untrusted data; no policy/approval/tool-enable effect                                                                                      | Injection fixtures                             |
| PT10 | Batch path traversal/overwrite/symlink                      | Explicit destination; safe generated names; no symlink following; bounded bytes; no overwrite; reject separators/NUL                                  | Batch download security tests                  |
| PT11 | Retry/fallback cost amplification/storm                     | Pre-output only; bounded attempts/delay/total timeout/`Retry-After` cap; rate/concurrency limits; breaker; failed usage counted; no post-event retry  | Fault/budget/breaker tests                     |
| PT12 | Cross-provider metadata leakage                             | Adapters send only own metadata; strip foreign reasoning/signatures/options; headers connection-scoped; no credential reuse                           | Adapter/gateway switch tests                   |
| PT13 | Model discovery/config poisoning                            | Discovered names bounded untrusted identifiers; cannot alter policy/limits/prices; overrides validated; unknown keys rejected                         | Discovery/malformed metadata tests             |
| PT14 | Tool-call ambiguity/duplicate ids                           | Stable index/id policy; reject/synthesize per contract; bounded unknown indices; normalized finish; reader cleanup                                    | Per-adapter contract suite                     |
| PT15 | Diagnostics/observability leakage                           | Offline no network; live explicit; status/latency/capability only; traces bounded/body-free; no secrets in stream-json/session                        | CLI redaction/live gate/trace tests            |

Residual boundaries: providers see sent prompts/attachments; TLS/DNS/proxy
follow Node/OS settings (no bypass); live behavior is nondeterministic and
manual-only; free-form error redaction is heuristic while bodies are never
persisted by default.
