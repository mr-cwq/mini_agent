# Provider Gateway Stage 1: Contracts and Additive Persistence

- Status: accepted 2026-12-19 (grilling confirmed; implementation ticket #149). Program spec: #147. Parent contract: [provider-gateway.md](./provider-gateway.md). Decisions: [ADR-0024](../adr/0024-provider-contract-and-persistence.md).
- Scope: provider-neutral contracts, schemas, limits, persistence/readers, loop/compaction/TUI/stream compatibility, usage/cost/error/redaction helpers, and contract-test harness skeleton.
- Later stages (same 0.3.0 program, not deferred): transport/resilience (#150), config/registry/credentials (#151), adapters (#152–#155), gateway/CLI/extended APIs (#156), hardening (#157), release (#158). Stage 1 must not implement those policies.

## 1. Module map

```text
packages/core/src/
  types.ts            content parts, media sources, citations, metadata, usage
  provider.ts         ProviderRequest options, capabilities, LLMProvider
  provider-analysis.ts required capabilities/modalities + input token estimate
  attempt-trace.ts    bounded ProviderAttemptTrace schema/normalization/serialization
  events.ts           ProviderEvent + AgentEvent extensions
  errors.ts           ProviderError taxonomy + sanitized detail/URL helpers
  usage.ts            usage arithmetic, usage details, micro-unit cost
  provider-schemas.ts Zod schemas for external/persisted shapes + limits
  media-artifacts.ts  content-addressed private artifact store
  session.ts          formatVersion 2, provider identity, media externalization
  session-reader.ts   versioned tolerant decoding/hydration
  subagent.ts         transcript write externalization + shared transcript reader
  compaction.ts       placeholder serialization + estimator
  loop.ts            event assembly (reasoning/citations) + semantic-event tracking
packages/providers/src/
  testing/            exported via @mini-agent/providers/testing (not main index)
  fake.ts             FakeProvider extended for new events/usage/errors
apps/cli/src/
  tui.tsx, render.ts, interactive-session.ts   reasoning hidden; citations/stream-json
```

## 2. Content, media, and opaque state

- `MediaSource` union: `inline` (base64 + mediaType + bytes), `artifact`
  (`sha256` + mediaType + bytes), `url` (url + optional mediaType), `fileId`
  (fileId + optional mediaType). `image`/`document`/`audio` parts each carry one
  source. Adapters receive inline/url/fileId; never read local paths or fetch
  URLs. Local file reading stays caller/workspace-jail responsibility.
- Persistence externalizes inline media: `SessionStore.recordMessage` and
  transcript writes store `artifact` refs under `.mini-agent/artifacts/<sha256>`
  (atomic temp+rename, content hash verified, 0600 where supported). Identical
  content dedupes. `readSessionFile`/listing keeps refs without loading bytes;
  resume/provider materialization resolves artifacts on demand with fail-closed
  checks (missing, symlink/non-regular, hash mismatch, cap overflow). Legacy
  inline media is still read and re-externalized on rewrite/new records.
- Limits: 32 MiB per media item and 64 MiB per message; adapters may declare
  stricter capability limits. Unreferenced artifact cleanup runs in Stage 9
  hardening (content-addressed reference scan), not implicitly.
- `providerMetadata` on message/part is an array `{ adapter, model, data }`;
  only entries matching the request's adapter AND model are sent; connection is
  not bound; foreign entries are dropped on switch. `data` is validated JSON,
  never executed; serialized caps 256 KiB per entry and 1 MiB per message
  (raised in Stage 6 prefactor #226 for encrypted reasoning payloads).
  Writer refuses oversize; reader treats malformed/oversize metadata as a
  malformed message and skips the whole message with a warning.
- `Citation`: `{ url?, title?, quote?, startIndex?, endIndex? }`; offsets are
  Unicode code-point offsets into assembled assistant text (absent allowed for
  source-level citations). Text parts gain optional `citations`. Tool results
  keep string `content` and gain optional `attachments?: ContentPart[]`
  (image/document/audio only). Table-driven part parsing keeps additions local.

## 3. Request, events, and loop assembly

- `ProviderRequest` keeps `temperature`/`maxOutputTokens` flat and adds:
  `toolChoice` (`auto|none|required|{name}`), `parallelToolCalls`,
  `responseFormat` (`text|json_object|{type:"json_schema",name,schema,strict?}`),
  `providerOptions` (adapter-keyed validated JSON; foreign keys ignored, invalid
  own keys fail preflight), `generation?: { topP?, topK?, stop?, seed?,
  reasoning?: { effort?: "low"|"medium"|"high", budgetTokens? } }`, and
  `cache?: { mode: "auto"|"off"|"explicit", breakpoints?: Array<{ target:
  "system"|"message"|"tool", index?, ttlMs? }> }`. Explicit cache requires
  breakpoints; message/tool require in-range index; system forbids index.
  Unsupported adapter options fail preflight, never silently drop.
- `FinishReason = "stop"|"tool_calls"|"length"|"content_filter"|"cancelled"|
  "incomplete"|"error"`; `done` carries `finishReason`, bounded
  `rawFinishReason?`, `providerMetadata?`.
- `ProviderEvent`: existing text/tool/usage; citations use a separate
  `{ type:"citations", citations }` event so offsets refer to assembled text;
  `reasoning_delta { text }`; `reasoning_end { summary?, providerMetadata? }`;
  `usage`; `done`.
- `AgentEvent`: adds `reasoning_delta { text }`, `reasoning_end { summary? }`
  (never opaque metadata), `citations { citations }`. TUI and text output hide
  reasoning; TUI renders bounded plain-text citation summaries; stream-json
  emits normalized reasoning/citation events (no opaque metadata); `json`
  output remains answer text only.
- Loop assembles assistant parts in emission order: adjacent text deltas merge;
  reasoning blocks stay separate; tool calls retain stable index/id order.
  Reasoning and citations are semantic events for retry safety (Stage 2 moves
  retry ownership; Stage 1 marks them emitted). Reasoning text cap: 1 MiB per
  message (writer/reader fail closed beyond it). Citations cap: 256 per message;
  bounded printable strings (no terminal control chars); URLs sanitized for
  display.
- Compaction serialization excludes reasoning text, opaque metadata, base64
  bytes, and citation URLs: media becomes `[image|document|audio mediaType
  bytes]`; reasoning becomes no summary input. Kept messages retain
  reasoning/metadata only when compact uses the same adapter+model; otherwise
  they are stripped. Token estimator counts text, reasoning text, and tool text;
  media uses fixed documented constants (`image 1600`, `document 4000`,
  `audio 1000`), never base64 length.

## 4. Session versioning, identity, and transcript

- New sessions write `formatVersion: 2` in `session_start`; missing = 1. Readers
  support 1 and 2; version >2 fails resume clearly and warns in listing.
- `session_start` and `run_start` gain optional `provider: { connection,
  adapter, model, capabilityFingerprint }`. Old sessions without it validate
  only legacy model/profile. New sessions validate provider identity too;
  mismatch fails unless `--force`. Session listing exposes provider identity
  when present without changing old fields.
- Unknown record types: known delegation/graph records and
  `provider_attempt_trace` stay silently ignored for compatibility; other
  unknown record types warn once per type. Unknown part types skip that part
  with a warning; malformed known parts/metadata skip the whole message with a
  warning (existing fail-closed behavior).
- Transcripts persist the same additive `Message` parts via the shared schemas,
  externalize media identically, and gain a shared transcript reader used by
  tests/consumers; transcript records remain additive and old transcripts load
  unchanged.

## 5. Usage, cost, errors, schemas

- `Usage` keeps input/output/total integers and adds optional
  `cacheReadInputTokens`, `cacheWriteInputTokens`, `reasoningTokens`, and
  `source: "provider"|"estimated"` (missing source reads as legacy/provider).
  `addUsage` sums numeric fields; source becomes `estimated` if any operand is
  estimated, else `provider` when present.
- `UsageCost`: `{ currency, inputMicros, outputMicros, cacheReadMicros,
  cacheWriteMicros, totalMicros }`, non-negative safe integers. Pricing gains
  optional cache-read/cache-write per-million rates; cost computes to micros
  (round half up) and is stored separately from token counts.
- `ProviderError` category union: `credential`, `authentication`, `rate_limit`,
  `quota`, `invalid_request`, `context_length`, `content_filter`,
  `unsupported_capability`, `network`, `timeout`, `server`, `overloaded`,
  `protocol`, `batch`, `cancelled`; fields provider/connection/model/bounded
  requestId/attempt. Constructor sanitizes message/detail with built-in patterns
  plus caller-supplied known secrets; 2000-char bound; URL helper strips
  userinfo/query; bodies/headers are never included. Legacy constructions
  without a category default to `protocol` (a non-retryable fallback). Local
  AbortSignal remains `AbortError`.
- Zod schemas in core are the single source of truth for external/persisted
  shapes (`ContentPart`, `Message`, `Citation`, `ResponseFormat`,
  `CapabilityDescriptor`, `Usage`, `ProviderIdentity`); types are inferred;
  one limits module owns caps. Unknown fields in known parts are ignored;
  required fields/types are strict.
- `CapabilityDescriptor` has typed well-known fields matching Stage 0 plus
  adapter-defined namespaced extras; required-capability checks only use
  well-known names, unknown = false. Fingerprint helper canonicalizes adapter,
  model, and effective descriptor for session identity.
- Stage 4 additive contracts: `ProviderOptionsValidator` may return
  `{ path?, message }` issues resolved under `providerOptions.<adapter>`;
  adapter definitions may expose `resolveCapabilities(fields)` and optional
  `embed`/`countTokens` hooks; provider-neutral embedding, token-count, and
  batch shapes live in `provider-operations.ts`, with embedding caps in the
  single `limits.ts` module. `openai-compatible` connection fields
  `variant`/`dialect`/`apiVersion` stay adapter-owned fields.
- `ProviderTokenCountRequest` adds optional `signal` (Stage 5 prefactor #210);
  `ProviderFactory.countTokens` sends profiles declaring
  `tokenCounting.provider` through the shared operation engine as
  `count_tokens` (credential resolution, permits, breaker, timeouts, retries,
  cancellation, observations, sanitized errors). Adapter hook context is a
  discriminated union: offline contexts (`execution: "offline"`) carry
  connection fields/model for deterministic estimated counting with no
  credentials, keychain, or network I/O; provider contexts
  (`execution: "provider"`) carry full auth/attempt operation context (narrow
  with `isProviderBackedTokenCountContext`). Gating rejects profiles with
  neither capability and adapters without the hook; `openai-compatible`
  remains estimated-only.

## 6. Contract-test harness

- `@mini-agent/providers/testing` (separate package export; not re-exported from
  main index or CLI bundle) provides: deterministic loopback HTTP mock server
  (scripted JSON/SSE/fragments/delays/faults, request capture), contract
  scenario runner over `LLMProvider.stream`, and assertion helpers for events,
  errors, usage, and requests. Stages 4–7 and custom adapters use it.
- `FakeProvider` gains scripted reasoning/citations/usage details/finished raw
  reasons/error categories while preserving existing scripted turns.

## 7. Test plan and acceptance mapping

- Existing suite/typecheck green with no behavior change for text-only flows;
  all old session/transcript fixtures load unchanged.
- Traversal/fuzz-style round-trip for new parts/metadata via schemas and
  readers; corrupt/oversize metadata, unknown part/record, version >2 cases.
- Media store tests: dedupe, atomic write, hash mismatch/missing/symlink,
  externalize/hydrate, caps, old inline compatibility.
- Metadata binding/strip across adapter/model; usage arithmetic/cost rounding;
  error category/redaction/URL helper tests.
- Loop event assembly (reasoning not text, citations, ordering, semantic-event
  tracking); compaction placeholder/non-portable metadata/estimator tests;
  TUI hides reasoning + renders citations; stream-json safe events; text/json
  compatibility.
- Harness skeleton compiles and runs the existing OpenAI-compatible adapter +
  FakeProvider; `#149` acceptance checklist maps to these test families.

## 8. Additive contract notes (Stage 5 prefactor, #209)

- Batch job and result contracts stay provider-neutral in
  `packages/core/src/provider-operations.ts`. `ProviderBatchJob.inputFileId` is
  optional so batch jobs without a file-upload API (for example Anthropic
  Message Batches) need no synthetic id.
- `ProviderBatchResultRef` is `{ kind: "file" | "batch", id }`.
  `validateProviderBatchResultRef` / `preflightProviderBatchResultRef` reuse
  the safe batch id rules (bounded ≤256 characters; no path separators or
  control characters) and reject unknown keys. Its `kind` selects whether
  results are addressed by provider file id or provider batch id.
- `ProviderAdapterDefinition.downloadBatchResults` and
  `ProviderFactory.downloadBatchResults` accept `ProviderBatchResultRef`; the
  factory preflights it before adapter I/O and passes it through unchanged.
  OpenAI-compatible batch downloads require `kind: "file"` and keep using the
  provider file-content route; adapters whose results hang off the batch use
  `kind: "batch"`.
- `ProviderBatchJobRequestCounts` keeps required `total`/`completed`/`failed`
  and adds optional non-negative safe-integer `processing`/`cancelled`/`expired`.
- `ProviderCompletion` adds optional `reasoning` (bounded reasoning text, 1 MiB
  UTF-8 cap) and `citations` (bounded normalized `Citation` list, ≤256 per
  message, untrusted data; URLs are never fetched). Absent fields stay omitted.
  Malformed known fields fail closed; malformed citation entries are dropped
  during normalization.
- Contract tests: `packages/core/src/provider-operations.test.ts`,
  `packages/providers/src/provider-factory.batch.test.ts`, and
  `packages/providers/src/openai-batch.test.ts`.
- Stage 5 adapter addition (`#211`–`#219`): `ProviderAdapterResolution` and
  `ProviderAdapterOperationContext` gain optional effective `capabilities` so
  adapters constructed or executed for a profile can honor narrowed profile
  capabilities (for example Anthropic document `citations:false`); supported
  requests still fail preflight for unsupported capabilities. `ProviderFactory`
  keys cached connection adapters by connection + effective capability
  fingerprint. `ProviderCompletion.reasoning`/`citations` normalization and
  `ProviderBatchResultRef` are exercised by the `anthropic` adapter; batch
  completions carry reasoning text only (no provider metadata replay). Details:
  [provider-stage-5.md](./provider-stage-5.md).
- Stage 6 adapter addition (`#226`–`#236`): no new provider-neutral contract
  types; `openai-responses` composes existing request/event/metadata and
  provider-operation contracts. The #226 prefactor raises opaque provider
  metadata limits to 256 KiB/entry and 1 MiB/message across all adapters (see
  §2 and [ADR-0024](../adr/0024-provider-contract-and-persistence.md)); stateless
  encrypted reasoning replay stays adapter/model-bound in provider metadata and
  never sends summary text as input. Details:
  [provider-stage-6.md](./provider-stage-6.md).
- Stage 7 additive contracts (`#242`, `#243`): batch list requests accept
  optional bounded opaque `cursor` and responses optional `nextCursor`
  (`isValidProviderBatchListCursor`; conflict with `after` fails preflight;
  `ProviderFactory.listBatches` passes validated options through unchanged).
  The shared HTTP transport accepts an optional `errorHint` parser over the
  bounded HTTP status/error text and may return a sanitized provider-neutral
  `category` plus bounded `retryAfterMs`; malformed or throwing hints fail safe
  to header/status fallbacks, and redaction/no-hook behavior is unchanged.
  No new content/event/metadata types were added in Stage 7; Gemini thought
  signatures and tool-call ids use existing exact adapter/model/apiVersion-bound
  provider metadata, batch completions carry no opaque metadata replay, and
  session/format/metadata caps stay unchanged. Gemini adapter details:
  [provider-stage-7.md](./provider-stage-7.md).
- Stage 7 adapter addition (`#242`–`#254`): `GOOGLE_GEMINI_API_PROFILES` is a
  closed internal API-version profile registry (`v1beta`); provider operation
  preflight hooks for embeddings/token counting run before credential
  resolution, and `ProviderFactory` reuses the shared execution/polling pipeline
  for Gemini operations. Details:
  [provider-stage-7.md](./provider-stage-7.md).
- Stage 8 additive contracts (`#263`–`#275`): `LLMProvider` gains optional
  `prepareRequest` (`prepareProviderRequest` invokes it for gateway request
  shaping while core stays vendor-neutral). `attempt-trace.ts` owns the bounded,
  sanitized `ProviderAttemptTrace` schema, normalization, limits, and
  serialization; `provider-analysis.ts` provides provider-neutral required
  capability/modality checks and input-token estimation. `AgentEvent` adds
  `{ type: "provider_attempt_trace", trace }`; sessions add the additive
  `provider_attempt_trace` audit record (best-effort runtime sink; format
  version 2 unchanged; readers ignore it for resume/messages/usage). Top-level
  config
  gains optional `budget` (`maxTokens`/`maxCostMicros`/`currency`) with
  `MINI_AGENT_BUDGET_*` env aliases. Stage 8 composes existing provider
  operation/result-ref contracts for `provider embed`/`batch`. Details:
  [provider-stage-8.md](./provider-stage-8.md) and
  [ADR-0030](../adr/0030-model-gateway-routing-budget-attempt-traces-and-safe-batch-download.md).
