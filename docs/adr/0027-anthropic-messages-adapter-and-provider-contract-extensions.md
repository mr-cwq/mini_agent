# ADR-0027: Anthropic Messages adapter and Stage 5 provider contract extensions

- Status: accepted
- Date: 2026-12-23
- Spec: #147; Stage 5: #153, #209–#220. Builds on [ADR-0023](0023-provider-gateway-boundary.md), [ADR-0024](0024-provider-contract-and-persistence.md), [ADR-0025](0025-provider-execution-pipeline.md), and [ADR-0026](0026-openai-compatible-dialects-and-provider-operations.md). Related: [provider-stage-5.md](../design/provider-stage-5.md).

## Context

Anthropic Messages has protocol differences from Chat Completions: API-root routing with
`/v1/...` paths, `x-api-key` auth, an `anthropic-version` header, content-block
streaming, thinking signatures/redacted metadata, document-native citations,
MIME-specific media sources, explicit cache breakpoints, provider token counting,
and inline Message Batches. Stage 5 also needed provider-neutral contract
extensions for token counting and batches without forking the shared execution
pipeline or leaking vendor location policy into core.

## Decision

- **Anthropic adapter boundary:** `anthropic` is a code-level adapter with
  `baseURL` as API root, default credential env `ANTHROPIC_API_KEY`, default
  `x-api-key` auth (explicit `bearer` allowed), reserved `anthropic-version`
  and `anthropic-beta` headers, and bounded `apiVersion` defaulting to
  `2026-10-21`. The default API version rejects removed sampling parameters
  (`temperature`/`top_p`/`top_k`) preflight; custom older versions map them.
  Routes are `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, and
  `/v1/messages/batches...`. `maxOutputTokens` is mandatory.
- **Contract extensions stay core-neutral:** `ProviderBatchJob.inputFileId`
  becomes optional; `ProviderBatchResultRef` is `{kind:"file"|"batch", id}`;
  batch request counts gain optional `processing`/`cancelled`/`expired`;
  `ProviderCompletion` gains optional bounded `reasoning` and `citations`;
  `ProviderTokenCountRequest` gains optional `signal`; provider-backed token
  counting runs through the shared operation engine. Effective profile
  capabilities are passed into adapter construction and operation contexts, and
  `ProviderFactory` caches connection adapters by effective capability
  fingerprint, so capability narrowing (for example `citations:false`) applies
  to adapter mapping without sharing mutable provider state across profiles.
- **Fail-closed wire mapping:** tool definitions/choice/history and tool-result
  merging map onto content blocks; structured output maps only a closed
  `json_schema` subset to `output_config.format` without rewriting schemas and
  rejects `json_object`/`strict:false`; `generation.reasoning` and strict
  `providerOptions.anthropic.thinking` map to budgeted thinking with
  `output_config.effort`; thinking/redacted metadata is adapter/model/dialect
  bound and replayed only on exact match; citations map only `url`/`title`/`quote`
  with offsets omitted, malformed entries dropped, dedupe and 256/message cap;
  images and PDF/plain-text documents map to inline/URL/file sources while
  artifact sources, audio, local reads, and URL fetches are rejected; explicit
  cache breakpoints (≤4, 5m/1h TTL, system/tool/message targets skipping
  thinking/redacted) are preflighted; model listing paginates with a 1000-entry
  cap, retired filtering, deterministic sorting, and probe reuse; Message
  Batches use inline requests, the shared mapper, fixed results route (never
  provider `results_url`), expanded counts/status mapping, bounded NDJSON, and
  sanitized errors. Embeddings remain declared unsupported.
- **Provider operations remain shared-pipeline operations:** token counting and
  batch HTTP calls use the same transport, credential resolution, permits,
  breaker, timeouts, retries before semantic output, observations, cancellation,
  and redaction as chat streaming. Batch polling uses shared runtime timers.

## Alternatives considered

- Forking Chat Completions or wrapping a vendor SDK: would duplicate transport,
  resilience, capability, and redaction logic; the adapter SPI keeps the
  protocol implementation inside `packages/providers`.
- Passing per-request profile capabilities through mutable provider fields:
  unsafe across concurrent profiles; capability-keyed adapter construction keeps
  effective policy immutable.
- Accepting arbitrary JSON Schema/vendor URLs/arbitrary result hosts: would send
  unverified payloads or follow attacker-controlled hosts; Stage 5 preflights a
  closed schema subset and uses fixed routes.
- Extending `ProviderCompletion` with batch reasoning metadata: not needed for
  the Stage 5 normalized completion contract; batch results keep reasoning text
  only, while streaming messages persist signatures/redacted metadata for replay.

## Consequences

- Anthropic capability descriptor changes from the Stage 5 foundation shape to
  the full implemented matrix; pre-Stage-5 sessions with stored capability
  fingerprints require `--force` on resume. Session/record formats remain
  unchanged.
- Anthropic chat/tools/thinking/media/citations/caching, provider token count,
  model discovery/probe, and batches compose through shared core/provider
  contracts; Stage 8 can expose token-count/batch CLI workflows without new
  adapter contracts.
- Batch-generated thinking is normalized as reasoning text only; encrypted
  redacted data and signatures are not carried in `ProviderCompletion` and
  therefore are not replayable from batch results.
- Further adapters (Responses, Gemini) were future stages at Stage 5; OpenAI
  Responses was completed in Stage 6 ([ADR-0028](0028-openai-responses-adapter-and-stateless-reasoning-replay.md)),
  and Gemini was completed in Stage 7
  ([ADR-0029](0029-google-gemini-adapter-and-api-version-profiles.md)). Both
  satisfy the same capability, transport, redaction, and conformance gates.
