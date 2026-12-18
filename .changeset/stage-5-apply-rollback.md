---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Land isolated implementer worktree changes in ordered apply and roll them back.
`task_plan` now prepares pending applies with validated text/binary patches,
path/file-type/mode/symlink checks, and configurable compressed size/file caps
(`delegation.applyMaxPatchBytes`/`applyMaxPatchFiles` and their
`MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_*` overrides); skips empty diffs; runs
double drift checks; requires a dedicated per-apply `ask` approval preview and
attribution without approval rules, or one complete parent safety checkpoint per
graph attempt in `auto`; assigns monotonic `applySequence`; runs cached
stage-then-land in a private temp index; verifies post fingerprints; archives
immutable `0600` `change.patch`/manifest/log/conflict artifacts and pre/post
tree refs; removes worktrees only after durable applied/empty outcomes; and
blocks dependents on non-successful applies. Add additive `applyMode`,
`apply_started`/`apply_prepared`/`apply_finished`/`apply_recovered` records,
offline apply reconstruction, and CR-03 resume recovery by parent fingerprint
with owner-aware safety-checkpoint restore, validated stored-patch replay/retry,
and `apply_interrupted` conflicts. Add `mini-agent graph rollback <planId>
--session <ref> [--from <nodeId>] [--output-format text|json]` for lock-held
terminal-graph suffix rollback with reverse stage-then-land, durable rollback
manifests, forward restoration on reverse conflict, and post-terminal
`apply_rollback_finished` audit records exposed by `graph show` without changing
graph/apply status. Legacy Stage 4 sessions reconstruct applies as
`not_applicable`; `task` and non-git `serial-unisolated` implementers are
unchanged.