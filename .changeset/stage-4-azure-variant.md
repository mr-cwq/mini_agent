---
"@mini-agent/providers": minor
---

Add the classic Azure OpenAI `azure` variant across standard-dialect chat,
model listing, embeddings, files, and batches. Azure connections require
`apiVersion`, a resource-root base URL, and the standard dialect, encode
deployment names from the profile model, attach `api-version` only to Azure
classic routes, default to `api-key` auth, and allow explicit bearer auth while
preserving non-auth connection header and OpenAI variant behavior. Request
errors continue to sanitize secrets, bodies, and URL query strings.
