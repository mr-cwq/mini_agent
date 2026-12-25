# Provider Gateway Stage 7: Full `google-gemini` Adapter

- Status: implemented 2026-12-25 (Stage 7 tickets #242–#254; gate #155).
  Program spec: #147. Parent contracts: [provider-gateway.md](./provider-gateway.md),
  [provider-conformance.md](./provider-conformance.md),
  [provider-stage-plan.md](./provider-stage-plan.md), Stage 1 additive notes:
  [provider-stage-1.md](./provider-stage-1.md). Decisions:
  [ADR-0029](../adr/0029-google-gemini-adapter-and-api-version-profiles.md).
- Scope: complete `google-gemini` Developer API adapter: versioned
  generateContent/streamGenerateContent, function tools/history, thought
  summaries and signatures, structured output/tool schemas, multimodal
  inline/file inputs and tool-result attachments, context cache references and
  usage, grounding/legacy citations, embeddings, provider token counting,
  bounded model discovery/probe, model listing, and the batch lifecycle with
  bounded inline/file result normalization.

## 1. Confirmed decisions

- Adapter id `google-gemini`, default credential env `GEMINI_API_KEY`.
  `baseURL` is the Gemini service root (for example
  `https://generativelanguage.googleapis.com`, optional proxy path prefix); all
  routes append `/{apiVersion}/...`. Auth is `x-goog-api-key` only and that
  header is reserved from connection `headers`.
- The only connection field is optional `apiVersion` (default `v1beta`, bounded
  32 safe token chars). `GOOGLE_GEMINI_API_PROFILES` is an internal registry of
  verified wire profiles; unknown versions fail config validation instead of
  passing through. `v1beta` is the registered profile and is threaded into
  routes, media/file-URI expansion, and metadata binding.
- Provider-neutral contracts stay in core. Stage 7 prefactors #242/#243 added
  additive batch list `cursor`/`nextCursor` validation and the optional shared
  transport `errorHint` seam; Gemini composes existing content/event/metadata
  and provider-operation contracts, with no vendor policy in core.
- Fail closed: unknown fields/options, unsupported capabilities, malformed
  history/media/tools/schemas/options, oversized payloads, and malformed known
  stream/operation/result fields fail as path-named `ProviderRequestError` or
  sanitized non-retryable protocol errors. Unknown additive provider fields are
  ignored. No adapter path reads local files, fetches URLs, or writes files.
- Effective profile capabilities flow into request preflight, adapter
  construction, and provider operations; capability-gated requests and
  operations fail before credentials/network (`ProviderFactory` keys cached
  adapters by effective capability fingerprint).

## 2. Module map

```text
packages/core/src/
  provider-operations.ts     batch list cursor, result refs, validation
packages/providers/src/
  provider-factory.ts        embed/countTokens/batch/polling via shared pipeline
  batch-poll.ts              shared-runtime batch polling and terminal errors
  transport/http.ts          shared transport + optional Google RPC errorHint
  adapters/google-gemini.ts  adapter SPI: fields, auth, models/probe, operations
  google-gemini/constants.ts           ids, paths, limits, reserved header
  google-gemini/api-profiles.ts        verified API-version profile registry
  google-gemini/fields.ts              apiVersion validation/resolution
  google-gemini/capabilities.ts        implemented capability descriptor
  google-gemini/routes.ts              versioned generate/stream/embed/count/models/batch/file routes
  google-gemini/models.ts              model id normalization/validation
  google-gemini/operation-client.ts    shared auth/headers/transport/metadata client
  google-gemini/provider.ts            attempt-aware streaming provider
  google-gemini/request.ts             request preflight + body builder
  google-gemini/messages.ts            history validation/mapping, call pairing, signatures
  google-gemini/tools.ts               function tools/choice/call ids/response mapping
  google-gemini/structured.ts          structured output -> responseMimeType/responseJsonSchema
  google-gemini/schema.ts              reusable bounded Gemini JSON Schema subset
  google-gemini/thinking.ts            budget/thinkingConfig, thought signatures, replay
  google-gemini/provider-options.ts    safetySettings/vendorFields/thinking/cache allowlist
  google-gemini/caching.ts             cachedContent reference/conflict validation
  google-gemini/media.ts               image/document/audio allowlist + inline/file mapping
  google-gemini/stream.ts              strict SSE chunk/part/usage/finish/citation state
  google-gemini/citations.ts           grounding/legacy citation normalization + offsets
  google-gemini/usage.ts               cumulative usage parsing/invariants
  google-gemini/finish.ts              finishReason -> core finish reason
  google-gemini/errors.ts              Google RPC classification, RetryInfo parsing
  google-gemini/embeddings.ts          embedContent + sequential batchEmbedContents
  google-gemini/token-count.ts         countTokens preflight/body/response mapping
  google-gemini/batch.ts               inline batch build, job/operation + result parsing
  google-gemini/index.ts               public module barrel
```

## 3. Capability matrix

`✓` implemented; `—` unsupported/declared false (`unsupported_capability`
preflight); `P` provider-backed.

| Capability                      | Google Gemini                                                             |
| ------------------------------- | ------------------------------------------------------------------------- |
| Streaming / tools / tool choice | ✓ text, thought summaries, function calls, citations, usage               |
| Parallel tool calls             | ✓ advertised; `parallelToolCalls:false` rejected (Gemini cannot disable)  |
| Structured output               | ✓ `json_object` + `json_schema` (Gemini schema subset, verbatim schema)   |
| Reasoning                       | ✓ blocks, signatures, summaries; thoughtSignature opaque replay           |
| Input modalities                | text / image / document / audio ✓; tool-result image/document/audio ✓     |
| Citations                       | ✓ grounding web chunks + legacy citationSources fallback; 256/message cap |
| Prompt caching                  | ✓ auto capability + `cachedContent` reference; explicit breakpoints `—`   |
| Embeddings                      | ✓ `embedContent` / chunked `batchEmbedContents`                           |
| Batch                           | ✓ bounded inline batch lifecycle + inline/file result downloads           |
| Model listing / live probe      | ✓ bounded `GET /models`; probe lists models                               |
| Token counting                  | P `POST /models/{model}:countTokens`; estimated `—`                       |
| Usage details                   | cache read + reasoning (thought) tokens; cache write `—`                  |

Unsupported options declared false or rejected preflight: explicit cache
breakpoints, `n > 1`, `parallelToolCalls:false`, `generation.reasoning.effort`
without explicit thinking config, URL/artifact media sources, unsupported MIME
types, strict `responseFormat.strict:false`, and unknown adapter fields/options.

## 4. Wire mappings

- **Config/auth/routes:** `apiVersion` defaults to `v1beta`; routes are
  `/{apiVersion}/models/{model}:generateContent`,
  `:streamGenerateContent?alt=sse`, `:embedContent`, `:batchEmbedContents`,
  `:countTokens`, `:batchGenerateContent`, and
  `/{apiVersion}/models`, `/{apiVersion}/batches[/{id}[:cancel]]`, and
  `/{apiVersion}/files/{id}:download?alt=media`. Model ids accept one optional
  `models/` prefix, bounded 256 `[A-Za-z0-9][A-Za-z0-9._-]*`; the model travels
  in the route (and inline batch item `model`), never in GenerateContent body.
- **GenerateContent request:** `contents`, optional `systemInstruction` (when
  `system` non-empty and no cached content), tools/`toolConfig`, optional
  `cachedContent`, `generationConfig` (`maxOutputTokens`, `temperature`, `topP`,
  `topK`, `stopSequences` ≤5, `seed`, `responseMimeType`, `responseJsonSchema`,
  `thinkingConfig`), `safetySettings`, and validated `vendorFields`. `n > 1`
  rejected; unknown options fail preflight; known additive response fields are
  ignored.
- **Streaming/SSE:** `streamGenerateContent?alt=sse` emits JSON
  `GenerateContentResponse` chunks without SSE event names or `[DONE]`; one
  candidate at index 0 is supported. Text and thought deltas become
  `text_delta`/`reasoning_delta` with balanced `reasoning_end`; function calls
  emit `tool_call_delta`/`tool_call_end` at stable indices. A terminal
  candidate `finishReason` or `promptFeedback.blockReason` is required; chunks
  after terminal, conflicting terminal state, unknown finish reasons, malformed
  parts/usage, and oversized output fail protocol. Cumulative `usageMetadata`
  snapshots merge with later present fields winning.
- **Function tools/history:** tools map to `functionDeclarations` with
  `parametersJsonSchema`; toolChoice maps `auto`→AUTO, `none`→NONE,
  `required`→ANY, named→ANY + `allowedFunctionNames` (must reference a declared
  tool). Assistant text/thought/functionCall parts map in order; consecutive
  tool messages merge into one immediately following `user` turn with
  `functionResponse` parts in assistant call order and deterministic
  `{output}`/`{error}` envelopes. Tool-call arguments must decode to JSON
  objects; every pending call needs a matching result without duplicates.
  Provider function-call ids are validated and preserved only from exact-bound
  provenance metadata; missing ids synthesize deterministic
  `google-gemini-call-{index}` ids with collision avoidance.
- **Thinking/signatures:** core `generation.reasoning.budgetTokens` (1–32768)
  maps to `generationConfig.thinkingConfig.thinkingBudget`.
  `providerOptions["google-gemini"].thinkingConfig` accepts only
  `{includeThoughts?, thinkingBudget?}` (`-1` dynamic, `0` disabled, `1–32768`);
  conflicting core/provider budgets fail preflight; core effort requires an
  explicit provider thinking config. Thought parts stream as reasoning text.
  Every response `thoughtSignature` is validated and stored in message
  `providerMetadata` as `{kind:"thought_signature", dialect:
  "google-gemini-thought", apiVersion, partIndex, partKind, signature}` bound to
  adapter/model/apiVersion. History replays signatures only from exact-bound
  metadata for signed thought, text, or functionCall parts; unsigned thought
  summaries are display-only and never sent back as text; foreign, mismatched,
  malformed, oversized, duplicate, or sentinel signatures are dropped or fail
  per response strictness. Tool-call id provenance uses the same exact-bound
  metadata pattern (`kind:"tool_call_id"`, dialect
  `google-gemini-tool-call-id`, `callIndex`, `callId`, `origin`).
- **Structured output/tool schemas:** `text`/absent omits response fields;
  `json_object` sets `responseMimeType:"application/json"`; `json_schema` adds
  `responseJsonSchema` with the caller schema verbatim and rejects
  `strict:false`. The shared closed schema subset accepts root object types
  (`object`, `array`, `string`, `number`, `integer`, `boolean`; nullable via
  `nullable:true`), non-empty `anyOf`, and bounded keywords (properties,
  required, additionalProperties, items, numeric/string bounds, pattern,
  propertyOrdering, enum, format allowlist, metadata keywords); rejects
  `$ref`/`$defs`/`allOf`/`oneOf`/`not`/`const`/unknown keywords and enforces
  depth 32, 1024 nodes, and 1024-char patterns. Tool parameter schemas reuse
  the same validator with a root `$schema` dialect marker stripped.
- **Multimodal:** MIME types normalize by stripping parameters, trimming, and
  lowercasing. Images accept jpeg/png/webp/heic/heif; documents accept
  `application/pdf`; audio accepts wav/mp3/aiff/aac/ogg/flac (plus documented
  common aliases mapped to canonical types). Inline sources map to
  `inlineData {mimeType, data}`; file-id sources require `mediaType` and a safe
  `files/{id}` resource (expanded against service root/API version) or safe
  `gs://` URI, mapping to `fileData {mimeType, fileUri}`. URL and artifact
  sources, unsupported MIME/source combinations, media outside user messages,
  and unsupported tool-result attachments fail path-named preflight. Tool-result
  attachments are ordered media `parts` inside `functionResponse`.
- **Context cache/usage:** the only cache request option is
  `providerOptions["google-gemini"].cachedContent` (safe `cachedContents/{id}`,
  ≤256 chars), mapped to top-level `cachedContent` and omitting
  `systemInstruction`/`tools`/`toolConfig`; it conflicts with non-empty system,
  tools, toolChoice, and `cache.mode:"off"`. Explicit breakpoints are
  unsupported; automatic caching is advertised. Usage maps
  `promptTokenCount` + `toolUsePromptTokenCount` → input,
  `candidatesTokenCount` + `thoughtsTokenCount` → output, optional
  `totalTokenCount` (else sum), `cachedContentTokenCount` (≤ prompt) →
  `cacheReadInputTokens`, and `thoughtsTokenCount` → `reasoningTokens`.
- **Citations:** grounding `groundingSupports[].segment {partIndex,startIndex,
  endIndex}` (UTF-8 byte offsets) and `groundingChunks[].web {uri,title}` are
  accumulated across chunks; chunk indices expand in order. Offsets convert
  strictly to Unicode code-point offsets within the logical response text part
  plus preceding logical text parts; invalid/non-text/mid-UTF8/out-of-bounds
  offsets are omitted while URL/title citations remain. Consecutive streamed
  text fragments merge into one logical text part; thought and functionCall
  slots participate in part indexing. Repeated accumulated grounding chunk
  arrays do not shift indices. Legacy `citationMetadata.citationSources`
  (uri/url, title) is used only when grounding yields zero valid citations and
  maps offsets only when the response has exactly one logical text part.
  Mapped-field duplicates are removed, order preserved, capped at 256, URLs are
  opaque untrusted data and never fetched, and streaming emits `citations`
  once before `usage`/`done`.
- **Embeddings:** a string input maps to
  `POST /{apiVersion}/models/{model}:embedContent` with
  `{model:"models/{id}", content:{parts:[{text}]}, outputDimensionality?}`; an
  array input maps sequentially to `:batchEmbedContents` chunks of at most 100
  requests, preserving global index order. `dimensions` → `outputDimensionality`;
  `user` is rejected as `unsupported_capability`. Responses strictly require
  vector presence, equal finite lengths, requested dimensions, and optional
  usage with both prompt and total non-negative safe integers. Batch usage is
  aggregated only when every chunk reports usage, otherwise omitted. Outputs
  `{inputTokens, outputTokens:0, totalTokens, source:"provider"}`; per-chunk
  cancellation checks cover request and attempt signals.
- **Token counting:** `POST /{apiVersion}/models/{model}:countTokens` sends
  `{generateContentRequest:{contents, systemInstruction?, tools?}}` built by the
  shared mapper (including media and signature history) with no stream,
  generation, cache, safety, or provider options. Response `totalTokens` must be
  a non-negative safe integer and maps exactly to
  `{inputTokens, source:"provider"}`. Provider-backed capability preflight
  runs before credentials/network; offline contexts and narrowed provider
  capability fail `unsupported_capability`; estimated counting is false.
- **Models/probe:** `GET /{apiVersion}/models?pageSize=100&pageToken=...`
  follows opaque bounded tokens (≤1024 printable chars) up to 1000 entries;
  empty pages with tokens, repeated tokens, malformed/duplicate entries, and
  overflow fail protocol. Model names must be `models/{id}`; `displayName` and
  positive safe-integer `inputTokenLimit` (→ contextWindow) normalize and sort
  deterministically. Adapter probe lists models and reports a bounded check.
- **Batch:** inline submit builds
  `batch.inputConfig.requests.requests[]` entries
  `{model:"models/{id}", request:<shared mapped GenerateContentRequest>,
  metadata:{custom_id}}`; every item uses the shared request mapper/preflight
  with `items.<i>.request.*` paths. Limits: 50,000 items, 64-char unique custom
  ids, 1 MiB serialized item, 16 MiB request body, safe ids. Create uses
  `POST /{apiVersion}/models/{model}:batchGenerateContent`; get/list/cancel use
  `/{apiVersion}/batches[/{id}[:cancel]]` with `pageSize` 1–100 and opaque
  `cursor`↔`pageToken` / `nextCursor`↔`nextPageToken` (`after` rejected).
  Batch/Operation names normalize safe ids from `batches/*`, `operations/*`, or
  model-scoped `models/*/operations/*`; states map PENDING→validating,
  RUNNING→in_progress, SUCCEEDED/PARTIALLY_SUCCEEDED→completed,
  FAILED/CANCELLED/EXPIRED; `batchStats` int64 strings map total/completed/
  failed/processing; RFC3339 `createTime`/`completionTime`/`endTime`/
  `expireTime` fields validate; Google RPC errors are sanitized and bounded.
  Results download `kind:"batch"` by re-fetching the fixed batch resource and
  parsing inline responses, or `kind:"file"` through the fixed
  `files/{id}:download?alt=media` route (never provider-supplied URLs). Every
  result entry requires a valid unique bounded `metadata.custom_id`; missing,
  duplicate, ambiguous (response+error), non-terminal, or failed-batch inline
  results fail protocol. Succeeded `GenerateContentResponse` bodies normalize
  text, reasoning summaries, tool calls (unique ids, JSON-object args),
  citations, finish reason, and usage without replaying signatures or provider
  metadata; failed/cancelled/expired/error entries normalize to bounded
  sanitized errors (code 4/expired fallback included). Result JSONL enforces
  1 MiB lines, 16 MiB body, 50,000 entries; polling uses shared runtime timers
  and terminal failures fail closed.
- **Errors/finish:** finishReason mapping: `STOP`→`stop` (or `tool_calls` when
  calls exist), `MAX_TOKENS`→`length`, safety/recitation/blocklist/prohibited/
  SPII/image safety→`content_filter`, language/other/image reasons→`incomplete`,
  malformed/tool-count/missing-signature reasons→`error`; unknown reasons fail
  protocol. HTTP/SSE Google RPC errors classify UNAUTHENTICATED/PERMISSION_DENIED
  →authentication, RESOURCE_EXHAUSTED→quota/rate_limit by message hint,
  INVALID_ARGUMENT→context/safety/auth/invalid_request by hint,
  FAILED_PRECONDITION/OUT_OF_RANGE/ALREADY_EXISTS/NOT_FOUND→invalid_request,
  UNIMPLEMENTED→unsupported_capability, INTERNAL/DATA_LOSS/UNKNOWN/ABORTED→
  server, UNAVAILABLE→overloaded, DEADLINE_EXCEEDED→timeout, CANCELLED→
  cancelled; the shared transport `errorHint` extracts bounded RetryInfo
  `retryDelay` and category without exposing body text.

## 5. Limits, redaction, and fail-closed rules

- Shared transport limits apply: 1 MiB SSE line, 4 MiB event, 16 MiB JSON body,
  manual redirects, fatal UTF-8, no body/header logging.
- Gemini limits: model id 256; apiVersion 32; ≤5 stop sequences; page token
  1024; models page size 100 / 1000 entries; ≤1024 parts per chunk and 16384
  streamed parts; output text 4 MiB; reasoning text 1 MiB; tool name 64
  `[A-Za-z_][A-Za-z0-9_.-]{0,63}`; tool-call id 256; arguments 4 MiB; schema
  depth 32 / 1024 nodes / pattern 1024; vendorFields 8 KiB / depth 8;
  cachedContent ≤256 chars; thinking budget ≤32768; citations 256/message;
  embedding vectors per request ≤100 chunks of core 2048 inputs / 4 MiB;
  batch 50,000 items / 64-char custom ids / 1 MiB item / 16 MiB body / list
  1–100 / cursor 1024 / safe ids ≤256; result lines 1 MiB / body 16 MiB /
  50,000 entries; opaque metadata 256 KiB/entry and 1 MiB/message.
- Path-named `ProviderRequestError` preflight rejects unsupported
  capabilities/options, malformed history/media/tools/schemas/thinking/cache
  conflicts, invalid batch items, and invalid resource/result refs before
  network I/O. Protocol errors are non-retryable; streaming retries stop after
  first semantic output; retryable failures retry only before semantic output
  through the shared operation engine. Errors redact known secrets/patterns,
  strip URL userinfo/query, never include bodies/headers, and are bounded.
  Diagnostics/CLI outputs are sanitized; live probes require explicit `--live`;
  offline commands make no network calls.

## 6. Capability fingerprint impact

Stage 7 changes the Gemini descriptor from the foundation shape (streaming
only) to the implemented matrix: streaming, tools/toolChoice/parallel, structured
output, reasoning blocks/signatures/summaries, text/image/document/audio input,
citations, automatic prompt caching, embeddings, batch, model listing, provider
token counting, cache-read/reasoning usage details. Sessions started before
Stage 7 with a mismatched provider fingerprint fail resume with a capability
fingerprint mismatch unless `--force` is used; session/record formats and legacy
sessions without provider identity are unchanged. `ProviderFactory` keys cached
connection adapters by connection + effective capability fingerprint, and
effective capabilities propagate into request preflight and provider operations.

## 7. Test matrix

| Area              | Coverage                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundation/stream | `google-gemini.test.ts`, `google-gemini.resilience.test.ts`: config/auth/routes, SSE framing/parts/finish/usage, retries/timeout/cancel/redaction                                               |
| Request/options   | `google-gemini-options.test.ts`: generation/schema subset/structured output, safety/vendor options, protected fields, cache conflicts, request preflight                                        |
| Tools/history     | `google-gemini-tools.test.ts`: declarations/choice, function call ids/provenance, functionResponse pairing/ordering, attachments, malformed history                                             |
| State/signatures  | `google-gemini-thinking.test.ts`, `google-gemini-multimodal.test.ts`: thinking config/conflicts, thought summary/signature streaming/replay/stripping, image/document/audio inline/file mapping |
| Caching/citations | `google-gemini-caching.test.ts`, `google-gemini-citations.test.ts`: cachedContent/omissions/usage, grounding/legacy offsets, dedupe/caps, no fetch                                              |
| Operations        | `google-gemini-operations.test.ts`, `google-gemini-batch.test.ts`: embeddings/token count model discovery/probe, batch lifecycle/polling/limits/inline+file results/redaction                   |
| Models/CLI        | `google-gemini-models.test.ts`, `adapters/registry.test.ts`, `apps/cli/src/provider-live-diagnostics.test.ts`: model pagination/probe/CLI live diagnostics, credential-missing skip             |
| Gates             | Full suite, typecheck, Biome, build, crash suite, offline eval, packed smoke (see §9)                                                                                                           |

## 8. Live-manual probes

CI and `pnpm test` never call a real Gemini Developer API endpoint; live checks
are manual, redacted, and explicitly invoked. `provider check --live` and
`provider models --live` exercise config/credential checks plus bounded model
listing only (not chat/tools/reasoning/embeddings/token count/batches);
OpenAI-compatible live eval remains separate.

Example `.mini-agent/config.json` (placeholders only):

```json
{
  "providers": {
    "google-gemini": {
      "adapter": "google-gemini",
      "baseURL": "https://generativelanguage.googleapis.com",
      "apiKeyEnv": "GEMINI_API_KEY",
      "apiVersion": "v1beta"
    }
  },
  "models": {
    "gemini-main": { "connection": "google-gemini", "model": "MODEL_ID" }
  },
  "roles": { "orchestrator": { "candidates": ["gemini-main"] } }
}
```

Export `GEMINI_API_KEY` in the shell only (never paste keys into config,
commands, docs, or logs), then run from the workspace root:

```bash
mini-agent provider check profile:gemini-main --live --output-format json
mini-agent provider models google-gemini --live
```

- **Output and exit:** text or schema-versioned JSON; success exits 0, local
  config/capability/credential failures exit 2, live HTTP/network/timeout/
  malformed failures exit 3 with local precedence; output never contains
  credentials, bodies, or URL query strings; probe details are bounded.
- **Credential-missing skip:** offline checks fail first and the live probe is
  `skip` (`Skipped because local configuration or credential checks failed.`)
  with exit 2 and zero network requests; `provider models --live` fails locally
  with a credential error before I/O. Credential-missing live checks are never
  reported as passed and CI remains offline.
- **Redaction:** use minimal requests/evidence and redact captured output before
  recording; do not run live probes in CI. Google RPC error hints and RetryInfo
  delays are bounded and sanitized; request/response bodies are never echoed.

## 9. Verification (2026-12-25)

On `master` (Node 26.15.0 / pnpm 12.29.0): `pnpm test` 193 files / 2693 passed /
23 skipped; `pnpm typecheck` passed; `pnpm lint` (660 files) passed;
`pnpm build` passed; `pnpm eval` (19 passed, 0 failed); `pnpm test:crash`
(2 passed); and `pnpm smoke:packed` (clean-prefix install + version/help + mock
headless run/session check) all passed. Gemini live probes were not run
automatically; CI and the default test suite stay offline. Live results, when
manually executed, are recorded as pass/fail/skip with credentials removed.
