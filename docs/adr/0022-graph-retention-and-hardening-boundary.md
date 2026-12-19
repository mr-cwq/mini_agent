# ADR-0022: Graph retention, GC, and Stage 7 hardening boundaries

- Status: accepted
- Date: 2026-12-18
- Implementation: Stage 7 design and implementation (#54; tickets #134–#144; gated by #144). Related: ADR-0015, ADR-0018, ADR-0019, ADR-0020, ADR-0021.
- Outcome: implemented and conformance-gated by #144; fixed packages move to
  `0.2.0` with release notes and no registry publish.

## Context

Stages 1–6 leave preserved worktrees, archived transcripts, patch/conflict/rollback artifacts, transcript indexes, and plan-scoped private refs accumulating without an operator cleanup path. Stage 7 must harden the Delegation Engine for the `0.2.0` release without turning cleanup into an automatic background mutation, weakening the append-only record model, or claiming a security boundary the engine does not provide. Failure injection, performance limits, security review, cross-platform verification, and a real-provider graph eval are required release evidence rather than new product surfaces.

## Decision

- **Retention is an explicit operator action.** `mini-agent graph gc` defaults to a read-only dry-run; `--apply` requires `--plan` or `--older-than` and holds the workspace Run lock. Only terminal graphs are eligible; interrupted, rejected, unsupported, corrupt, and incomplete-rollback plans are skipped with reasons. Session JSONL records are never rewritten or deleted, no new session record type is written, no automatic/background GC or configuration keys are added, and the TUI exposes no GC command.
- **Unrecorded orphans are report-only.** Directories or refs that cannot be tied to a reconstructed plan are reported as warnings and never auto-deleted in `0.2.0`. Deletion paths are recomputed from validated identities, confined to managed agent-state roots and the `refs/mini-agent/delegation/` namespace, and refuse symlinks or unknown directories.
- **Purge has explicit units and fail-closed rollback.** Default `--apply` removes the plan's managed archive directory and plan-scoped private refs. Preserved worktrees are removed only with explicit `--include-worktrees`; otherwise they remain in place and are reported. `graph rollback` checks required private tree evidence and returns `graph_not_rollbackable` / `rollback_evidence_missing` after purge rather than depending on objects not yet collected by git. Deletion is best-effort, idempotent per item, and exits non-zero on failure while leaving successful removals in place.
- **Fault injection is test-only.** Deterministic failure injection uses public seams and test helpers; production fault flags, environment variables, and hooks are not added. Real subprocess crash/restart tests run the built CLI against a local mock provider through `pnpm test:crash` after Build in CI verify and release verify, not in the deterministic offline eval suite.
- **Security boundaries do not widen.** Stage 7 maps every threat to control, test, and residual risk, adds `graph-security.*` suites for existing delegation surfaces and the GC deletion surface, and fixes confirmed in-scope defects. The shared workspace path jail also refuses `.git` and `.mini-agent` targets after lexical and realpath checks (case-insensitive on Windows), keeping repository metadata and agent state out of built-in tool roots. Stage 7 does not add an OS sandbox, shell confinement, prompt-injection detection, multi-tenant isolation, or stronger Windows ACLs; residual risks stay documented.
- **Release boundary.** The fixed package group moves from `0.2.0-beta.1` to `0.2.0` through changesets. `docs/releases/0.2.0.md` carries migration notes, known limitations, and the actual manual `live-graph` eval result; no separate migration file is created. No package is published to a registry. After the gate merges, pushing `v0.2.0` triggers the release workflow; tarball and checksums are verified and parent #54 closes. `v0.2.0-beta.1` is not retroactively tagged.

## Alternatives considered

- **Automatic startup/background GC or retention configuration.** Rejected: deletion is irreversible for unapplied work and evidence; an explicit, lock-held, dry-run-first command keeps retention operator-controlled and avoids new policy keys in the release.
- **Delete all unrecorded orphan directories.** Rejected: without session records terminality cannot be proved, and symlinked or user-created paths risk data loss; report-only fails closed.
- **Purge preserved worktrees by default.** Rejected: preserved worktrees are the primary evidence and may hold unapplied or conflicted changes; removing them requires explicit opt-in.
- **Rely on git objects still present after ref deletion for rollback.** Rejected: behavior would be nondeterministic until git gc; a private-ref check makes purge fail closed immediately.
- **Production fault-injection switches or crash scenarios in offline eval.** Rejected: they widen the runtime attack surface and break deterministic, credential-free eval budgets.
- **New OS sandbox or shell confinement in Stage 7.** Rejected: worktree isolation is a working-tree and evidence boundary; scope stays on validation, lock, evidence, and deletion safety.
- **Publish to npm or retroactively tag beta.** Rejected: the project distributes a GitHub Release tarball, and the final release supersedes the untagged beta.

## Consequences

- Session records remain authoritative after purge; `graph show` still reconstructs recorded statuses, while artifact/worktree pointers may be missing and `graph rollback` refuses purged plans with a stable reason.
- Disk usage is operator-managed through dry-run/apply, with preserved worktrees retained unless explicitly discarded and unrecorded orphans left for manual inspection.
- Crash-restart evidence depends on the built CLI through a separate test script; default unit tests stay build-independent.
- The `0.2.0` release requires a real manual provider run for live-graph evidence; a missing credential is a documented skip and a failed run is recorded as failed.
- No new configuration keys or registry publication are introduced; `recordVersion` remains `1` and existing sessions load unchanged.

## Implementation evidence

- [delegation-stage-7.md](../design/delegation-stage-7.md) records the Stage 7 seams, GC safety rules, test placement, live eval design, and ticket map.
- [delegation-evaluation.md](../design/delegation-evaluation.md) records GC-01..08, F-01..F-18 gap coverage, PERF-01..03, cross-platform, and live-graph evidence; [delegation-threat-model.md](../design/delegation-threat-model.md) records T1–T16 security and GC review evidence.
- [delegation-design-review.md](../design/delegation-design-review.md) records the Stage 7 design/outcome; `docs/releases/0.2.0.md` records migration, limitations, verification, and the manual live-graph result.
