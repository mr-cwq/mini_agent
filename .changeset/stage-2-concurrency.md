---
"@mini-agent/core": minor
"@mini-agent/tools": minor
---

Admit independent read-only graph nodes concurrently. A pure admission
scheduler starts up to three read-only nodes at once, runs an implementer alone
after in-flight read-only work drains, and never overtakes an earlier ready
node within its class. The engine acquires a lease on the Run's shared
delegation gate for every node before it starts, so `task` and `task_plan`
share one capacity budget. Same-tick completions are applied in plan order, so
identical outcomes produce identical statuses and record order, and node
timings exclude gate queueing.