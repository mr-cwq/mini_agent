# ADR-0026: OpenAI-compatible variants, dialect registry, and provider operations

- Status: accepted
- Date: 2026-12-22
- Spec: #147; Stage 4: #152, #196, #202. Builds on [ADR-0023](0023-provider-gateway-boundary.md), [ADR-0024](0024-provider-contract-and-persistence.md), and [ADR-0025](0025-provider-execution-pipeline.md).

## Context

The `openai-compatible` adapter targets OpenAI Chat Completions plus vendor-specific wire differences and Azure's classic deployment routes. Encoding every vendor difference into connection config or hostname checks would make capabilities ambiguous and silently drop unsupported fields. Embeddings, token counting, and batch jobs also need provider-neutral contracts that reuse the shared execution pipeline instead of bypassing permits, timeouts, retries, breakers, observations, and cancellation.

## Decision

- **Orthogonal variant and dialect:** connection fields are `variant` (`openai` default, `azure`; Azure requires `apiVersion` and root resource base URL) and `dialect` (`standard` default). Variants own endpoints/auth/routes; dialects own wire mappings and capability presets through a code-level registry. No hostname sniffing; unknown or invalid combinations fail closed.
- **Capabilities derived from connection fields:** adapters may supply `resolveCapabilities(fields)`; profile/model overrides still only narrow or confirm. Dialects advertise only implemented features; unimplemented variants advertise no capabilities and fail closed on provider construction.
- **Bounded request extension:** `providerOptions["openai-compatible"]` accepts only `streamUsage`, `reasoningEffort`, `maxTokensField`, and top-level `vendorFields` (JSON, at most 8 KiB and 8 nesting levels). Protocol-owned top-level keys are rejected with path-named preflight issues; unsupported core options fail preflight rather than being dropped.
- **Provider operations in core:** core owns normalized embedding request/response, token-count result with `source: "provider" | "estimated"`, and batch types. Adapter definitions expose optional `embed`/`countTokens` hooks; `ProviderFactory` executes profile-scoped operations through the shared operation engine with connection policy, credentials (network operations), observations, and cancellation. Standard embeddings use `/embeddings` with `encoding_format: "float"` and strict vector/index/length/usage validation. Token counting is deterministic, offline, and labeled estimated.
- **Batch adapter boundary:** normalized batch items (`customId`, `request`) and job/result contracts stay in core; adapters keep JSONL in memory/streams and never touch the filesystem. Batch execution endpoints/polling continue in the Stage 4 batch slice.

## Alternatives considered

- Per-vendor adapter ids (for example separate DeepSeek/OpenRouter adapters): duplicates transport, streaming parser, and capability layers; dialect registry keeps one hardened protocol implementation.
- Vendor fields accepted unconstrained or deep arbitrary JSON: risks overriding protocol fields or exhausting validation stacks; bounded top-level fields fail closed instead.
- Provider-specific operation APIs directly on `LLMProvider`: embeddings and batch need model/profile scoping, credentials, and shared policy; factory + adapter hooks avoid a second execution path.
- Exact token counting through provider endpoints in this slice: standard OpenAI has no documented exact counting endpoint; deterministic estimates are labeled and reproducible.

## Consequences

- Existing connections without new fields keep working as OpenAI variant + standard dialect; migration preserves explicitly configured fields without materializing defaults.
- Capability fingerprints change where standard capabilities expand (structured output, caching, multimodal, embeddings, batch in later slices), so pre-existing sessions with mismatched fingerprints require `--force` on resume.
- Future dialects add registry entries and wire hooks without forking the adapter; Azure adds route/auth handling over the same request/streaming/operation seams.
- Adding a provider operation extends core contracts, adapter hooks, factory APIs, and observations together; Stage 8 owns CLI surface and file-safety workflows.
