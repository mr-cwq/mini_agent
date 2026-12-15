---
"@mini-agent/tools": minor
"mini-agent": minor
---

Extract the Delegation runner from the task tool. A Delegation module now owns
subagent token and time budgets, cancellation, scheduling, the missing-result
reminder, transcript writes, progress events, and tagged result envelopes; the
task tool validates its schema and maps the result to a Tool result. Envelope
tags, transcript records, approval attribution, shared checkpoints, and
read-only/implementer concurrency limits are unchanged.
