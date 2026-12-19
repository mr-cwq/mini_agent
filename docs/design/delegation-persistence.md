# Delegation persistence and resume semantics

- Status: Stage 0 design for the #58 design gate. Owner: #58. Parent spec: #54.
- Module RFC: `docs/design/delegation-engine.md`. Companions: #56 protocol, #57 state machines, #59 isolation/apply, #60 threat model. Threat model: `docs/design/delegation-threat-model.md`. Date: 2026-12-16.

## 1. Scope

Defines append-only Delegation records, schema versioning, reconstruction, interrupted
derivation, and resume policy. Statuses/events are owned by `delegation-state-machine.md`,
plan identity and Graph result by `delegation-protocol.md`, and baseline/worktree/apply/
checkpoint/conflict by `delegation-isolation-apply.md`; none are redefined here. No product
code. Vocabulary: Delegation plan, Delegation node, Delegation graph, Graph result, Worktree
baseline, Apply conflict, Blocked node, Run, Agent state, Run lock.

## 2. Record model

Records are additive JSONL records in the parent session, written by one recorder. Each line
is one self-contained JSON object. Records are never rewritten, reordered, or deleted, and
compaction does not rewrite them.

### 2.1 Envelope

| Field           | Type    | Rule                                                                                                                                   |
| --------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `type`          | string  | One of the fixed names in section 3.                                                                                                   |
| `recordVersion` | integer | `1`. Independent of `protocolVersion`; bounds the record schema only.                                                                  |
| `planId`        | string  | #56 plan id. Absent only for a pre-admission control rejection, which produces no delegation record.                                   |
| `graphAttempt`  | integer | `1` for the original graph run, `+1` per `graph_resumed`. Required on every record of an accepted graph.                               |
| `graphSeq`      | integer | Assigned at append; starts at `1` per `planId`, increases by exactly `1`, never resets across graph attempts. Key `(planId,graphSeq)`. |
| `at`            | string  | ISO-8601 UTC commit time. Ordering MUST use `graphSeq`, never `at`.                                                                    |

### 2.2 Identity and numbering

| Id              | Rule                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------- |
| `planId`        | #56 format `plan_` + ULID. Immutable for the plan, every attempt, record, and resume.       |
| `nodeId`        | #56 kebab-case id, unique within the plan. The same id in a later plan is a different node. |
| `attempt`       | Per node, starts at `1`, `+1` per resume attempt. Identity is `(planId,nodeId,attempt)`.    |
| `applyAttempt`  | Per node attempt, starts at `1`, `+1` only when an interrupted apply is retried.            |
| `applyId`       | Engine-generated opaque id for one apply attempt.                                           |
| `applySequence` | Monotonic per plan in landing order; the baseline-chain and rollback order key.             |

### 2.3 Ordering

- `plan_started` is first for its `planId`; `plan_rejected` stands alone.
- `node_started` precedes that attempt's `node_finished`; a finish without a start is allowed
  only for `blocked`, `cancelled`, `failed` from execution-root provisioning, or graph
  `budget_exceeded`.
- `node_finished(completed)` precedes any apply record. Pre-start terminal `apply_finished`
  (`empty_patch`, `approval_denied`, validation/drift/checkpoint/I/O) has no `apply_started`
  or `apply_prepared`; when present, `apply_started` precedes `apply_prepared`, which precedes
  `apply_finished` and any parent workspace write. A terminal `apply_recovered` satisfies the
  apply terminal fact; a `pending` recovery starts a retry `applyAttempt`.
