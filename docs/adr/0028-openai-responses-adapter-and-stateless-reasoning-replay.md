# ADR-0028: OpenAI Responses adapter, stateless reasoning replay, and metadata caps

- Status: accepted
- Date: 2026-12-24
- Spec: #147; Stage 6: #154, #226–#236. Builds on
  [ADR-0023](0023-provider-gateway-boundary.md),
  [ADR-0024](0024-provider-contract-and-persistence.md),
  [ADR-0025](0025-provider-execution-pipeline.md), and
  [ADR-0026](0026-openai-compatible-dialects-and-provider-operations.md).
  Related: [provider-stage-6.md](../design/provider-stage-6.md).

## Context

The Responses API differs from Chat Completions: it accepts typed input/output
items, streams item lifecycle events, represents function calls/results as
items, exposes encrypted reasoning items with optional summaries, supports
provider-native file/image/audio inputs, uses `text.format` for structured
output, embeds citations in output text annotations, and exposes embeddings,
provider token counting, model listing, and the Batch API. Reasoning state must
round-trip across turns without server-side response storage and without sending
reasoning text back as model input. The Stage 1 opaque metadata caps
(64 KiB/entry, 256 KiB/message) were sized before encrypted reasoning payloads.

## Decision

- **Responses adapter boundary:** `openai-responses` is a code-level adapter
  with `baseURL` as the API base (for example `https://api.openai.com/v1`),
  default credential env `OPENAI_API_KEY`, bearer-only auth, no adapter-specific
  connection fields, and reserved `openai-beta` header (organization/project
  headers remain connection headers). Routes append `/responses`,
  `/responses/input_tokens`, `/embeddings`, `/models`, `/files`, and `/batches`
  beneath the base; batch item/create endpoints use the fixed `/v1/responses`
  URL. Unknown adapter fields/options fail closed. Protocol mapping, stream
  state, media/attachment mapping, citations, usage, errors, and batch result
  normalization stay in `packages/providers/src/openai-responses/` and
  `packages/providers/src/adapters/openai-responses.ts`; core remains
  provider-neutral.
- **Stateless encrypted reasoning replay:** requests set `store:false`,
  `include:["reasoning.encrypted_content"]`, and `stream:true`, sending full
  mapped history every turn. Streaming summary parts/text emit normalized
  `reasoning_delta` text and one `reasoning_end` per reasoning item with
  metadata `{adapter, model, data:{kind:"reasoning",
  dialect:"openai-responses-reasoning", itemId, encryptedContent}}`. History
  replay emits `{type:"reasoning", id, summary:[], encrypted_content}` only
  when the effective metadata (non-empty part metadata, else message metadata)
  matches the exact adapter and model and has valid non-empty item id and
  encrypted content within the 256 KiB entry cap; foreign, mismatched, unbound,
  malformed, oversized, or duplicate-id entries are dropped while text/tool
  content remains. Summary text is never sent as model input. A message whose
  combined metadata exceeds 1 MiB drops its reasoning replay. Batch completions
  carry reasoning summary text only (no opaque metadata replay).
- **Opaque metadata cap change (#226):** core metadata caps were raised from
  64 KiB/entry and 256 KiB/message to 256 KiB/entry and 1 MiB/message in
  `packages/core/src/limits.ts`, schemas, persistence notes, and tests. The new
  bounds apply to every adapter's metadata writer/reader; entries that fit the
  old bounds remain valid, and session format version is unchanged.
- **Capabilities and fail-closed behavior:** the adapter advertises streaming,
  tools/toolChoice/parallel, structured output, reasoning blocks/signatures/
  summaries, text/image/document/audio input, citations, automatic prompt
  caching, cache-read/reasoning usage details, embeddings, batch, model listing,
  and provider token counting. Explicit cache breakpoints and cache-write usage
  remain false; remote/tool-result audio, artifact media, topK/stop/seed, and
  reasoning budget tokens fail preflight. Provider operations reuse the shared
  execution pipeline and sanitized errors; batch polling uses shared runtime
  timers and fixed routes.

## Alternatives considered

- Stateful Responses via `previous_response_id`/conversations: would fork
  history ownership, conflict with session persistence/compaction, and make
  replay provider-side; stateless full-history requests keep one mapping path.
- Replaying reasoning summary text instead of encrypted items: would expose and
  reinject reasoning text as model input and break exact adapter/model binding;
  summary text is display-only and replay uses `summary:[]` plus encrypted data.
- Encoding Responses reasoning in new core event/metadata types: unnecessary;
  existing `reasoning` parts, opaque metadata, provider operations, and batch
  contracts already cover the boundary without vendor policy in core.
- Keeping Stage 1 metadata caps: too small for encrypted reasoning payloads;
  raising caps centrally allows all adapters to carry provider-encrypted state
  while preserving fail-closed schema/persistence validation.
- Reusing Chat Completions mapping or SDK wrappers: Responses items, streaming
  events, reasoning, multimodal file fields, citations, and batch URLs differ;
  a dedicated adapter keeps transport/resilience/capability policy shared.

## Consequences

- The Responses capability descriptor changes from the foundation shape to the
  full matrix; pre-Stage-6 sessions with a mismatched provider fingerprint
  require `--force` on resume. Session/record formats otherwise stay unchanged.
- Persisted metadata writer/reader bounds across all adapters increase to
  256 KiB/entry and 1 MiB/message; oversize metadata still fails closed.
- Responses embeddings, provider token counting, model discovery/probe, and
  batch lifecycle compose through shared core/provider contracts and CLI
  surfaces; live probes remain manual, redacted, explicit `--live`, and offline
  in CI.
- Further adapters (Gemini) remained future stages at Stage 6; Gemini was
  completed in Stage 7
  ([ADR-0029](0029-google-gemini-adapter-and-api-version-profiles.md)) and
  satisfied the same capability, transport, redaction, and conformance gates.
