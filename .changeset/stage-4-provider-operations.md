---
"@mini-agent/core": minor
"@mini-agent/providers": minor
---

Add provider-neutral embedding, token-count, and batch operation contracts;
optional adapter `embed`/`countTokens` hooks; profile-scoped
`ProviderFactory.embed` and offline `ProviderFactory.countTokens` APIs through
the shared execution pipeline; bounded standard `/embeddings` request/response
normalization and usage mapping; deterministic estimated token counting
covering system, messages, tools, and fixed media estimates; and fail-closed
unsupported-capability preflight for embeddings.