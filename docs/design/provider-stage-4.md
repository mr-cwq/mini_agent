# Provider Gateway Stage 4: Full `openai-compatible` Adapter

- Status: implemented 2026-12-22 (Stage 4 tickets #196–#205; gate #152). Program
  spec: #147. Parent contracts: [provider-gateway.md](./provider-gateway.md),
  [provider-conformance.md](./provider-conformance.md),
  [provider-stage-plan.md](./provider-stage-plan.md). Decisions:
  [ADR-0026](../adr/0026-openai-compatible-dialects-and-provider-operations.md).
- Scope: complete `openai-compatible` adapter over Chat Completions, the Azure
  classic variant, standard/DeepSeek/OpenRouter dialects, and provider-neutral
  embedding, token-count, and batch operations through the shared execution
  pipeline. Other adapters, routing/fallback, and `provider embed`/`batch` CLI
  file workflows remain Stages 5–8.

## 1. Confirmed decisions

- Variant and dialect are orthogonal, explicit connection fields: no hostname
  sniffing, unsupported combinations fail closed, and Azure supports only the
  standard dialect.
- Dialects are a code-level registry of capability presets and wire hooks, so
  vendor differences stay in one hardened adapter implementation.
- Request extensions are bounded: four `providerOptions["openai-compatible"]`
  keys, top-level `vendorFields` limited to 8 KiB and 8 nesting levels with
  protocol-owned keys rejected.
- Provider-neutral embedding, token-count, and batch contracts live in core and
  execute through `ProviderFactory` + the shared pipeline; batch data stays in
  memory, standard/Azure only, and polling uses shared runtime timers.
- Reasoning metadata is bound to adapter, model, and dialect; mismatched or
  foreign state is never resent. Capability descriptor changes are visible to
  session capability fingerprints.

## 2. Module map

```text
packages/core/src/
  limits.ts                  media, metadata, embedding, batch, citation caps
  provider-operations.ts     embedding/token-count/batch contracts + validation
packages/providers/src/
  provider-factory.ts        profile-scoped embed/countTokens/batch + polling
  batch-poll.ts              shared-runtime batch polling and terminal errors
  adapters/openai-compatible.ts  adapter SPI: fields, auth, endpoints, ops
  openai/fields.ts           variant/dialect/apiVersion validation + resolution
  openai/dialects.ts         dialect registry + standard/deepseek/openrouter
  openai/routes.ts           variant routes, auth policy, deployment encoding
  openai/request.ts          request preflight, message/cache/tool/reasoning mapping
  openai/stream.ts           SSE text/tool/reasoning/citation/usage events
  openai/deepseek.ts         DeepSeek hooks + reasoning_content handler
  openai/openrouter.ts       OpenRouter hooks + reasoning_details handler
  openai/reasoning.ts        adapter/model/dialect-bound metadata helpers
  openai/caching.ts          standard + OpenRouter cache validation/application
  openai/multimodal.ts       media preflight + wire mapping
  openai/structured.ts       schema name + strict schema preflight
  openai/citations.ts        url_citation normalization
  openai/embeddings.ts       /embeddings request/response normalization
  openai/token-count.ts      deterministic offline estimated token count
  openai/batch.ts            bounded JSONL, multipart upload, job/result parsing
  openai/provider.ts         attempt-aware Chat Completions provider
  openai/usage.ts            usage/cache/reasoning normalization
```

## 3. Variants and dialects

- Connection fields are `variant` (`openai` default, `azure`), `dialect`
  (`standard` default, `deepseek`, `openrouter`), and `apiVersion`. Omitting
  fields keeps legacy behavior (OpenAI variant + standard dialect); migration
  preserves explicit fields without materializing defaults.
- Variants own routes, deployment validation, auth policy, and API-version
  placement. Dialects own capability presets and wire hooks through a code-level
  registry. No hostname sniffing; unknown fields, unknown dialects, Azure without
  `apiVersion`, OpenAI with `apiVersion`, invalid auth for the variant, and
  Azure combined with non-standard dialects fail closed with path-named issues.
- Effective capabilities = dialect preset for the variant < model metadata <
  profile overrides (overrides only narrow/confirm). Azure + standard uses the
  standard preset; DeepSeek/OpenRouter on Azure advertise no capabilities and
  are rejected before construction.

| Area                          | standard (`openai`/`azure`)                                                          | `deepseek`                                                                   | `openrouter`                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Streaming, tools, tool choice | ✓                                                                                    | ✓; no parallel tool calls                                                    | ✓                                                                 |
| Structured output             | `text`, `json_object`, `json_schema`                                                 | `text`, `json_object` only; `json_schema` preflight `unsupported_capability` | `text`, `json_object`, `json_schema`                              |
| Reasoning                     | request hint only (`providerOptions.reasoningEffort`); no reasoning event capability | blocks via `reasoning_content`; metadata bound to dialect                    | blocks/signatures/summaries via `reasoning` + `reasoning_details` |
| Input modalities              | text/image/document/audio; no tool-result attachments                                | text/image; image-only tool-result attachments                               | text/image/document/audio; all tool-result attachments            |
| Citations                     | ✓ `url_citation` annotations                                                         | —                                                                            | ✓                                                                 |
| Prompt caching                | auto + explicit system/message (30m or 12h, ≤4)                                      | auto only (cache hit/miss usage)                                             | auto + explicit system/message/tool (1h required, ≤4)             |
| Embeddings / batch            | ✓ / ✓                                                                                | — / —                                                                        | — / —                                                             |
| Model listing / token count   | ✓ / estimated                                                                        | ✓ / estimated                                                                | ✓ / estimated                                                     |
| Usage details                 | cache read/write + reasoning tokens                                                  | same                                                                         | same                                                              |

## 4. Wire mappings

- **Chat request:** standard `stream: true`; `stream_options.include_usage` when
  `streamUsage` is true (default true; OpenRouter never sends `stream_options`);
  `maxOutputTokens` maps to `maxTokensField` (`max_completion_tokens` default,
  DeepSeek defaults to `max_tokens` and rejects the override); tools, tool
  choice, `parallel_tool_calls` (omitted for DeepSeek), temperature, `n` (single
  choice only), `top_p`, `stop` (≤4), `seed` (DeepSeek rejects), and
  `reasoning_effort`/`reasoning` per dialect. `providerOptions["openai-compatible"]`
  accepts only `streamUsage`, `reasoningEffort`, `maxTokensField`, and
  top-level `vendorFields` (max 8 KiB, 8 nesting levels; protocol-owned keys
  rejected). Foreign adapter option keys are ignored; unsupported core options
  (for example `topK`, standard `generation.reasoning`) fail preflight.
- **Structured output:** `json_object` passes through; `json_schema` sends
  `response_format.type = "json_schema"` without rewriting the schema. Schema
  name must match `[A-Za-z0-9_-]{1,64}`. `strict: true` rejects unsupported
  keywords (format, min/max constraints, combinators except `anyOf`, etc.) and
  enforces object shape rules (`type: "object"`, `additionalProperties: false`,
  every property required) with path-named issues.
- **Citations:** streaming `delta.annotations` and final `message.annotations`
  `url_citation` entries become bounded citation events; malformed entries are
  dropped, URLs are never fetched, and the cumulative cap is 256 per message.
- **Prompt caching:** standard explicit breakpoints target system/messages
  only (no tools), require a non-empty system/target text, emit
  `prompt_cache_breakpoint` on the last text part plus
  `prompt_cache_options: { mode: "explicit" }`, and accept only 30m/12h TTL or
  no TTL. OpenRouter explicit breakpoints may target system/message/tool, emit
  Anthropic-style `cache_control: { type: "ephemeral", ttl: "1h" }` on text
  content or tool definitions, require `ttlMs: 3600000`, and never send
  `prompt_cache_options`. `auto`/`off` send no hints; `off` cannot disable
  provider-side implicit caching. DeepSeek exposes automatic caching only.
- **Multimodal:** user messages only; artifact sources fail preflight (hydrate
  to inline/URL first). Inline images and URLs map to `image_url`; inline
  documents (`data:` URI) and file-id documents map to `file` (URL documents
  rejected); inline `audio/wav`/`audio/mpeg`/`audio/mp3` maps to
  `input_audio` (other audio sources rejected). Standard rejects tool-result
  attachments, DeepSeek allows image attachments only, OpenRouter allows
  image/document/audio attachments.
- **Reasoning round-trip:** dialect metadata is
  `{ adapter, model, data: { dialect, ... } }`; only entries matching the exact
  adapter, model, and dialect are reused. DeepSeek streams `reasoning_content`
  as `reasoning_delta` + `reasoning_end` metadata and resends it only when the
  request has tools and metadata matches. OpenRouter streams `reasoning` and
  `reasoning_details` (deduping duplicate text, merging cumulative entries by
  `type:index`), stores `reasoning_details` in metadata, combines multiple
  matching reasoning parts with duplicate entries removed, and fails protocol
  when metadata exceeds 256 KiB.
- **Usage and finish:** `prompt_tokens`, `completion_tokens`, optional
  `total_tokens` (else sum), cache read/write from
  `prompt_tokens_details.cached_tokens`/`cache_write_tokens` or DeepSeek
  `prompt_cache_hit_tokens`/`prompt_cache_miss_tokens`, reasoning from
  `completion_tokens_details.reasoning_tokens` or top-level
  `reasoning_tokens`; `source: "provider"`. Stream usage conflicts fail
  protocol; `done` carries normalized finish reason + bounded raw reason.
- **Embeddings:** POST `<chat-base>/embeddings` with `model`, string or string[]
  input, `encoding_format: "float"`, optional `dimensions`/`user`. Responses
  require one entry per input with valid unique indices, non-empty finite
  equal-length vectors, requested-dimension match, and valid usage; malformed
  payloads fail protocol.
- **Token counting:** deterministic, offline, `source: "estimated"`; counts
  system/message text, reasoning text, tool text, tools, and fixed media
  estimates; ignores base64, URLs, file ids, citations, and metadata.
- **Batch:** standard/Azure only. Submit preflights every item request with the
  dialect (items must omit `model`; the profile model is injected), omits stream
  fields, builds bounded JSONL in memory
  (`{ custom_id, method: "POST", url, body }`), uploads one multipart
  JSONL file (`purpose=batch`), then creates a batch (`completion_window: "24h"`).
  Job get/list/cancel/download parse bounded statuses, timestamps, counts,
  sanitized job/item errors, and result JSONL completions/tool calls/usage.
  Polling uses shared runtime timers/observations; failed, expired, and
  cancelled terminal states fail closed. Batch HTTP routes use `<base>/batches`
  or `/openai/batches`; only the JSONL item `url` and create request's
  `endpoint` field are `/v1/chat/completions` for every variant (Microsoft
  classic contract).
- **Azure routes and auth:** requires a resource-root base URL (HTTPS except
  explicit loopback HTTP; no path, userinfo, query, or fragment) and
  `apiVersion` (1–128 safe characters).
  Deployment = profile model, validated (printable, ≤256 chars, not `.`/`..`)
  and URL-encoded. Routes:
  `/openai/deployments/{model}/chat/completions`,
  `/openai/deployments/{model}/embeddings`, `/openai/models`, `/openai/files`,
  `/openai/batches`, `/openai/batches/{id}`, `/openai/batches/{id}/cancel`,
  `/openai/files/{id}/content`; every route appends `api-version`, only Azure
  does. Auth defaults to `api-key`; explicit `bearer` is allowed. OpenAI variant
  is bearer-only. Reserved auth headers cannot be set in connection `headers`.
- **Model listing and live probe:** `GET <models route>` returns bounded,
  normalized model ids/metadata with strict payload validation; probe checks
  model-listing reachability through the shared operation engine.

## 5. Limits, redaction, and fail-closed rules

- Preflight rejects unsupported capabilities, invalid cache/JSON-schema/
  multimodal/vendorFields/request shapes with path-named `ProviderRequestError`
  before any network I/O. `ProviderFactory` validates embedding/batch capability
  and top-level request shape before resolving credentials; adapter-level checks
  (embedding model preflight, batch item JSONL preflight) run after credential
  resolution and before upload.
- Shared transport limits: 1 MiB SSE line, 4 MiB event, 16 MiB JSON body, 64 KiB
  error body read only for classification; redirects are manual and 3xx fail
  protocol; incremental fatal UTF-8; duplicated/conflicting tool-call or usage
  state fails protocol. Streaming tool-call indices are bounded to 512 and
  arguments to 4 MiB per call; citations 256/message; persisted message reasoning
  text is capped at 1 MiB and opaque metadata at 256 KiB/entry and 1 MiB/message
  (OpenRouter stream flush enforces the 256 KiB entry cap).
- Batch limits: 50,000 items; 64-char custom ids; 1 MiB JSONL line; 16 MiB JSONL
  and result files; list limit 1–100; safe batch/file ids ≤256 chars without
  separators or control characters.
- Redaction: `ProviderError` messages/details are bounded to 2,000 chars,
  sanitize known secrets/patterns, strip URL userinfo and query strings (so
  Azure `api-version` never appears), and never include bodies or headers.
  Batch job/item errors are sanitized and bounded; diagnostics reports are
  sanitized with every resolved credential/auth/header secret; offline commands
  make no network calls and live probes require explicit `--live`.

## 6. Capability fingerprint migration

New sessions persist provider identity `{ connection, adapter, model,
capabilityFingerprint }`, where the fingerprint hashes adapter, model, and the
effective capability descriptor. Stage 4 expands the standard descriptor
(structured output, citations, caching, multimodal, embeddings, batch) and adds
dialect-specific descriptors, so a session created with an older fingerprint
fails resume with `provider capability fingerprint ... does not match ...`
unless resumed with `--force` (which warns and continues); interactive resume
refuses. Format-version-1 sessions without provider identity still validate
legacy workspace/model/profile fields only. Legacy configs normalize to `openai`

- `standard` without writing defaults. Dialect or capability-override changes
  alter the fingerprint only when they change the effective descriptor;
  variant-only changes under standard have identical descriptors (connection,
  adapter, and model are still checked separately).

## 7. Test matrix

| Area                       | Coverage                                                                                                                                                                                                       |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standard chat + slices     | `openai-compatible.test.ts`, `openai-compatible.stage4.test.ts`, `openai-compatible.stage4-slices.test.ts`: request fields, SSE framing/tools/usage, structured output, citations, caching, multimodal/history |
| Dialects                   | `openai-compatible.dialects.test.ts`: DeepSeek/OpenRouter capability preflight, request/cache/multimodal mapping, reasoning stream + metadata round-trip, usage, redaction, oversize metadata, token count     |
| Azure                      | `openai-compatible.azure.test.ts`: routes/deployment encoding, field/resource-root/auth validation, structured/cache/multimodal chat, bearer auth, error query redaction, embeddings/models/batch routes       |
| Operations                 | `openai-operations.test.ts`: embeddings request/response/pipeline/retry/cancel/redaction; offline token counting; capability gating                                                                            |
| Batch                      | `openai-batch.test.ts`: submit/get/list/cancel/download, JSONL, polling/timers/cancel, terminal failures, limits, malformed payloads                                                                           |
| Config/registry/resilience | `openai-dialects.test.ts`, `config/config.test.ts`, `openai-compatible.resilience.test.ts`, transport/execution suites, contract harness                                                                       |
| Diagnostics/CLI            | `diagnostics/*.test.ts`, `apps/cli/src/provider-*.test.ts`: offline no-network, explicit live probes, redaction, exit codes, credential-missing skip, JSON envelopes                                           |
| Gates                      | Full suite, typecheck, Biome, build, crash suite, offline eval, packed smoke (see Verification below)                                                                                                          |

## 8. Live-manual probes

CI and `pnpm test` never call a real provider. Live checks are manual, redacted,
and explicitly invoked with `--live`. `provider check --live` covers all four
Stage 4 configurations by probing model listing plus offline config/credential
checks (repeatable `--capability` adds profile capability checks); it does not
run chat/embedding/batch requests.

Example `.mini-agent/config.json` (placeholders only):

```json
{
  "providers": {
    "std": {
      "adapter": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY"
    },
    "azure": {
      "adapter": "openai-compatible",
      "baseURL": "https://RESOURCE.openai.azure.com",
      "apiKeyEnv": "AZURE_OPENAI_API_KEY",
      "variant": "azure",
      "apiVersion": "2024-10-21"
    },
    "deepseek": {
      "adapter": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "dialect": "deepseek"
    },
    "openrouter": {
      "adapter": "openai-compatible",
      "baseURL": "https://openrouter.ai/api/v1",
      "apiKeyEnv": "OPENROUTER_API_KEY",
      "dialect": "openrouter"
    }
  },
  "models": {
    "std-model": { "connection": "std", "model": "gpt-4o-mini" },
    "azure-deploy": { "connection": "azure", "model": "DEPLOYMENT_NAME" },
    "deepseek-model": { "connection": "deepseek", "model": "deepseek-chat" },
    "openrouter-model": {
      "connection": "openrouter",
      "model": "PROVIDER/MODEL"
    }
  },
  "roles": { "orchestrator": { "candidates": ["std-model"] } }
}
```

Run from the workspace root after exporting the selected credential variable(s):

```bash
# Standard OpenAI-compatible
mini-agent provider check profile:std-model --live --output-format json
# Azure classic variant (model is the deployment name; api-version is added only by routes)
mini-agent provider check profile:azure-deploy --live --output-format json
# DeepSeek dialect
mini-agent provider check profile:deepseek-model --live --output-format json
# OpenRouter dialect
mini-agent provider check profile:openrouter-model --live --output-format json
# Optional explicit model discovery per connection
mini-agent provider models azure --live
```

- **Output and exit:** text or schema-versioned JSON; pass exits 0; local
  configuration/capability/credential failures exit 2; live failures (HTTP,
  network, timeout, malformed probe report) exit 3 with local failures taking
  precedence. Output never contains credentials, bodies, or query strings;
  probe details are bounded and sanitized.
- **Credential-missing skip:** offline credential checks fail and the live probe
  entry is reported `skip` (`Skipped because local configuration or credential
  checks failed.`), exit 2, with zero network requests. `provider models --live`
  similarly fails locally with a credential error before I/O. `pnpm eval:live`
  is the legacy manual eval suite: it prints the missing env var and exits 0
  without network when the credential is absent, and is never part of CI.
- Never paste keys into commands, config, issues, or docs; export environment
  variables in the shell only and redact captured evidence before recording it.

## 9. Verification (2026-12-22)

On `feat/stage-4-standard-slices` (Node 26.15.0 / pnpm 12.29.0):
`pnpm test` 158 files / 1886 passed / 23 skipped; `pnpm lint` (544 files),
`pnpm typecheck`, `pnpm build`, `pnpm eval` (19 passed, 0 failed),
`pnpm test:crash` (2 passed), and `pnpm smoke:packed` (clean-prefix install +
mock headless run/session check) all passed.
