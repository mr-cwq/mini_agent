---
"@mini-agent/core": minor
"@mini-agent/providers": minor
---

Add the complete `google-gemini` Developer API adapter and Stage 7 additive
provider contracts. The adapter supports versioned
generateContent/streamGenerateContent (strict SSE chunks, text/thought
summaries, function calls, usage, finish/error normalization), function
tools/history pairing, thought signatures and tool-call-id provenance through
exact adapter/model/apiVersion-bound opaque metadata replay, structured output
and reusable bounded Gemini JSON Schema validation, multimodal inline/file
image/document/audio inputs and tool-result attachments, `cachedContent`
references and cache/thought usage, grounding and legacy citations with strict
UTF-8 offset normalization, `embedContent`/chunked `batchEmbedContents`,
provider-backed `:countTokens`, bounded model discovery/probe, and the batch
lifecycle (bounded inline requests, get/list/cancel with cursor pagination,
fixed inline/file result downloads, normalized completions, sanitized errors,
shared polling). Core/providers also gain the additive batch list
`cursor`/`nextCursor` contract and shared transport optional `errorHint` seam
used for bounded Google RPC category/RetryInfo extraction.
