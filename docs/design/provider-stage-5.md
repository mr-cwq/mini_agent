# Provider Gateway Stage 5: Full `anthropic` Adapter

- Status: implemented 2026-12-23 (Stage 5 tickets #209–#220; gate #153).
  Program spec: #147. Parent contracts: [provider-gateway.md](./provider-gateway.md),
  [provider-conformance.md](./provider-conformance.md),
  [provider-stage-plan.md](./provider-stage-plan.md), Stage 1 additive notes:
  [provider-stage-1.md](./provider-stage-1.md). Decisions:
  [ADR-0027](../adr/0027-anthropic-messages-adapter-and-provider-contract-extensions.md).
- Scope: complete `anthropic` Messages adapter over the native API: streaming
  text/tools/thinking, structured output, citations, multimodal input and
  tool-result attachments, explicit prompt caching, provider token counting,
  bounded model discovery, Message Batches, and diagnostics. Embeddings remain
  unsupported (`false` preflight); OpenAI Responses was completed in Stage 6
  ([provider-stage-6.md](./provider-stage-6.md)); Gemini was completed in
  Stage 7 ([provider-stage-7.md](./provider-stage-7.md)).

## 1. Confirmed decisions

- Adapter id `anthropic`, default credential env `ANTHROPIC_API_KEY`; `baseURL`
  is the API root (optional proxy path prefix) and every route appends
  `/v1/...`. Auth defaults to `x-api-key`; explicit `bearer` is allowed.
  `anthropic-version` defaults to `2026-10-21` (1–128 safe token chars) and
  `anthropic-beta` is reserved; connection headers cannot override either.
- Default API version `2026-10-21` removed sampling parameters
  (`temperature`, `top_p`, `top_k`); they fail preflight as
  `unsupported_capability` unless a custom older `apiVersion` is configured.
  `maxOutputTokens` is required and maps to `max_tokens`. `generation.seed`
  and unsupported options fail preflight rather than being dropped.
- Provider-neutral contracts stay in core. Stage 5 prefactor additions:
  optional `ProviderBatchJob.inputFileId`, provider-neutral
  `ProviderBatchResultRef` (`file` | `batch`), optional batch counts
  (`processing`, `cancelled`, `expired`), optional `ProviderCompletion`
  reasoning/citations, optional `ProviderTokenCountRequest.signal`,
  provider-backed token-count execution, and optional effective
  capabilities on adapter construction/operation contexts.
- Unsupported upstream capabilities are declared `false` and fail
  path-named preflight before I/O. Feature behavior is fail-closed; unknown
  additive provider fields are ignored, malformed known fields fail protocol.
- Effective profile capabilities flow into Anthropic provider construction and
  request mapping; narrowing `citations=false` disables document citations, and
  structured output plus document citations is rejected preflight while
  citations remain enabled.

## 2. Module map

```text
packages/core/src/
  provider.ts                validation, effective capabilities, fingerprint
  provider-operations.ts     token-count/batch contracts + validation
packages/providers/src/
  provider-factory.ts        profile operations, capability-keyed adapter cache
  adapters/anthropic.ts      adapter SPI: fields, auth, models/probe, token count, batch
  anthropic/constants.ts     id, auth/version defaults, reserved headers, paths
  anthropic/fields.ts        bounded apiVersion validation/resolution
  anthropic/routes.ts        /v1/messages, count_tokens, models, batches routes
  anthropic/capabilities.ts  implemented capability descriptor
  anthropic/provider.ts      attempt-aware Messages streaming provider
  anthropic/messages.ts      history preflight/mapping, provenance, cacheability
  anthropic/request.ts       request preflight + body builder
  anthropic/stream.ts        strict SSE text/tool/thinking/citation state machine
  anthropic/structured.ts    Anthropic JSON Schema subset preflight/output_config
  anthropic/thinking.ts      budget/provider options, metadata, replay selection
  anthropic/multimodal.ts    image/document/tool-result attachment mapping
  anthropic/caching.ts       explicit breakpoint validation/application
  anthropic/citations.ts     shared citation normalization/dedupe/caps
  anthropic/usage.ts         cache/thinking usage parsing and normalization
  anthropic/token-count.ts   count_tokens preflight/body/response mapping
  anthropic/batch.ts         inline batch lifecycle, limits, job/result parsing
  anthropic/finish.ts        stop reason normalization
  anthropic/errors.ts        sanitized SSE error classification
```

## 3. Capability matrix

`✓` implemented; `—` unsupported/declared false (`unsupported_capability`
preflight); `P` provider-backed.

| Capability                      | Anthropic                                                           |
| ------------------------------- | ------------------------------------------------------------------- |
| Streaming / tools / tool choice | ✓ text, tool calls, thinking, redacted thinking, citations, usage   |
| Parallel tool calls             | ✓; `parallelToolCalls:false` emits `disable_parallel_tool_use`      |
| Structured output               | ✓ `json_schema` only; `json_object` and `strict:false` rejected     |
| Reasoning                       | ✓ blocks + signatures (`thinking`/`signature_delta`); summaries `—` |
| Input modalities                | text / image / document ✓; audio `—`; tool-result image/document ✓  |
| Citations                       | ✓ document blocks enabled by default; `url`/`title`/`quote` subset  |
| Prompt caching                  | explicit breakpoints ✓ (system/message/tool, ≤4); `auto` `—`        |
| Embeddings                      | —                                                                   |
| Batch                           | ✓ inline Message Batches lifecycle                                  |
| Model listing / live probe      | ✓ bounded `/v1/models` discovery; probe lists models                |
| Token counting                  | P (`/v1/messages/count_tokens`); estimated `—`                      |
| Usage details                   | cache read/write + reasoning tokens (when reported)                 |

## 4. Wire mappings

- **Messages request:** `POST /v1/messages`; `stream:true`; `model`,
  `max_tokens` (required), `messages`, optional string `system`,
  `stop_sequences` (≤4), and `stream` omitted for batch. Sampling fields map
  only for a custom pre-`2026-10-21` `apiVersion`. Tools map to
  `{name, description, input_schema}`; tool names `[A-Za-z0-9_-]{1,128}` and
  unique; tool choice maps `auto`→`auto`, `none`→`none`, `required`→`any`,
  named→`tool`; `parallelToolCalls:false` adds `disable_parallel_tool_use`
  (synthesizing `auto` when omitted) and non-`none` choice without tools fails
  preflight. History maps assistant text/tool calls to ordered blocks, tool-role
  messages to user `tool_result` blocks either as string or ordered block array
  with text then attachments and explicit `is_error`; consecutive tool messages
  merge into one user message. Tool-call arguments must parse as JSON objects
  preflight. Unsupported part/role combinations fail path-named preflight.
- **Structured output:** core `json_schema` maps to
  `output_config.format = {type:"json_schema", schema}` with the caller schema
  sent verbatim (never rewritten); schema name matches
  `[A-Za-z0-9_-]{1,64}` and is not sent. `generation.reasoning.effort` maps to
  `output_config.effort`. The accepted subset is closed: schema nodes use one
  of `type` (object/array/string/number/integer/boolean/null), local
  `$ref` `#/$defs/<name>`, non-empty `anyOf`, `enum`, or `const`; allowed keys
  are `type`, `properties`, `required`, `additionalProperties`, `items`,
  `enum`, `const`, `anyOf`, `$defs` (root only), `$ref` (root defs only),
  `description`, `title`. Objects require `type:"object"`,
  `additionalProperties:false`, and every property in `required`; arrays use a
  single-schema `items` (no tuples). All other keywords fail preflight.
  Structured output with document citations fails preflight unless
  `capabilities.citations` is narrowed off.
- **Thinking and signatures:** core `generation.reasoning.budgetTokens` maps to
  `thinking: {type:"enabled", budget_tokens}` with budget integer ≥1024 and
  `< maxOutputTokens`. `providerOptions.anthropic` accepts only `thinking`, a
  strict object `{type: adaptive|enabled|disabled|between_tools, budgetTokens?,
  display?: summarized|omitted}`; unknown keys/shape/budget for non-enabled
  types fail preflight. `enabled` requires a budget (core or provider; both must
  agree); core budget conflicts with adaptive/disabled/between_tools; disabled
  conflicts with core effort. Streaming `thinking_delta`/`signature_delta`
  produce `reasoning_delta` and block-stop `reasoning_end` metadata;
  `redacted_thinking` produces metadata-only `reasoning_end` and rejects
  deltas. Metadata is `{adapter, model, data:{kind, signature|data,
  dialect:"anthropic-thinking"}}` bound to exact adapter/model; history replay
  emits `thinking` or `redacted_thinking` blocks only on exact match in
  original part order and drops foreign, foreign-model, unbound, or malformed
  reasoning. Caps: 16 KiB signature, 48 KiB redacted data, 1 MiB reasoning
  text, 256 KiB metadata entry.
- **Citations:** every mapped document block includes
  `citations:{enabled:true}` unless effective `capabilities.citations=false`.
  Text-block citation arrays and streaming `citations_delta` normalize to core
  `url`/`title`/`quote` only (web URL when supplied, `title`/`document_title`,
  `cited_text`/`quote`); Anthropic char/page/block offsets and indexes are never
  mapped to core `startIndex`/`endIndex`. Malformed entries are dropped,
  citations dedupe by mapped fields and cap at 256 per message; URLs are opaque
  untrusted data and are never fetched. Batch succeeded text blocks share the
  normalizer; non-array citation fields are dropped.
- **Multimodal:** user images accept `image/jpeg`, `image/png`, `image/gif`,
  `image/webp` as inline base64, URL, or provider file id; documents accept
  `application/pdf` (inline/URL/file id) and `text/plain` inline only. Inline
  map to `base64` (PDF/binary) or `text` (plain UTF-8) sources, URL to `url`,
  file id to `file`. MIME types normalize by stripping parameters, trimming,
  and lowercasing. Artifact sources, audio, unsupported MIME/source
  combinations, media outside user messages, and unsupported tool-result
  attachments fail path-named preflight. Adapters never read local files or
  fetch URLs.
- **Prompt caching:** explicit only (`cache.mode:"explicit"`), at most four
  breakpoints; `cache.mode:"auto"` fails `unsupported_capability` and `off`
  sends no hint. TTL mapping: omitted → `{type:"ephemeral"}` (wire TTL
  omitted, default 5m), `300000` → `{type:"ephemeral", ttl:"5m"}`, `3600000` →
  `{type:"ephemeral", ttl:"1h"}`; other TTLs fail preflight. Targets: non-empty
  system (string becomes text-block array), tool index (tool definition
  `cache_control`), or source message index (last cacheable mapped block,
  skipping `thinking`/`redacted_thinking` and empty text; compact strings become
  text-block arrays). Duplicate targets/wire blocks, missing system, and
  non-cacheable messages fail preflight. Consecutive merged tool messages keep
  source provenance so each source breakpoint targets its own last
  `tool_result` block. Usage maps `cache_creation_input_tokens` (or
  `cache_creation.ephemeral_5m_input_tokens`/`ephemeral_1h_input_tokens`
  breakdown) to `cacheWriteInputTokens` and `cache_read_input_tokens` to
  `cacheReadInputTokens`; normalized input includes cache tokens, total is
  input + output.
- **Token counting:** `POST /v1/messages/count_tokens` with mapped
  `model`/`system`/`messages`/`tools` (shared mapper, no `max_tokens`/`stream`)
  through the provider-backed shared pipeline (credentials, auth/version
  headers, permits, breaker, timeouts, retries, cancellation, observations).
  Effective profile capabilities gate the request before credentials/network;
  response `{input_tokens}` maps exactly to `{inputTokens, source:"provider"}`.
  Malformed payloads/unsupported shapes fail closed; offline contexts fail
  `unsupported_capability`.
- **Models and probe:** `GET /v1/models?limit=100` follows `after_id` cursors up
  to 1000 seen entries (including retired); overflow, invalid/malformed pages,
  repeated cursors, and duplicates fail protocol. Entries marked `retired:true`
  or `status:"retired"` are filtered; `id`, `display_name`→`displayName`, and
  positive safe-integer `max_input_tokens`→`contextWindow` normalize
  deterministically sorted by id. Adapter probe lists models and reports the
  bounded check.
- **Message Batches:** inline `POST /v1/messages/batches` with
  `{requests:[{custom_id, params}]}`; each item injects the profile model,
  requires `maxOutputTokens`, omits stream fields, and uses the shared request
  mapper/preflight (`items.<i>.request.*` paths). Get/list
  (`after`→`after_id`, ≤100 jobs)/cancel/results use
  `/v1/messages/batches[/{id}[/cancel|/results]]`; downloads require
  `ProviderBatchResultRef` kind `batch` and always use the fixed results route,
  never provider `results_url`. Status mapping: `in_progress`→`in_progress`,
  `canceling`→`cancelling`, `ended`→`cancelled` if canceled>0 or
  `cancel_initiated_at`; else `expired` if expired>0 and no succeeded/errored;
  else `failed` if succeeded=0 and errored>0 or job error; else `completed`.
  Counts map `total` = all buckets, `completed` = succeeded, `failed` =
  errored, with optional processing/cancelled/expired; timestamps require ISO
  timestamps. Results NDJSON entries normalize succeeded messages (text, tool
  calls, thinking text as reasoning, citations, finish reason, usage) and
  sanitize errored/canceled/expired entries. Batch `ProviderCompletion` keeps
  reasoning text only (no metadata field), so redacted/signature replay across
  batch completions is not persisted; streaming remains the replay path.
- **Errors and finish reasons:** Anthropic stop reasons map to core finish
  reasons (`end_turn`/`stop_sequence`→`stop`, `tool_use`→`tool_calls`,
  `max_tokens`/`model_context_window_exceeded`→`length`, `refusal`→
  `content_filter`, `pause_turn`→`incomplete`,
  `schema_enforcement_failed`→`error`). SSE `error` events classify
  `overloaded_error`→overloaded, `rate_limit_error`→rate_limit,
  `authentication_error`/`permission_error`→authentication,
  `request_too_large`/context hints→context_length, `billing_error`/quota→quota,
  `api_error`→server, `timeout_error`→timeout, unknown→protocol with sanitized
  messages and retryability from the shared taxonomy.

## 5. Limits, redaction, and fail-closed rules

- Shared transport limits apply: 1 MiB SSE line, 4 MiB event, 16 MiB JSON body,
  manual redirects, fatal UTF-8, no body/header logging.
- Anthropic limits: ≤4 stop sequences; 128-char tool names; tool-call argument
  accumulation 4 MiB; ≤1024 content blocks per message/stream; signature
  16 KiB; redacted thinking 48 KiB; reasoning text 1 MiB; citations 256 per
  message; explicit cache breakpoints ≤4; model discovery ≤1000 entries/page
  limit 100; batch limits 50,000 items, 64-char custom ids, 1 MiB item/line,
  16 MiB request/result body, list limit 1–100, safe ids ≤256 chars.
- Path-named `ProviderRequestError` preflight rejects unsupported
  capabilities/options, malformed history/media/tools/schemas/thinking/cache
  targets, missing `maxOutputTokens`, and invalid batch items before network
  I/O (credential resolution happens after factory capability gating and before
  adapter-level request preflight for provider operations).
- Protocol errors are non-retryable; streaming retries stop after first
  semantic event; `ProviderError` messages/details are bounded and redact known
  secrets/patterns, strip URL userinfo/query, and never include response bodies
  or headers. Diagnostics/CLI outputs are sanitized; live probes require
  explicit `--live`; offline commands make no network calls.

## 6. Capability fingerprint impact

Stage 5 changes the Anthropic capability descriptor from the foundation shape
to the implemented matrix (streaming, tools/toolChoice/parallel, structured
output, reasoning blocks/signatures, image/document modalities, citations,
explicit caching, batch, model listing, provider token counting). Sessions
started before Stage 5 fail resume with a capability fingerprint mismatch
unless `--force` is used; session/record formats and legacy sessions without
provider identity are unchanged. `ProviderFactory` also keys its cached
connection adapter by effective capability fingerprint, so profiles that narrow
capabilities get an adapter configured with those effective policies.

## 7. Test matrix

| Area             | Coverage                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Foundation/tools | `anthropic.test.ts`, `anthropic-tools.test.ts`, `anthropic.resilience.test.ts`: SSE framing/EOF/errors, tools/choice/parallel, history    |
| Structured/think | `anthropic-stage5.test.ts`: schema subset/output_config/effort, thinking config/conflicts, stream thinking/signature/redacted, replay     |
| Multimodal       | `anthropic-multimodal.test.ts`: image/document sources, text/plain native source, ordering, attachments, rejection paths, no fetch/read   |
| Citations        | `anthropic-citations.test.ts`: request enablement/narrowing, stream deltas/final arrays, dedupe/caps, batch normalization, no offset leak |
| Caching          | `anthropic-caching.test.ts`: system/tool/message breakpoints, TTLs/caps/duplicates, thinking skip, merged tool provenance, usage mapping  |
| Operations       | `anthropic-token-count.test.ts`, `anthropic-batch.test.ts`: provider count pipeline/gating/errors, batch lifecycle/polling/limits/results |
| Models/CLI       | `anthropic-models.test.ts`, `adapters/anthropic*.test.ts`, `diagnostics/live*.test.ts`, `apps/cli/src/provider-*.test.ts`                 |
| Gates            | Full suite, typecheck, Biome, build, crash suite, offline eval, packed smoke (see §9)                                                     |

## 8. Live-manual probes

CI and `pnpm test` never call a real Anthropic endpoint; live checks are manual,
redacted, and explicitly invoked. `provider check --live` and
`provider models --live` exercise config/credential checks plus bounded model
listing (not chat/tools/batches); existing OpenAI-compatible live eval remains
separate.

Example `.mini-agent/config.json` (placeholders only):

```json
{
  "providers": {
    "anthropic": {
      "adapter": "anthropic",
      "baseURL": "https://api.anthropic.com",
      "apiKeyEnv": "ANTHROPIC_API_KEY",
      "apiVersion": "2026-10-21"
    }
  },
  "models": {
    "claude-main": { "connection": "anthropic", "model": "MODEL_ID" }
  },
  "roles": { "orchestrator": { "candidates": ["claude-main"] } }
}
```

Export `ANTHROPIC_API_KEY` in the shell only (never paste keys into config,
commands, docs, or logs), then run from the workspace root:

```bash
mini-agent provider check profile:claude-main --live --output-format json
mini-agent provider models anthropic --live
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
  recording; do not run live probes in CI.

## 9. Verification (2026-12-23)

On `master` (Node 26.15.0 / pnpm 12.29.0):
`pnpm test` 171 files / 2153 passed / 23 skipped; `pnpm typecheck` passed;
`pnpm lint` (580 files) passed; `pnpm build` passed; `pnpm eval` (19 passed,
0 failed in 20.8s); `pnpm test:crash` (2 passed); and `pnpm smoke:packed`
(clean-prefix install + version/help + mock headless run/session check) all
passed. Anthropic live probes were not run automatically; CI and the
default test suite stay offline. Live results, when manually executed, are
recorded as pass/fail/skip with credentials removed.
