# ADR-0026: OpenAI-compatible variants, dialect registry, and provider operations

- Status: accepted
- Date: 2026-12-22
- Spec: #147; Stage 4: #152, #196–#205. Builds on [ADR-0023](0023-provider-gateway-boundary.md), [ADR-0024](0024-provider-contract-and-persistence.md), and [ADR-0025](0025-provider-execution-pipeline.md). Related: [provider-stage-4.md](../design/provider-stage-4.md).

## Context

The `openai-compatible` adapter targets OpenAI Chat Completions plus vendor-specific wire differences and Azure's classic deployment routes. Encoding every vendor difference into connection config or hostname checks would make capabilities ambiguous and silently drop unsupported fields. Embeddings, token counting, and batch jobs also need provider-neutral contracts that reuse the shared execution pipeline instead of bypassing permits, timeouts, retries, breakers, observations, and cancellation.

## Decision

- **Orthogonal variant and dialect:** connection fields are `variant` (`openai` default, `azure`; Azure requires `apiVersion` and root resource base URL) and `dialect` (`standard` default, `deepseek`, `openrouter`). Variants own endpoints/auth/routes; dialects own wire mappings and capability presets through a code-level registry. No hostname sniffing; unknown or invalid combinations fail closed. Azure supports only the `standard` dialect; DeepSeek/OpenRouter on Azure advertise no capabilities and are rejected before construction.
- **Capabilities derived from connection fields:** adapters may supply `resolveCapabilities(fields)`; profile/model overrides still only narrow or confirm. Dialects advertise only implemented features; unsupported combinations fail closed.
- **Bounded request extension:** `providerOptions["openai-compatible"]` accepts only `streamUsage`, `reasoningEffort`, `maxTokensField`, and top-level `vendorFields` (JSON, at most 8 KiB and 8 nesting levels). Protocol-owned top-level keys are rejected with path-named preflight issues; unsupported core options fail preflight rather than being dropped.
- **Provider operations in core:** core owns normalized embedding request/response, token-count result with `source: "provider" | "estimated"`, and batch types. Adapter definitions expose optional `embed`/`countTokens`/batch hooks; `ProviderFactory` executes profile-scoped operations through the shared operation engine with connection policy, credentials (network operations), observations, and cancellation. Standard embeddings use `/embeddings` with `encoding_format: "float"` and strict vector/index/length/usage validation. Token counting is deterministic, offline, and labeled estimated.
- **Batch adapter boundary:** normalized batch items (`customId`, `request`) and job/result contracts stay in core; adapters keep JSONL in memory and never touch the filesystem. Standard/Azure batch support covers bounded JSONL, multipart upload, get/list/cancel/download, sanitized job/result parsing, and abortable polling on shared runtime timers/observations; DeepSeek/OpenRouter fail unsupported before I/O. Batch HTTP routes are `<base>/batches` or `/openai/batches`; JSONL item `url` and create `endpoint` remain `/v1/chat/completions` for both variants.
- **Dialect wire ownership:** dialect hooks own request preflight, cache/multimodal rules, reasoning request mapping, assistant reasoning resend, and streamed reasoning handlers. DeepSeek emits `reasoning_content` with dialect-bound metadata; OpenRouter emits `reasoning`/`reasoning_details` with cumulative dedupe and a metadata cap (64 KiB at Stage 4; raised to 256 KiB/entry and 1 MiB/message by Stage 6 prefactor #226). Metadata carries the dialect id inside `{ adapter, model, data }` so switching dialects never reuses foreign reasoning state.

## Alternatives considered

- Per-vendor adapter ids (for example separate DeepSeek/OpenRouter adapters): duplicates transport, streaming parser, and capability layers; dialect registry keeps one hardened protocol implementation.
- Vendor fields accepted unconstrained or deep arbitrary JSON: risks overriding protocol fields or exhausting validation stacks; bounded top-level fields fail closed instead.
- Provider-specific operation APIs directly on `LLMProvider`: embeddings and batch need model/profile scoping, credentials, and shared policy; factory + adapter hooks avoid a second execution path.
- Exact token counting through provider endpoints in this slice: standard OpenAI has no documented exact counting endpoint; deterministic estimates are labeled and reproducible.

## Consequences

- Existing connections without new fields keep working as OpenAI variant + standard dialect; migration preserves explicitly configured fields without materializing defaults.
- Capability fingerprints change because Stage 4 expands the standard descriptor (structured output, citations, caching, multimodal, embeddings, batch) and adds dialect descriptors; pre-existing sessions with mismatched fingerprints require `--force` on resume (interactive resume refuses; `--force` warns). Format-version-1 sessions without provider identity keep legacy validation.
- Future dialects add registry entries and wire hooks without forking the adapter; Azure adds route/auth handling over the same request/streaming/operation seams.
- Adding a provider operation extends core contracts, adapter hooks, factory APIs, and observations together; Stage 8 owns CLI surface (`provider embed`/`provider batch`) and file-safety workflows.
