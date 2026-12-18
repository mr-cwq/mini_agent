# Delegation evaluation: conformance, failure injection, and live graph

- Status: Stage 0 design for #61. Parent spec: #54.
- Companions: [protocol](./delegation-protocol.md), [state machines](./delegation-state-machine.md), [persistence](./delegation-persistence.md), [isolation/apply](./delegation-isolation-apply.md), [threat model](./delegation-threat-model.md).
- Read when: implementing or reviewing Delegation Engine tests, CI gates, or the live graph scenario.

## Rules and seams

- Test external behavior only: tool input/output, statuses, envelopes, events, session records, workspace/worktree state, and apply facts. Never assert private scheduler state or call counts except where a retry budget is the behavior.
- Offline tests use scripted providers and fixture workspaces, make no model request, are deterministic, and never retry. A flake is a bug.
- Live tests are manual, credential-gated, and never run in CI.
- Every failure in the state-machine failure matrix (`F-01`–`F-18`) maps to at least one test below.
- Preferred seams, highest first: `runAgent` + `task_plan`; CLI Run interface; session reader/resume; graph event/stream-json; workspace/worktree outcome; TUI component; eval harness.

## CI topology

| Job          | Scope                                                                             | Platform         |
| ------------ | --------------------------------------------------------------------------------- | ---------------- |
| verify       | existing unit/integration suites, including new scheduler and protocol unit seams | ubuntu + windows |
| offline eval | conformance scenarios in `pnpm eval`, `EVAL-01`                                   | ubuntu + windows |
| packed smoke | installed artifact, tool-call round trip                                          | ubuntu + windows |
| live eval    | `EVAL-02`, manual only                                                            | local            |

The offline suite must stay under 2 minutes; the live graph under 15 minutes.

## Conformance matrix

| Ids                            | Seam                        | Scenario                                                              | Expected observable                                                                                                                          | CI  |
| ------------------------------ | --------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| VC-01..07, F-01                | `task_plan`                 | duplicate/unknown/self/cycle/type/empty/cap violations                | one rejection, every error, no child, no record beyond rejection, workspace untouched                                                        | yes |
| VC-08, VC-09                   | `task_plan`                 | mixed invalid plan                                                    | all errors in stable order; no side effects                                                                                                  | yes |
| VC-10, F-02                    | `task_plan`                 | implementer node in plan mode                                         | whole graph rejected before any node/worktree                                                                                                | yes |
| VC-11, F-02                    | `task_plan`                 | non-git default and opt-in                                            | reject by default; opt-in runs serialised with warning and no apply journal                                                                  | yes |
| VC-12, F-02                    | `task_plan`                 | second concurrent call                                                | `graph_already_active`; active plan id reported; no queue                                                                                    | yes |
| TR-01                          | `task`                      | existing task schema/result/prompts                                   | unchanged behavior and result shape                                                                                                          | yes |
| TR-02, PROTO-01                | Graph result                | 8-node max envelopes and deterministic reduction                      | valid JSON, caps respected, omissions recorded, identity/status/transcripts preserved                                                        | yes |
| SP-01, SP-02                   | property                    | random DAGs, read-only mixes                                          | dependencies start first; ≤3 read-only running                                                                                               | yes |
| SP-03, SP-04                   | property                    | implementer + read-only + applies                                     | no implementer overlap; exclusivity includes apply; FIFO/no starvation                                                                       | yes |
| SP-05, SP-06, SP-07, SP-08     | property                    | cancel, stall, classification, reservations                           | no starts after cancel; no stall; deterministic graph status; reservations never oversubscribe                                               | yes |
| FL-01..08, F-04..07            | `runAgent`                  | provider, tool, invalid result, step limit, worktree failure          | node status/reason; dependents blocked; independent branches continue; graph partial/failed split                                            | yes |
| BG-01..08, F-08..11            | `runAgent`                  | node/graph token and time exhaustion, race                            | admitted nodes finish; unstarted budget_exceeded; no blocked cascade for graph budget; owed applies settle                                   | yes |
| CN-01..06, F-12                | `runAgent`                  | cancel while pending/running/applying                                 | pending/ready cancelled, running aborted, completed preserved, running apply settles, no same-tick start                                     | yes |
| IS-01, F-03                    | `task_plan`                 | baseline incomplete                                                   | graph rejected fail-closed; no worktree/node                                                                                                 | yes |
| IS-02, IS-03                   | workspace                   | worktree create/materialize/cleanup/preserve, confinement, non-git    | no debris; paths confined; non-git fails closed without opt-in                                                                               | yes |
| EVAL-01 isolation              | `task_plan` + git           | offline `delegation-isolation`                                        | dirty/untracked baseline; isolated change; parent unchanged; preserved worktree and archived transcript; reconstructs                        | yes |
| EVAL-01 apply                  | `task_plan` + git           | offline `delegation-apply`                                            | approval-gated clean apply; dependent observes landed file; archived apply evidence; reconstructed apply records                             | yes |
| EVAL-01 observability          | `task_plan` + observability | offline `delegation-observability`                                    | two roots + dependent reviewer; plan-order digest in model request; events match records; graph_result, report, stored index, reconstruction | yes |
| AP-01..07, F-13..16            | workspace                   | clean apply, conflict, drift, I/O failure, approval, rollback audit   | correct apply status/facts; worktree preserved on conflict; dependents gated; apply status stays `applied` on rollback                       | yes |
| CR-01..07, F-17..18            | session reader              | crash, interrupted, half-written, resume                              | completed/applied preserved; interrupted deterministically restarted; conflicting final fails closed to interrupted                          | yes |
| EV-01..08                      | event stream / TUI          | lifecycle events, ordering, stream-json, TUI panel                    | one final event; graphSeq total order; per-node order; records reconstruct; TUI matches snapshot                                             | yes |
| COMPAT-01                      | session reader              | old session without delegation records                                | loads unchanged; no new warnings; no fabricated graph                                                                                        | yes |
| PERF-01..03                    | eval harness                | 8 nodes, max prompts, 10 MB/5,000-file patch, transcript volume       | offline graph <5s; CI eval <2 min; bounded memory; no timeout cascade                                                                        | yes |
| S2/S3/S8, BG-03, F-10, records | `runAgent`                  | offline `delegation-concurrency`: overlap, ready implementer, refusal | overlap peak 2; ready implementer runs alone after reads; start order and graphSeq; `graph_budget_exceeded`                                  | yes |
| EVAL-02                        | live model                  | graph: two parallel explores, dependent implementer, reviewer         | completed; expected statuses; apply applied; transcripts; recorded evidence                                                                  | no  |

