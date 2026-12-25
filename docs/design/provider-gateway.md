# Provider Gateway

- Status: accepted 2026-12-19 (v0.3.0 Stage 0 gate #148). Program spec: #147;
  implementation stages: #149–#158. Normative companions:
  [stage plan](./provider-stage-plan.md), [threat model](./provider-threat-model.md),
  [conformance](./provider-conformance.md), [ADR-0023](../adr/0023-provider-gateway-boundary.md).
- Provider gateway = the complete provider module; model gateway = its
  routing/fallback policy layer (§5).
- v0.3.0 scope is complete; nothing below is deferred. Adapters declare
  capabilities and fail preflight (`unsupported_capability`) before network I/O
  when upstream support is absent.

## 1. Boundary

- `@mini-agent/providers` owns adapter contracts/registry, connection-model-role
  config, credentials, transport/resilience, four built-in adapters, custom
  registration, embeddings, batch, routing/fallback, diagnostics, attempt traces.
- `@mini-agent/core` owns provider-neutral contracts (`Message`, `ContentPart`,
  `ProviderRequest`, `ProviderEvent`, `Usage`, `ProviderError`, capabilities) and
  consumes `LLMProvider.stream(request)`. Loop, compaction, subagents, and graph
  nodes own neither transport retries nor protocol mapping.
- Dependency direction: `apps/cli -> providers/tools -> core`.

## 2. Configuration and domain

```text
providers.<name>: { adapter, baseURL, apiKeyEnv?, headers?, auth?, timeouts?, retry?, limits?, circuitBreaker?, ...adapterFields }
models.<name>:    { connection, model, contextWindow, generation?, pricing?, capabilityOverrides? }
roles.<role>:     { candidates: string[], require? }
```

- Connection = named endpoint + adapter + credential ref + execution policy;
  profile = model bound to one connection; role = ordered candidates. Terms:
  `GLOSSARY.md` 三、模型.
- Adapter ids: `openai-compatible`, `anthropic`, `openai-responses`,
  `google-gemini`, or programmatically registered. Common fields validate
  centrally, adapter fields by adapter schema; unknown keys/out-of-range numbers
  fail closed. Structured output uses normalized JSON Schema; adapter-specific
  strictness is mapped or reported unsupported for that schema preflight.
- Legacy input (`models.<name>.provider` + inline `baseURL`/`apiKeyEnv`/`headers`,
  string roles, `MINI_AGENT_BASE_URL|MODEL|API_KEY_ENV`) normalizes deterministically
  with a warning; legacy/canonical conflicts fail closed. `provider migrate
  [--scope project|global] [--write]` prints canonical shape by default and
  writes only the selected config file with `--write`, preserving non-provider
  keys and never credential values.
- `headers` adds non-auth headers only: reserved auth/protocol headers and
  CR/LF/control chars rejected. Adapter owns auth strategy (Bearer, `x-api-key`,
  Azure `api-key`/`api-version`, Gemini `x-goog-api-key`).
- Secrets never appear in config, headers, argv, or logs.

## 3. Contracts

**Capabilities.** Descriptor: `streaming`, `tools`, `toolChoice`,
`parallelToolCalls`, `structuredOutput` (`json_schema`), `reasoning`
(blocks/signatures/summaries), input modalities (`text`, `image`, `document`,
`audio`), `citations`, `promptCaching` (`auto`, `explicitBreakpoints`),
`embeddings`, `batch`, `modelListing`, `tokenCounting` (`provider`|`estimated`),
usage details (cache read/write, reasoning tokens). Precedence: adapter defaults
< discovered/static model metadata < profile overrides; overrides only narrow or
confirm; unknown = false; required capabilities checked pre-I/O.

**Request.** Existing fields (`model`, `system`, `messages`, `tools`,
`temperature`, `maxOutputTokens`, `signal`) plus `toolChoice` (`auto`|`none`|
`required`|`{name}`), `parallelToolCalls`, `generation` (`topP`, `topK`, `stop`,
`seed`, `reasoning` effort/budget), `responseFormat` (text/json object/JSON
Schema `name`/`schema`/`strict`; adapter-specific strictness mapped or rejected
preflight as unsupported for that schema), `cache` (`auto`|`off`|explicit
breakpoints on system/messages/tools), adapter-validated `providerOptions`
(foreign keys ignored; invalid keys fail preflight). Single-choice only
(`n > 1` rejected).

**Content and persistence.** Additive parts: `reasoning` (text/summary +
signature/metadata); `image`/`document`/`audio` (inline base64, provider file id,
or URL + media type + size; adapters pass through, never fetch locally);
`citations` on text; `tool_result` keeps string `content` + optional attachments.
`providerMetadata` on messages/parts is opaque adapter-scoped JSON (reasoning
items, signatures, item ids), size-capped, schema-validated, never executed;
adapters send only their own metadata; foreign metadata/reasoning dropped on
provider switch while text/tool content remains. Sessions/transcripts persist
additively; old sessions load unchanged; unknown future parts/records skipped
with warning where safe. TUI renders text/citations safely and hides
reasoning/opaque metadata; stream-json carries normalized safe events.
Compaction preserves tool-call/result pairing and drops non-portable metadata
unless compact uses the same adapter/model.

**Events and usage.** `text_delta` (+ citations), `reasoning_delta` /
`reasoning_end` (never assistant text), existing `tool_call_delta`/`tool_call_end`
with stable index/id order, `usage`, `done` with finish reason `stop|tool_calls|
length|content_filter|cancelled|incomplete|error` + bounded `rawFinishReason`

- optional metadata. Malformed/truncated streams map to `incomplete` or protocol
  error; adapter contract fixes duplicate/unknown tool-index policy. `Usage` adds
  optional cache read/write, reasoning tokens, raw details; cost uses profile
  pricing; estimation fallback is labeled `estimated`; failed-attempt reported
  usage counts toward budgets.

**Errors and redaction.** `ProviderError`: stable `category`, `retryable`,
`status`, `retryAfterMs`, `provider`, `connection`, `model`, bounded
`requestId`, attempt metadata. Categories: `credential`, `authentication`,
`rate_limit`, `quota`, `invalid_request`, `context_length`, `content_filter`,
`unsupported_capability`, `network`, `timeout`, `server`, `overloaded`,
`protocol`, `batch`, `cancelled` (provider-reported cancellation; local
AbortSignal still propagates `AbortError`); config stays `ConfigError`.
Sanitize at boundary: no keys, auth values, request/response bodies, signed
URLs; URLs omit userinfo/query; detail bounded 2,000 chars, redacts known
secrets/patterns; bodies never logged/persisted by default.

**Stage 5 additive contracts.** Provider-neutral batch jobs make
`inputFileId` optional, results are addressed by `ProviderBatchResultRef`
(`file` or `batch`), counts add optional `processing`/`cancelled`/`expired`,
and `ProviderCompletion` adds optional bounded `reasoning`/`citations`.
`ProviderTokenCountRequest` adds optional `signal`; profiles declaring
`tokenCounting.provider` execute `countTokens` through the shared operation
engine while estimated-only profiles stay offline. Effective profile
capabilities are passed into adapter construction/operation contexts and
`ProviderFactory` caches connection adapters by effective capability
fingerprint. Engine details:
[provider-stage-5.md](./provider-stage-5.md), [provider-stage-1.md](./provider-stage-1.md).

**Stage 6 additive notes.** The `openai-responses` adapter uses existing
provider-neutral content/event/metadata and provider-operation contracts, with
no new vendor policy in core. Stage 6 prefactor #226 raised opaque provider
metadata caps to 256 KiB/entry and 1 MiB/message for all adapters (schema,
limits, persistence, tests); session format version is unchanged. Responses
stateless encrypted reasoning replay is adapter/model-bound through existing
`reasoning` parts and provider metadata. Details:
[provider-stage-6.md](./provider-stage-6.md),
[ADR-0028](../adr/0028-openai-responses-adapter-and-stateless-reasoning-replay.md).

**Stage 7 additive notes.** Stage 7 prefactors #242/#243 added optional bounded
opaque batch list `cursor`/`nextCursor` to the provider-neutral batch list
contract (conflicting with `after`) and an optional shared transport
`errorHint` seam returning sanitized category/`retryAfterMs` metadata without
body text. The `google-gemini` adapter composes existing content/event/metadata
and provider-operation contracts; `thoughtSignature` and tool-call-id replay
stay adapter/model/apiVersion-bound in provider metadata, and batch completions
carry no opaque metadata replay. Details:
[provider-stage-7.md](./provider-stage-7.md),
[ADR-0029](../adr/0029-google-gemini-adapter-and-api-version-profiles.md).

## 4. Resilience execution

One pipeline for loop, compaction, subagents, graph nodes, embeddings, batch,
and live probes: capabilities -> credentials -> abortable FIFO per-connection
concurrency/rate permit -> breaker check -> attempt with headers/idle/total
timeouts -> pre-output retry -> record trace/update breaker. Cancellation
propagates through permits, fetch, stream reads, backoff, batch polling, and
candidate selection.

- Retry only before first semantic event (text/reasoning/tool call): retryable
  categories with `Retry-After` or exponential backoff + jitter, bounded
  attempts/delay/total timeout. Never retry credential/auth/invalid-request/
  context/content-filter/quota/unsupported/protocol errors. `Retry-After` over
  max wait fails `rate_limit` instead of retrying early. After any semantic
  event, never retry or switch candidate.
- Breaker is process-local per connection: closed -> open after threshold
  retryable failures -> half-open after cooldown with limited probes -> closed
  on success/open on failure. `--live` probe may bypass fast-fail explicitly.
- Policy defaults bounded/documented; production has no fault switches.

## 5. Gateway routing and fallback

- Role resolves to ordered candidate profiles; `--model`/`/model` selects one
  profile without role fallback.
- Filter by required capabilities, modalities, context-window fit,
  cost/remaining budget, breaker state; config order breaks ties (no random).
- First eligible candidate runs. Pre-output retryable failure or
  `context_length`/capability rejection may try next eligible candidate.
  Exhaustion returns one sanitized aggregate error + attempt trace.
- Successful semantic output pins the candidate for the Run; later pre-output
  failure may switch if configured; post-output failure is terminal.
- New sessions persist resolved profile/provider/model and a capability
  fingerprint (deterministic digest of adapter, model, and effective capability
  descriptor). Resume validates them and fails on mismatch unless `--force`.
  Each new Run resolves again when not resuming.
- Attempt trace: candidate, connection, adapter, model, outcome category/status,
  retry/fallback decision, wait, bounded request id, latency, usage/cost.
  Bounded, additive session facts, surfaced in diagnostics/stream output; no
  prompts, bodies, or headers.

## 6. Credentials, security, diagnostics

- Resolution per connection: explicit env var (`apiKeyEnv` or adapter default)
  -> OS keychain account for connection name -> `credential` error. Report source
  only.
- Keychain backends: Windows Credential Manager, macOS Keychain, Linux Secret
  Service. No plaintext cache/file fallback; unavailable/locked backend fails
  clearly.
- `provider auth set <connection>` reads hidden TTY/stdin only, never argv;
  `delete` idempotent; `status` shows source only.
- Base URL: HTTPS required except explicit loopback HTTP; reject userinfo;
  refuse redirects by default. See [provider-threat-model.md](./provider-threat-model.md)
  for PT1–PT15.

## 7. Adapters

- Built-ins: `openai-compatible` (Chat Completions; explicit `variant`
  `openai`|`azure` and `dialect` `standard`|`deepseek`|`openrouter`; see
  [provider-stage-4.md](./provider-stage-4.md)), `anthropic` (Messages; tools,
  structured output, thinking/signatures, citations, image/PDF/plain-text
  documents, explicit prompt caching, provider token counting, bounded model
  discovery/probe, and Message Batches; see
  [provider-stage-5.md](./provider-stage-5.md)), `openai-responses` (Responses;
  stateless streaming/items, function tools/history, encrypted reasoning replay,
  structured output, multimodal input/attachments, citations, automatic prompt
  caching, embeddings, provider token counting, bounded model discovery/probe,
  and the OpenAI Batch lifecycle; see
  [provider-stage-6.md](./provider-stage-6.md)), `google-gemini` (Developer
  API; versioned generateContent/streamGenerateContent, function tools/history,
  thought signatures, structured output/tool schemas, multimodal inline/file
  and tool-result attachments, cachedContent references/usage, grounding and
  legacy citations, embeddings, provider token counting, bounded model
  discovery/probe, and the batch lifecycle with inline/file results; see
  [provider-stage-7.md](./provider-stage-7.md)). Custom adapters register
  programmatically; config never loads JavaScript.
- Every adapter implements the full normalized contract/capability descriptor;
  unsupported upstream features fail preflight. Token count marks `provider` or
  `estimated`. Metadata is adapter-scoped. Embeddings/batch work where upstream
  provides them. Anthropic declares embeddings unsupported; all four built-in
  adapters implement their documented surface.

## 8. CLI and public API

Every capability has typed `@mini-agent/providers` API + CLI: `provider list
[--output-format text|json]`, `provider check [profile|connection] [--live]
[--capability ...]`, `provider models [connection] [--live]`, `provider migrate
[--scope project|global] [--write]`, `provider auth set|delete|status
<connection>`, `provider embed --model <profile> ...`, `provider batch
submit|status|list|cancel|download ...`.

Batch download: explicit destination, safe generated names, no symlink follow,
bounded bytes, no overwrite. Outputs redacted; stable exit codes (success,
validation/credential, live/network). Offline commands no network; `--live`
manual/redacted.

## 9. Stage handoff

Stage 0 freezes these contracts, stage plan, threat model, conformance,
ADR-0023, and glossary. Stages 1–10 implement through sequential gates with
Stages 4–7 as a parallel adapter frontier after Stage 3; see
[provider-stage-plan.md](./provider-stage-plan.md).
