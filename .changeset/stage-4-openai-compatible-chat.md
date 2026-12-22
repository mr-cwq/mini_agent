---
"@mini-agent/core": minor
"@mini-agent/providers": minor
---

Add `openai-compatible` variant/dialect configuration and the standard Chat
Completions foundation: strict `variant`/`dialect`/`apiVersion` connection
fields, an extensible code-level dialect registry with field-aware capability
resolution, bounded `providerOptions` (`streamUsage`, `reasoningEffort`,
`maxTokensField`, and protocol-safe `vendorFields`), structured
provider-options validation paths, and hardened streaming with request
mapping for tools, tool choice, parallel control, generation options, stream
usage, synthesized tool-call ids, conflicting-choice/tool/usage failure
classification, and normalized cache/reasoning usage.