- `graph_finished` is last for its `graphAttempt` except post-terminal audit-only
  `apply_rollback_finished` records, which may follow it with contiguous `graphSeq` and the
  same `graphAttempt` without changing graph/apply state. `cancel_requested` precedes terminal
  records caused by it. A state change is durable before its event is published (#57 O11):
  committed records project one public lifecycle event each with the same
  `planId`/`graphAttempt`/`graphSeq`/`at` (Stage 6); `graph_result` is a non-persisted payload
  event after `graph_finished`. `node_ready` is additive; older readers ignore it and keep
  `graphSeq` continuity.

## 3. Record types

| Type                      | Written when                                                                | Required fields (beyond the envelope)                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plan_started`            | The plan is accepted after validation and preflight.                        | `protocolVersion`, `nodes` (`id`,`type`,`dependsOn`,`prompt`), `budgets`, `permissionMode`, `isolationMode` (`none`,`worktree`,`serial-unisolated`), optional `isolationSource`, optional `warnings`, optional `applyMode` (`pending` for Stage 5 worktree implementer plans), optional `taskCallId`, `baseline` (`tree`,`fingerprint`) required for accepted worktree plans (optional otherwise).                                         |
| `plan_rejected`           | Validation or preflight rejects a plan that already has a plan id.          | `stage`, `errors[]` with #56 stable codes. No node or graph record follows.                                                                                                                                                                                                                                                                                                                                                                |
| `node_ready`              | A node's dependencies are satisfied and it becomes ready.                   | `nodeId`, `attempt`, `dependencyIds[]` (additive; older readers ignore it while preserving `graphSeq` continuity).                                                                                                                                                                                                                                                                                                                         |
| `node_started`            | Attempt admission succeeds and its execution root is ready.                 | `nodeId`, `attempt`, `subagentType`, `kind`, `resumed`, `startedAt`, optional `transcriptPath`, `worktree` (`path`,`nodeBaselineTree`,`baselineFingerprint`) required for implementer starts in worktree mode (`path` workspace-relative POSIX), `budget`.                                                                                                                                                                                 |
| `node_finished`           | An attempt reaches a live terminal status.                                  | `nodeId`, `attempt`, `status`, `usage`, `finishedAt`, `durationMs`, optional `reason`, `startedAt`, `transcriptPath` (canonical archive), bounded `envelope`, `error`, `applyStatus`, `budget` (`kind`,`limit`,`observed` for budget exhaustion), `worktreePreserved` (required for implementer finishes with a recorded worktree start), optional `liveTranscriptPath` when preserved.                                                    |
| `apply_started`           | Every pending gate passed; the apply enters `running`.                      | `nodeId`, `attempt`, `applyAttempt`, `applyId`, `applySequence`, `patchRef`, `preFingerprint`, `approval`, optional `safetyCheckpointId`; precedes `apply_prepared` and any parent write.                                                                                                                                                                                                                                                  |
| `apply_prepared`          | The cached merge succeeded and evidence is durable, before materialisation. | `nodeId`, `attempt`, `applyAttempt`, `applyId`, `applySequence`, `preTree`, `preFingerprint`, `mergedTree`, `postFingerprint`, `patchHash`, `filesChanged`.                                                                                                                                                                                                                                                                                |
| `apply_finished`          | An apply attempt reaches a terminal status.                                 | `nodeId`, `attempt`, `applyAttempt`, `applyId`, `status` (`applied`,`conflict`,`failed`,`skipped`), optional `applySequence`/trees/fingerprints/`filesChanged`/`patchRef` (when materialization prepared), `startedAt`/`finishedAt`/`durationMs` when started, optional `reason`, bounded `error`, `conflictRef`, `approval`, `checkpointId`, `worktreePreserved`, `warnings`. Pre-start terminal outcomes carry no `applySequence`/trees. |
| `graph_finished`          | Live finalization commits a terminal graph status.                          | `status` (`completed`,`partial`,`failed`,`cancelled`), `counts`, `usage`, `startedAt`, `finishedAt`, `durationMs`, bounded `summary`.                                                                                                                                                                                                                                                                                                      |
| `graph_resumed`           | Recovery opens a new graph attempt for an interrupted plan.                 | `priorGraphAttempt`, `resumeAction` (`continue`,`cancel`), optional `warnings`, additive prompt-free `nodes` metadata (`id`,`type`,`dependsOn`) for event projection. First record of the new attempt.                                                                                                                                                                                                                                     |
| `cancel_requested`        | Cancellation takes effect, before its sweep.                                | `source` (`user`,`parent_run`), optional `reason`. Durable intent, not a terminal outcome.                                                                                                                                                                                                                                                                                                                                                 |
| `apply_recovered`         | Recovery resolves an in-flight or ambiguous apply.                          | `nodeId`, `attempt`, `applyAttempt`, `applyId`, `status` (`applied`,`conflict`,`failed`,`pending`), `reason`, evidence trees/fingerprints, optional `error`/`conflictRef`. Terminal status satisfies the apply terminal fact; `pending` starts a retry `applyAttempt`.                                                                                                                                                                     |
| `apply_rollback_finished` | A terminal-graph rollback audit action settles a step.                      | `nodeId`, `applyId`, `rollbackId`, `status` (`rolled_back`,`conflict`), `applySequenceRange`, `startedAt`, `finishedAt`, `reason`, optional `conflictRef`/evidence trees/fingerprints. Append-only post-terminal audit; apply status remains `applied`.                                                                                                                                                                                    |
| `graph_interrupted`       | Recovery observes that finalization never completed.                        | `reason` (`process_exit`,`host_termination`,`run_lock_lost`), `detectedAt`, `counts`, `resumable`, `resumeAction`. Optional; never authoritative.                                                                                                                                                                                                                                                                                          |

`node_finished.status` MUST be `completed`, `failed`, `blocked`, `cancelled`, or
`budget_exceeded`; it MUST NOT be `interrupted`, which is derived so that no record can
fabricate it. `plan_rejected` after a plan id exists is terminal for that plan.

## 4. Writer semantics

- One recorder serializes records and assigns `graphSeq` inside the append queue.
- Each record is one append call with the complete object and trailing newline; records MUST
  NOT share a line. Append order is commit order.
- A failed append marks the session non-durable: stop new node and apply starts, surface the
  session error, and do not append `graph_finished`.
- `graph_finished` follows every durable node/apply terminal record. The writer MUST NOT
  rewrite, truncate, repair, or reorder the file.
- A half-written final line is a torn write: the reader skips it with a warning, never repairs
  it, and never treats it as a terminal fact. A lost suffix truncates state but cannot reorder
  it, so a missing record fails closed to `interrupted`.

## 5. Reader reconstruction

1. Load with the existing tolerant JSONL reader; malformed lines become warnings and unknown types are ignored; neither fails the load.
2. Keep known delegation types with `recordVersion: 1`; group by `planId`; sort by `graphSeq`; ignore unknown fields. Equal duplicate `(planId,graphSeq)` is ignored; a conflicting duplicate invalidates the plan as interrupted.
3. `plan_rejected` yields a rejected plan with no graph and stops that plan.
4. `plan_started` supplies the immutable plan, node order, dependency ids, budgets, permission mode, isolation mode, and baseline. A worktree-mode plan without valid `baseline` is corrupt. The latest `graph_resumed` selects the current `graphAttempt`; earlier attempts stay in audit.
5. Rebuild node attempts from `node_started`/`node_finished`. The effective attempt is the highest attempt with a terminal finish, else the highest attempt, so a completed node from an earlier attempt stays effective. In worktree mode, implementer starts require valid `worktree` facts and their finishes require `worktreePreserved`; missing or malformed facts fail closed as corrupt. Interrupted implementers keep the recorded worktree as preserved; reconstruction never checks worktree files or transcripts.
6. Rebuild apply attempts per effective implementer attempt from apply records. Read-only and unisolated implementers are `not_applicable`; legacy plans without `applyMode` (Stage 4 and earlier) reconstruct implementers as `not_applicable`. Stage 5 worktree plans with `applyMode: "pending"` require one terminal apply outcome per completed implementer attempt (`apply_finished` or terminal `apply_recovered`); `apply_started`/`apply_prepared` without a terminal outcome on an interrupted graph project as `pending` with retained recovery evidence (attempt, ids, trees, fingerprints, artifacts, worktree) without reading the workspace or git. A completed implementer with no apply record is `pending`. Validate apply shape, identity, sequence, and counts.
7. Accept `graph_finished` only if it is last for its `graphAttempt`, has a live terminal status, and agrees with the facts recomputed in section 6.
8. Derive readiness and blocked edges only from dependency ids and terminal facts. `pending`, `ready`, and `running` are live-only and MUST NOT be reconstructed.
9. NEVER read prompt text, transcript bodies, tool arguments, or tool-result text for state. Recorded envelopes are optional evidence, not a status source.

## 6. Terminal classification and interrupted derivation

| Observation                                                      | Result                                            |
| ---------------------------------------------------------------- | ------------------------------------------------- |
| Valid, last, consistent `graph_finished`                         | Its recorded terminal status.                     |
| `graph_finished` not last, unknown status, or inconsistent facts | `interrupted`; warning; trust no terminal claim.  |
| `plan_started` and no valid `graph_finished`                     | `interrupted`, even if every node completed.      |
| `plan_rejected`                                                  | Rejected plan; not a graph; not resumable.        |
| No delegation records                                            | No graph state; session is readable as before.    |
| `recordVersion` above `1` on a plan's records                    | Not reconstructed; `unsupported`; resume refused. |

- Recompute with #57 section 3.3: cancellation effective; no completed node -> `failed`;
  all completed with successful applies -> `completed`; else `partial`. Recorded status and
  counts MUST match.
- Node: `node_finished` status; started without finish -> `interrupted`; never-started
  without finish -> `interrupted` (`started: false`), or cancelled by the resumed sweep when
  `cancel_requested` exists.
- Apply: terminal `apply_finished`/terminal `apply_recovered` status; `apply_started` or
  `apply_prepared` without a terminal outcome on an interrupted graph projects as `pending`
  in the offline result while retained evidence is resolved by section 7; `pending`
  `apply_recovered` starts a retry attempt.
- `interrupted` is derived, never recorded live; reason is `process_exit`,
  `host_termination`, or `run_lock_lost`. A torn or contradictory final record MUST NOT
  produce `completed`.

## 7. Resume policy

Preconditions: `graph resume <planId>` is explicit; loading a session never resumes. Resume
acquires the Run lock, starts a new `graphAttempt`, and is refused for any status other than
`interrupted` or for unsupported record versions.

| Condition                                                   | Resume action                                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`, `partial`, `failed`, `cancelled`               | Refuse; terminal. Submit a new plan for more work.                                                                                                                                                                                                   |
| `plan_rejected`                                             | Refuse; no graph exists. Resubmit a new plan.                                                                                                                                                                                                        |
| `interrupted`, `resumeAction: cancel`                       | Append `graph_resumed` with `cancel`; start no nodes; finalize `cancelled`; started attempts stay interrupted.                                                                                                                                       |
| `interrupted`, `resumeAction: continue`                     | Append `graph_resumed`; create new attempts only for non-terminal attempts.                                                                                                                                                                          |
| Completed node                                              | Preserve attempt, result, usage, transcript, and apply status; never rerun.                                                                                                                                                                          |
| `failed`, `blocked`, `cancelled`, `budget_exceeded` node    | Terminal for the plan; never retried (RFC I12); dependents stay blocked.                                                                                                                                                                             |
| Never-started / pending attempt                             | New attempt at `pending`; normal readiness and admission.                                                                                                                                                                                            |
| Interrupted read-only node (started)                        | New attempt from scratch; old partial result and transcript are audit only.                                                                                                                                                                          |
| Interrupted implementer (started)                           | Leave old worktree untouched in place at `attempt-<n>` and mark preserved/interrupted; new attempt from a fresh node baseline in a new `attempt-<n+1>` worktree; never reuse or apply old changes; missing old worktree is a warning, not a blocker. |
| Completed implementer, apply pending                        | Run the apply after a fresh drift check; `ask` re-prompts; `auto` reuses a complete safety checkpoint or creates a new one before applying.                                                                                                          |
| Apply running, fingerprint equals `preFingerprint`          | Append `apply_recovered` `pending`; validate stored patch/manifest, then retry as `applyAttempt + 1` with new `applyId` (and new `applySequence` when entering `running`).                                                                           |
| Apply running, fingerprint equals `postFingerprint`         | Append `apply_recovered` `applied`; never reapply.                                                                                                                                                                                                   |
| Apply running, ambiguous, complete checkpoint and journal   | Owner-aware restore of the recorded complete safety checkpoint; replay `applied` patches in `applySequence` order verifying each post-fingerprint; retry the interrupted apply. Any missing or failed step is a conflict.                            |
| Apply running, ambiguous, no safe recovery                  | Append `apply_recovered` `conflict` (`apply_interrupted`); preserve evidence; block dependents.                                                                                                                                                      |
| Apply terminal (`applied`, `conflict`, `failed`, `skipped`) | `applied` is never reapplied; the others are terminal and not retried.                                                                                                                                                                               |
| Rollback audit                                              | Terminal graphs only; appends post-terminal `apply_rollback_finished` records after `graph_finished`; never changes graph or apply status. Unfinished rollback manifests are aligned by parent fingerprint before continuing.                        |

A resumed Graph result reports cumulative plan `usage` across every attempt, including
interrupted attempts, and `timings` for the current `graphAttempt`; each node uses the
timings of its effective attempt.

## 8. Interaction with existing mechanisms

- **Run lock.** ADR-0010 covers a mutating Run; the RFC graph lease covers one active graph.
  Inspection may reconstruct without the lock. Resume MUST acquire the Run lock and refuses
  on a live lock. Lock loss is `interrupted` (`run_lock_lost`); stale-lock handling is ADR-0010.
- **Checkpoints.** The parent safety checkpoint is the only restore point for apply recovery;
  its id is on apply records, one checkpoint per graph attempt is obtained before the first
  apply, `auto` requires it complete and `ask` treats it as best-effort (ADR-0006/ADR-0010).
  Node checkpoints are worktree-local, created lazily once per implementer attempt, never
  written as a graph record, and MUST NOT cross resume; the parent Run checkpoint stays
  untouched by isolated implementer nodes. Automatic restore occurs only in CR-03 ambiguous
  apply recovery through an owner-aware restore for the Run lock owner. A user restore appears
  as `baseline_drift`; resume never overwrites it silently.
- **Cancellation intent.** `cancel_requested` is intent, not a sweep. If the process dies
  after it, reconstruction yields `interrupted` with `resumeAction: cancel`; resume finalizes
  `cancelled` without restarting nodes.
- **Existing sessions.** Graph records are additive; sessions without them keep their
  messages, usage, compaction, and resume behavior.

## 9. Compatibility and unknown records

| Case                                                      | Rule                                                                                                                                                                                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Old session, no delegation records                        | Readable; no graph state; no new warnings.                                                                                                                                                                                        |
| Stage 4 session without `applyMode`                       | Reconstructs implementers as `not_applicable`; no apply records required; existing `graph_finished` counts stay valid.                                                                                                            |
| Old session without `node_ready` records                  | Reconstructs identically; `node_ready` is additive and older readers ignore it while preserving `graphSeq` continuity.                                                                                                            |
| Missing, stale, or unwritable Transcript index artifact   | Ignored for state; records derive the same Transcript index. A write failure is a bounded warning and never changes graph status; `transcriptIndexPath` is omitted when no artifact was written.                                  |
| Unknown record type or field                              | Ignored. A new v1 record type MUST NOT be required to derive terminal state.                                                                                                                                                      |
| `recordVersion` above `1`                                 | Graph is `unsupported`: not reconstructed, no completion claim; resume refuses `record_schema_unsupported`.                                                                                                                       |
| Torn or malformed line                                    | Skip with a warning; never repair. Terminal facts require complete records.                                                                                                                                                       |
| Duplicate `(planId,graphSeq)`                             | Equal payload: ignore the later copy. Different payload: fail closed `interrupted`, no resume.                                                                                                                                    |
| Missing transcript, worktree, patch, or conflict artifact | Keep the recorded status; resume refuses the affected apply (`worktree_missing`) or becomes `conflict`. A missing old worktree for an interrupted implementer never blocks its fresh attempt and is recorded as an audit warning. |
| `plan_rejected`                                           | Preserved in history; no graph, no resume.                                                                                                                                                                                        |

## 10. Stage 6 derived observability artifacts (non-authoritative)

- **Graph report:** a pure projection of live or reconstructed facts (usage, timings, budgets,
  counts, node reasons/errors/apply state). It is exposed by `graph_result` events and
  `graph show --output-format json`, never embedded in the Graph result, and never read back
  for state.
- **Transcript index:** derived from durable records (`buildTranscriptIndexFromReconstructed`);
  entries sort by plan order then attempt and carry pointers/sources/status/usage without
  transcript content or apply/conflict pointers. The convenience file
  `.mini-agent/delegation/<planId>/transcript-index.json` is written atomically as private
  `0600` state (`0700` directory; shared private writer on Windows) only after durable
  `graph_finished` in a durable session with a workspace. It is never read for reconstruction;
  a missing/stale file never affects status or completion. `GraphResult.transcriptIndexPath` is
  present only when the write succeeded.
- **Events:** public graph lifecycle events mirror committed records one-for-one after append;
  `graph_result` is a payload event without `graphSeq`. Events and reports never become a
  second state source; old sessions and old readers keep working additively.

## Appendix A: Session reconstruction spike

Environment: Windows 11, Node 26.15.0, Git Bash. Work was done outside the repository in
`C:\Users\Administrator\AppData\Local\Temp\mini-agent-spike-58-y3PrP3pR`; script and fixtures
were not committed. Command: `node reconstruct_spike.mjs`, which builds the JSONL fixtures
below and runs the reconstruction rules above over them.

| Case                  | Fixture                                                                 | Expected / observed                              |
| --------------------- | ----------------------------------------------------------------------- | ------------------------------------------------ |
| `completed`           | plan, node start/finish, consistent final                               | `completed` / `completed`                        |
| `interrupted_node`    | node started, no finish, no final                                       | `interrupted` + node interrupted / same          |
| `apply_pre`           | apply started and prepared, fingerprint = pre tree                      | apply pending retry / same                       |
| `apply_post`          | apply started and prepared, fingerprint = post tree                     | apply recovered applied / same                   |
| `apply_ambiguous`     | apply started and prepared, fingerprint = neither tree                  | apply conflict / same                            |
| `torn`                | completed fixture with the final line truncated                         | `interrupted`, torn warning / same               |
| `old_session`         | session_start and message only                                          | no graph, readable / same                        |
| `contradictory_final` | all nodes completed but `graph_finished` says `failed`                  | `interrupted`, fail closed / same                |
| `resume_attempt`      | node A completed attempt 1, node B interrupted then attempt 2 completes | `completed`; A attempt 1, B attempt 2 / same     |
| `cancel_intent`       | node started, `cancel_requested`, no final                              | `interrupted` with `resumeAction: cancel` / same |

Result: `ALL PASS` (10/10). Findings folded into this document: (1) `graphSeq` must not reset
across `graphAttempt`; (2) `apply_prepared` is required before materialisation, and
`apply_started` alone is safe to retry because no parent write occurred; (3) `node_finished`
must not carry `interrupted`, and deriving it from absence keeps a torn final line harmless;
(4) a `graph_finished` inconsistent with recomputed facts must fail closed to `interrupted`;
never-started attempts are `interrupted`, and old sessions with no delegation records
reconstruct no graph and stay readable.

## Open questions

| Question                                                                                                          | Owner / resolution             |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Retention and GC for preserved worktrees, patches, conflict refs, transcripts, and the Transcript index artifact. | Resolved in Stage 7 (ADR-0022) |

Resolved in Stage 7 ([ADR-0022](../adr/0022-graph-retention-and-hardening-boundary.md),
[stage 7 seams](./delegation-stage-7.md)): `graph gc` is an explicit offline
dry-run-first operator command; `--apply` requires `--plan` or `--older-than`,
holds the Run lock, removes only terminal graphs' managed archives and
plan-scoped private refs, and removes preserved worktrees only with
`--include-worktrees`. Session records are never rewritten or deleted;
unrecorded orphans are warning-only; incomplete/ambiguous rollback manifests
block purge; `graph rollback` fails closed with `rollback_evidence_missing` or
`rollback_evidence_mismatch` when evidence is missing/altered. No automatic GC
or new configuration keys are added.

Resolved in Stage 6 ([ADR-0021](../adr/0021-graph-observability-boundary.md),
[stage 6 seams](./delegation-stage-6.md)): additive `node_ready` records preserve
`graphSeq` continuity; the Graph report and Transcript index are derived diagnostics
(records authoritative), the index artifact is private/atomic and optional in the
Graph result, and `graph_result` is a non-persisted payload event.

Resolved in Stage 5 ([ADR-0020](../adr/0020-apply-and-rollback-boundary.md),
[stage 5 seams](./delegation-stage-5.md)): distinct `apply_recovered`; pre-start
terminal apply records without `apply_started`; `applyMode` legacy marker;
post-terminal rollback audit exception; owner-aware checkpoint restore; apply
pre/post tree private refs retained until Stage 7.

Resolved in Stage 3 ([ADR-0018](../adr/0018-durable-graph-records-and-resume.md),
[stage 3 seams](./delegation-stage-3.md)): graph token budget accumulates across
attempts while the time window and node allowance reset per attempt; the CLI surface
is `graph list`, `graph show`, and `graph resume <planId> --session <ref> [--cancel]`
(TUI stays Stage 6); a live `task_plan` never returns `interrupted`; read-only
interrupted graphs are resumable under `plan` mode, and every resume acquires the Run
lock. Resolved earlier: rollback is an audit fact, not an apply status. Apply status
remains `applied`; `apply_rollback_finished` records the reversal. A live interrupted
result may report never-started nodes as `pending`; reconstruction reports them as
`interrupted` (`started: false`).

## References

- `docs/design/delegation-protocol.md`, `docs/design/delegation-state-machine.md`, `docs/design/delegation-isolation-apply.md`; ADR-0005, ADR-0006, ADR-0010, ADR-0012.
