# ADR-0029: Google Gemini adapter, API-version profiles, and opaque signature replay

- Status: accepted
- Date: 2026-12-25
- Spec: #147; Stage 7: #155, #242–#254. Builds on
  [ADR-0023](0023-provider-gateway-boundary.md),
  [ADR-0024](0024-provider-contract-and-persistence.md),
  [ADR-0025](0025-provider-execution-pipeline.md),
  [ADR-0026](0026-openai-compatible-dialects-and-provider-operations.md),
  [ADR-0027](0027-anthropic-messages-adapter-and-provider-contract-extensions.md),
  and [ADR-0028](0028-openai-responses-adapter-and-stateless-reasoning-replay.md).
  Related: [provider-stage-7.md](../design/provider-stage-7.md).

## Context

The Gemini Developer API differs from Chat Completions, Messages, and
Responses: routes are version-scoped under `/{apiVersion}/models/...`, auth uses
`x-goog-api-key`, streaming is SSE-framed `GenerateContentResponse` chunks
without event names or `[DONE]`, thinking uses `thoughtSignature` fields on
content parts, media maps to `inlineData`/`fileData`, grounding and legacy
citation metadata use byte offsets, and batch operations expose
`GenerateContentBatch` resources and Google LRO Operation envelopes. API
evolutions such as `v1beta` profile differences must fail closed rather than
silently mapping unknown versions. Signature and tool-call-id replay must round
trip across turns without sending unsigned thought summary text as input or
leaking provider state into core contracts.

## Decision

- **Gemini adapter boundary:** `google-gemini` is a code-level adapter in
  `packages/providers/src/google-gemini/` and
  `packages/providers/src/adapters/google-gemini.ts`; core stays
  provider-neutral. `baseURL` is the service root (optional proxy path prefix),
  default credential env `GEMINI_API_KEY`, auth is `x-goog-api-key` only with
  that header reserved from connection headers, and the only connection field is
  optional bounded `apiVersion` (default `v1beta`). Every route appends
  `/{apiVersion}/...`; the model travels in the route (and inline batch item
  `model`), never in GenerateContent body. No vendor SDK is wrapped; transport,
  resilience, credentials, capability gating, observations, retries, timeouts,
  cancellation, and redaction remain shared.
- **API-version profile registry:** `GOOGLE_GEMINI_API_PROFILES` is a closed,
  internal registry of verified wire profiles (`v1beta` currently). Config
  validation rejects unsupported versions at load; the resolved version is
  threaded into route generation, media file-URI expansion, thought/tool
  metadata binding, batch routes, and operation clients. Adding a version
  requires an explicit profile and tests rather than passing arbitrary path
  tokens.
- **Opaque thought-signature replay:** streamed `thoughtSignature` values are
  never executed or exposed as assistant text. Valid signatures are persisted in
  message `providerMetadata` entries `{adapter, model, data:{kind:
  "thought_signature", dialect:"google-gemini-thought", apiVersion, partIndex,
  partKind, signature}}` bound to exact adapter/model/apiVersion and normalized
  part index/kind (`text`, `thought`, `functionCall`). History replay emits a
  signature only when an exact-bound metadata entry matches the current part
  index/kind; unsigned thought summaries are display-only and never sent as
  input; foreign, mismatched, malformed, oversized, duplicate, or sentinel
  signatures are dropped or rejected per response strictness. Function-call ids
  use the same exact-bound pattern (`kind:"tool_call_id"`, dialect
  `google-gemini-tool-call-id`, `callIndex`, `callId`, `origin`) so provider ids
  replay only from provider-origin provenance while missing ids synthesize
  deterministic `google-gemini-call-{index}` values. Batch completions normalize
  text/reasoning/tools/citations/usage without opaque metadata replay.
