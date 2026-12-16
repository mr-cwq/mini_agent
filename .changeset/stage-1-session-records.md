---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Record the Delegation graph lifecycle in the parent session. Accepted plans
append `plan_started`, `node_started`, `node_finished`, and `graph_finished`
records with contiguous `graphSeq` values; validation and preflight rejections
append a single `plan_rejected` record carrying every validation error, even
when the model-facing envelope was capped. Records flow through the session
write queue and flush before the run ends, while failed appends stay
best-effort, surface a Graph result warning, and leave a sequence gap. The
session reader explicitly ignores delegation records, so old sessions and
session-less runs are unchanged.
