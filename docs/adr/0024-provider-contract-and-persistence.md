# ADR-0024: Provider contracts and additive persistence

- Status: accepted
- Date: 2026-12-19
- Spec: #147; Stage 1: #149. Implements [ADR-0023](0023-provider-gateway-boundary.md) Stage 1 contracts.
- Related: [provider-gateway.md](../design/provider-gateway.md),
  [provider-stage-1.md](../design/provider-stage-1.md).

## Context

Stage 0 fixed the provider gateway scope but not the exact content, event,
persistence, usage, and validation contracts needed before transport, config,
and adapters can be built. Existing `Message`/`ContentPart`, `ProviderRequest`,
`ProviderEvent`, `Usage`, and `ProviderError` cover only text/tool flows; session
JSONL has no format version or provider identity; media and reasoning state have
no bounded persistence model. Choosing these shapes now is expensive to reverse
because sessions, transcripts, loop, compaction, TUI, stream-json, and every
adapter consume them.

## Decision

- **Media persistence:** binary media is stored once in a private
  content-addressed artifact store (`.mini-agent/artifacts/<sha256>`); messages
  and transcripts persist `artifact` references and never inline base64. Readers
  keep refs for listing and resolve bytes on demand for resume/provider calls,
  failing closed on missing/hash/symlink/cap errors. `MediaSource` supports
  inline (runtime), artifact, URL, and provider file id; adapters never touch
  the filesystem. Caps: 32 MiB/item, 64 MiB/message; unreferenced artifact
  cleanup is Stage 9.
- **Opaque provider metadata:** array of `{ adapter, model, data }`; sent only
  when adapter AND model match, connection-independent; canonical JSON bounded
  64 KiB/entry and 256 KiB/message (raised in Stage 6 prefactor #226 to
  256 KiB/entry and 1 MiB/message); foreign metadata stripped on switch; writer
  rejects oversize; reader skips the whole message with a warning on corrupt or
  oversize metadata.
- **Session format:** new sessions write `formatVersion: 2`; missing = 1;
  readers support 1/2; >2 fails resume and warns in listing. `session_start` and
  `run_start` add optional provider identity `{ connection, adapter, model,
  capabilityFingerprint }`; old sessions validate legacy fields only, new ones
  validate identity unless `--force`. Known delegation records stay silently
  ignored; other unknown records warn once per type; unknown parts skip that
  part with warning; malformed known parts skip the message.
- **Events and rendering:** `ProviderEvent` adds separate `citations`,
  `reasoning_delta`, `reasoning_end` (summary + opaque metadata), normalized
  `FinishReason` + raw reason on `done`, and detailed usage. `AgentEvent` adds
  reasoning text/summary and citations but NEVER opaque metadata. TUI/text hide
  reasoning; TUI shows bounded plain-text citations; stream-json emits normalized
  reasoning/citations; json output stays answer-only. Citations carry optional
  URL/title/quote and Unicode code-point offsets; caps: 1 MiB reasoning/message,
  256 citations/message.
- **Compaction/estimation:** compaction excludes reasoning text, metadata,
  binary bytes, and citation URLs; media becomes placeholders; kept messages
  retain reasoning/metadata only for same adapter+model. Estimation counts text,
  reasoning, tool text, and fixed media placeholders (`image 1600`, `document
  4000`, `audio 1000`), never base64 length.
- **Usage/cost:** `Usage` adds optional cache read/write, reasoning tokens, and
  `source: provider|estimated`; `UsageCost` uses non-negative safe-integer
  micros per field + currency; pricing adds optional cache rates; cost is kept
  separate from token counts. `ProviderError` gets the fixed category union
  plus provider/connection/model/bounded requestId/attempt; core supplies
  redaction/URL helpers (known secrets, 2000 chars, no userinfo/query/bodies);
  local abort stays `AbortError`.
- **Validation and harness:** Zod schemas in core are the single source of truth
  for external/persisted shapes; types inferred; one limits module. Request
  options use existing flat temperature/maxOutputTokens plus grouped
  `toolChoice`, `parallelToolCalls`, `responseFormat`, `providerOptions`,
  `generation`, and request-level `cache` breakpoints. Contract harness ships as
  `@mini-agent/providers/testing` subpath (mock HTTP server + scenario runner),
  excluded from CLI bundle; `FakeProvider` covers new events/usage/errors.

## Alternatives considered

- Inline base64 in JSONL: simple but bloats sessions/transcripts and duplicates
  binary bytes on every read.
- Adapter-only metadata binding: risks sending model-specific signatures/items
  to incompatible models.
- Pure additive session changes without version: cannot distinguish future
  incompatible formats.
- Persisting only reasoning signatures: breaks providers that require original
  reasoning text for round-trip.
- Float cost in `Usage`: precision drift in budgets/audit; mixing tokens and
  money obscures semantics.
- Hand-written runtime schemas only: drifts from types across four adapters; a
  private harness cannot serve custom adapters.

## Consequences

- New modules: media artifact store, schema/limits module, transcript reader,
  providers testing subpath; existing loop, compaction, session reader,
  subagent transcripts, TUI, and renderers change additively.
- Session/transcript files stay small for text and reference large binaries
  once; media store becomes a lifecycle surface for Stage 9 cleanup.
- Adapters in Stages 4–7 implement against frozen request/event/error/usage
  contracts and share one harness; opaque state works across turns but is
  dropped on provider/model switch.
- Stage 1 ships contracts/tests only; transport, resilience, config, adapters,
  gateway, and release remain the later gated stages of 0.3.0.