## Stage 1 conformance evidence (2026-12-16)

| Area                                                | Evidence                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| VC-01..12, F-01/F-02                                | `validate.test.ts`, `rejection.test.ts`, `preflight.test.ts`, `task-plan.test.ts`     |
| Dependency order, blocked propagation, finalization | `graph-engine.test.ts`, `graph-engine.property.test.ts`                               |
| CN-01..04, F-12 cancellation (no apply in Stage 1)  | `graph-engine.test.ts` cancellation cases                                             |
| TR-02, PROTO-01 caps and reduction                  | `graph-result.test.ts`                                                                |
| Records and old-session tolerance                   | `session.test.ts`, `apps/cli/src/runtime.test.ts`, `task-plan.test.ts`                |
| VC-10/11 implementer policy (git, non-git, opt-in)  | `preflight.test.ts`, `preflight-probe.test.ts`, `config.test.ts`, `task-plan.test.ts` |
| TR-01 `task` compatibility                          | `packages/tools/src/task.test.ts`, unchanged                                          |
| End-to-end graph                                    | offline eval `delegation-graph`: order, statuses, summary, transcripts, records       |

The verify jobs run the unit suites on ubuntu and windows; from Stage 4 the
offline eval runs on both as well. Stage 1 and Stage 2 rows (VC, SP, BG, CN,
TR, PROTO, records) and Stage 3's read-only CR/F-17/F-18/COMPAT subset are
delivered; Stage 4 delivers IS-01..03, CR-02, and the isolation eval row;
Stage 5 delivers AP-01..07, F-13..16, CR-03, and the apply eval row.
Stage 6 delivers EV-01..08, the observability eval row, and DG/GR/TI/PS;
performance (PERF) remains Stage 7.

## Stage 2 conformance evidence (2026-12-16)

