---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Share one Run execution context with delegated tools. `AgentOptions` now carries
a `RunExecutionContext` for provider and model selection, subagent
provider/model/budget, permissions, workspace root, approval rules and approver,
checkpoint, compaction, retries, step and output limits, and temperature; each
Run supplies only its signal, tools, session id, messages, system prompt,
callbacks, and per-delegation attribution. The mirrored delegation host is
gone: the Delegation runner builds a child Run from the same execution context,
so a new Run dependency is threaded once. Tool behavior, events, approvals,
checkpoints, transcripts, budgets, and subagent results are unchanged.