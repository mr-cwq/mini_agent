# Provider Gateway Stage 6: Full `openai-responses` Adapter

- Status: implemented 2026-12-24 (Stage 6 tickets #226–#236; gate #154).
  Program spec: #147. Parent contracts: [provider-gateway.md](./provider-gateway.md),
  [provider-conformance.md](./provider-conformance.md),
  [provider-stage-plan.md](./provider-stage-plan.md), Stage 1 additive notes:
  [provider-stage-1.md](./provider-stage-1.md). Decisions:
  [ADR-0028](../adr/0028-openai-responses-adapter-and-stateless-reasoning-replay.md).
- Scope: complete `openai-responses` adapter over the native Responses API:
  stateless streaming items, function tools/history, encrypted reasoning
  replay, structured output, multimodal input and tool-result attachments,
  citations, automatic prompt-cache hints/usage, embeddings, provider token
  counting, bounded model discovery/probe, and the OpenAI Batch lifecycle.
  Explicit prompt caching (`promptCaching.explicitBreakpoints`) and cache-write
  usage details remain unsupported (`false` preflight).

## 1. Confirmed decisions

- Adapter id `openai-responses`, default credential env `OPENAI_API_KEY`,
  bearer-only auth. `baseURL` is the API base (for example
  `https://api.openai.com/v1` or a proxy prefix); `openai-beta` is reserved and
  cannot be set by connection `headers`; `OpenAI-Organization`/project headers
  remain allowed. No adapter-specific connection fields are accepted.
- Requests are stateless: `store:false`, `include:["reasoning.encrypted_content"]`,
  `stream:true`; full history is mapped into `input` every turn with no
  `previous_response_id` or server conversation state.
- Provider-neutral contracts stay in core. The Stage 6 prefactor (#226) raised
  opaque provider metadata caps to 256 KiB/entry and 1 MiB/message for all
  adapters; Responses reasoning replay uses only existing message/provider
  metadata and batch/job contracts, with no vendor policy in core.
- Fail closed: unsupported core options, malformed history/media/tools/schemas,
  oversized payloads, and malformed stream state fail as path-named
  `ProviderRequestError` or sanitized non-retryable protocol errors before retry
  classification. Unknown additive fields in provider responses are ignored;
  malformed known fields fail protocol.
- Effective profile capabilities flow into adapter construction and operations;
  capability gating precedes credentials/network access. `ProviderFactory`
  keys connection adapters by capability fingerprint, and sessions validate
  the provider capability fingerprint on resume.

## 2. Module map

```text
packages/core/src/
  limits.ts                    metadata caps (256 KiB entry / 1 MiB message)
  provider-schemas.ts          metadata/reasoning/media persistence schemas
packages/providers/src/
  provider-factory.ts          embed/countTokens/batch/polling via shared pipeline
  adapters/openai-responses.ts adapter SPI: fields, auth, models/probe, ops
  openai-responses/constants.ts        ids, paths, batch item URL, reserved header
  openai-responses/fields.ts           no adapter fields; unknown keys rejected
  openai-responses/capabilities.ts     implemented capability descriptor
  openai-responses/routes.ts           responses/input_tokens/embeddings/models/files/batches
  openai-responses/operation-client.ts shared auth/headers/transport/metadata
  openai-responses/request.ts          request preflight + body/tools/options mapping
  openai-responses/messages.ts         history preflight, ordered item mapping, replay
  openai-responses/multimodal.ts       image/document/audio mapping + attachments
  openai-responses/structured.ts       shared OpenAI responseFormat rules -> text.format
  openai-responses/provider-options.ts strict reasoning/cache/vendorFields options
  openai-responses/reasoning.ts        effort/summary controls + replay metadata helpers
  openai-responses/caching.ts          auto cache hint conflicts/application
  openai-responses/citations.ts        url_citation normalization/dedupe/cap
  openai-responses/usage.ts            Responses usage parsing/invariants
  openai-responses/finish.ts           incomplete reason -> core finish reason
  openai-responses/errors.ts           sanitized stream error classification
  openai-responses/stream.ts           strict SSE item state machine + snapshots
  openai-responses/embeddings.ts       shared `/embeddings` semantics
  openai-responses/token-count.ts      `/responses/input_tokens` provider counting
  openai-responses/batch.ts            JSONL builder, Batch lifecycle/result parsing
  openai-responses/provider.ts         attempt-aware streaming provider
  openai-responses/index.ts            public module barrel
```

## 3. Capability matrix

`✓` implemented; `—` unsupported/declared false (`unsupported_capability`
preflight); `P` provider-backed.

| Capability                      | OpenAI Responses                                                         |
| ------------------------------- | ------------------------------------------------------------------------ |
| Streaming / tools / tool choice | ✓ text, reasoning summary, citations, function calls, usage              |
| Parallel tool calls             | ✓ `parallel_tool_calls`                                                  |
| Structured output               | ✓ `json_object` + `json_schema` (shared strict keyword/schema checks)    |
| Reasoning                       | ✓ blocks, signatures, encrypted-content replay, summary text streaming   |
| Input modalities                | text / image / document / audio ✓; tool-result image/document ✓          |
| Citations                       | ✓ `url_citation` annotations and final snapshots; 256/message cap        |
| Prompt caching                  | ✓ auto hints (`prompt_cache_key`/`prompt_cache_retention`); explicit `—` |
| Embeddings                      | ✓ `POST /embeddings` via shared OpenAI semantics                         |
| Batch                           | ✓ OpenAI Batch lifecycle with fixed `/v1/responses` item URL             |
| Model listing / live probe      | ✓ bounded `GET /models`; probe lists models                              |
| Token counting                  | P `POST /responses/input_tokens`; estimated `—`                          |
| Usage details                   | cache read + reasoning tokens; cache write `—`                           |

Unsupported upstream options declared false or rejected preflight:
`promptCaching.explicitBreakpoints`, `topK`, `stop`, `seed`,
`generation.reasoning.budgetTokens`, artifact media sources, remote/tool-result
audio, and unknown adapter fields/options.

## 4. Wire mappings

- **Request/body:** `model`, `input`, optional `instructions` (non-empty
  `system`), `stream:true`, `store:false`, `include`, `temperature`, `top_p`,
  `max_output_tokens`, tools/choice, `parallel_tool_calls`, `text.format`,
  `reasoning`, cache hints, and validated `vendorFields`. `responseFormat`
  maps `json_object`/`json_schema` into `text.format` with the caller schema
  sent verbatim; `text`/absent omits `text`. Strict schemas use the shared
  OpenAI subset checks (no unsupported keywords, object `type:"object"`,
  `additionalProperties:false`, every property required).
- **Tools and history:** function tools require non-empty unique names ≤64
  `[A-Za-z0-9_-]` chars, string descriptions, and object JSON Schema
  parameters. Tool choice maps `auto`/`none`/`required`/named. User text/media
  parts preserve order; assistant text runs become `output_text` messages,
  replayable reasoning and function calls emit ordered items; tool results map
  to `function_call_output` (string, or ordered content array with text first
  and image/document attachments after). Call ids are unique, arguments must
  decode to JSON objects, and every pending call needs a matching result in
  order.
- **Reasoning streaming:** `response.reasoning_summary_part.added/done` and
  `response.reasoning_summary_text.delta/done` emit `reasoning_delta` text;
  output-item done/terminal snapshots reconcile missing deltas. Each completed
  reasoning item emits one `reasoning_end` with metadata
  `{adapter, model, data:{kind:"reasoning", dialect:"openai-responses-reasoning",
  itemId, encryptedContent}}`; item order among reasoning, text, and function
  calls is preserved. Raw `reasoning_text` events are ignored; malformed
  summary state, missing final item id/encrypted content, and conflicting
  snapshots fail protocol.
- **Reasoning replay:** only reasoning parts in assistant history with an
  effective metadata entry (non-empty part metadata, else message metadata)
  matching the exact adapter and model, kind/dialect, non-empty item id, and
  non-empty encrypted content within the 256 KiB entry bound are emitted, as
  `{type:"reasoning", id, summary:[], encrypted_content}`. Foreign,
  mismatched, unbound, malformed, oversized, or duplicate-id entries are
  dropped while text/tool content remains; reasoning summary text is never
  sent as model input. A message whose combined metadata exceeds 1 MiB drops
  its reasoning replay.
- **Multimodal:** MIME types normalize deterministically (parameters stripped,
  trim, lowercase). Images (`image/jpeg|png|gif|webp`) map inline to
  `input_image.image_url` data URI, URL to `image_url`, file id to `file_id`.
  Documents (`application/pdf`, `text/plain`) map inline to `input_file` with
  deterministic `document.pdf`/`document.txt` filename and `file_data` data
  URI, file id to `file_id`, URL to `file_url`. Inline audio (`audio/wav`,
  `audio/x-wav`, `audio/wave`, `audio/mpeg`, `audio/mp3`) maps to
  `input_audio {data, format}`. Artifact sources, unsupported MIME/source
  combinations, remote audio, media outside user messages, and audio
  tool-result attachments fail path-named preflight; adapters never read local
  files or fetch URLs.
- **Provider options:** strict `providerOptions["openai-responses"]` accepts
  only `reasoning { effort?: none|minimal|low|medium|high, summary?:
  auto|concise|detailed }`, `promptCacheKey` (1–64 printable chars),
  `promptCacheRetention` (`in_memory|24h`), and `vendorFields` (JSON object,
  ≤8 KiB, ≤8 nesting levels, protocol-owned top-level keys rejected). Core and
  provider effort must agree; conflicting or malformed options fail preflight.
  Reasoning request controls never enable replay or metadata by themselves.
- **Caching/usage:** auto/unspecified cache modes may send `prompt_cache_key`
  and `prompt_cache_retention`; `off` conflicts with explicit hints and sends
  none; `explicit` fails capability preflight. Usage requires non-negative
  safe-integer input/output tokens, optional total (else sum), cached ≤ input
  → `cacheReadInputTokens`, reasoning ≤ output → `reasoningTokens`, source
  `provider`.
- **Citations:** flat `url_citation` annotations from stream annotation events
  and output snapshots map to core `url`/`title`/`startIndex`/`endIndex`
  (offsets non-negative safe integers, start ≤ end); malformed/unknown/non-array
  entries drop, duplicates dedupe, cap is 256 per response/message. URLs are
  opaque untrusted data and are never fetched.
- **Streaming/errors/finish:** SSE framing requires valid JSON objects, string
  event types, monotonic `sequence_number` when present, unique output item
  indices/keys, and one terminal `response.completed|incomplete|failed`; the
  terminal `output` array and usage are authoritative and missing/conflicting
  streamed items fail protocol. `completed` maps to `stop`/`tool_calls`;
  `incomplete` maps `incomplete_details.reason` via shared finish normalization
  with bounded raw reason. `response.failed`, `error`, and HTTP failures map
  onto the shared error taxonomy with sanitized messages/request ids and
  secret/body/header redaction.
- **Models/probe:** `GET /models` accepts at most 1000 entries, validates ids
  strictly, sorts deterministically, and fails protocol on malformed, duplicate,
  or oversized payloads; adapter probe lists models.
- **Token counting:** `POST /responses/input_tokens` uses the shared
  `model`/`instructions`/`input`/`tools` mapper (including tools, media, and
  reasoning replay) with no stream/store/include fields, returns exact
  `{inputTokens, source:"provider"}`, fails malformed payloads, rejects offline
  contexts and narrowed provider capability with `unsupported_capability`, and
  runs through the shared operation pipeline (credentials, timeout, retries,
  cancellation, observations, redaction).
- **Embeddings:** `POST /embeddings` uses the shared OpenAI request/response
  semantics (string/array input, `encoding_format:"float"`, optional
  dimensions/user; strict entry count, unique indices, finite equal-length
  vectors, requested dimensions, optional prompt/total usage) through the shared
  pipeline and respects effective `embeddings` capability before credentials or
  network.
- **Batch:** items are preflighted through the shared Responses mapper with the
  profile model injected and `stream` omitted (item `model`/`signal`/`stream`
  forbidden); JSONL lines are `{custom_id, method:"POST", url:"/v1/responses",
  body}`. Submit uploads multipart JSONL to `/files` (purpose `batch`) and
  creates `/batches` with `endpoint:"/v1/responses"` and `completion_window:
  "24h"`; get/list/cancel use `/batches` routes; download requires a
  `ProviderBatchResultRef` of kind `file` and reads fixed
  `/files/{id}/content`. List limit is 1–100. Succeeded response bodies
  normalize text, function calls (JSON-object args, unique call ids), reasoning
  summary text (no opaque metadata replay), citations, finish reason, and
  usage; failed/cancelled/expired/error items normalize to sanitized bounded
  errors. Duplicate result custom ids and malformed payloads fail protocol;
  polling uses shared runtime timers and terminal failures fail closed.

## 5. Limits, redaction, and fail-closed rules

- Shared transport limits apply: 1 MiB SSE line, 4 MiB event, 16 MiB JSON body,
  manual redirects, fatal UTF-8, no body/header logging.
- Responses limits: ≤1024 output items per response; ≤1024 content/summary
  parts per item; tool-call arguments 4 MiB; reasoning summary 1 MiB per item
  (and 1 MiB reasoning text/message); 256 KiB metadata entry; 1 MiB message/
  response metadata; citations 256/message; tool names ≤64 chars; prompt cache
  key ≤64 chars; vendorFields ≤8 KiB/≤8 levels; model discovery ≤1000 entries;
  core embedding request limits (2048 inputs, 4 MiB); batch 50,000 items, 64-char
  custom ids, 1 MiB item/line, 16 MiB request/result body, 1–100 list limit,
  safe ids ≤256 chars.
- Path-named `ProviderRequestError` preflight rejects unsupported options/
  capabilities, malformed history/media/tools/schemas/options, and invalid batch
  items before network I/O (provider operations preflight before credential
  resolution). Protocol errors are non-retryable; streaming retries stop after
  the first semantic event; errors are bounded, redact known secrets/patterns,
  strip URL userinfo/query, and never include response bodies or headers.
  Diagnostics/CLI outputs are sanitized; live probes require explicit `--live`;
  offline commands make no network calls.

## 6. Capability fingerprint impact

Stage 6 changes the Responses descriptor from the foundation shape to the
implemented matrix (streaming, tools/toolChoice/parallel, structured output,
reasoning blocks/signatures/summaries, text/image/document/audio modalities,
citations, automatic prompt caching, cache-read/reasoning usage details,
embeddings, batch, model listing, provider token counting). Sessions started
before Stage 6 with a different provider fingerprint fail resume with a
capability fingerprint mismatch unless `--force` is used; session/record formats
and legacy sessions without provider identity are unchanged. #226's metadata cap
raise (64 KiB/256 KiB → 256 KiB/1 MiB) applies to all adapters' persisted
metadata writer/reader bounds without changing session format version.
`ProviderFactory` also keys cached connection adapters by effective capability
fingerprint.

## 7. Test matrix

| Area              | Coverage                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Foundation/stream | `openai-responses.test.ts`, `openai-responses.resilience.test.ts`: framing/EOF/sequence/terminal, retries/cancel/timeouts/redaction                    |
| Tools/options     | `openai-responses-tools.test.ts`, `openai-responses-options.test.ts`: tools/choice/history/pairing, structured output, reasoning/cache/vendor options  |
| Multimodal/state  | `openai-responses-multimodal.test.ts`, `openai-responses-reasoning.test.ts`: all media sources/attachments, summary streaming, replay/stripping/bounds |
| Citations         | `openai-responses-citations.test.ts`: annotation events/snapshots, offsets, dedupe/caps, no fetch                                                      |
| Operations        | `openai-responses-operations.test.ts`, `openai-responses-batch.test.ts`: embeddings/token counting/batch lifecycle, polling, limits, errors            |
| Models/CLI        | `adapters/openai-responses*.test.ts`, `apps/cli/src/provider-*.test.ts`: discovery/probe/CLI live diagnostics, credential-missing skip                 |
| Gates             | Full suite, typecheck, Biome, build, crash suite, offline eval, packed smoke (see §9)                                                                  |

## 8. Live-manual probes

CI and `pnpm test` never call a real OpenAI Responses endpoint; live checks are
manual, redacted, and explicitly invoked. `provider check --live` and
`provider models --live` exercise config/credential checks plus bounded model
listing only (not chat/tools/reasoning/embeddings/token count/batches); existing
OpenAI-compatible live eval remains separate.

Example `.mini-agent/config.json` (placeholders only):

```json
{
  "providers": {
    "openai-responses": {
      "adapter": "openai-responses",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY"
    }
  },
  "models": {
    "openai-main": { "connection": "openai-responses", "model": "MODEL_ID" }
  },
  "roles": { "orchestrator": { "candidates": ["openai-main"] } }
}
```

Export `OPENAI_API_KEY` in the shell only (never paste keys into config,
commands, docs, or logs), then run from the workspace root:

```bash
mini-agent provider check profile:openai-main --live --output-format json
mini-agent provider models openai-responses --live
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

## 9. Verification (2026-12-24)

On `master` (Node 26.15.0 / pnpm 12.29.0): `pnpm test` 182 files / 2401 passed /
23 skipped; `pnpm typecheck` passed; `pnpm lint` (616 files) passed;
`pnpm build` passed; `pnpm eval` (19 passed, 0 failed); `pnpm test:crash`
(2 passed); and `pnpm smoke:packed` (clean-prefix install + version/help + mock
headless run/session check) all passed. OpenAI Responses live probes were not
run automatically; CI and the default test suite stay offline. Live results,
when manually executed, are recorded as pass/fail/skip with credentials removed.
