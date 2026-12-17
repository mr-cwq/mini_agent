# ADR-0019: Worktree isolation boundary for delegated implementers

- Status: accepted
- Date: 2026-12-17
- Implementation: Stage 4 design and implementation (#54). Related: ADR-0005, ADR-0007, ADR-0010, ADR-0015.

## Context

ADR-0015 commits v0.2.0 to isolated implementer worktrees, but Stage 4 lands before
apply (Stage 5). The codebase shares one Run checkpoint gate between parent and
children, approval rules are workspace-relative and persisted in the parent
workspace, and `node_started` is currently recorded before the executor runs.
Implementing worktrees without deciding these boundaries would either leak parent
state into a worktree, delete unlanded work on completion, or claim isolation the
engine does not enforce.

## Decision

- **Engine-owned lifecycle.** The graph engine owns baseline capture, worktree
  provisioning, transcript archiving, result-tree capture, and preserve/remove
  through an injected isolation service. `node_started` is written only after the
  node baseline, worktree, and execution root are ready. Provisioning failure
  before start records `node_finished` with `worktree_creation_failed` or
  `execution_root_failed` and no `node_started`; partial directories are cleaned.
- **Per-node execution root.** An isolated implementer child Run's workspace root is
  its node worktree; file tools, repo map, shell cwd, system prompt, live
  transcript, and node checkpoint resolve there. Shell remains path-cwd-confined
  by the existing jail and deny list, not an OS sandbox. `task` implementers and
  the non-git `serial-unisolated` opt-in remain unchanged.
- **Node checkpoints are worktree-local.** Each implementer attempt gets one
  lazily memoized worktree checkpoint, independent of the parent Run checkpoint.
  It never crosses graph resume and is not written to graph records; the parent
  Run checkpoint stays reserved for Stage 5 apply recovery.
- **Approval rules do not cross workspace roots.** Worktree child execution has no
  parent `ApprovalRuleStore`. In `ask`, every state-changing worktree call needs
  explicit approval; `session`/`workspace` choices downgrade to `once` and never
  write parent `.mini-agent/permissions.json`. Approvals carry the graph `planId`,
  node id, type, and tool-call attribution.
- **Cleanup stops before apply.** Because Stage 4 has no apply journal, dirty
  completed, failed, cancelled, budget-exceeded, and interrupted worktrees are
  preserved with archived evidence. Only partial provisioning directories and a
  completed implementer whose result tree equals its node baseline (with archived
  transcript) are removed automatically. Stage 5 may remove a preserved worktree
  only after a durable apply or explicit cleanup; orphan GC and retention are
  deferred to Stage 5/7.
- **Baseline and resume are durable and additive.** Baseline trees are captured at
  admission and before each node attempt, pinned by private
  `refs/mini-agent/delegation/...` tree refs, and recorded with additive optional
  fields while `recordVersion` stays `1` and `IsolationMode` gains `"worktree"`.
  Graph results gain optional bounded worktree evidence. Interrupted implementers
  keep the old worktree in place and resume from a fresh node baseline in a new
  attempt worktree; old changes are never reused or applied.
- **Windows-safe identity.** Per-node directories use `node-<nodeId>` so valid
  protocol ids cannot become Windows device names; reserved transcript segments
  are encoded, path lengths checked before creation, excludes matched
  case-insensitively on Windows, and tracked symlinks rejected from git tree
  metadata without requiring OS symlink privileges.

## Alternatives considered

- **Remove every worktree on completion.** Rejected: Stage 4 has no apply, so this
  would silently discard implementer work before Stage 5 can land it.
- **Share parent approval rules or checkpoint manager with worktree children.**
  Rejected: relative paths would match parent rules and leak approvals across
  workspace roots; the parent checkpoint would snapshot the unchanged parent
  instead of the node's worktree.
- **Let executor adapters manage worktrees.** Rejected: the engine could not keep
  `node_started` ordering, provisioning-failure records, and cleanup atomic.
- **Raw `<nodeId>` directories and OS-error fallback.** Rejected: valid protocol ids
  such as `con` fail on Windows, and discovering it after partial creation leaves
  debris and avoidable failures.
- **OS sandbox for shell commands.** Rejected for v0.2.0: platform-specific and
  out of scope; the remaining shell escape risk is documented and revisited at
  Stage 7.

## Consequences

- Stage 4 delivers real isolated implementer execution while leaving changes in
  preserved worktrees until Stage 5 apply exists.
- Stage 5 consumes the isolation service's worktree/result-tree primitives and
  performs cleanup after a durable apply journal; it must keep the approved
  approval and checkpoint boundary for apply itself.
- Existing `task` workflows, non-git opt-in, old sessions, and `recordVersion: 1`
  remain compatible. Worktree refs/worktrees accumulate for preserved evidence
  until Stage 5/7 retention is implemented.
- Worktree isolation prevents concurrent working-tree writes and makes landing
  reviewable; it is not containment because linked worktrees share the parent
  repository, config, hooks, and object database.
