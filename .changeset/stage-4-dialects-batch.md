---
"@mini-agent/core": minor
"@mini-agent/providers": minor
---

Add the DeepSeek and OpenRouter `openai-compatible` dialects and standard Batch
API operations. DeepSeek advertises reasoning blocks without parallel tool
calls, `json_object`-only structured output, text/image input, automatic prompt
caching, and cache/reasoning usage details; it streams `reasoning_content` as
reasoning events with adapter/model/dialect metadata and resends reasoning only
when tools are present and metadata matches. OpenRouter advertises structured
output, full reasoning metadata (including opaque `reasoning_details`
round-trip), multimodal input, citations, explicit `cache_control` breakpoints
with 1h TTL and a four-point cap, and reasoning effort/budget mapping without
sending deprecated `stream_options`. Standard Batch API support adds bounded
JSONL building, multipart file upload, create/retrieve/list/cancel/download
operations through the shared execution pipeline, normalized job/result
parsing with sanitized errors, bounded request limits, and an abortable
polling helper using shared runtime timers and observations.
