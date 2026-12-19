# Delegation Engine design review

- Status: accepted. Stage 0 design gate (#62); Stage 1 outcome (#76), Stage 2 outcome (#88), Stage 3 outcome (#97), Stage 4 outcome (#107), Stage 5 outcome (#116), Stage 6 outcome (#127), and Stage 7 outcome (#144) recorded below.
- Date: 2026-12-16. Parent spec: #54.
- Scope: the v0.2.0 Delegation Engine design set.
- Decision: Stage 1 may start. No open finding blocks protocol/sequential
  implementation.

## Artifacts reviewed

| Artifact                                           | Purpose                                                |
| -------------------------------------------------- | ------------------------------------------------------ |
| [RFC](./delegation-engine.md)                      | Module boundary, invariants, stages                    |
| [Protocol v1](./delegation-protocol.md)            | Plan/result schema, limits, error codes                |
| [State machines](./delegation-state-machine.md)    | Statuses, transitions, failure matrix, events, budgets |
| [Persistence](./delegation-persistence.md)         | Records, reconstruction, resume                        |
| [Isolation/apply](./delegation-isolation-apply.md) | Baseline chain, worktrees, apply, conflict, rollback   |
| [Threat model](./delegation-threat-model.md)       | Trust boundaries, threats, residual risk               |
| [Evaluation](./delegation-evaluation.md)           | Conformance, fault injection, live graph               |
| [ADR-0015](../adr/0015-delegation-engine.md)       | Irreversible module decisions                          |

## Review checklist

| Area          | Question                                                                                                            | Outcome |
| ------------- | ------------------------------------------------------------------------------------------------------------------- | ------- |
| Boundary      | Is one active graph per Run, depth 1, and `task` compatibility explicit?                                            | Pass    |
| Protocol      | Are plan identity, limits, validation, result caps, and `isError` semantics unambiguous?                            | Pass    |
| States        | Are graph/node/apply statuses orthogonal, transitions closed, and terminal precedence deterministic?                | Pass    |
| Scheduling    | Are dependency gating, caps, fairness, cancellation, and budget reservation specified?                              | Pass    |
| Failure       | Does every failure map to a node/apply/graph outcome and a test?                                                    | Pass    |
| Persistence   | Can the reader reconstruct completed/interrupted/apply-running graphs without tool text?                            | Pass    |
| Resume        | Are terminal refusals, restart policies, and apply recovery deterministic?                                          | Pass    |
| Isolation     | Is the baseline verifiable, dirty-workspace safe, and non-git fail-closed?                                          | Pass    |
| Apply         | Is landing staged, drift-checked, approval-gated, conflict-preserving, and rollback-audited?                        | Pass    |
| Security      | Are trust boundaries, path/permission/resource threats, and residual risk recorded?                                 | Pass    |
| Evaluation    | Does every Stage 0 failure map to a test, with CI/live separation and property invariants?                          | Pass    |
| Observability | Are dependency digests bounded, graph events unified with records, summary deterministic, and report/index derived? | Pass    |

## Findings resolved during review

| Finding                                                                                  | Resolution                                                                                                           |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Parent spec said a conflicting node becomes `conflict`.                                  | Node stays `completed`; apply status is `conflict`; dependents blocked.                                              |
| Parent spec's "same baseline" conflicted with dependents seeing prior applies.           | Baseline chain: graph baseline plus prior applies at node start.                                                     |
| Rollback used a `rolled_back` apply status absent from #57.                              | Rollback is an audit fact (`apply_rollback_finished`, `rollback` on the apply record); apply status stays `applied`. |
| Live interrupted counts could retain `pending`, while reconstruction uses `interrupted`. | Live may report pending; reconstruction reports interrupted with no start record.                                    |
| Graph and `task` implementer exclusivity was unstated.                                   | They share the Run's delegation gate; no second scheduler.                                                           |
| `isError` for accepted failed/partial graphs was open.                                   | Accepted graphs use `isError: false`; only rejection is a tool error.                                                |
| Design docs exceeded context budgets.                                                    | Compressed to 1,206 lines total; all normative decisions retained.                                                   |

## Deferred, non-blocking

| Item                                          | Owner / resolution                                 |
| --------------------------------------------- | -------------------------------------------------- |
| Artifact/transcript retention and GC          | Resolved in Stage 7 (#134–#136, #141; ADR-0022)    |
| Rollback audit event naming                   | Resolved in Stage 5 (#115; ADR-0020)               |
| Approval preview representation for apply     | Resolved in Stage 5 (#113; ADR-0020)               |
| Native Linux apply CI verification            | Resolved in Stage 7 (#143; ubuntu-latest verify)   |
| Live graph determinism and provider variation | Resolved in Stage 7 (#142; manual result recorded) |

## Implementation sequence

| Stage                                  | Depends on    | Gate                                                |
| -------------------------------------- | ------------- | --------------------------------------------------- |
| 1 Protocol and sequential execution    | Stage 0       | Protocol/validation/order conformance green         |
| 2 Scheduler and failure semantics      | 1             | Property tests green; `0.2.0-alpha.1`               |
| 3 Durability and resume                | 2             | Crash/restart and old-session tests green           |
| 4 Worktree isolation                   | 2             | Windows/Linux isolation tests green                 |
| 5 Apply, conflict, rollback            | 4             | Apply/conflict/rollback tests green; `0.2.0-beta.1` |
| 6 Result composition and observability | 3, 5          | Event/summary/TUI tests green                       |
| 7 Hardening and release                | 2, 3, 4, 5, 6 | `0.2.0` module DoD                                  |

Stage 1–7 implementation tickets are created after this gate. This table is the
authoritative stage dependency graph until those tickets exist.

## Stage 1 decisions (confirmed 2026-12-16)

Implementation seams and the ticket map are in [delegation-stage-1.md](./delegation-stage-1.md).

- Git workspaces reject implementer graphs with `isolation_unavailable` until Stage 4; non-git workspaces may use the documented `serial-unisolated` opt-in, with apply `not_applicable`.
- Execution follows dependency order; a failed node blocks dependents while independent branches continue; parent abort cancels. Graph budgets and the full cancellation sweep are Stage 2.
- Graph-result caps and reduction land in Stage 1. Bounded handoff, graph events, stream-json, and the TUI are Stage 6.
- Stage 1 writes `plan_started`, `plan_rejected`, `node_started`, `node_finished`, and `graph_finished` best-effort; fail-closed durability is Stage 3. No new graph events in Stage 1.
- `planId` is generated in core from a 48-bit millisecond timestamp plus 80 random bits, Crockford base32 encoded; no new dependency.

## Stage 1 outcome (2026-12-16)

- Implemented #68–#75; #76 is this conformance gate. The slices cover runtime and execution facts, protocol/validation/plan ids, graph state, bounded result projection, the `task_plan` tool and sequential engine, failure/blocked/cancellation semantics, session records, and implementer gating.
- Conformance: validation codes and order, dependency execution, blocked propagation, cancellation, result caps, records, implementer policy, and `task` compatibility are covered by suites that run on ubuntu and windows; the offline `delegation-graph` eval (ubuntu) runs a multi-node graph end to end.
- Deferred with owners: graph budgets (Stage 2), resume and durability (Stage 3), worktree/apply (Stages 4–5), events/TUI/stream-json (Stage 6), live-graph evidence (Stage 7).
- Decision: Stage 1 accepted; Stage 2 may start. No other Stage 1 implementation issue remains open.

## Stage 2 outcome (2026-12-16)

- Implemented #84–#87; #88 is this conformance gate. The slices cover the lease-based
  shared delegation gate, graph token/time budgets, concurrent admission with fairness,
  and the cancellation drain.
- Conformance: S2/S3 capacity and exclusivity, S7/S8 fairness, BG-03/04/08 with
  F-10/F-11, CN-01..04 with F-12, and record batching/determinism are covered by unit
  and seeded property suites that run on ubuntu and windows. The offline
  `delegation-concurrency` eval (ubuntu) observes two overlapping read-only nodes, an
  exclusively running opted-in implementer, plan-order records, and a graph-budget
  refusal. The Stage 1 `delegation-graph` eval is unchanged.
- Version: the fixed packages move to `0.2.0-alpha.1` with release notes; nothing is
  published to a registry. The alpha tag is created after the gate merges.
- Deferred with owners: durability and resume (Stage 3), worktree isolation (Stage 4),
  apply/conflict/rollback (Stage 5), events/TUI/stream-json (Stage 6), live-graph
  evidence (Stage 7).
- Decision: Stage 2 accepted; Stage 3 may start. No other Stage 2 implementation issue
  remains open; parent #54 stays open for the v0.2.0 release.

## Stage 3 outcome (2026-12-16)

- Implemented #93–#96; #97 is this conformance gate. The slices cover durable
  fail-closed graph records, tolerant reconstruction and offline inspection, the
  seeded resume engine, and the CLI `graph resume` command with Run lock
  ownership verification and plan re-validation.
- Conformance: CR-01, CR-04, CR-05, CR-06, CR-07, F-17, and F-18 for the
  read-only Stage 3 scope, crash/half-write reconstruction, resume attempt and
  budget rules, cancel resumes, lock behavior, old-session compatibility, and
  CLI refusal/approval/checkpoint boundaries are covered by core and CLI suites
  that run on ubuntu and windows. The offline `delegation-resume` eval (ubuntu)
  resumes a committed interrupted session fixture through the core path without
  re-running its completed node, continuing node attempts and `graphSeq`.
- Boundary: `graph resume` holds the workspace Run lock for the whole attempt
  and verifies token ownership before the attempt, each admission, while
  children run, and finalization; lock loss cancels in-flight children, writes
  no `graph_finished`, and exits non-zero. Resume creates or restores no
  checkpoint: approvals and checkpoint creation follow the current runtime's
  permission mode (headless `ask` denies state changes; `auto` checkpoints a
  state-changing call), while the original Run's checkpoint stays untouched for
  Stage 5 apply recovery.
- Decision: Stage 3 accepted; later stages may start. Worktree preservation
  (CR-02) stays deferred to Stage 4 and apply recovery (CR-03) to Stage 5. No other Stage
  3 implementation issue remains open; parent #54 stays open for the v0.2.0
  release.

## Stage 4 design (confirmed 2026-12-17)

Implementation design and ticket map are in [delegation-stage-4.md](./delegation-stage-4.md);
irreversible boundary decisions are in [ADR-0019](../adr/0019-worktree-isolation-boundary.md).

- Git-top-level workspaces accept implementer plans after full baseline capture; each implementer attempt gets an engine-provisioned node worktree from a fresh node baseline, and its tools, repo map, shell cwd, prompt, transcript, and node checkpoint resolve there. `task` implementers and the non-git `serial-unisolated` opt-in remain unchanged.
- Worktree children do not inherit parent approval rules: `ask` requires explicit plan/node-attributed approval per state-changing call and never persists rules to the parent workspace; `auto` uses one worktree-local node checkpoint per attempt, never the parent Run checkpoint.
- Stage 4 has no apply: dirty completed, failed, cancelled, budget-exceeded, and interrupted worktrees are preserved with archived transcripts; only partial provisioning directories and completed unchanged worktrees with archived transcripts are removed. Stage 5 owns post-apply cleanup and conflict handling.
- Additive `isolationMode: "worktree"`, baseline/worktree/preserved/live transcript record fields, and bounded node worktree evidence in the Graph result stay within `recordVersion: 1`; old sessions reconstruct unchanged. `graph resume` re-validates isolation before starting pending implementers and provisions fresh attempt worktrees while leaving old ones untouched in place.
- Windows-safe node path segments, path-length/reserved-name/case checks, git-tree tracked-symlink rejection, and an ubuntu+windows offline eval matrix are part of Stage 4.

## Stage 4 outcome (2026-12-17)

- Implemented #103–#106; #107 is this conformance gate. The slices cover
  baseline capture/fingerprint/private refs and worktree lifecycle primitives,
  additive worktree records/result/reconstruction, engine-owned isolated
  implementer execution with confined tools/shell/transcript/node checkpoint
  and approval-rule cutoff, and resume re-validation with fresh-attempt
  worktrees.
- Conformance: IS-01..03 and CR-02 baseline/worktree/execution-root/preserve/
  clean/approval/transcript/records/resume cases are covered by real-git core,
  tools, and CLI suites that run on ubuntu and windows. Seeded properties cover
  baseline fingerprint stability and worktree preserve/clean rules. The offline
  `delegation-isolation` eval runs on ubuntu and windows in the CI matrix and
  verifies dirty/untracked baseline capture, worktree-confined implementer
  writes, unchanged parent state, preserved worktree and transcript evidence,
  and reconstructed records. See [delegation-evaluation.md](./delegation-evaluation.md).
- Boundary: worktree isolation is not an OS sandbox; `task` implementers and the
  non-git `serial-unisolated` opt-in keep parent-workspace behavior. Stage 4
  has no apply, conflict, drift, or rollback, and no graph events, stream-json,
  or TUI panel.
- Deferred with owners: apply/conflict/rollback and patch file-type checks
  (Stage 5), events/stream-json/TUI (Stage 6), orphan retention/GC, live-graph
  evidence, performance, and the full security review (Stage 7).
- Decision: Stage 4 accepted; later stages may start. No other Stage 4
  implementation issue remains open; parent #54 stays open for the v0.2.0
  release.

## Stage 5 design (confirmed 2026-12-17)

Implementation design and ticket map are in [delegation-stage-5.md](./delegation-stage-5.md);
the apply/rollback boundary decisions are in [ADR-0020](../adr/0020-apply-and-rollback-boundary.md).

- The engine owns ordered apply through an injected `ApplyService`; patch generation/validation, stage-then-land, immutable apply evidence, conflict artifacts, and private pre/post tree refs live in core. Worktree cleanup moves from Stage 4 finalize to apply settlement: completed worktrees are preserved until durable `applied` or `skipped(empty_patch)`, and conflicts/failures keep evidence.
- Patch, validation, drift, empty-patch, approval, and safety-checkpoint work happens while an apply is `pending`; only after gates pass does `apply_started` enter `running` before the staged merge and materialization. Apply approval uses a dedicated parent-approver preview/attribution and never consults approval rules; `auto` requires a complete parent safety checkpoint, `ask` treats it as advisory.
- Apply records stay additive under `recordVersion: 1`: `applyMode` marks Stage 5 worktree plans while legacy sessions reconstruct `not_applicable`; pre-start terminal records omit `apply_started`; `apply_recovered` stays distinct; offline reconstruction projects unresolved applies as `pending`; CR-03 resume resolves by fingerprint, with owner-aware checkpoint restore and ordered patch replay only when evidence is complete.
- Rollback is a terminal-graph audit action: `graph rollback <planId> --session <ref> [--from <nodeId>]` does reverse suffix stage-then-land, forward restoration on reverse conflict, durable rollback manifests, and post-terminal `apply_rollback_finished` records that never change graph/apply status.
- Decisions confirmed in grilling rounds 1–3: full Stage 5 scope including CR-03, rollback, offline eval, and `0.2.0-beta.1`; no Stage 6/7 work in this stage.

## Stage 5 outcome (2026-12-18)

- Implemented #112–#115; #116 is this conformance gate. The slices cover
  patch primitives/validation/caps, apply evidence artifacts and private tree
  refs, engine-owned ordered apply with approval/safety-checkpoint gates and
  dependent gating, additive apply records and offline reconstruction with CR-03
  recovery, and terminal-graph suffix rollback with forward restoration,
  durable manifests, and post-terminal audit records.
- Conformance: AP-01..07, F-13..16, and CR-03 are covered by real-git core,
  tools, and CLI suites that run on ubuntu and windows: `patch.test.ts`,
  `apply.test.ts`, `apply-service.test.ts`, `graph-engine.apply.test.ts`,
  `reconstruct.apply.test.ts`, `resume-apply.test.ts`, `rollback.test.ts`,
  `task-plan-isolation.test.ts`, and `apps/cli/src/graph-rollback.test.ts`.
  Seeded properties cover apply reconstruction (`apply-reconstruction.property.test.ts`),
  rollback audit/target selection (`rollback.property.test.ts`), and a real-git
  rollback suffix/drift property in `rollback.test.ts`. The offline
  `delegation-apply` eval runs on ubuntu and windows in the CI matrix and
  verifies an approval-gated clean apply, dependent observation of landed
  state, archived apply evidence, and reconstructed apply records. See
  [delegation-evaluation.md](./delegation-evaluation.md) and
  [delegation-threat-model.md](./delegation-threat-model.md).
- Version: the fixed packages move from `0.2.0-alpha.1` to `0.2.0-beta.1` with
  release notes, absorbing the Stage 3, Stage 4, and Stage 5 changesets; nothing
  is published to a registry.
- Boundary: rollback is an explicit terminal-graph audit action, never automatic
  conflict resolution; apply/rollback evidence, private tree refs, and preserved
  worktrees accumulate until Stage 7 retention/GC. No graph events,
  stream-json, or TUI panel yet; live-graph evidence, performance limits, and
  the full security review remain Stage 7.
- Decision: Stage 5 accepted; Stage 6 may start. No other Stage 5
  implementation issue remains open; parent #54 stays open for the v0.2.0
  release.

## Stage 6 design (confirmed 2026-12-18)

Implementation design and ticket map are in [delegation-stage-6.md](./delegation-stage-6.md)
(tickets #122–#127); the observability boundary decisions are in
[ADR-0021](../adr/0021-graph-observability-boundary.md).

- Dependency digest: direct dependencies only in plan order; bounded `summary`,
  `findings`, `files_touched` plus status/apply facts; fixed limits and
  deterministic reduction; untrusted-data fence appended to the child prompt;
  no `next_steps`, errors, transcript pointers, or transcript content; the
  immutable plan prompt and `plan_started` stay unchanged.
- Graph report is a separate diagnostic view (usage, timings, budgets, apply
  facts, reasons) generated from live or reconstructed facts; the model-facing
  `GraphResult.summary` keeps its deterministic contract. Parent synthesis
  remains the bounded Graph result plus an evidence index, with no second
  unbounded payload or automatic synthesis call.
- Transcript index is derived from durable records and written atomically as
  `0600` per-plan JSON only after `graph_finished`; records remain authoritative,
  write failures warn only, and the Graph result gains optional
  `transcriptIndexPath`.
- Unified commit sequence: every lifecycle fact gets one `graphSeq`; with a
  sink one durable record and one event are emitted from the same fact after
  the append commits; `GraphRecorder` sequences in memory without a sink.
  Additive `node_ready` record and `apply_prepared`/`apply_recovered`/
  `graph_resumed` events keep sequences aligned; `apply_rollback_finished`
  stays offline audit and `graph_interrupted` stays recovery-derived.
- `graph_result` is an agent-level payload event (no `graphSeq`) emitted after
  `graph_finished` and before the `task_plan` tool result, carrying the protocol
  Graph result and Graph report. Stream-json emits graph events unchanged and
  keeps the outer Run `result` unchanged; `graph resume` supports stream-json;
  CLI text stderr gains compact lifecycle lines and the report summary.
- TUI adds a read-only event-driven graph panel that freezes on `graph_result`,
  an interrupted banner, `Ctrl+G` toggle, and `/graph list|show|resume [--cancel]`
  for the current session, reusing the resume lock, approval, and cancellation
  semantics. No transcript viewer or TUI rollback.
- Decisions confirmed in grilling rounds 1–3: 5 implementation tickets + 1 gate;
  no version bump (changeset kept for Stage 7 `0.2.0`); new offline
  `delegation-observability` eval; fixed Stage 6 constants with no new config.

## Stage 6 outcome (2026-12-18)

- Implemented #122–#126; #127 is this conformance gate. The slices cover the
  bounded Dependency digest, structured Graph report, derived Transcript index
  with optional `GraphResult.transcriptIndexPath`, unified graph lifecycle
  events and `graph_result` payload, stream-json/text CLI observability, TUI
  graph panel with interrupted banners and `/graph` commands, and the offline
  `delegation-observability` eval.
- Conformance: DG-01..03, EV-01..08, GR-01..02, TI-01..02, and PS-01 are covered
  by core, tools, CLI, TUI, and seeded property suites plus the offline
  `delegation-observability` eval on `delegation-project`; CI runs unit suites
  and offline eval on ubuntu and windows, with POSIX-only mode/symlink checks
  explicit and Windows atomic replacement covered. See
  [delegation-evaluation.md](./delegation-evaluation.md) and
  [delegation-threat-model.md](./delegation-threat-model.md).
- Version: no package version bump and no release notes for a beta.2; the
  fixed-group Stage 6 changeset stays in `.changeset/` for Stage 7's `0.2.0`
  release. No package is published.
- Boundary: records remain authoritative; the report, transcript index artifact,
  and TUI panel are diagnostic projections; the digest is untrusted data, not a
  security boundary; no configuration keys, transcript viewer, TUI rollback, or
  automatic synthesis call were added. Orphan retention/GC, live-graph evidence,
  performance limits, the full security review, and the `0.2.0` release remain
  Stage 7.
- Decision: Stage 6 accepted; Stage 7 may start. No other Stage 6
  implementation issue remains open; parent #54 stays open for the `0.2.0`
  release.

## Stage 7 design (confirmed 2026-12-18)

Implementation design and ticket map are in [delegation-stage-7.md](./delegation-stage-7.md);
retention/GC, hardening, security, and release boundaries are in
[ADR-0022](../adr/0022-graph-retention-and-hardening-boundary.md).

- **Graph GC is explicit and operator-controlled.** `mini-agent graph gc` is
  dry-run by default; `--apply` requires `--plan` or `--older-than`, holds the
  Run lock, removes selected terminal plans' managed archives and plan-scoped
  private refs, and deletes preserved worktrees only with explicit
  `--include-worktrees`. Session records are never rewritten; unrecorded
  orphans are warning-only; incomplete rollback manifests block purge;
  `graph rollback` fails closed with `rollback_evidence_missing`/`mismatch`
  after purge. No automatic/background GC, new config keys, or TUI GC.
- **Hardening evidence is deterministic and cross-platform.** Test-only
  failure injection closes the remaining F-01..F-18 gaps; a real built-CLI
  crash/restart suite runs through `pnpm test:crash` after Build in CI and
  release verification; `PERF-01..03` checks wall-clock, memory, and result
  bounds; `graph-security.*` suites cover existing T1–T15 surfaces and the GC
  deletion surface (T16); Windows/Linux gap tests and explicit POSIX-only skip
  boundaries are recorded.
- **Live graph eval and release.** The live-only `live-graph` EVAL-02 scenario
  uses a fixed four-node plan, a scripted parent `task_plan` call, and a real
  provider for child runs and synthesis; its manual result is recorded in
  `docs/releases/0.2.0.md`. The fixed package group moves from `0.2.0-beta.1`
  to `0.2.0` through changesets; no registry publish and no retroactive beta
  tag. Decisions confirmed in grilling rounds 1–3: 10 implementation/verification
  tickets plus one gate; no automatic GC; no new configuration keys.
- **Security boundary unchanged.** No OS sandbox, shell confinement,
  prompt-injection detection, or multi-tenant isolation was added; residual
  risks remain documented in the threat model.

## Stage 7 outcome (2026-12-19)

- Implemented #134–#143; #144 is this conformance/release gate. The slices
  cover read-only and lock-held Graph GC with preserved-worktree purge,
  test-only failure injection and real CLI crash/restart tests, PERF-01..03
  performance/memory checks, `graph-security.*` suites and hardening fixes,
  cross-platform worktree/apply/rollback verification, and the live `live-graph`
  scenario.
- Conformance: GC-01..08, F-01..F-18 gap coverage, PERF-01..03, T1–T16 security
  evidence, and EVAL-02 live evidence are recorded in
  [delegation-evaluation.md](./delegation-evaluation.md) and
  [delegation-threat-model.md](./delegation-threat-model.md). CI passed lint,
  typecheck, tests, build, crash/restart tests, offline eval, and packed smoke
  on ubuntu and windows; local `lint`, `typecheck`, `test` (1037 passed, 23
  skipped), `build`, `test:crash` (2/2), `eval` (19/19), `pack:check`, and
  `smoke:packed` passed.
- Version: the fixed package group moves from `0.2.0-beta.1` to `0.2.0` via
  changesets, consuming Stage 6 and Stage 7 changesets; `docs/releases/0.2.0.md`
  records highlights, compatibility/migration, known limitations, verification
  (including the manual live-graph result), and install. No package is published
  to a registry.
- Boundary: Graph GC is explicit dry-run/apply with no automatic deletion or
  unrecorded-orphan removal; preserved worktrees stay unless opted in; the
  worktree/jail model remains a path and evidence boundary, not an OS sandbox;
  no new configuration keys; no retroactive beta tag.
- Decision: Stage 7 accepted; all v0.2.0 implementation issues are closed, and
  parent #54 closes after the `v0.2.0` release workflow and GitHub Release are
  verified.

## Gate decision

Stage 0 is accepted. Stage 1 implemented the `task_plan` protocol, all-at-once
validation, sequential execution, the graph result, and first session records.
Stage 2 added the shared gate lease, graph budgets, concurrent fair admission,
and the cancellation drain, and is accepted under the Stage 2 outcome above.
Stage 3 added durable records, reconstruction, explicit resume, and verified Run
locks, and is accepted under the Stage 3 outcome above. Stage 4 added worktree
baseline capture, engine-owned isolated execution, additive worktree evidence,
resume attempt worktrees, and cross-platform conformance, and is accepted under
the Stage 4 outcome above. Stage 5 added ordered apply, conflict/drift evidence,
CR-03 apply recovery, terminal-graph rollback, and post-terminal audit records,
and is accepted under the Stage 5 outcome above. Stage 6 added dependency
digests, Graph reports, Transcript indexes, unified graph events and
`graph_result` payloads, stream-json/text observability, the TUI panel, and
`/graph` commands with cross-platform conformance, and is accepted under the
Stage 6 outcome above. Stage 7 added Graph GC and retention, failure injection
and crash/restart tests, performance/memory evidence, security suites and fixes,
cross-platform verification, the live graph scenario, and the `0.2.0` release,
and is accepted under the Stage 7 outcome above. The deferred items above are
resolved or stage-specific and do not change the Stage 1–7 contracts. Parent #54
closes after the `v0.2.0` release is verified.
