---
"@mini-agent/core": minor
"@mini-agent/providers": minor
---

Add the complete `openai-responses` adapter and raise opaque provider metadata
caps. The adapter supports stateless Responses streaming (items, text, function
calls/outputs, citations, usage, finish/error normalization), strict SSE
sequence/terminal validation, function tools/history pairing, structured
output (`text.format` with shared strict-schema checks), multimodal
image/document/audio inputs and ordered tool-result attachments, auto
prompt-cache hints, bounded model discovery/probe, reasoning summary streaming
with adapter/model-bound encrypted-content metadata replay and strict bounds,
embeddings through shared OpenAI semantics, provider-backed
`/responses/input_tokens` counting, and the OpenAI Batch lifecycle (bounded
JSONL, `/files`, `/batches`, get/list/cancel, fixed `file` result downloads,
normalized completions, sanitized terminal failures, shared polling).
Core/providers metadata caps increase to 256 KiB per entry and 1 MiB per message
for encrypted reasoning payloads across adapters, with schema/persistence
updates and preserved session format compatibility.
