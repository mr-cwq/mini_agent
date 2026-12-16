---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Make delegation graphs durable and resumable. Graph records now append through
a fail-closed per-plan recorder; a failed append aborts in-flight children,
appends nothing further, and surfaces `session_not_durable` without
`graph_finished`. `scanDelegationRecords` and `reconstructGraph` derive
completed, partial, failed, cancelled, interrupted, rejected, unsupported, and
none from session records alone, keeping tail truncation resumable while gaps,
conflicting duplicates, contradictory finals, illegal ordering, and unsupported
record schemas fail closed. `resumeGraph` opens the next graph attempt without
re-running terminal nodes, continues `graphSeq` and node attempts, accumulates
prior token consumption while resetting the admission deadline and node
allowance, finalizes all-terminal or cancelled resumes without starting nodes,
and keeps a second interruption resumable. Add offline `mini-agent graph
list`/`show`, and `mini-agent graph resume <planId> --session <ref> [--cancel]
[--force]` with plan re-validation, Run lock ownership verification through the
attempt, stable refusal codes, and no run-boundary, message, usage, or
checkpoint writes. Run locks now carry an ownership token and `verify()`; the
engine cancels in-flight children on lock loss and writes no `graph_finished`.
