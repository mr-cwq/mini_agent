# ADR-0020: Apply and rollback boundary for delegated implementers

- Status: accepted
- Date: 2026-12-17
- Implementation: Stage 5 design and implementation (#54). Related: ADR-0005, ADR-0006, ADR-0007, ADR-0010, ADR-0015, ADR-0018, ADR-0019.

## Context

Stage 4 isolates implementer work in preserved worktrees and deliberately performs
no apply. Stage 5 must land worktree changes onto the parent workspace in
dependency order or stop as reviewable conflicts, without bypassing the
parent's approval/checkpoint model, losing evidence, or rewriting append-only
graph history. Several boundaries are hard to change once a beta writes apply
evidence and rollback audit records.

## Decision

- **Engine-owned apply lifecycle.** The graph engine owns apply ordering,
  gating, records, and cleanup through an injected `ApplyService`; git
  primitives live in core and runtime adapters supply the parent approver,
  safety checkpoint, events, and record callbacks. Worktree cleanup moves from
  `finalize` to apply settlement: every completed implementer worktree is
  preserved until a durable `applied` or `skipped(empty_patch)` outcome, then
  removed only after evidence is archived; conflicts, failures, and approval
  denials preserve it.
- **Pre-start terminal apply outcomes.** Patch generation, validation, first
  drift check, approval, and safety checkpoint happen while the apply is
  `pending`. Empty patch, approval denial, drift, validation, checkpoint, and
  I/O failures before materialization write a terminal `apply_finished` without
  `apply_started` or `applySequence`; `apply_started` exists only once the apply
  enters `running` and is about to run the staged merge. Every completed
  implementer attempt has exactly one terminal apply outcome, and evidence is
  immutable per `apply-<applyAttempt>` directory with `conflictRef` pointing at
  `conflict.json` only when it exists. An additive `plan_started.applyMode`
  distinguishes Stage 5 pending applies from legacy Stage 4 sessions.
- **Separate apply approval and parent safety checkpoint.** Apply approval uses
  a dedicated `kind: "apply"` preview and attribution through the parent
  approver; it never consults or writes `ApprovalRuleStore`, and approver
  session/workspace scopes apply to that command only as `once`. One parent
  safety checkpoint per graph attempt gates `auto` (incomplete is a conflict
  before materialization) and is advisory in `ask`. Normal resume reuses or
  creates a checkpoint; automatic restore is limited to CR-03 ambiguous-apply
  recovery through an owner-aware restore available to the Run lock owner.
- **Conservative reconstruction and evidence-driven recovery.** Offline
  reconstruction never reads the parent workspace or git. Unresolved applies in
  interrupted graphs project as `pending`; resume resolves them by parent
  fingerprint (`post` → recovered applied; `pre` → recovered pending retry;
  ambiguous → restore checkpoint and replay applied patches in sequence only
  when complete evidence exists, else `apply_interrupted` conflict). Recovery is
  recorded as `apply_recovered`, not folded into `apply_finished`.
- **Rollback is an audit action over the apply journal.** `graph rollback`
  performs suffix rollback in reverse `applySequence` using validated reverse
  patches and fingerprint checks, with forward restoration on reverse conflict
  and a durable rollback manifest for interruption alignment. Rollback never
  changes `applied` apply status. It appends post-terminal
  `apply_rollback_finished` records after `graph_finished` under an explicit
  audit-only exception that never affects reconstructed state. Apply pre/post
  trees stay reachable through private refs after worktree cleanup.

## Alternatives considered

- **Keep Stage 4's early clean-worktree removal and pass the result tree in
  `node_finished`.** Rejected: it splits cleanup ownership between isolation and
  apply, removes evidence before apply can archive it, and leaves empty-patch
  handling implicit.
- **Fold `apply_recovered` into `apply_finished` with a flag.** Rejected: it
  hides recovery provenance and makes reconstruction conflate normal apply
  outcomes with crash repair.
- **Write rollback audit only to artifact files or invent a new graph attempt.**
  Rejected: artifact-only audit is invisible to session reconstruction, while a
  synthetic attempt breaks the append-only attempt model and `graph_finished`
  ordering.
- **Let parent approval rules authorize apply.** Rejected: a rule granted for a
  model tool call would blanket-approve later diffs that were never previewed.
- **Delete private tree refs and worktrees immediately after apply.** Rejected:
  rollback and audit need retained pre/post trees, and a crash between parent
  writes and terminal records needs preserved evidence.

## Consequences

- `recordVersion` stays `1`; all apply fields and record types are additive, and
  sessions written before Stage 5 reconstruct with `not_applicable` applies.
- State-machine and persistence contracts are clarified: pending applies may
  terminate without a start record before materialization, and rollback audit
  records are allowed after `graph_finished` without changing graph state.
- Apply pre/post refs, rollback artifacts, and preserved conflict evidence
  accumulate until Stage 7 retention/GC. Stage 6/7 observability, live-graph
  evidence, performance, and full security review remain out of scope.
