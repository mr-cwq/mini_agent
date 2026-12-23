---
"@mini-agent/core": minor
"@mini-agent/providers": minor
---

Add the complete `anthropic` Messages adapter and Stage 5 provider contract
extensions. The adapter supports streaming text/tools/thinking, structured
output over a closed JSON Schema subset, thinking budgets/provider options with
adapter/model-bound signatures and redacted metadata replay, citations
(`url`/`title`/`quote`, deduped/capped, document citations enabled by default),
multimodal images and PDF/plain-text documents plus ordered tool-result
attachments, explicit prompt-caching breakpoints (system/tool/message, ≤4,
5m/1h TTL) with cache usage mapping, provider-backed `/v1/messages/count_tokens`,
bounded `/v1/models` discovery/probe, and inline Message Batches lifecycle with
fixed results route, bounded NDJSON limits, status/count mapping, and sanitized
errors. Core/provider extensions make batch `inputFileId` optional, add
provider-neutral batch result references and richer counts/completion
reasoning/citations, provider-backed token-count execution with optional signal,
and effective capability propagation for adapter construction/operations.