| Area                                 | Evidence                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S2/S3 capacity and exclusivity       | `delegation-scheduler.test.ts`, `graph-engine.test.ts` concurrency cases, `graph-engine.property.test.ts`, `task-plan.test.ts` overlap                 |
| S7/S8 fairness and anti-starvation   | `scheduler.test.ts` (no overtaking, head implementer), `graph-engine.test.ts` (in-flight reads drain first), property tests                            |
| BG-03/04/08, F-10/F-11 graph budgets | `budget.test.ts`, `graph-engine.test.ts` graph-budget cases, `task-plan.test.ts` configured limits, `delegation-concurrency` refusal                   |
| CN-01..04, F-12 cancellation         | `graph-engine.test.ts` cancellation cases, `graph-engine.cancellation.property.test.ts`                                                                |
| Records, batching, determinism       | `graph-engine.test.ts` record lifecycle, `task-plan.test.ts`, `apps/cli/src/runtime.test.ts`, both property suites                                     |
| End-to-end concurrency               | offline eval `delegation-concurrency`: overlap peak 2, ready implementer waits for both reads and runs alone, start order and graphSeq, budget refusal |
| Cross-platform                       | `verify (ubuntu-latest)` and `verify (windows-latest)` run the suites; the offline eval ran on ubuntu at this gate                                     |

Stage 2 limits under test are `delegation.graphMaxTokens` (default 500,000) and
`delegation.graphTimeoutMs` (default 1,800,000), overridden by
`MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS` and
`MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS`. Admission needs
`available >= subagents.maxTokens` and `now + subagents.timeoutMs <= deadline`;
a refused unstarted node reports `budget_exceeded` with
`graph_budget_exceeded` and `details.dimension` (`tokens` | `time`). Up to three
read-only nodes run at once, an implementer runs alone, and plan order never
overtakes. Cancellation and same-turn record ordering are covered by the
dedicated unit and property suites; the offline scenario checks start order and
`graphSeq`.

Stage 2 unit and property suites run in both verify jobs; the offline scenario
ran in the ubuntu job at the Stage 2 gate (both OSes from Stage 4). Both passed
on the Stage 2 gate run.

## Stage 3 conformance evidence (2026-12-16)

