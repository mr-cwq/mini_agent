# Delegation graph, node, and apply state machines

- Draft for the Stage 0 design gate. Owner: #57. Parent spec: #54. Date: 2026-12-16.
- Companions: #56 protocol, #58 persistence/resume, #59 isolation/apply, #60 threat model, #61 evaluation, #62 ADR/glossary.

## Context

Read when implementing scheduling, statuses, budgets, cancellation, recovery, or graph events. The schemas are in [protocol](./delegation-protocol.md); durable records/resume in [persistence](./delegation-persistence.md); worktree/apply mechanics in [isolation/apply](./delegation-isolation-apply.md); threats in the [threat model](./delegation-threat-model.md). This document owns status names, transitions, gates, budgets, the failure matrix, and event ordering; #56/#58/#59 reuse this vocabulary.

## Core model

- **Graph status** describes one graph run; **node status** describes one node attempt; **apply status** describes whether an implementer's work landed. `completed` means the subagent finished, not that changes landed.
- Read-only nodes have no apply dimension (`not_applicable`). An implementer can be `completed` with apply `conflict`, `failed`, or `skipped`; apply failure never changes node status (I9). An implementer the graph budget never admitted also reports `not_applicable`: it never owed an apply.
- Statuses are scoped to a graph run and a node attempt. Explicit resume of an `interrupted` graph creates a new attempt for unfinished nodes; the historical attempt/apply stays audited. Completed nodes are never retried.
- An empty plan is outside these machines and rejected by #56 validation.

## Graph state machine

| Status        | Meaning                                                                                                 | Terminal |
| ------------- | ------------------------------------------------------------------------------------------------------- | -------- |
| `running`     | accepted; the scheduler may admit nodes.                                                                | no       |
| `completed`   | every node `completed`; every implementer apply `applied`, `not_applicable`, or `skipped(empty_patch)`. | yes      |
| `partial`     | at least one node `completed`, not `completed`, ended by normal finalization.                           | yes      |
| `failed`      | no node `completed`, ended by normal finalization.                                                      | yes      |
| `cancelled`   | cancellation took effect on a non-terminal node/apply, sweep finished, completed work preserved.        | yes      |
| `interrupted` | no valid finalization (process/host loss or run-lock loss); derived by #58.                             | yes      |

