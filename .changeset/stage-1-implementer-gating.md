---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Gate implementer plans on explicit isolation. A git workspace (including a
subdirectory or a failed probe) rejects implementers with
`isolation_unavailable`; a non-git workspace rejects them by default and may
opt into serial, unisolated execution through
`delegation.nonGitImplementers` / `MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS`.
Accepted opt-in graphs record the isolation mode and its config source, carry
the isolation warning in the Graph result, and report the implementer's apply
as `not_applicable`.