| Area                                           | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Durable records and fail-closed append (#93)   | `recorder.test.ts`; `graph-engine.test.ts` non-durable append cases (abort children, release leases, no `graph_finished`); `task-plan.test.ts` `session_not_durable`; `apps/cli/src/runtime.test.ts` session-backed sink                                                                                                                                                                                                          |
| Crash/half-write reconstruction and precedence | `reconstruct.test.ts`: torn tail and torn `graph_finished` never complete, malformed warning skip, gaps, conflicting duplicates, contradictory finals, unsupported precedence, illegal ordering, blocked derivation, attempts, old sessions (`none`, no warnings); `session.test.ts` old sessions and known delegation record types load without warnings or reconstruction                                                       |
| Resume attempt rules and preservation (#95)    | `resume.test.ts` (terminal nodes keep envelope/usage/transcript/timings and never re-run; next node attempt and `resumed` flag; cumulative usage and token budget; reset deadline/allowance; all-terminal finalization; explicit/durable cancel; second interruption); `graph-engine.test.ts` resume header/budget/non-durable cases; `apps/cli/src/graph-resume.test.ts` end-to-end CLI                                          |
| Lock behavior (#96, CR-05, F-17)               | `run-lock.test.ts` ownership token verify and safe release; `resume.test.ts` lock checks before opening, admissions, while waiting (cancels in-flight children), and finalization; `apps/cli/src/graph-command.test.ts` offline live-lock hint without modification; `apps/cli/src/graph-resume.test.ts` live lock refusal and lock disappearance (`run_lock_lost`, no `graph_finished`)                                          |
| CLI inspection and re-validation (#94, #96)    | `apps/cli/src/graph-command.test.ts` (`graph list`/`show` offline, text/json, session refs, rejected/unsupported/none, torn tail, live hint); `apps/cli/src/graph-resume.test.ts` (terminal/rejected/corrupt/unsupported/missing refusals, cancel without starts, isolation re-validation, recorded/current plan permission, headless `ask` denial, current-runtime `auto` checkpoint, mismatch/`--force`, `session_not_durable`) |
| Property seam                                  | `resume.property.test.ts` seeded random record sets and interruption points: reconstruction is deterministic and terminal nodes never execute again; terminal evidence and cumulative usage are preserved                                                                                                                                                                                                                         |
| Old-session compatibility (COMPAT-01)          | `session.test.ts` "loads an old session without delegation records and without warnings" and "ignores every known delegation record type without warnings or reconstruction"; `reconstruct.test.ts` "returns no known records for an old session"; `apps/cli/src/graph-command.test.ts` `graph show` `none` envelope                                                                                                              |
| CR-02/CR-03 worktree and apply recovery        | Deferred to Stages 4–5 by the Stage 3 non-goals; Stage 3 records contain no worktree or apply state, and read-only/unisolated implementers follow the same attempt-preservation rules above                                                                                                                                                                                                                                       |
| End-to-end resume (EVAL-01)                    | offline eval `delegation-resume`: committed `evals/fixtures/delegation-resume/interrupted-session.jsonl` resumes a completed `scan` + never-started `report` through reconstruction and the seeded engine; `scan` never reaches the provider, `report` starts as node attempt 1 in graph attempt 2, `graphSeq` continues 4..7, and the reconstructed final is `completed`                                                         |
| Cross-platform                                 | `verify (ubuntu-latest)` and `verify (windows-latest)` run the core and CLI suites; the offline eval ran on ubuntu at the Stage 3 gate (both OSes from Stage 4); the resume eval is deterministic with no retries                                                                                                                                                                                                                 |

Stage 3's read-only scope covers CR-01, CR-04, CR-05, CR-06, CR-07, F-17, and
F-18. Worktree preservation (CR-02) is delivered in Stage 4; apply recovery
(CR-03) remains Stage 5. The Stage 3 unit and property suites run
in both verify jobs; the offline `delegation-resume` scenario runs on both OSes
from the Stage 4 matrix change.

Lock and checkpoint boundary: `graph show`/`list` take no Run lock and need no
provider or credentials, reporting a live lock only as a hint. `graph resume`
acquires the workspace Run lock before reading the session, verifies ownership
before opening the attempt, before every node admission, while children run,
and before finalization, releases only its own token, and on loss cancels
in-flight children without writing `graph_finished` (`run_lock_lost`). Resume
creates and restores no checkpoint: resumed implementers follow the current
runtime's permission mode and approval handling, so headless `ask` denies
state-changing calls before any checkpoint and `auto` creates the runtime
checkpoint on a state-changing tool call; the original Run's checkpoint stays
untouched for Stage 5 apply recovery. Isolated implementer nodes use a
worktree-local node checkpoint and never inherit parent approval rules.

## Stage 4 conformance evidence (2026-12-17)

| Area                                      | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IS-01, F-03 baseline rejection            | `baseline.test.ts`: dirty tracked/deletion/allowed untracked, fixed excludes (case-insensitive on Windows), untracked symlink excluded, oversized/caps, tracked excluded change, unborn, subdirectory, gitlink/submodule, case collision, escaping/absolute tracked symlink from tree metadata; `isolation.test.ts` `prepareGraphBaseline` (manifest/ref, path budget, no artifacts after rejection); `task-plan-isolation.test.ts` whole-plan `isolation_unavailable` before any node/worktree                                                                                                                       |
| IS-02, FL-04 worktree lifecycle           | `worktree.test.ts`: create/materialize dirty baseline without touching parent index/status, spaces in workspace paths, result-tree comparison, preserve/force-remove/prune, forged/unknown paths untouched, partial cleanup, path budget; `isolation.test.ts`: provisioning failure before start (`worktree_creation_failed`/`execution_root_failed`), clean unchanged removal with archive, dirty/failed/cancelled/budget/interrupted preserve, archive/cleanup/result-capture failure warnings, no unknown-dir deletion; `graph-engine.test.ts` hook ordering/discard/finalize                                      |
| IS-03, F-04 confinement                   | `task-plan-isolation.test.ts`: file tools, repo map, prompt, shell cwd confined to worktree; parent workspace unchanged; path traversal rejected; unisolated `task` in a git repo stays parent-scoped; non-git `serial-unisolated` opt-in writes in place with no worktree state (`task-plan.test.ts`)                                                                                                                                                                                                                                                                                                                |
| Approval, checkpoint, transcript boundary | `task-plan-isolation.test.ts`: worktree child has no inherited approval rules, `ask` explicit plan/node-attributed approval, session/workspace scopes downgrade to once, parent rules file untouched, one worktree-local node checkpoint per attempt across reminder Runs, parent checkpoint untouched; `isolation.test.ts`: transcript archive path and live fallback warning; `subagent-transcript.test.ts` safe segments/atomic archive                                                                                                                                                                            |
| Records/result/reconstruction             | `worktree-records.test.ts`: additive `"worktree"` mode/baseline/worktree/worktreePreserved/liveTranscriptPath and result `worktree` evidence, interrupted implementer derives preserved with null transcript, corrupt/missing facts fail closed, no-start `worktree_creation_failed`/`execution_root_failed` records expose no worktree facts, old sessions without delegation records reconstruct `none`, non-worktree sessions unchanged; `reconstruct.test.ts` old-session/no-record `none`; `graph-result.test.ts` bounded evidence; `isolation.property.test.ts`: fingerprint stability and preserve/clean rules |
| CR-02 resume worktrees                    | `apps/cli/src/graph-resume.test.ts`: re-validation refusal before `graph_resumed`/starts (repo, full baseline, metadata compatibility), old worktree untouched at `attempt-<n>`, fresh node baseline/worktree at `attempt-<n+1>`, never reused changes, missing-old warning persisted in `graph_resumed.warnings` and reconstructed, cancel/read-only-only skip; `resume-isolation.test.ts`; `resume.property.test.ts`                                                                                                                                                                                                |
| Windows/Linux coverage                    | `verify (ubuntu-latest)` and `verify (windows-latest)` run core/tools/CLI suites; `worktree.test.ts` spaces-in-path; `baseline.test.ts` Windows reserved/trailing/case-collision/case-insensitive excludes and tracked-symlink rejection from git tree mode `120000`; `worktree.test.ts`/`isolation.test.ts` cleanup retry bounds and unknown-directory safety; POSIX-only executable mode and relative tracked symlink checkout tests run on ubuntu-latest and are explicitly skipped on Windows; offline eval runs on ubuntu + windows                                                                              |
| EVAL-01 isolation scenario                | offline `delegation-isolation` (fixture `delegation-isolation`): initializes a real git workspace, captures a dirty tracked + untracked graph baseline excluding `.env`/ignored files, runs one isolated implementer writing `src/greeting.ts` in the worktree, proves parent workspace unchanged, preserved dirty worktree evidence in record/result, archived and live transcripts, and reconstructed completed graph evidence on ubuntu + windows                                                                                                                                                                  |

Stage 4 boundaries: no apply, conflict, drift, or rollback (Stage 5); no graph
events, stream-json, or TUI panel (Stage 6); no automatic orphan GC/retention,
worktree isolation for the `task` tool, OS sandboxing, or parallel implementers.
`task` implementers and the non-git `serial-unisolated` opt-in stay on the
parent workspace with no worktree facts. Preserved worktree and archive
retention/cleanup remains Stage 5/7; the Stage 7 security review covers
cross-platform apply behaviour and live-graph evidence.

## Stage 5 conformance evidence (2026-12-18)

| Area                                        | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AP-01, AP-02, AP-04, F-13/F-14 patch/apply  | `packages/core/src/delegation/patch.test.ts`: deterministic text/binary/rename, excluded/gitlink/case/unsafe-path rejection, Linux mode+symlink and Windows rejection, file/byte caps, worktree patch/no parent mutation; `apply.test.ts`: clean stage-then-land with immutable evidence/private refs/real-index invariance, merge conflict with untouched worktree and index, rejected patch, I/O failure distinct without conflict JSON, conflict artifact bundle; `apply-service.test.ts`: empty/ready/drift/unsupported/missing-worktree mapping; `graph-engine.apply.test.ts`: pre-start and running conflict/failure evidence with blocked dependents |
| AP-03, F-15 drift and race                  | `apply.test.ts`: drift before materialization preserves external change, materialization-failure pre-image restore, apply race preserves without auto-restore; `apply-service.test.ts` drift conflict; `graph-engine.apply.test.ts` drift/conflict boundaries; `rollback.test.ts` drift and post-check conflicts restore or preserve state and evidence                                                                                                                                                                                                                                                                                                     |
| AP-05, F-16 approval and safety checkpoint  | `packages/tools/src/task-plan-isolation.test.ts`: explicit per-node `ask` write and apply approval preview/attribution, no inherited approval rules, session/workspace downgrade to once, parent rules untouched, denial preserves worktree and blocks dependents, `auto` complete checkpoint required, incomplete conflict, `ask` advisory warning; `graph-engine.apply.test.ts`: apply lifecycle/checkpoint reuse/empty-patch skip/incomplete-or-missing checkpoint/denial/cancellation; `resume-apply.test.ts`: re-prompt and checkpoint reuse/create on resume                                                                                          |
| AP-06 ordering, exclusivity, and no reapply | `graph-engine.apply.test.ts`: monotonic apply sequences, dependent unblock after durable applied, one safety checkpoint across applies, applies drain before admissions with implementer exclusivity held across apply, pending skip/running settle cancellation; `task-plan-isolation.test.ts`: dependency-order landing observed by dependent; `graph-engine.test.ts`/`graph-engine.property.test.ts`: scheduling/exclusivity; `resume-apply.test.ts` post-fingerprint recovery never reapplies                                                                                                                                                           |
| AP-07 rollback audit and CLI                | `packages/core/src/delegation/rollback.test.ts`: full/suffix reverse order, lock loss, drift/reverse conflicts, forward restoration success/failure, post-check mismatch cleanup, `0600` artifacts, interrupted manifest completed/initial/ambiguous alignment, post-terminal audit reconstruction; `apps/cli/src/graph-rollback.test.ts`: text/JSON output, `--from`, lock hold/release, `rollback_conflict` and all refusal codes, completed manifest alignment, `graph show` facts; `reconstruct.apply.test.ts`: post-terminal rollback record validation and no state change                                                                            |
| CR-03, F-17/F-18 apply crash recovery       | `packages/core/src/delegation/reconstruct.apply.test.ts`: interrupted running/prepared pending projection and retained evidence, recovery validation, legacy Stage 4 compatibility; `apply-reconstruction.property.test.ts`: seeded deterministic terminal lifecycles and pending evidence; `resume-apply.test.ts`: post-fingerprint/pre-fingerprint/ambiguous branches, owner-aware checkpoint restore and ordered replay, missing evidence `apply_interrupted`, stored-patch retry, lock-loss/ownership refusal, re-approval, checkpoint reuse/create, isolation capability requirement                                                                   |
| Cross-platform and configuration            | `verify (ubuntu-latest)` and `verify (windows-latest)` run all suites; `patch.test.ts`/`apply.test.ts` exercise Linux mode/symlink on ubuntu and explicit Windows rejection; `config.test.ts` apply patch caps config/env positive-integer fail-closed; CI offline eval matrix runs `ubuntu-latest` + `windows-latest`                                                                                                                                                                                                                                                                                                                                      |
| EVAL-01 apply scenario                      | offline `delegation-apply` (fixture `delegation-apply`) on ubuntu + windows: real git repository, one implementer change and dependent reviewer, explicit `ask` write+apply approval gate with parent file absent before apply approval, complete safety checkpoint, ordered apply before dependent start, dependent reads landed file, archived patch/manifest/log/transcript/private refs, no conflict pointer, and reconstructed `applied` apply records with evidence                                                                                                                                                                                   |
| Property coverage                           | `packages/core/src/delegation/apply-reconstruction.property.test.ts` (32 seeded terminal lifecycles and interrupted starts), `rollback.property.test.ts` (32 seeded applied graphs with random post-terminal audits: deterministic reconstruction, audit never changes graph/apply state, ordered suffix/latest-audit selection and latest-conflict eligibility), `rollback.test.ts` seeded real-git suffix/drift property (reverse order, audit preservation, conflict state preserved), plus Stage 4 `isolation.property.test.ts` and `graph-engine.property.test.ts`                                                                                     |

Stage 5 boundaries: rollback is a terminal-graph audit action with no automatic
conflict resolution; apply/rollback evidence, private tree refs, and preserved
worktrees accumulate until Stage 7 retention/GC. Graph events, stream-json, and
the TUI panel were Stage 6; live-graph evidence, performance/CI thresholds, and
the full security review remain Stage 7. See
[delegation-stage-5.md](./delegation-stage-5.md) and
[ADR-0020](../adr/0020-apply-and-rollback-boundary.md).

## Stage 6 conformance evidence (2026-12-18)

| Area                               | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependency digest (DG-01..03)      | `packages/core/src/delegation/dependency-digest.test.ts`: direct dependencies in plan order, fixed field caps/normalization/reduction ladder, missing-envelope placeholder, live vs reconstructed resume parity; `delegation-graph`/`delegation-resume` evals assert effective child prompts and transcript evidence; `delegation-observability` asserts the exact plan-order digest in the dependent's actual model request with no `next_steps` or transcript content                                                                                                                                                                                                                                              |
| Graph report (GR-01..02)           | `packages/core/src/delegation/graph-report.test.ts`: pure builder, derived counts/apply facts/reasons/errors, live vs reconstructed parity, rejected/record-less undefined; `apps/cli/src/graph-report-text.test.ts`; `graph show` JSON/text and TUI report summary; `delegation-observability` asserts complete live report fields and reconstruction parity                                                                                                                                                                                                                                                                                                                                                        |
| Transcript index (TI-01..02)       | `packages/core/src/delegation/transcript-index.test.ts`: plan/attempt ordering, archive/live/none sources, historical attempts, old sessions; `transcript-index.artifact.test.ts`: atomic private write after durable `graph_finished`, POSIX `0700`/`0600`, cross-platform replacement, write failure warning only, resumed parity; `apps/cli/src/graph-command.test.ts`/`transcript-index-text.test.ts`; `delegation-observability` asserts stored index equals derived index and permissions                                                                                                                                                                                                                      |
| Events and payload (EV-01..08)     | `packages/core/src/delegation/graph-events.test.ts`: one event per committed record with matching stamp, rejection boundaries, apply/prepared/recovered events and budget facts, no-sink contiguous sequencing/bounds, resume continuation/no live `graph_interrupted`, append/lock-loss interruption boundaries, old vs `node_ready` sessions, seeded projection/engine event-record properties; `packages/tools/src/task-plan.test.ts`, `apps/cli/src/render.test.ts`, `apps/cli/src/graph-resume.test.ts`, `graph-event-text.test.ts`; EV-06 TUI in `graph-panel.test.tsx`/`tui-graph.test.tsx` and interactive `/graph` tests cover panel states, freeze, banner, toggle, approval, cancel, commands, and errors |
| Parent synthesis (PS-01)           | `packages/core/src/delegation/graph-result.test.ts`: 48 KiB bounding, envelopes/transcript pointers retained, no `report`, wall-clock-free deterministic summary; `packages/tools/src/task-plan.test.ts` asserts the bounded Graph result is the only model-facing synthesis input with no automatic synthesis call; `delegation-observability` asserts `graph_result.result` equals the `task_plan` tool result and parent call count                                                                                                                                                                                                                                                                               |
| End-to-end observability (EVAL-01) | offline `delegation-observability` on `delegation-project` (ubuntu and windows CI): two independent read-only roots plus a dependent reviewer; exact plan-order digest without `next_steps`/transcript content in the dependent's actual request; contiguous events matching session records; complete Graph report; stored Transcript index equals derived index with POSIX permissions and cross-platform replacement; reconstruction equals the final result without the optional index pointer                                                                                                                                                                                                                   |
| Compatibility and cross-platform   | EV-07 old-session reconstruction and `COMPAT-01` unchanged; old stream-json consumers ignore additive events and the outer Run `result` is unchanged; `graph_result` keeps no `graphSeq`; offline eval is credential-free and deterministic (well under the 2-minute budget, ~10s local) on ubuntu and windows; lock-loss CLI test asserts the stable record prefix across lock-poll timing; Windows replacement and POSIX-only mode/symlink boundaries are explicit                                                                                                                                                                                                                                                 |
| Property coverage                  | Seeded `graph-events.test.ts` projection and live engine properties (40 record seeds + 24 engine seeds) verify contiguous `graphSeq`, event/record parity, bounded prompt-free payloads, and no lifecycle events after `graph_finished`; `graph-report.test.ts` live/reconstructed parity and `transcript-index.artifact.test.ts` resumed parity complement the Stage 1–5 properties                                                                                                                                                                                                                                                                                                                                 |

Stage 6 boundaries: durable records remain the sole state source; the Graph
report, Transcript index artifact, and TUI panel are diagnostic projections;
`GraphResult.summary` stays deterministic and `GraphResult.report` does not
exist; the dependency digest is untrusted data, not a security boundary; no
configuration keys, transcript viewer, TUI rollback, or automatic synthesis
call were added. Stage 6 changes are staged in a changeset for Stage 7's
`0.2.0` release without a version bump. Remaining Stage 7 work: orphan
retention/GC, live-graph evidence, performance limits, the full security
review, and the `0.2.0` release. See
[delegation-stage-6.md](./delegation-stage-6.md) and
[ADR-0021](../adr/0021-graph-observability-boundary.md).

## Property-based tests

- Generator: 1–8 node DAGs with acyclic random edges, mixed types, random readiness order, random capacities/timeouts. Shrink failures; log seed.
- Invariants: no node starts before dependencies complete and upstream applies land; read-only running ≤3; no implementer overlaps a child Run or apply; no read-only overlaps an implementer/apply; no start/apply after cancellation; every attempt reaches a terminal status or quiescent interruption; graph terminal classification is deterministic; reserved ≤ graph allowance.
- Prior art: existing scheduler/delegation tests; Stage 3 adds `resume.property.test.ts` over random record sets and interruption points (deterministic reconstruction; terminal nodes never re-run); Stage 4 adds `isolation.property.test.ts` over random dirty/untracked baselines (fingerprint/tree stability and metadata sensitivity) and generated implementer outcomes (preserve unless completed unchanged and archived, then remove); Stage 5 adds `apply-reconstruction.property.test.ts` (seeded terminal apply lifecycles recovery evidence), `rollback.property.test.ts` (seeded post-terminal rollback audit reconstruction, suffix order, latest-audit conflict eligibility), and the seeded real-git suffix/drift property in `rollback.test.ts` (reverse execution order, audit records, conflict state preservation); Stage 6 adds seeded `graph-events.test.ts` projection/engine properties (contiguous event/record commit sequence, prompt-free bounded payloads, no lifecycle events after `graph_finished`).

## Failure injection map

| Failure                         | Injection                                      | Test         |
| ------------------------------- | ---------------------------------------------- | ------------ |
| F-01 static validation          | malformed plans                                | VC-01..09    |
| F-02 preflight                  | plan mode, non-git, active lease               | VC-10..12    |
| F-03 baseline incomplete        | unreadable/oversized/secret file, dirty race   | IS-01        |
| F-04 worktree/root failure      | unwritable path, forced `worktree add` failure | FL-04, IS-02 |
| F-05 provider terminal          | 429/5xx after retries, auth failure            | FL-01        |
| F-06 tool/engine error          | tool throws, child Run internal error          | FL-02        |
| F-07 invalid result/step limit  | missing/invalid `submit_result`, max steps     | FL-03        |
| F-08/F-09 node budget           | scripted usage, delayed provider               | BG-01/02     |
| F-10/F-11 graph budget          | capacity exhausted before admission            | BG-03/04     |
| F-12 cancellation               | abort during pending/running/apply             | CN-01..06    |
| F-13 apply conflict             | overlapping patch, rejected hunk               | AP-02        |
| F-14 apply I/O failure          | unwritable path, forced git error              | AP-04        |
| F-15 baseline drift             | external edit after approval                   | AP-03        |
| F-16 approval denied            | approver deny                                  | AP-05        |
| F-17 crash/lock loss            | kill after node/apply start, stale lock        | CR-01..05    |
| F-18 half-written/contradictory | torn line, bad final record                    | CR-04, CR-07 |

## Live graph scenario (`EVAL-02`)

- Fixture: small repo with two independent read areas and one editable file.
- Plan: `explore` A and B (parallel), `implementer` C depends on A, `reviewer` D depends on C.
- Expected: graph `completed`; A/B completed; C apply `applied`; D completed; graph result caps respected; transcripts exist; workspace contains C's change.
- Environment: `MINI_AGENT_BASE_URL`, `MINI_AGENT_MODEL`, `MINI_AGENT_API_KEY_ENV`; default model in release evidence is recorded, never the credential.
- Run: `pnpm eval:live --scenario live-graph`; manual only.
- Release notes record date, provider/model, pass/fail, tokens, and any limitation. A missing credential is a documented skip, not a pass.

## Performance and determinism budgets

- Offline 8-node scripted graph: under 5 s on CI-class hardware; full offline eval under 2 min.
- No unbounded retention in the graph path: envelopes bounded by protocol caps; transcripts and patches are pointers; memory grows with active nodes, not completed transcript bytes.
- Patch limit: 10 MB compressed or 5,000 files → `conflict(patch_too_large)` before apply.
- No offline retries. Live retries are not automatic; a failed live run is recorded as failed.

## Open

- Exact CI wall-clock thresholds and memory ceiling (#61/Stage 7).
- Fault-injection harness placement: unit seam vs eval fixture (#61).
- Live graph determinism and provider variation; record, do not score (#61).
- Transcript/artifact retention affects fixture cleanup assertions (#58/#59).
- Resolved in Stage 6: TUI graph-panel test depth (reducer, component, ink-testing-library, and interactive-session coverage).