- **Inline/file media rules:** image (jpeg/png/webp/heic/heif), document
  (`application/pdf`), and audio (wav/mp3/aiff/aac/ogg/flac plus canonical
  aliases) MIME types normalize deterministically. Inline sources map to
  `inlineData {mimeType, data}`; file-id sources require `mediaType` and either
  a safe `files/{id}` resource expanded against service root/API version or a
  safe `gs://` URI, mapping to `fileData {mimeType, fileUri}`. URL and artifact
  sources, unsupported MIME/source combinations, media outside user messages,
  and unsupported tool-result attachments fail path-named preflight. Tool-result
  attachments map to ordered `functionResponse.parts`; adapters never read local
  files or fetch URLs.
- **Additive batch cursor/error-hint contracts (#242/#243):** core batch list
  requests accept optional bounded opaque `cursor` and responses optional
  `nextCursor`; `cursor` conflicts with `after`, and invalid/control-character
  tokens fail preflight. Gemini maps list `limit`→`pageSize` (1–100),
  `cursor`→`pageToken`, and `nextPageToken`→`nextCursor`; `after` id paging is
  rejected because Gemini list is cursor-only. The shared transport accepts an
  optional `errorHint` parser that extracts bounded category/`retryAfterMs`
  metadata from provider error bodies; Gemini uses it to classify Google RPC
  errors and parse bounded `RetryInfo.retryDelay` without echoing body text.
  Batch result references keep the existing `{kind:"file"|"batch", id}`
  contract: Gemini re-fetches inline results from the fixed batch route and
  downloads file results only from the fixed `files/{id}:download?alt=media`
  route, never provider-supplied URLs, and performs no filesystem writes.

## Alternatives considered

- Wrapping a Google SDK: would duplicate shared transport/resilience/redaction
  policy, hide wire bounds/error semantics, and make fail-closed validation
  harder; a native adapter keeps all protocol logic testable against the
  loopback mock server.
- Hard-coding `v1beta` path strings without a profile registry: unknown versions
  would flow through silently and version-specific behavior would scatter;
  explicit profiles fail unsupported versions at config time and centralize
  version-dependent mapping.
- Sending thought summaries back as plain text or storing signatures in new core
  fields: summaries are display-only and sending them breaks Gemini's signature
  contract; existing opaque provider metadata with exact adapter/model/version
  and part binding is sufficient without vendor policy in core.
- Allowing arbitrary media URLs, local paths, or artifact reads: Gemini's
  Developer API accepts inline data and Files/GCS references only; rejecting
  URL/artifact sources avoids network/file access and SSRF-style surprises.
- Following provider-provided batch result URLs or writing result files inside
  the adapter: would trust attacker-controlled hosts and couple adapters to
  filesystem policy; fixed routes plus caller-managed downloads keep the
  boundary safe. Reusing `after` as a page token was rejected to preserve the
  core contract's id-vs-cursor distinction.
- Extending core with Gemini-specific citation/signature types: the existing
  normalized `Citation`, `ProviderCompletion`, opaque metadata, and batch
  contracts cover behavior; Gemini-only mapping stays in the adapter.

## Consequences

- The Gemini capability descriptor changes from the foundation shape (streaming
  only) to the full implemented matrix; pre-Stage-7 sessions with a mismatched
  provider fingerprint require `--force` on resume. Session/record formats and
  metadata caps are unchanged.
- Gemini chat/streaming, tools/history, thinking/signatures, structured
  output/tool schemas, multimodal inline/file and tool-result attachment
  mapping, cache references/usage, citations, embeddings, provider token
  counting, bounded model discovery/probe, and batch lifecycle compose through
  shared core/provider contracts and CLI diagnostics.
- Batch list cursor and transport errorHint additions remain additive to the
  shared provider contract and are available to other adapters; Gemini is their
  first consumer.
- Live probes remain manual, redacted, explicit `--live`, and offline in CI;
  credential-missing paths skip honestly and never report a fabricated pass.
- All Stage 7 implementation tickets are complete; future adapters must satisfy
  the same capability, transport, redaction, metadata-binding, and conformance
  gates.
