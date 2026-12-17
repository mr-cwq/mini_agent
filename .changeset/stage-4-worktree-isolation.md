---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Run `task_plan` implementers in isolated git worktrees. Preflight captures a
dirty/untracked graph baseline with a stable fingerprint, private manifest, and
private ref, or rejects the whole plan with `isolation_unavailable` and a
specific reason. Each implementer attempt gets an engine-provisioned worktree
from a fresh node baseline; file tools, repo map, shell cwd, child prompt,
live transcript, and a lazily created node checkpoint resolve against the
worktree while parent session state stays parent-scoped. Worktree children
inherit no parent approval rules: `ask` requires explicit plan/node-attributed
approval per state-changing call, and `auto` uses the node checkpoint.

Transcripts archive under `.mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/`
before cleanup; only completed unchanged worktrees with an archived transcript
are removed, while dirty, failed, cancelled, budget-exceeded, and interrupted
worktrees are preserved with evidence. Additive `isolationMode: "worktree"`,
baseline/worktree/preserved/live-transcript record fields, and bounded node
worktree evidence in Graph results stay within `recordVersion: 1` and preserve
old-session, `task`, and non-git `serial-unisolated` compatibility. `graph
resume` re-validates repository, worktree, baseline, and metadata before
starting pending implementers, provisions fresh `attempt-<n+1>` worktrees, and
leaves old worktrees untouched with a durable warning if missing. The offline
`delegation-isolation` eval and CI offline eval matrix now cover ubuntu and
windows. Stage 4 has no apply, conflict, drift, or rollback; those remain
Stage 5.