`completed`/`partial`/`failed`/`cancelled` are live finalizer outcomes; `interrupted` records that finalization never completed. It is terminal for the run, but `graph resume` may start a new attempt under the same plan id (#58).

A graph is **finalizable** only when every node attempt and every implementer apply is terminal (or `not_applicable`), no apply is `pending`/`running`, and the scheduler is quiescent (no `ready` node, no capacity/budget change can admit one).

| Order | Live finalization condition                                                                                   | Result      |
| ----- | ------------------------------------------------------------------------------------------------------------- | ----------- |
| 1     | Cancellation took effect while a node/apply was non-terminal, and the sweep finished.                         | `cancelled` |
| 2     | No node is `completed`.                                                                                       | `failed`    |
| 3     | Every node `completed` and every implementer apply is a success (`applied`, `not_applicable`, `empty_patch`). | `completed` |
| 4     | Otherwise, at least one node `completed` and not `cancelled`.                                                 | `partial`   |

Consequences: a completed implementer with apply `conflict` yields `partial`, not `failed`; one completed node plus any failure yields `partial`; all failed/blocked or never admitted for graph budget yields `failed` (not `partial`); cancellation after every node/apply is terminal is a no-op and cannot relabel a settled graph; cancellation before finalization wins over `partial`/`failed` but preserves completed nodes/applies; interruption never competes with these rows — with no valid finalization the status is `interrupted` regardless of completed nodes, and the engine never fabricates `completed`/`partial` from partial records.

**Reconstruction:** a valid complete `graph_finished` yields its recorded status after #58 checks. No valid final record yields `interrupted` — with `resumeAction: cancel` if a durable cancellation request exists, otherwise the #58 resume policy. A final record that contradicts terminal node/apply facts is `interrupted` (fail closed). A half-written final record is ignored and never reported `completed`. A durable cancellation request is not itself cancellation: if the process dies before the sweep, the graph is `interrupted` and resume completes cancellation without restarting nodes.

## Node state machine

| Status            | Meaning                                                                                            | Terminal | Implementer apply         |
| ----------------- | -------------------------------------------------------------------------------------------------- | -------- | ------------------------- |
| `pending`         | accepted; dependencies not all satisfied or readiness not observed.                                | no       | `pending`                 |
| `ready`           | dependencies satisfied; awaiting capacity, exclusivity, or a budget reservation.                   | no       | `pending`                 |
| `running`         | admitted, execution root prepared, child Run executing.                                            | no       | `pending`                 |
| `completed`       | child Run returned a valid result; changes may not have landed.                                    | yes      | apply proceeds            |
| `failed`          | provisioning, terminal provider/tool/engine error, invalid/missing result, or step limit.          | yes      | `skipped`                 |
| `blocked`         | never ran; a dependency failed, blocked, budget-exceeded, or completed with an unsuccessful apply. | yes      | `skipped`                 |
| `cancelled`       | graph cancellation aborted it or prevented its start.                                              | yes      | `skipped`                 |
| `budget_exceeded` | node token/time exhausted, or graph budget prevented start; started nodes keep partial results.    | yes      | `skipped`                 |
| `interrupted`     | execution stopped unclassified (process/host/run-lock); resumable by #58.                          | yes      | `skipped` on that attempt |

`failed`/`blocked`/`cancelled`/`budget_exceeded` are terminal for the graph run and never silently retried (I12). `interrupted` is terminal for the attempt; resume creates a new attempt at `pending`.

**Legal transitions** (each is a status change, not merely an event; a terminal status may be reported in one `node_finished`):

- `pending`→`ready` when all dependencies are satisfied. `pending`→`blocked` when a dependency is failed/blocked/budget-exceeded/completed with unsuccessful apply (records the blocker). `pending`→`cancelled` before readiness, `pending`→`budget_exceeded` on graph budget exhaustion (`graph_tokens`/`graph_time`), `pending`→`interrupted`; none of these emit `node_started`.
- `ready`→`running` on admission when capacity, exclusivity, reservation, and execution root are ready; never before every dependency's terminal success and implementer apply success. `ready`→`failed` only for worktree/execution-root creation failure before the child Run (`worktree_creation_failed`/`execution_root_failed`, no `node_started`). `ready`→`cancelled` before admission; `ready`→`budget_exceeded` on graph budget; `ready`→`interrupted`.
- `running`→`completed` on a valid child result (does not imply apply). `running`→`failed` on terminal provider/tool/engine error, invalid/missing result, or step limit; routine tool errors remain tool results. `running`→`budget_exceeded` on node token/time exhaustion, preserving partial result/usage/transcript. `running`→`cancelled` on abort, preserving partial data. `running`→`interrupted` on process death, host termination, or run-lock loss (reconstruction may emit it).
- `interrupted`→`pending` only when an explicit resume creates a new attempt; never without explicit resume and never for a `failed` node.

**Forbidden:** `pending`→`running`/`completed`/`failed`; `ready`→`pending`/`blocked`/`completed`, or `ready`→`failed` except execution-root provisioning; `running`→`pending`/`ready`/`blocked`; `completed`→any; `failed`/`blocked`/`cancelled`/`budget_exceeded`→any; `interrupted`→`running`/`completed`/`failed`/`blocked`/`cancelled` (must pass through `pending`); any→`interrupted` without process/host/run-lock loss; any stale transition after `graph_finished`; any status change without exactly one corresponding event/record.

**Readiness gating:** for every dependency `d`: `d.status === "completed"` AND if `d` is an implementer, `d.applyStatus` is `applied`, `not_applicable` under the #59 serialised unisolated opt-in (direct parent mutation), or `skipped(empty_patch)` (successful no-op). An implementer dependency still `pending`/`running` leaves the dependent `pending`; `conflict`, `failed`, or any other `skipped` blocks it. Gating follows explicit edges only; plan position is only a same-pass tie-break.

## Apply state machine

| Status           | Meaning                                                                                           | Terminal | Valid node statuses             |
| ---------------- | ------------------------------------------------------------------------------------------------- | -------- | ------------------------------- |
| `not_applicable` | no apply phase: read-only node or #59 unisolated implementer.                                     | yes      | any                             |
| `pending`        | apply owed but not started (node running/completed, predecessor unresolved, or approval pending). | no       | pending/ready/running/completed |
| `running`        | patch generation, drift check, three-way apply executing.                                         | no       | completed                       |
| `applied`        | patch landed cleanly.                                                                             | yes      | completed                       |
| `conflict`       | merge conflict, patch rejection, or baseline drift; worktree/patch/diff preserved.                | yes      | completed                       |
| `failed`         | apply I/O or engine failure, distinct from conflict.                                              | yes      | completed                       |
| `skipped`        | no apply: node did not complete, graph cancelled, approval denied, or diff empty.                 | yes      | any terminal                    |

An implementer starts `pending`; a read-only node starts `not_applicable`. A completed implementer stays `pending` until apply starts. Apply consumes no model tokens and never changes node status. `skipped` is normally non-success; only `empty_patch` is successful (dependents proceed, graph may be `completed`), all other skip reasons block dependents.

**Legal apply transitions:** `pending`→`running` when the node completes and the apply is runnable (implementer dependencies applied, workspace exclusivity held, approval granted if #59 requires it). `pending`→`skipped` on terminal non-completed node (`node_failed`/`node_blocked`/`node_cancelled`/`node_budget_exceeded`/`node_interrupted`), cancellation (`graph_cancelled`; node stays `completed`), approval denial, or empty diff. `running`→`applied` on success (record files changed, patch ref, audit identity); `running`→`conflict` on merge conflict/patch rejection/baseline drift (preserve all, never auto-resolve); `running`→`failed` on I/O/engine failure (no in-run retry); recovery-only by #58: `running`→`pending` when no safe partial-apply evidence (checkpoint restored), or `running`→`conflict` when a partial application cannot be completed safely.

**Forbidden apply transitions:** `not_applicable`→any; `pending`→`applied`/`conflict`/`failed`; `running`→`skipped`, or `running`→`pending` outside recovery; `applied`→any (including on resume; rollback is an audit action, #59); `conflict`→`applied` automatically; `failed`/`conflict`→`skipped` without a new attempt; two applies `running`; an apply event for a read-only node; `apply_started` before a `completed` `node_finished`; any apply transition after the graph is terminal.

## Dependency contribution

| Upstream node / apply                                                                              | Downstream effect                                                                                                                                   | Graph contribution                                     |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `completed` / `not_applicable` (read-only or unisolated #59), `applied`, or `skipped(empty_patch)` | ready when other deps satisfied.                                                                                                                    | success (unisolated records a warning).                |
| `completed` / `pending` or `running`                                                               | dependent stays `pending`.                                                                                                                          | cannot finalize until apply settles.                   |
| `completed` / `conflict`                                                                           | dependent `blocked` with `upstream_apply_conflict`.                                                                                                 | node counts completed; at best `partial`.              |
| `completed` / `failed`                                                                             | dependent `blocked` with `upstream_apply_failed`.                                                                                                   | at best `partial`.                                     |
| `completed` / `skipped` (other)                                                                    | dependent `blocked` with `upstream_apply_skipped`.                                                                                                  | at best `partial`; `cancelled` if cancellation caused. |
| `failed` / `skipped`                                                                               | dependent `blocked` with `upstream_failed`.                                                                                                         | `partial` or `failed`.                                 |
| `blocked` / `skipped`                                                                              | dependent `blocked` with `upstream_blocked`.                                                                                                        | propagates; at best `partial`.                         |
| `budget_exceeded` / `skipped`                                                                      | node budget: dependent `blocked` with `upstream_budget_exceeded`; graph budget: every unstarted node becomes `budget_exceeded`, no blocked cascade. | `partial`/`failed`.                                    |
| `cancelled` / `skipped`                                                                            | sweep cancels every non-terminal node; dependents `cancelled`, not blocked.                                                                         | `cancelled`.                                           |
| `interrupted` / `skipped` (old attempt)                                                            | sweep interrupts every non-terminal node; dependents `interrupted`, not blocked.                                                                    | `interrupted`; resume creates attempts.                |

A dependent of an implementer is never ready until apply succeeds, even though the node is `completed`. `blocked` comes only from a dependency outcome; cancellation and interruption do not fabricate blocked edges.

## Scheduler, budgets, cancellation

**Scheduler invariants:** S1 one graph per Run, a second call is rejected not queued; S2 at most three read-only nodes running; S3 at most one implementer running and no read-only node alongside it.
S4 implementer exclusivity spans child Run and apply from admission until apply is terminal/skipped; S5 a node starts only when every dependency completed and every implementer dependency applied successfully; S6 an implementer's dependent is ready only after `apply_finished` with `applied` or a successful skip.
S7 FIFO readiness with plan-order tie-break, no overtaking within a class; S8 an implementer at the head stops new read-only starts until it runs (writer anti-starvation); S9 a runnable apply is scheduled before new admissions and cannot be starved.
S10 after cancellation no `node_started`/`apply_started` is emitted; S11 exactly one terminal status per attempt and one terminal status per finalized graph; S12 no node starts against an unreserved allowance.

One ready queue and one apply queue: ready nodes enqueue deterministically in plan order when deps become satisfied; the scheduler scans from the head and never skips an earlier ready node to start a later one. A read-only head starts if a slot is free; at the cap, no read-only starts. An implementer head stops new read-only starts; active read-only nodes finish, then the implementer starts exclusively and keeps exclusivity through apply (apply mutates the parent; dependents need stable state). Applies enqueue when an implementer finishes and drain before new admissions; an apply awaiting approval is not runnable, but the implementer still holds exclusivity, so independent read-only branches wait. The queues are finite (≤8 nodes), so FIFO plus no overtaking makes starvation impossible; timing never breaks ties.

**Start gate order:** (1) graph not cancelling and no pending cancellation; (2) no declared budget exhaustion; (3) node `ready`; (4) type capacity/exclusivity allow; (5) graph budget can reserve the full token allowance and provide a full node timeout before the deadline; (6) implementer worktree/root prepared. Gate 6 failure is `ready`→`failed`, not `running`→`failed`. **Apply gate order:** (1) not cancelling unless this apply was already running; (2) node `completed`; (3) implementer dependencies applied/successfully skipped; (4) workspace exclusivity held; (5) approval granted in `ask` or safety checkpoint exists in `auto` (#59).

| Budget       | Default | Configurable | Counts                                                              | Owner                    |
| ------------ | ------- | ------------ | ------------------------------------------------------------------- | ------------------------ |
| Node tokens  | 100k    | yes          | provider usage for the child Run, checked after each step           | existing subagent budget |
| Node time    | 10 min  | yes          | monotonic from `node_started`; queue/worktree prep excluded         | existing subagent budget |
| Graph tokens | 500k    | yes          | sum of all node usage; apply uses no model tokens                   | engine                   |
| Graph time   | 30 min  | yes          | monotonic from acceptance; admission deadline and reported duration | engine                   |

The model cannot supply budgets; per-node allowances are not silently shrunk to fit the graph. Graph time is an **admission deadline**, not a hard kill of admitted nodes: admission requires a full node timeout before the deadline, so admitted timers expire at or before it. Finalization may exceed the deadline only by the bounded apply-settlement tail (#59); no new nodes/worktrees start during it.

Ledger: `consumed` = observed usage of terminal nodes; `reserved` = full allowances of admitted non-terminal nodes; `available = graphTokenLimit - consumed - reserved`. Running usage is covered by reservation, reported per node, and charged only when the node terminates (release unused reservation, charge observed usage). Admission requires `available >= nodeTokenAllowance` and `now + nodeTimeAllowance <= graphDeadline`; `node_started` reserves the full token allowance. Capacity shortage is waited out, not treated as exhaustion while admitted nodes may release. Token exhaustion is declared only when an otherwise admissible node cannot be funded and the shortage persists after admitted nodes terminate; time exhaustion is declared immediately when a full allowance no longer fits or the deadline passed. The read-only cap bounds outstanding reservations to three. There is no time reservation release; execution-root prep happens after token reservation and the deadline check is repeated immediately before start — if it no longer fits, the node becomes `budget_exceeded(graph_time)` and the token reservation is released. Prep time is not charged to the node budget.

| Exhaustion                     | Behavior and outcomes                                                                                                                                                                                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node tokens/time               | abort at the step boundary/timer; `budget_exceeded` (`node_tokens`/`node_time`) with partial result/usage/transcript; apply `skipped`; downstream `blocked`; graph `partial` or `failed`.                                                                                    |
| Graph tokens                   | no new starts once shortage is detected; admitted nodes finish under node budgets; every unstarted `pending`/`ready` becomes `budget_exceeded(graph_tokens)` with apply `not_applicable`; owed applies settle; no blocked cascade; `partial` if any completed else `failed`. |
| Graph time                     | no new starts; unstarted nodes `budget_exceeded(graph_time)` with apply `not_applicable`; admitted nodes finish; owed applies settle; `partial`/`failed`.                                                                                                                    |
| Graph budget while a node runs | running node is not killed by graph budget, only its own node budget; if it completes, its apply is admitted/settled; classification uses final facts.                                                                                                                       |
| Cancellation race              | sweep stops admissions/bookkeeping; cancellation applied first; non-terminal nodes `cancelled` (not `budget_exceeded`); pending applies skipped, running applies settle; `cancelled` if non-terminal work remained, else prior status.                                       |

An unstarted `budget_exceeded` from graph budget does not block downstream (the whole graph is out of budget and all remaining unstarted nodes get the same status); a node exhausting its own budget blocks downstream with `upstream_budget_exceeded`. The "partial structured result" from #54 is the result shape, not the graph status: zero completed is `failed`, ≥1 is `partial`, and both return every node entry/reason/usage/apply outcome instead of throwing. Provider usage arrives after a step, so one final response can overshoot; admission never uses observed overshoot, bounding overrun to one in-flight response per running node (≤3 read-only or 1 implementer). Time budgets have only scheduling/timer overhead.

Cancellation is graph-scoped; there is no per-node cancel. The request takes effect synchronously: graph enters cancelling; no `node_started`/`apply_started` after the request (including a same-tick readiness race); `pending`/`ready` nodes become `cancelled` without starting; `running` child Runs abort and become `cancelled` (an implementer child Run's apply is `skipped(node_not_completed)`); completed nodes keep status/results; a completed implementer with a `pending` apply gets `skipped(graph_cancelled)`; a `running` apply is never interrupted and settles `applied`/`conflict`/`failed`; the graph finalizes `cancelled` when all nodes/applies are terminal. A request before `graph_started` is tool-level cancellation/error; when everything is already terminal it is a no-op with the existing status.

Completed results, applied changes, transcripts, usage, and partial results are preserved; cancellation returns data, not an exception. `graph_finished` has `status: "cancelled"` and a reason and no later node event. The request is durable (#58): crash after request but before sweep → `interrupted` with `resumeAction: cancel`; resume completes cancellation without rerunning nodes.

## Failure matrix

| Id   | Failure (detection)                                                     | Node / apply outcome                                                                                                       | Downstream / graph                                                                   |
| ---- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| F-01 | Static validation (before admission).                                   | no nodes/records.                                                                                                          | no child; `graph_rejected` with all errors at once.                                  |
| F-02 | Preflight: plan-mode implementer, non-git without opt-in, active lease. | none.                                                                                                                      | no graph; `graph_rejected`.                                                          |
| F-03 | Baseline/worktree availability incomplete (#59 preflight).              | none; no worktree.                                                                                                         | no graph; `graph_rejected`; fail closed.                                             |
| F-04 | Worktree/root creation fails at start (before `node_started`).          | `ready`→`failed` (`worktree_creation_failed`/`execution_root_failed`); apply `skipped(node_not_completed)`.                | dependents `blocked(upstream_failed)`; `partial` if another completed else `failed`. |
| F-05 | Provider terminal error after existing retries.                         | `running`→`failed(provider_error)`; apply skipped.                                                                         | downstream blocked; `partial`/`failed`.                                              |
| F-06 | Terminal tool/engine error in child Run.                                | `running`→`failed` (`tool_error`/`internal_error`); apply skipped.                                                         | downstream blocked; `partial`/`failed`.                                              |
| F-07 | Missing/invalid `submit_result`, or step limit.                         | `running`→`failed` (`invalid_result`/`max_steps`); apply skipped.                                                          | downstream blocked; `partial`/`failed`.                                              |
| F-08 | Node token budget exhausted.                                            | `running`→`budget_exceeded(node_tokens)`; partial preserved; apply skipped.                                                | downstream `blocked(upstream_budget_exceeded)`; `partial`/`failed`.                  |
| F-09 | Node time budget exhausted.                                             | `running`→`budget_exceeded(node_time)`; partial preserved; apply skipped.                                                  | downstream blocked; `partial`/`failed`.                                              |
| F-10 | Graph token exhaustion at admission.                                    | unstarted nodes `budget_exceeded(graph_tokens)`; admitted nodes finish; owed applies settle.                               | no blocked cascade; `partial` if any completed else `failed`.                        |
| F-11 | Graph time exhaustion at admission/deadline.                            | unstarted nodes `budget_exceeded(graph_time)`; admitted nodes finish; owed applies settle.                                 | no blocked cascade; `partial`/`failed`.                                              |
| F-12 | Graph cancellation.                                                     | pending/ready/running→`cancelled`; completed preserved; pending applies skipped, running applies settle.                   | sweep cancels non-terminal nodes; `cancelled`.                                       |
| F-13 | Apply merge conflict or patch rejection (#59).                          | node stays `completed`; apply `conflict`; worktree/patch/diff preserved.                                                   | dependents `blocked(upstream_apply_conflict)`; at best `partial`, never `completed`. |
| F-14 | Apply I/O or engine failure.                                            | node `completed`; apply `failed`.                                                                                          | dependents `blocked(upstream_apply_failed)`; at best `partial`.                      |
| F-15 | Baseline drift before apply.                                            | node `completed`; apply `conflict(baseline_drift)`.                                                                        | dependents `blocked(upstream_apply_conflict)`; at best `partial`.                    |
| F-16 | Apply approval denied.                                                  | node `completed`; apply `skipped(approval_denied)`.                                                                        | dependents `blocked(upstream_apply_skipped)`; at best `partial`.                     |
| F-17 | Crash/host termination/run-lock loss during node or apply (#58).        | non-terminal nodes `interrupted`; pending apply stays pending for resume; running apply normalizes to pending or conflict. | non-terminal interrupted, not blocked; `interrupted`; no `graph_finished`.           |
| F-18 | Half-written or contradictory final record (#58).                       | reconstructed terminal nodes trusted only with complete records; apply from apply records; never invent success.           | `interrupted`; never `completed`.                                                    |

F-01–F-03 consume no budget, start no child, create no node statuses, and touch no workspace. F-04 happens after acceptance: one node fails and independent branches continue.

## Events

Common fields: `type`; `planId` (omitted only when validation fails before #56 assigns one); `graphSeq` (strictly increasing from 1); `at` (ISO-8601 UTC). Events use coarse terminal names with an exact `status`; consumers filter on status.

**Event names:** `graph_started` (accepted, `running`); `graph_rejected` (any preflight rejection, no status); `graph_cancel_requested` (request effective, no status); `node_ready` (dependency fact, no status); `node_started` (`running`); `node_finished` (`completed`/`failed`/`blocked`/`cancelled`/`budget_exceeded`/`interrupted`, including non-started attempts); `apply_started` (`running`); `apply_finished` (`applied`/`conflict`/`failed`/`skipped`); `graph_finished` (`completed`/`partial`/`failed`/`cancelled`); `graph_interrupted` (recovery-only, `interrupted`; emits nothing if no recovery process).

Per-event extras: `graph_started` protocolVersion,nodeIds,nodeCount,budgets{tokens,timeMs},permissionMode. `graph_rejected` stage(validation|permission_preflight|baseline_capture|worktree_preflight|lease),errors,optional planId. `graph_cancel_requested` source(user|parent_run),optional reason. `node_ready` nodeId,attempt,dependencyIds. `node_started` nodeId,attempt,subagentType,kind(read-only|implementer),resumed. `node_finished` nodeId,attempt,status,usage,durationMs,finishedAt; optional reason,startedAt,transcriptPath,summary,error{code,message},applyStatus,budget{kind,limit,observed}. `apply_started` nodeId,attempt. `apply_finished` nodeId,attempt,status; optional reason,durationMs,filesChanged,patchRef,conflictRef,error. `graph_finished` status,counts,usage,durationMs,finishedAt; optional reason; counts keys total,completed,failed,blocked,cancelled,budgetExceeded,interrupted. `graph_interrupted` status,reason(process_exit|host_termination|run_lock_lost),counts,resumable; optional detectedAt.

Reason vocabulary — failed: `provider_error`,`tool_error`,`internal_error`,`invalid_result`,`max_steps`,`worktree_creation_failed`,`execution_root_failed`. Blocked: `upstream_failed`,`upstream_blocked`,`upstream_budget_exceeded`,`upstream_apply_conflict`,`upstream_apply_failed`,`upstream_apply_skipped`. Budget: `node_tokens`,`node_time`,`graph_tokens`,`graph_time`. Cancelled: `graph_cancelled`. Interrupted: `process_exit`,`host_termination`,`run_lock_lost`. Apply conflict: `merge_conflict`,`patch_rejected`,`baseline_drift`; failed: `io_error`,`git_unavailable`,`apply_exception`; skipped: `node_failed`,`node_blocked`,`node_cancelled`,`node_budget_exceeded`,`node_interrupted`,`node_not_completed`,`graph_cancelled`,`approval_denied`,`empty_patch`.

**Ordering guarantees:** O1 `graphSeq` is committed, starts at 1, increases by exactly 1, and is the total order. O2 `graph_started` is first and precedes every node/apply event; `graph_rejected` stands alone. O3 `node_ready` precedes `node_started`; a node that never starts emits no `node_started`. O4 every dependency's `node_finished` and implementer `apply_finished` precede the dependent's `node_ready`.
O5 a emitted `node_started` precedes that attempt's `node_finished`, exactly one per attempt including non-started attempts. O6 `node_finished(completed)` precedes any `apply_started`; `apply_started` precedes `apply_finished`. O7 an implementer emits exactly one `apply_finished` per attempt except `not_applicable` (none).
O8 `graph_cancel_requested` precedes every terminal event caused by that cancellation. O9 `graph_finished` is the last event of a finalized graph; `graph_interrupted` is the last recovery event. O10 concurrent events may interleave, but per-node/dependency orders hold; consumers must not assume plan order.
O11 an event is emitted only after its state change commits; a crash may lose both, never publish a state that never existed. O12 reconstruction appends after the last durable event with fresh `graphSeq` and never rewrites history.

stream-json emits each event as one unchanged JSON object; the final `result` carries the #56 graph result. Session (#58) records: plan_started, plan_rejected, node_started, node_finished, apply_started, apply_finished, graph_finished, interruption; node_ready may be derived; cancellation intent is persisted. TUI shows the graph panel with status, duration, tokens, reason, apply badge, and transcript pointer, freezes on finish, and shows an interrupted banner with resume availability.

## Test mapping

Families: validation conformance (Stage 1), lifecycle model-based (1–2), scheduler property (2), failure conformance (2), budget (2), cancel (2), isolation integration (4), apply integration (5), crash-resume conformance/fixtures (3,7), events golden/conformance (6), TUI component (6), offline eval (2,7). Good tests assert external behavior, not private scheduler internals.

IDs: `SM-01` legal transitions accepted; `SM-02` forbidden/terminal rejected; `SM-03` precedence; `SM-04` one terminal event. `SP-01` deps/apply-first; `SP-02` read-only ≤3; `SP-03` implementer exclusivity incl apply; `SP-04` FIFO/no-overtaking/anti-starvation/apply-first; `SP-05` no starts after cancel; `SP-06` no stall; `SP-07` deterministic classification; `SP-08` reservations. `VC-01` duplicate ids; `VC-02` unknown deps; `VC-03` self; `VC-04` cycles; `VC-05` unknown type; `VC-06` empty prompt; `VC-07` caps; `VC-08` all-at-once; `VC-09` no side effects; `VC-10` plan-mode implementer; `VC-11` non-git default/opt-in; `VC-12` second call. `FL-01` provider isolate; `FL-02` tool/engine; `FL-03` missing/invalid/step; `FL-04` worktree ready→failed; `FL-05` baseline reject; `FL-06` only downstream; `FL-07` unrelated continue; `FL-08` completed-count split. `BG-01` node tokens partial/release; `BG-02` node time; `BG-03` graph tokens; `BG-04` graph time; `BG-05` no oversubscribe; `BG-06` owed applies settle; `BG-07` structured result; `BG-08` release enables later/full time. `CN-01` pending/ready cancelled; `CN-02` running abort partial; `CN-03` completed preserved; `CN-04` no same-tick start; `CN-05` pending skip/running settle/no half-apply; `CN-06` precedence/no relabel. `IS-01` baseline reject; `IS-02` worktree lifecycle/no debris; `IS-03` confinement/non-git fail closed. `AP-01` clean apply/order/release; `AP-02` conflict preserve/no auto; `AP-03` drift; `AP-04` I/O failure distinct; `AP-05` ask deny/auto checkpoint; `AP-06` ordering/exclusivity/no reapply; `AP-07` rollback audit. `CR-01` crash read-only; `CR-02` crash implementer/old worktree preserved; `CR-03` crash apply normalize; `CR-04` half-written fail closed; `CR-05` lock loss; `CR-06` resume preserves/applied/only interrupted/never failed; `CR-07` precedence. `EV-01` per-node order; `EV-02` start/reject/one final; `EV-03` apply events; `EV-04` graphSeq; `EV-05` stream-json; `EV-06` TUI; `EV-07` records reconstruct/no rewrite. `EVAL-01` offline scenario; `EVAL-02` live graph. A new transition/status needs a row here and a covering id; Stage 7 failure injection reuses these ids through the eval harness.

## Decisions

1. Apply is orthogonal to completion: a node can be `completed` with apply `conflict`/`failed`/`skipped`; no `conflict` node status exists (I9 supersedes #54's wording).
2. Finalization counts completed subagents, not landed changes.
3. `failed` means no node completed; any completed node with a non-success remainder is `partial`.
4. Cancellation is effective, not merely requested: it must sweep and finalize; a request racing a settled graph is a no-op; crash after request is `interrupted` with `resumeAction: cancel`.
5. Interruption is absence of valid finalization and never competes with `partial`/`failed`; fail closed rather than fabricate.
6. Budget admission uses full-allowance/full-timeout reservation; unused token reservation is released on completion; applies settle after exhaustion.
7. Graph budget exhaustion before any completion is `failed`, after ≥1 completion `partial`; unstarted nodes become `budget_exceeded` without a blocked cascade.
8. Implementer exclusivity includes apply, preventing observers from seeing a mutating or undecided workspace.
9. A running apply is not cancelled mid-flight; only a pending apply is skipped.
10. `skipped(empty_patch)` is success; every other skip blocks.
11. A graph and `task` share the Run's delegation gate: implementers mutually exclusive; read-only work shares the cap; no second scheduler.

## References

[Protocol v1](./delegation-protocol.md), [persistence and resume](./delegation-persistence.md), [isolation and apply](./delegation-isolation-apply.md), [threat model](./delegation-threat-model.md), [RFC](./delegation-engine.md); ADR-0011, ADR-0012, ADR-0013.
