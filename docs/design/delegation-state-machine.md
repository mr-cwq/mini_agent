# Delegation graph, node, and apply state machines

- Status: draft for the Stage 0 design gate
- Owner ticket: #57
- Parent spec: #54
- Module RFC: `docs/design/delegation-engine.md`
- Companion tickets: #56 protocol, #58 persistence and resume, #59 isolation and
  apply, #60 threat model, #61 evaluation matrix, #62 ADR and glossary
- Date: 2026-12-16

## 1. Scope

This document is the source of truth for:

- the Delegation graph statuses and terminal rules;
- the Delegation node statuses and legal transitions;
- the implementer apply status, which is a second, independent dimension;
- scheduler admission, ordering, fairness, and cancellation gates;
- budget admission, reservation, and exhaustion outcomes;
- the failure matrix that maps validation, provider, tool, budget, cancellation,
  isolation, apply, drift, and crash failures to node and graph outcomes;
- the graph and node lifecycle event protocol consumed by stream-json, session
  recording, and the TUI;
- the conformance and property tests that must cover every transition and
  failure.

It deliberately does not define:

- the `task_plan` plan, node, graph-result, validation-error, or size-cap
  schemas: #56 owns those;
- durable record schemas, schema versioning, reader reconstruction, attempt
  numbering, or the resume algorithm: #58 owns those;
- baseline capture, worktree lifecycle, patch generation, three-way apply,
  drift detection, conflict artifacts, approval batching, safety checkpoints, or
  rollback: #59 owns those.

Where this document names an event field or a status, it uses the domain
vocabulary of `GLOSSARY.md`. It does not create a second protocol vocabulary;
#56, #58, and #59 reuse these status and event names.

This is a design deliverable. It produces no product code.

## 2. Core model

A Delegation graph has two status dimensions and one lifecycle fact that must
never be conflated:

1. **Graph status** describes the whole Delegation graph for one graph run.
2. **Node status** describes one Delegation node attempt.
3. **Apply status** describes whether the work of an implementer node landed in
   the parent workspace.

> **`completed` means the subagent finished, not that changes landed.**

A read-only node has no apply dimension. An implementer node can be
`completed` with `applyStatus: "conflict"`, `"failed"`, or `"skipped"`; the node
status does not change when apply fails. The RFC invariant I9 is load-bearing:
the subagent result and the workspace outcome are separate facts, and both are
visible in the graph result.

Statuses are scoped to a **graph run**. A node status belongs to one node
**attempt**. An explicit resume of an `interrupted` graph creates a new attempt
for an unfinished node; the historical attempt and its apply outcome stay in the
session audit. Completed nodes are never retried, so they keep their original
attempt.

A plan accepted by #56 contains one or more nodes; the empty-plan case is outside
these machines and is governed by #56's node-count validation.

## 3. Graph state machine

### 3.1 Graph statuses

| Status        | Meaning                                                                                                                                              | Terminal |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `running`     | The graph is accepted and the scheduler may admit nodes.                                                                                             | No       |
| `completed`   | Every node is `completed`, and every implementer apply is `applied`, `not_applicable`, or `skipped` with the successful `empty_patch` reason.        | Yes      |
| `partial`     | At least one node is `completed`, the graph is not `completed`, and the run ended by normal finalization rather than cancellation or interruption.   | Yes      |
| `failed`      | No node is `completed`, and the run ended by normal finalization.                                                                                    | Yes      |
| `cancelled`   | Cancellation took effect on at least one non-terminal node or apply, the cancellation sweep finished, and completed work was preserved.              | Yes      |
| `interrupted` | Execution ended without a valid graph finalization, because the process died, the host terminated the run, or the run lock was lost. Derived by #58. | Yes      |

`completed`, `partial`, `failed`, and `cancelled` are written by the live
finalizer. `interrupted` is not a live finalization status: it records that
finalization never completed. It is terminal for the graph run, but an explicit
`graph resume` may start a resumed graph attempt under the same plan id, as
defined by #58.

### 3.2 Graph transitions

| From      | Trigger                                               | To            | Tests        |
| --------- | ----------------------------------------------------- | ------------- | ------------ |
| (none)    | Plan accepted after validation and preflight          | `running`     | SM-01, VC-09 |
| `running` | All nodes succeeded and all applies succeeded         | `completed`   | SM-03, AP-01 |
| `running` | Finalization with at least one completed node         | `partial`     | SM-03, FL-08 |
| `running` | Finalization with no completed node                   | `failed`      | SM-03, FL-08 |
| `running` | Cancellation took effect and the sweep finished       | `cancelled`   | SM-03, CN-06 |
| `running` | No valid finalization because of process or host loss | `interrupted` | SM-03, CR-07 |
| Terminal  | Any further event                                     | (none)        | SM-02, EV-02 |

A graph is **finalizable** only when all of the following hold:

- every node attempt has a terminal node status;
- every implementer apply is terminal (`applied`, `conflict`, `failed`, or
  `skipped`) or `not_applicable`;
- no apply is `pending` or `running`;
- the scheduler is quiescent: no node is `ready`, and no capacity or budget
  change can admit one.

### 3.3 Graph terminal-status precedence

Live finalization uses this order. The first matching row wins.

| Order | Condition                                                                                                         | Result      |
| ----- | ----------------------------------------------------------------------------------------------------------------- | ----------- |
| 1     | Cancellation took effect while at least one node or apply was non-terminal, and the sweep finished.               | `cancelled` |
| 2     | No node is `completed`.                                                                                           | `failed`    |
| 3     | Every node is `completed`, and every implementer apply is a success (`applied`, `not_applicable`, `empty_patch`). | `completed` |
| 4     | Otherwise, at least one node is `completed` and the graph is not `cancelled`.                                     | `partial`   |

Consequences that must be tested explicitly:

- A single implementer node whose subagent completed but whose apply conflicted
  produces `partial`, not `failed`. The node finished; the workspace outcome is
  a separate failure.
- A graph with two independent read-only nodes where one completes and one fails
  produces `partial`.
- A graph where every node failed, was blocked by a failure, or was never
  admitted because of graph budget produces `failed`, not `partial`.
- A cancellation request after every node and apply is already terminal is a
  no-op. It cannot turn a settled `completed`, `partial`, or `failed` graph into
  `cancelled`.
- Cancellation before finalization wins over `partial` and `failed`, but it
  preserves completed nodes and completed apply outcomes.
- Interruption does not compete with these rows. If no valid finalization exists,
  the status is `interrupted` regardless of how many nodes completed; the engine
  must not fabricate `completed` or `partial` from partial records.

### 3.4 Live finalization versus reconstruction

| Observation                                                           | Result                                                      |
| --------------------------------------------------------------------- | ----------------------------------------------------------- |
| A valid, complete `graph_finished` record exists.                     | Its recorded status, after #58 consistency checks.          |
| No valid `graph_finished`, and a durable cancellation request exists. | `interrupted`, with `resumeAction: cancel` from #58.        |
| No valid `graph_finished`, for any other reason.                      | `interrupted`, with the #58 resume policy.                  |
| A final record exists but contradicts terminal node/apply facts.      | `interrupted`; fail closed rather than trusting the record. |

A half-written final record is not a final record. The reader ignores it, derives
`interrupted`, and never reports `completed`. A durable cancellation request is
not itself a cancellation: cancellation must complete its sweep and finalize.
If the process dies first, the graph is `interrupted`, and resume completes the
cancellation without restarting nodes.

## 4. Node state machine

### 4.1 Node statuses

| Status            | Meaning                                                                                                                                                           | Terminal | Apply dimension                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------- |
| `pending`         | The node is part of an accepted graph, but not every dependency is satisfied or the scheduler has not yet observed readiness.                                     | No       | Implementer: `pending`                 |
| `ready`           | Every dependency is satisfied; the node awaits admission for capacity, exclusivity, or a budget reservation.                                                      | No       | Implementer: `pending`                 |
| `running`         | The node is admitted, its execution root is prepared, and its child Run is executing.                                                                             | No       | Implementer: `pending`                 |
| `completed`       | The child Run reached `completed` and returned a valid subagent result. The subagent finished; changes may not have landed.                                       | Yes      | Implementer: apply proceeds            |
| `failed`          | The node could not produce a valid completed result: execution-root provisioning, terminal provider error, terminal tool/engine error, or invalid/missing result. | Yes      | Implementer: `skipped`                 |
| `blocked`         | The node never ran because a dependency is failed, blocked, budget-exceeded, or is completed with an unsuccessful apply.                                          | Yes      | Implementer: `skipped`                 |
| `cancelled`       | Graph cancellation aborted the node or prevented it from starting.                                                                                                | Yes      | Implementer: `skipped`                 |
| `budget_exceeded` | The node exhausted its token or time budget, or graph budget exhaustion prevented it from starting. Started nodes keep their partial result.                      | Yes      | Implementer: `skipped`                 |
| `interrupted`     | Execution stopped without a node classification: process death, host termination, or run-lock loss. Terminal for this attempt; resumable by #58.                  | Yes      | Implementer: `skipped` on that attempt |

`failed`, `blocked`, `cancelled`, and `budget_exceeded` are terminal for the
graph run; a `failed` node is not silently retried on resume (RFC invariant
I12). `interrupted` is terminal for the attempt, but an explicit resume creates a
new attempt that starts at `pending`.

### 4.2 Legal node transitions

| From          | Trigger                                                                                    | To                | Guard / notes                                                                                         | Tests               |
| ------------- | ------------------------------------------------------------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------------------- | ------------------- |
| `pending`     | All dependencies satisfied                                                                 | `ready`           | See 4.4.                                                                                              | SP-01, SM-01        |
| `pending`     | A dependency is failed, blocked, budget-exceeded, or completed with an unsuccessful apply  | `blocked`         | Records the blocking dependency and reason.                                                           | FL-06, SM-01        |
| `pending`     | Cancellation takes effect before readiness                                                 | `cancelled`       | No `node_started` event.                                                                              | CN-01, SM-01        |
| `pending`     | Graph budget exhaustion is declared                                                        | `budget_exceeded` | No `node_started` event; reason is `graph_tokens` or `graph_time`.                                    | BG-03, BG-04        |
| `pending`     | Interruption before readiness                                                              | `interrupted`     | Emitted or reconstructed by #58.                                                                      | CR-01, CR-07        |
| `ready`       | Admission: capacity, exclusivity, reservation, and execution root ready                    | `running`         | A node cannot start before every dependency's terminal success and implementer apply success.         | SP-01, SP-02, SP-03 |
| `ready`       | Implementer execution-root or worktree creation fails before the child Run starts          | `failed`          | Reason `worktree_creation_failed` or `execution_root_failed`; node never emits `node_started`.        | FL-04, IS-02        |
| `ready`       | Cancellation takes effect before admission                                                 | `cancelled`       | No `node_started` event.                                                                              | CN-01, CN-04        |
| `ready`       | Graph budget exhaustion is declared                                                        | `budget_exceeded` | Reason is `graph_tokens` or `graph_time`.                                                             | BG-03, BG-04        |
| `ready`       | Interruption before admission                                                              | `interrupted`     | No `node_started` event.                                                                              | CR-01, SM-01        |
| `running`     | Child Run returns a valid completed result                                                 | `completed`       | Does not imply apply success.                                                                         | SM-01, SP-01        |
| `running`     | Terminal provider error, terminal tool/engine error, invalid/missing result, or step limit | `failed`          | Routine tool errors remain tool results and do not fail the node.                                     | FL-01, FL-02, FL-03 |
| `running`     | Node token or time budget is exhausted                                                     | `budget_exceeded` | Preserve the partial result, usage, and transcript.                                                   | BG-01, BG-02        |
| `running`     | Cancellation aborts the child Run                                                          | `cancelled`       | Preserve any partial result and usage.                                                                | CN-02, CN-03        |
| `running`     | Process death, host termination, or run-lock loss                                          | `interrupted`     | No live terminal event is required; reconstruction emits it.                                          | CR-01, CR-02        |
| `interrupted` | Explicit resume creates a new attempt                                                      | `pending`         | Recovery-only transition; never occurs without an explicit resume, and never retries a `failed` node. | CR-06, CR-07        |

Every legal transition above is a **status change**, not merely an event. The
event protocol may report a terminal status in a single `node_finished` event
(for example, `blocked` directly from `pending`), but the model machine still
performs the transition shown here.

### 4.3 Forbidden node transitions

All of the following are invariant violations and must be rejected by the state
machine and the conformance tests:

| Forbidden transition                                                                | Why                                                                            |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `pending` to `running`                                                              | Bypasses dependency gating and readiness.                                      |
| `pending` to `completed` or `failed`                                                | A node that never ran cannot produce a subagent outcome.                       |
| `ready` to `pending`                                                                | Readiness never regresses; dependencies are already terminal successes.        |
| `ready` to `blocked`                                                                | A dependency outcome cannot become unsuccessful after readiness.               |
| `ready` to `completed`                                                              | Completion requires a child Run.                                               |
| `ready` to `failed` for a child-Run failure                                         | `ready` to `failed` is only for execution-root provisioning.                   |
| `running` to `pending` or `ready`                                                   | Running does not regress; restart is an explicit resume attempt.               |
| `running` to `blocked`                                                              | A running node's dependencies already succeeded.                               |
| `completed` to any status                                                           | Apply failure is a separate dimension; it never changes node status.           |
| `failed`, `blocked`, `cancelled`, or `budget_exceeded` to any status                | Terminal for the graph run; only `interrupted` nodes can be retried by resume. |
| `interrupted` to `running`, `completed`, `failed`, `blocked`, or `cancelled`        | Resume must pass through `pending` and normal readiness/admission.             |
| Any status to `interrupted` without process, host, or run-lock loss                 | Interruption is not an execution error and not a cancellation.                 |
| Any stale transition after `graph_finished`                                         | A terminal graph cannot mutate.                                                |
| A status change without exactly one corresponding lifecycle event or durable record | TUI, stream-json, persistence, and tests must observe one truth.               |

### 4.4 Readiness and dependency gating

A node becomes `ready` when, for every `d` in `node.dependsOn`:

- `d.status === "completed"`; and
- if `d` is an implementer node, `d.applyStatus` is one of:
  - `applied`;
  - `not_applicable` in the explicit serialised unisolated opt-in owned by
    #59, where the implementer mutated the parent workspace directly;
  - `skipped` with reason `empty_patch`, which is a successful no-op.

An implementer dependency whose apply is `pending` or `running` leaves the
dependent at `pending`, not `ready`. An implementer dependency whose apply is
`conflict`, `failed`, or `skipped` for any other reason blocks the dependent.

Dependency gating is on explicit graph edges only. There is no implicit
ordering by plan position, type, or id. Plan order is used only as a
deterministic tie-break when several nodes become ready in the same scheduler
pass, as described in section 6.

## 5. Apply state machine

### 5.1 Apply statuses

Apply status is a separate dimension for every node. It exists for read-only
nodes only as `not_applicable`.

| Status           | Meaning                                                                                                                                          | Terminal | Valid node statuses                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------ |
| `not_applicable` | No apply phase: read-only node, or an implementer running under the #59 serialised unisolated opt-in.                                            | Yes      | Any                                        |
| `pending`        | An apply is owed but not started: the node is still running, the node just completed, a predecessor apply is unresolved, or approval is pending. | No       | `pending`, `ready`, `running`, `completed` |
| `running`        | Patch generation, drift check, and three-way apply are executing.                                                                                | No       | `completed`                                |
| `applied`        | The patch landed cleanly.                                                                                                                        | Yes      | `completed`                                |
| `conflict`       | Merge conflict, patch rejection, or baseline drift; the worktree, patch, and diff context are preserved for review.                              | Yes      | `completed`                                |
| `failed`         | Apply I/O or engine failure, distinct from a conflict.                                                                                           | Yes      | `completed`                                |
| `skipped`        | No apply was performed because the node did not complete, the graph cancelled, approval was denied, or the diff was empty.                       | Yes      | Any terminal node status                   |

An implementer node starts at `applyStatus: "pending"`. A read-only node starts
at `applyStatus: "not_applicable"`. A completed implementer remains `pending`
until the apply phase starts. Applying does not consume model tokens and does
not change the node status.

`skipped` is normally a non-success outcome. The single successful `skipped`
reason is `empty_patch`, decided by #59: there is nothing to land, so dependents
may proceed and the graph may still be `completed`. All other skip reasons
leave the dependent blocked. The exact conflict, failure, and skip reason codes
are owned by #56 and #59; the state machine requires stable reason values and
the classifications in this table.

### 5.2 Legal apply transitions

| From      | Trigger                                                                | To         | Guard / notes                                                                                                    | Tests               |
| --------- | ---------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------- | ------------------- |
| `pending` | Node completes and the apply becomes runnable                          | `running`  | All implementer dependencies are applied; workspace exclusivity is held; approval is granted if required by #59. | AP-01, AP-06, SP-03 |
| `pending` | Node reaches a terminal non-completed status                           | `skipped`  | Reasons include `node_failed`, `node_blocked`, `node_cancelled`, `node_budget_exceeded`, `node_interrupted`.     | FL-04, CN-05        |
| `pending` | Cancellation takes effect before apply starts                          | `skipped`  | Reason `graph_cancelled`; the node stays `completed`.                                                            | CN-05               |
| `pending` | Approval is denied                                                     | `skipped`  | Reason `approval_denied`; approval mechanics are #59.                                                            | AP-05               |
| `pending` | #59 determines the diff is empty                                       | `skipped`  | Reason `empty_patch`; this is a successful no-op for gating.                                                     | AP-01               |
| `running` | Patch check and three-way apply succeed                                | `applied`  | Records files changed, patch reference, and audit identity from #59.                                             | AP-01, AP-06        |
| `running` | Merge conflict, patch rejection, or baseline drift is detected         | `conflict` | Preserve worktree, patch, and conflict artifact; never auto-resolve.                                             | AP-02, AP-03        |
| `running` | Apply I/O or engine failure                                            | `failed`   | Distinct from `conflict`; no retry inside the run.                                                               | AP-04               |
| `running` | Recovery after interruption, with no safe partial-apply evidence       | `pending`  | Recovery-only normalization by #58 before the interrupted graph is presented or resumed.                         | CR-03               |
| `running` | Recovery detects a partial application that cannot be safely completed | `conflict` | Recovery-only outcome by #58; otherwise the checkpoint is restored and the apply returns to `pending`.           | CR-03, AP-02        |

### 5.3 Forbidden apply transitions

| Forbidden transition                                           | Why                                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `not_applicable` to any status                                 | The node has no apply phase.                                                   |
| `pending` to `applied`, `conflict`, or `failed`                | An apply must start before it can produce a result.                            |
| `running` to `skipped`                                         | An in-flight apply always settles to a stable workspace outcome.               |
| `running` to `pending` outside recovery                        | Only reconstruction may rewind an in-flight apply.                             |
| `applied` to any status, including on resume                   | Applied changes are never reapplied. Rollback is an audit action owned by #59. |
| `conflict` to `applied` automatically                          | The engine never resolves conflicts automatically.                             |
| `failed` or `conflict` to `skipped` without a new attempt      | Failed applies are terminal for the graph run.                                 |
| Two applies `running` at once                                  | Implementer exclusivity covers apply.                                          |
| An apply event for a read-only node                            | Read-only nodes are `not_applicable`.                                          |
| `apply_started` before `node_finished` with status `completed` | An apply only exists after the subagent finished.                              |
| Any apply transition after the graph is terminal               | A terminal graph cannot mutate or land more work.                              |

## 6. Relationship between node status, apply status, downstream, and graph

### 6.1 Dependency and graph contribution matrix

| Upstream node status | Upstream apply status                          | Downstream effect                                                                                        | Graph contribution                                        |
| -------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `completed`          | `not_applicable` (read-only)                   | Ready when all other dependencies are satisfied.                                                         | Success for this branch.                                  |
| `completed`          | `applied`                                      | Ready when all other dependencies are satisfied.                                                         | Success for this branch.                                  |
| `completed`          | `not_applicable` (unisolated implementer, #59) | Ready; direct mutation is the landing.                                                                   | Success for this branch; recorded warning from #59.       |
| `completed`          | `skipped` (`empty_patch`)                      | Ready; nothing needed to land.                                                                           | Success for this branch.                                  |
| `completed`          | `pending` or `running`                         | Dependents wait at `pending`, not `blocked`.                                                             | Graph cannot finalize until the apply settles.            |
| `completed`          | `conflict`                                     | Dependents become `blocked` with `upstream_apply_conflict`.                                              | Node counts as completed; graph is at best `partial`.     |
| `completed`          | `failed`                                       | Dependents become `blocked` with `upstream_apply_failed`.                                                | Node counts as completed; graph is at best `partial`.     |
| `completed`          | `skipped` (any other reason)                   | Dependents become `blocked` with `upstream_apply_skipped`.                                               | At best `partial`; `cancelled` if cancellation caused it. |
| `failed`             | `skipped`                                      | Dependents become `blocked` with `upstream_failed`.                                                      | Contributes to `partial` or `failed`.                     |
| `blocked`            | `skipped`                                      | Dependents become `blocked` with `upstream_blocked`.                                                     | Propagates the original failure; at best `partial`.       |
| `budget_exceeded`    | `skipped`                                      | Dependents become `blocked` with `upstream_budget_exceeded` for a node budget.                           | Contributes to `partial` or `failed`.                     |
| `budget_exceeded`    | `skipped`                                      | For graph-budget exhaustion, every unstarted node becomes `budget_exceeded`; no blocked cascade.         | Contributes to `partial` or `failed`.                     |
| `cancelled`          | `skipped`                                      | The graph cancellation sweep cancels every non-terminal node; dependents are `cancelled`, not `blocked`. | Graph is `cancelled`.                                     |
| `interrupted`        | `skipped` on the old attempt                   | The interruption sweep interrupts every non-terminal node; dependents are `interrupted`, not `blocked`.  | Graph is `interrupted`; resume creates new node attempts. |

Two rules remove ambiguity:

1. A dependent of an implementer node is never ready until the apply is a
   success. A `completed` implementer with a failed apply therefore blocks its
   dependents even though the node itself is `completed`.
2. `blocked` is caused only by a dependency outcome. Graph-level cancellation and
   interruption produce `cancelled` and `interrupted` on every non-terminal node;
   they do not fabricate `blocked` edges.

### 6.2 Worked classification examples

| Scenario                                                                  | Graph status  |
| ------------------------------------------------------------------------- | ------------- |
| All read-only nodes completed.                                            | `completed`   |
| All implementers completed and applied.                                   | `completed`   |
| One implementer completed, apply `conflict`; no other nodes.              | `partial`     |
| One implementer failed before completing.                                 | `failed`      |
| Read-only A completed; read-only B failed; C blocked by B.                | `partial`     |
| All nodes blocked by a failed root.                                       | `failed`      |
| Graph token budget exhausted after two completed nodes.                   | `partial`     |
| Graph token budget exhausted before any node started.                     | `failed`      |
| Cancellation while a read-only node runs; another node completed earlier. | `cancelled`   |
| Process crash after three completed nodes and no final record.            | `interrupted` |

## 7. Scheduler invariants and semantics

### 7.1 Invariants

| Id  | Invariant                                                                                                                                         | Tests        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| S1  | One graph is active per Run; a second `task_plan` is rejected, not queued.                                                                        | VC-12        |
| S2  | At most three read-only nodes are `running` at once.                                                                                              | SP-02        |
| S3  | At most one implementer node is `running`, and no read-only node is `running` while an implementer is active.                                     | SP-03        |
| S4  | Implementer exclusivity spans the child Run and its apply, from admission until the apply is terminal or skipped.                                 | SP-03, AP-06 |
| S5  | A node starts only when every dependency is `completed`, and every implementer dependency has a successful apply.                                 | SP-01        |
| S6  | A dependent of an implementer becomes ready only after `apply_finished` with `applied` or a successful skip.                                      | SP-01, AP-01 |
| S7  | Ready nodes are admitted in FIFO readiness order with plan-order tie-break; a later node cannot overtake an earlier ready node of the same class. | SP-04, SP-07 |
| S8  | An implementer at the head of the ready queue stops new read-only starts until it runs, so an implementer cannot starve behind read-only work.    | SP-04        |
| S9  | A runnable apply is scheduled before new node admissions and cannot be starved by ready nodes.                                                    | SP-04, AP-06 |
| S10 | After cancellation takes effect, no `node_started` or `apply_started` event is emitted.                                                           | SP-05, CN-04 |
| S11 | Every node reaches exactly one terminal status per attempt; every finalized graph reaches exactly one terminal status.                            | SM-04, SP-06 |
| S12 | No node starts against an unreserved budget allowance.                                                                                            | SP-08, BG-05 |

### 7.2 Admission order and fairness

The scheduler uses one ready queue and one apply queue.

- A node enters the ready queue, in deterministic plan order, when its
  dependencies become satisfied. Ties within one scheduler pass use the node's
  position in the plan.
- The scheduler scans the ready queue from the head. It does not skip an
  earlier ready node to start a later one.
- If the head is a read-only node and a read-only slot is free, it starts. If
  the read-only cap is full, no read-only node starts.
- If the head is an implementer, no new read-only node starts. The scheduler
  waits for active read-only nodes to finish, then starts the implementer with
  exclusivity. This is the anti-starvation rule for writers.
- While an implementer holds exclusivity, no other node starts. It keeps
  exclusivity through its apply phase, because apply mutates the parent
  workspace and dependents must observe a stable applied state.
- Applies are enqueued when an implementer node finishes. The apply queue is
  drained before new node admissions. If the apply is awaiting approval, it is
  not yet runnable; the implementer still holds exclusivity, so independent
  read-only branches wait rather than observe a workspace whose landing is
  undecided. Exact approval batching is #59.
- Because a plan has at most eight nodes, the queues are finite. FIFO order plus
  no overtaking makes starvation impossible. The scheduler never relies on
  timing to break a tie.

### 7.3 Start and stop gates

Before emitting `node_started`, the scheduler checks, in order:

1. the graph is not cancelling and no cancellation request is pending;
2. the graph is not in a declared budget-exhaustion state;
3. the node is `ready`;
4. type capacity and exclusivity permit the start;
5. the graph budget can reserve the node's full token allowance and provide a
   full node timeout before the graph deadline;
6. for an implementer, the worktree or execution root is prepared.

Before emitting `apply_started`, it checks:

1. the graph is not cancelling unless this apply was already running;
2. the node is `completed`;
3. all implementer dependencies are applied or successfully skipped;
4. the implementer holds workspace exclusivity;
5. approval has been granted in ask mode, or the safety checkpoint exists in
   auto mode (#59).

A failure in gate 6 is `ready` to `failed`, not `running` to `failed`.

## 8. Budget semantics

### 8.1 Defaults and accounting

| Budget       | Default | Configurable | Counts                                                                                                       | Owned by                 |
| ------------ | ------- | ------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------ |
| Node tokens  | 100k    | Yes          | Provider usage reported for the child Run, counted after each step.                                          | Existing subagent budget |
| Node time    | 10 min  | Yes          | Monotonic elapsed time from `node_started`; queue and worktree preparation time are excluded.                | Existing subagent budget |
| Graph tokens | 500k    | Yes          | Sum of all node token usage in this graph run. Apply consumes no model tokens.                               | Delegation Engine        |
| Graph time   | 30 min  | Yes          | Monotonic elapsed time from graph acceptance; used as the admission deadline and reported as graph duration. | Delegation Engine        |

The model cannot supply budgets. Per-node budgets come from configuration and
remain at the configured allowance; the engine does not silently shrink a
node's budget to fit the graph. Graph time is an **admission deadline**, not a
hard kill of admitted nodes. Because admission requires a full node timeout
before the deadline, admitted node timers expire at or before the graph
deadline. Finalization may exceed the deadline only by the bounded apply
settlement tail described in section 8.3.

### 8.2 Admission and reservation

The budget ledger keeps:

- `consumed`: observed token usage of **terminal** nodes;
- `reserved`: the sum of full token allowances for admitted, **non-terminal**
  nodes;
- `available = graphTokenLimit - consumed - reserved`.

Running usage is covered by the node's reservation and is not charged twice. It
is reported per node and in the graph result, but it moves from `reserved` to
`consumed` only when the node reaches a terminal status.

Admission uses **full-allowance reservation**:

1. A node can start only if `available >= nodeTokenAllowance`.
2. A node can start only if `now + nodeTimeAllowance <= graphDeadline`.
3. On `node_started`, the ledger reserves the node's full token allowance.
4. On any terminal node status, the ledger releases the unused reservation and
   charges the observed usage:
   `reserved -= allowance; consumed += observedUsage`.
5. If admission is blocked by capacity, the scheduler waits. It does not treat a
   temporary token shortage as exhaustion while admitted nodes can still release
   unused reservations.
6. Graph token exhaustion is declared when an otherwise admissible node cannot
   be funded and the shortage persists after admitted nodes terminate. While at
   least one node is running, the scheduler defers the declaration because that
   node's unused reservation may be released. Graph time exhaustion is declared
   immediately when an unstarted node cannot get its full time allowance before
   the deadline, or the deadline has passed, because elapsed time can never
   restore the shortage.

This policy is conservative and deterministic: a node that starts is funded to
finish under its own budget, and concurrent nodes cannot oversubscribe the graph
budget. The read-only cap of three bounds outstanding reservations to three node
allowances at once. A smaller graph token budget can therefore refuse work even
if a node might have used less; that is the price of deterministic admission.

Time is not summed across concurrent nodes because it is wall-clock. The
absolute graph deadline, plus `now + nodeTimeAllowance <= graphDeadline`,
ensures an admitted node's own timer expires at or before the graph deadline.
There is no time reservation release. Execution-root preparation happens between
token reservation and `node_started`; the scheduler re-checks
`now + nodeTimeAllowance <= graphDeadline` immediately before starting. If the
remaining time no longer fits, the node does not start, becomes
`budget_exceeded` (`graph_time`), and its token reservation is released. The
worktree preparation time is not charged to the node time budget.

### 8.3 Exhaustion outcomes

| Situation                                                             | Admission and running behavior                                                                                                              | Node outcomes                                                                                       | Apply behavior                                          | Graph status                                                                   | Tests                      |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------- |
| Node token budget reached                                             | Node aborts at the step boundary where observed usage reaches the allowance.                                                                | `budget_exceeded` reason `node_tokens`; partial result, usage, transcript.                          | Node did not complete; `skipped`.                       | `partial` if another node completed, else `failed`.                            | BG-01, BG-07               |
| Node time budget reached                                              | Node timer aborts the child Run.                                                                                                            | `budget_exceeded` reason `node_time`; partial result preserved.                                     | `skipped`.                                              | `partial` or `failed`.                                                         | BG-02, BG-07               |
| Graph tokens exhausted                                                | No new starts once the shortage is detected; admitted nodes finish under their node budgets before exhaustion is declared.                  | Every unstarted `pending` or `ready` node becomes `budget_exceeded` reason `graph_tokens`.          | Applies already owed for completed implementers settle. | `partial` if any node completed, else `failed`.                                | BG-03, BG-05, BG-06, BG-07 |
| Graph time deadline reached or insufficient for a full node allowance | No new starts; admitted nodes finish by their own timers.                                                                                   | Every unstarted node becomes `budget_exceeded` reason `graph_time`.                                 | Owed applies settle before finalization.                | `partial` if any node completed, else `failed`.                                | BG-04, BG-06, BG-08        |
| Graph budget exhausted while a node runs                              | The running node is not killed by the graph budget; only its own node budget can stop it.                                                   | Running node completes or hits its own budget.                                                      | If it completes, its apply is admitted and settled.     | Classification uses final node facts.                                          | BG-06, BG-08               |
| Cancellation and budget exhaustion race                               | Cancellation sweep stops admissions; budget bookkeeping stops. When both are observed in one scheduler pass, cancellation is applied first. | Non-terminal nodes become `cancelled`, not `budget_exceeded`; already terminal nodes stay terminal. | Pending applies `skipped`; running applies settle.      | `cancelled` if any non-terminal work remained, else the prior terminal status. | CN-04, CN-06               |

`budget_exceeded` for an unstarted node is a graph-budget outcome; it does not
block its downstream nodes, because the whole graph is out of budget and every
remaining unstarted node is marked the same way. A node that exhausts its own
budget does block its downstream with `upstream_budget_exceeded`.

The "partial structured result" in #54 refers to the shape of the returned
graph result, not to the graph status. The status still follows section 3.3:
zero completed nodes is `failed`; one or more is `partial`. In both cases the
result carries every node entry, reason, usage, and apply outcome instead of
throwing.

Finalization may run past the 30-minute admission deadline only for applies
that are already owed. A node that was admitted before the deadline cannot
exceed it, because admission required its full timeout before the deadline. The
apply settlement tail is bounded by the apply timeouts owned by #59; the engine
does not start new nodes or worktrees during it.

### 8.4 Bounded overshoot

Token usage is reported by the provider after a step. The engine aborts a node at
the first observation at or above its allowance, so one final model response can
push observed usage past the node allowance. Admission reserves only the
allowance and never admits new work against an observed overshoot. The resulting
graph overrun is bounded by at most one in-flight response per running node
(at most three under the read-only cap, or one implementer); it cannot grow with
the number of steps or nodes. Time budgets have only scheduling and timer
overhead, not model-response overshoot.

## 9. Cancellation and partial results

Cancellation is graph-scoped in protocol v1. There is no per-node cancel.

A cancellation request takes effect synchronously in the scheduler:

1. The graph enters a cancelling state.
2. No `node_started` or `apply_started` event may be emitted after the request,
   including for nodes that became ready in the same tick.
3. Every `pending` or `ready` node becomes `cancelled` without starting.
4. Every `running` child Run is aborted; its node becomes `cancelled`.
5. Completed nodes keep their status and result.
6. A completed implementer with a `pending` apply has the apply `skipped` with
   reason `graph_cancelled`. A `running` apply is not interrupted; it settles to
   `applied`, `conflict`, or `failed`, so the workspace is never left in a
   half-applied state.
7. The graph finalizes as `cancelled` once all nodes and applies are terminal.

| Request arrives when                        | Node outcome                                            | Apply outcome                                  | Graph result                      |
| ------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------- | --------------------------------- |
| Before `graph_started`                      | No graph or node status is created.                     | None.                                          | Tool-level cancellation or error. |
| Node is `pending` or `ready`                | `cancelled`.                                            | Implementer: `skipped` (`graph_cancelled`).    | `cancelled`.                      |
| Read-only node is `running`                 | Abort, `cancelled`; partial result and usage preserved. | `not_applicable`.                              | `cancelled`.                      |
| Implementer child Run is `running`          | Abort, `cancelled`; partial result and usage preserved. | `skipped` (`node_not_completed`).              | `cancelled`.                      |
| Implementer is `completed`, apply `pending` | Remains `completed`.                                    | `skipped` (`graph_cancelled`).                 | `cancelled`.                      |
| Apply is `running`                          | Remains `completed`.                                    | Settles to `applied`, `conflict`, or `failed`. | `cancelled`.                      |
| All nodes and applies already terminal      | Unchanged.                                              | Unchanged.                                     | Existing terminal status; no-op.  |

Completed results, applied changes, transcripts, and usage are preserved.
Cancelled running nodes contribute their partial result when one exists. The
graph result still carries every node entry, apply outcome, transcript pointer,
and the deterministic summary, so cancellation returns data rather than an
exception. The final `graph_finished` event has `status: "cancelled"` and a
reason; it is not followed by any node event.

A cancellation request is durable through #58. If the process dies after the
request but before the sweep finishes, reconstruction classifies the graph as
`interrupted` with `resumeAction: cancel`; resume completes the cancellation
without rerunning nodes.

## 10. Failure matrix

Every row names the tests that must cover it. The test ids are defined in
section 12. "No graph" means the plan is rejected before `graph_started`; the
tool returns a structured error and no child starts.

| Id   | Failure                                                                                                                     | Detection point                           | Node outcome                                                                       | Apply outcome                                                                                           | Downstream effect                                                        | Graph outcome                                       | Tests                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------- |
| F-01 | Static validation: duplicate id, unknown dependency, self-dependency, cycle, unknown type, empty prompt, node or prompt cap | Validation, before admission              | None; no node records.                                                             | None.                                                                                                   | None; no child starts.                                                   | No graph; `graph_rejected` with all errors at once. | VC-01 to VC-09                           |
| F-02 | Preflight rejection: implementer in plan mode, non-git workspace without opt-in, active graph lease                         | Permission, isolation, or lease preflight | None.                                                                              | None.                                                                                                   | None.                                                                    | No graph; `graph_rejected`.                         | VC-10, VC-11, VC-12                      |
| F-03 | Baseline capture or worktree availability incomplete                                                                        | Baseline preflight (#59)                  | None.                                                                              | None.                                                                                                   | None; no worktree is created.                                            | No graph; `graph_rejected`; fail closed.            | FL-05, IS-01                             |
| F-04 | Worktree or execution-root creation fails at node start                                                                     | Admission, before `node_started`          | `ready` to `failed`, reason `worktree_creation_failed` or `execution_root_failed`. | `skipped` (`node_not_completed`).                                                                       | Dependents `blocked` (`upstream_failed`).                                | `partial` if another node completed, else `failed`. | FL-04, IS-02, FL-06, FL-07               |
| F-05 | Provider terminal error after the existing retry policy                                                                     | Running child Run                         | `running` to `failed`, reason `provider_error`.                                    | `skipped` (`node_not_completed`).                                                                       | Dependents `blocked` (`upstream_failed`).                                | `partial` or `failed`.                              | FL-01, FL-06, FL-07                      |
| F-06 | Terminal tool or engine error inside the child Run                                                                          | Running child Run                         | `running` to `failed`, reason `tool_error` or `internal_error`.                    | `skipped` (`node_not_completed`).                                                                       | Dependents `blocked` (`upstream_failed`).                                | `partial` or `failed`.                              | FL-02, FL-06, FL-07                      |
| F-07 | Missing or invalid `submit_result`, or the child Run hits its step limit                                                    | Child Run terminal outcome                | `running` to `failed`, reason `invalid_result` or `max_steps`.                     | `skipped` (`node_not_completed`).                                                                       | Dependents `blocked` (`upstream_failed`).                                | `partial` or `failed`.                              | FL-03, FL-06                             |
| F-08 | Node token budget exhausted                                                                                                 | After a child Run step                    | `running` to `budget_exceeded`, reason `node_tokens`; partial result preserved.    | `skipped` (`node_not_completed`).                                                                       | Dependents `blocked` (`upstream_budget_exceeded`).                       | `partial` or `failed`.                              | BG-01, BG-07, FL-06                      |
| F-09 | Node time budget exhausted                                                                                                  | Node timer                                | `running` to `budget_exceeded`, reason `node_time`; partial result preserved.      | `skipped` (`node_not_completed`).                                                                       | Dependents `blocked` (`upstream_budget_exceeded`).                       | `partial` or `failed`.                              | BG-02, BG-07, FL-06                      |
| F-10 | Graph token budget exhausted                                                                                                | Admission                                 | Unstarted nodes become `budget_exceeded` (`graph_tokens`); admitted nodes finish.  | Owed applies settle.                                                                                    | No blocked cascade; every remaining unstarted node is `budget_exceeded`. | `partial` if any completed, else `failed`.          | BG-03, BG-05, BG-06, BG-07               |
| F-11 | Graph time budget exhausted                                                                                                 | Admission or graph deadline               | Unstarted nodes become `budget_exceeded` (`graph_time`); admitted nodes finish.    | Owed applies settle.                                                                                    | No blocked cascade.                                                      | `partial` if any completed, else `failed`.          | BG-04, BG-06, BG-08                      |
| F-12 | Graph cancellation                                                                                                          | Cancellation request                      | `pending`/`ready`/`running` become `cancelled`; completed nodes preserved.         | Pending applies `skipped`; running applies settle.                                                      | Non-terminal nodes are cancelled by the sweep.                           | `cancelled`.                                        | CN-01 to CN-06                           |
| F-13 | Apply merge conflict or patch rejection                                                                                     | Apply phase (#59)                         | Node stays `completed`.                                                            | `conflict`; worktree, patch, and diff preserved.                                                        | Dependents `blocked` (`upstream_apply_conflict`).                        | At best `partial`; never `completed`.               | AP-02, FL-06                             |
| F-14 | Apply I/O or engine failure                                                                                                 | Apply phase (#59)                         | Node stays `completed`.                                                            | `failed`.                                                                                               | Dependents `blocked` (`upstream_apply_failed`).                          | At best `partial`.                                  | AP-04, FL-06                             |
| F-15 | Baseline drift detected before apply                                                                                        | Apply preflight (#59)                     | Node stays `completed`.                                                            | `conflict` with reason `baseline_drift`.                                                                | Dependents `blocked` (`upstream_apply_conflict`).                        | At best `partial`.                                  | AP-03, FL-06                             |
| F-16 | Apply approval denied                                                                                                       | Apply approval (#59)                      | Node stays `completed`.                                                            | `skipped` (`approval_denied`).                                                                          | Dependents `blocked` (`upstream_apply_skipped`).                         | At best `partial`.                                  | AP-05, FL-06                             |
| F-17 | Crash, host termination, or run-lock loss during a node or an apply                                                         | Recovery and session reader (#58)         | Non-terminal nodes become `interrupted`.                                           | Node-completed apply pending stays pending for resume; running apply normalizes to pending or conflict. | Non-terminal nodes become `interrupted`, not blocked.                    | `interrupted`; no `graph_finished`.                 | CR-01, CR-02, CR-03, CR-05, CR-06, CR-07 |
| F-18 | Half-written records or a contradictory final record                                                                        | Session reader (#58)                      | Reconstructed terminal nodes are trusted only when their records are complete.     | Reconstructed from apply records; in-flight apply recovery as F-17.                                     | Reconstructed; never invents successful nodes.                           | `interrupted`; never `completed`.                   | CR-04, CR-07                             |

Statically rejected plans (F-01 to F-03) do not consume budget, acquire a
worktree, start a child Run, or create node statuses. Per-node provisioning
failure (F-04) is different: the graph is already accepted, so one node fails
and the remaining independent branches continue.

## 11. Lifecycle events

### 11.1 Event envelope and names

All graph-domain events are part of the existing `AgentEvent` stream and the
existing stream-json output. Every event has these common fields:

| Field      | Type   | Meaning                                                                              |
| ---------- | ------ | ------------------------------------------------------------------------------------ |
| `type`     | string | One of the names in the table below.                                                 |
| `planId`   | string | Engine-generated plan id. Omitted only when validation fails before #56 assigns one. |
| `graphSeq` | number | Strictly increasing event sequence for this graph, starting at 1.                    |
| `at`       | string | ISO-8601 UTC event time.                                                             |

The event protocol uses coarse terminal events with an exact `status` value.
This keeps the stream small and matches the #58 durable record set; consumers
filter on `status` rather than on many near-duplicate event types.

| Event                    | Emitted when                                                                                          | Status values                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `graph_started`          | The plan is accepted and a graph run begins.                                                          | `running`                                                                       |
| `graph_rejected`         | Validation, permission, baseline, worktree-availability, or lease preflight rejects the plan.         | No graph status; structured rejection.                                          |
| `graph_cancel_requested` | A cancellation request takes effect.                                                                  | No status.                                                                      |
| `node_ready`             | A node's dependencies become satisfied.                                                               | No status; readiness fact.                                                      |
| `node_started`           | A node is admitted and its child Run starts.                                                          | `running`                                                                       |
| `node_finished`          | A node attempt reaches a terminal status, including `blocked` and `budget_exceeded` without starting. | `completed`, `failed`, `blocked`, `cancelled`, `budget_exceeded`, `interrupted` |
| `apply_started`          | An implementer apply begins executing.                                                                | `running`                                                                       |
| `apply_finished`         | An implementer apply reaches a terminal status.                                                       | `applied`, `conflict`, `failed`, `skipped`                                      |
| `graph_finished`         | The live finalizer commits `completed`, `partial`, `failed`, or `cancelled`.                          | `completed`, `partial`, `failed`, `cancelled`                                   |
| `graph_interrupted`      | Recovery detects that finalization never completed.                                                   | `interrupted`                                                                   |

`graph_interrupted` is a recovery/observation event, not a live finalizer event.
It is emitted when the engine reconstructs an interrupted graph and can be
recorded by #58. A crash that produces no recovery process emits nothing.

### 11.2 Event fields

Conditional fields are marked optional. The graph result and plan schemas remain
owned by #56; fields here are the lifecycle projection, not a replacement for
the result shape.

| Event                    | Required fields                                                                                                                                     | Optional / conditional fields                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `graph_started`          | `type`, `planId`, `graphSeq`, `at`, `protocolVersion`, `nodeIds`, `nodeCount`, `budgets: { tokens, timeMs }`, `permissionMode`                      | none                                                                                                                               |
| `graph_rejected`         | `type`, `graphSeq`, `at`, `stage` (`validation`, `permission_preflight`, `baseline_capture`, `worktree_preflight`, `lease`), `errors`               | `planId`; `error.code` follows #56                                                                                                 |
| `graph_cancel_requested` | `type`, `planId`, `graphSeq`, `at`, `source` (`user`, `parent_run`)                                                                                 | `reason`                                                                                                                           |
| `node_ready`             | `type`, `planId`, `nodeId`, `attempt`, `graphSeq`, `at`, `dependencyIds`                                                                            | none                                                                                                                               |
| `node_started`           | `type`, `planId`, `nodeId`, `attempt`, `graphSeq`, `at`, `subagentType`, `kind` (`read-only`, `implementer`), `resumed`                             | none                                                                                                                               |
| `node_finished`          | `type`, `planId`, `nodeId`, `attempt`, `graphSeq`, `at`, `status`, `usage: { inputTokens, outputTokens, totalTokens }`, `durationMs`, `finishedAt`  | `reason`, `startedAt`, `transcriptPath`, `summary`, `error: { code, message }`, `applyStatus`, `budget: { kind, limit, observed }` |
| `apply_started`          | `type`, `planId`, `nodeId`, `attempt`, `graphSeq`, `at`                                                                                             | none                                                                                                                               |
| `apply_finished`         | `type`, `planId`, `nodeId`, `attempt`, `graphSeq`, `at`, `status`                                                                                   | `reason`, `durationMs`, `filesChanged`, `patchRef`, `conflictRef`, `error: { code, message }`                                      |
| `graph_finished`         | `type`, `planId`, `graphSeq`, `at`, `status`, `counts`, `usage`, `durationMs`, `finishedAt`                                                         | `reason`; `counts` has `total`, `completed`, `failed`, `blocked`, `cancelled`, `budgetExceeded`, `interrupted`                     |
| `graph_interrupted`      | `type`, `planId`, `graphSeq`, `at`, `status` (`interrupted`), `reason` (`process_exit`, `host_termination`, `run_lock_lost`), `counts`, `resumable` | `detectedAt`                                                                                                                       |

Node and apply `reason` fields:

- `reason` for node `failed`: `provider_error`, `tool_error`, `internal_error`,
  `invalid_result`, `max_steps`, `worktree_creation_failed`, or
  `execution_root_failed`.
- `reason` for node `blocked`: `upstream_failed`, `upstream_blocked`,
  `upstream_budget_exceeded`, `upstream_apply_conflict`,
  `upstream_apply_failed`, or `upstream_apply_skipped`.
- `reason` for node `budget_exceeded`: `node_tokens`, `node_time`,
  `graph_tokens`, or `graph_time`.
- `reason` for node `cancelled`: `graph_cancelled`.
- `reason` for node `interrupted`: `process_exit`, `host_termination`, or
  `run_lock_lost`.
- `reason` for apply `conflict`: `merge_conflict`, `patch_rejected`, or
  `baseline_drift`.
- `reason` for apply `failed`: `io_error`, `git_unavailable`, or
  `apply_exception`.
- `reason` for apply `skipped`: `node_failed`, `node_blocked`, `node_cancelled`,
  `node_budget_exceeded`, `node_interrupted`, `node_not_completed`,
  `graph_cancelled`, `approval_denied`, or `empty_patch`.

The exact wire `error.code` catalog is #56. The exact patch, conflict, and
worktree reference shapes are #59. The exact record envelope and schema version
are #58.

### 11.3 Ordering guarantees

These are part of the public event contract and are tested directly.

| Id  | Guarantee                                                                                                                                                                          | Tests        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| O1  | `graphSeq` is assigned at commit, starts at 1, and increases by exactly 1. It is the total order for a graph's events.                                                             | EV-04        |
| O2  | `graph_started` is first and precedes every node or apply event. `graph_rejected` stands alone; no node or apply event follows it.                                                 | EV-01, EV-02 |
| O3  | `node_ready` for an attempt precedes its `node_started`. A node that never starts emits no `node_started`.                                                                         | EV-01, SM-04 |
| O4  | Every dependency's `node_finished` and, for an implementer dependency, successful `apply_finished` precede the dependent's `node_ready`.                                           | EV-01, SP-01 |
| O5  | If `node_started` was emitted for an attempt, it precedes that attempt's `node_finished`. Exactly one `node_finished` is emitted per attempt, including attempts that never start. | EV-01, SM-04 |
| O6  | `node_finished` with `completed` precedes any `apply_started` for that node. `apply_started` precedes `apply_finished`.                                                            | EV-01, EV-03 |
| O7  | An implementer emits exactly one `apply_finished` per attempt, except `not_applicable` cases where no apply event is emitted.                                                      | EV-03, SM-04 |
| O8  | `graph_cancel_requested` precedes every terminal node or apply event caused by that cancellation.                                                                                  | EV-01, CN-04 |
| O9  | `graph_finished` is the last event of a finalized graph. No event follows it. `graph_interrupted`, when emitted, is the last recovery event.                                       | EV-02, SM-04 |
| O10 | Events from concurrent nodes may interleave, but the per-node and dependency orders above always hold; consumers must not assume plan order.                                       | EV-01, SP-07 |
| O11 | An event is emitted only after its state change is committed. A crash may lose the event and the state together; it cannot publish a state that never existed.                     | EV-04, CR-04 |
| O12 | Reconstruction events for an interrupted graph are appended after the last durable event with fresh `graphSeq` values and never rewrite historical events.                         | EV-07, CR-04 |

The scheduler serializes event emission in one recorder. This is why a total
order exists even though child Runs are concurrent. The engine does not promise
a fixed interleaving of independent nodes: a property test must accept any
interleaving that satisfies O1 through O12.

### 11.4 stream-json, session, and TUI mapping

| Event                    | stream-json                                      | Session record (#58)                 | TUI effect                                                                |
| ------------------------ | ------------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------- |
| `graph_started`          | One JSON object, unchanged                       | `plan_started` record                | Create the graph panel, show running and budgets.                         |
| `graph_rejected`         | One JSON object, unchanged                       | `plan_rejected` record               | Show rejection; no graph panel nodes.                                     |
| `graph_cancel_requested` | One JSON object, unchanged                       | Cancellation intent persisted by #58 | Mark graph as cancelling; disable start indicators.                       |
| `node_ready`             | One JSON object, unchanged                       | May be derived on reconstruction     | Mark the node row ready.                                                  |
| `node_started`           | One JSON object, unchanged                       | `node_started` record                | Start duration and token display; show subagent type.                     |
| `node_finished`          | One JSON object, unchanged                       | `node_finished` record               | Set status, duration, tokens, failure reason, transcript, apply badge.    |
| `apply_started`          | One JSON object, unchanged                       | `apply_started` record               | Show apply in progress for the implementer row.                           |
| `apply_finished`         | One JSON object, unchanged                       | `apply_finished` record              | Show applied, conflict, failed, or skipped with reason and files changed. |
| `graph_finished`         | One JSON object, then the `result` record        | `graph_finished` record              | Freeze the panel and show the deterministic graph summary.                |
| `graph_interrupted`      | Recovery output when a process is reconstructing | Interruption record per #58          | Show interrupted banner and resume availability.                          |

The record column uses #58's record-name vocabulary. This document fixes the
status values and ordering those records must carry; #58 owns their schema,
schema version, and reader behavior.

The final stream-json `result` object carries the graph result shape owned by
#56, including per-node envelopes, usage, transcript pointers, apply outcomes,
and the bounded summary. Event summaries are bounded independently so no single
event can blow up the orchestrator context.

## 12. Test mapping

### 12.1 Test families

| Family         | Kind                     | Proposed suite name              | Primary seam / stage                            |
| -------------- | ------------------------ | -------------------------------- | ----------------------------------------------- |
| `validation`   | Conformance              | `graph-validation.conformance`   | `runAgent` with `task_plan`; Stage 1            |
| `lifecycle`    | Model-based conformance  | `graph-lifecycle.conformance`    | State-machine model plus events; Stages 1 and 2 |
| `scheduler`    | Property-based           | `graph-scheduler.property`       | `runAgent` with scripted providers; Stage 2     |
| `failure`      | Conformance              | `graph-failure.conformance`      | `runAgent`, workspace outcome; Stage 2          |
| `budget`       | Conformance              | `graph-budget.conformance`       | `runAgent`, scripted usage; Stage 2             |
| `cancel`       | Conformance              | `graph-cancel.conformance`       | `runAgent`, abort signal; Stage 2               |
| `isolation`    | Integration              | `graph-isolation.integration`    | Worktree manager and workspace outcome; Stage 4 |
| `apply`        | Integration              | `graph-apply.integration`        | Applied workspace, conflict artifacts; Stage 5  |
| `crash-resume` | Conformance and fixtures | `graph-crash-resume.conformance` | Session reader and resume; Stages 3 and 7       |
| `events`       | Golden and conformance   | `graph-events.conformance`       | Event stream and stream-json; Stage 6           |
| `tui`          | Component                | `graph-panel.component`          | TUI graph panel; Stage 6                        |
| `eval`         | Offline eval             | `evals` graph scenarios          | Eval harness; Stages 2 and 7                    |

### 12.2 Test ids

| Id      | Family       | What it must assert                                                                                                                 |
| ------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| SM-01   | lifecycle    | Every legal node, apply, and graph transition is accepted and produces the documented status and event.                             |
| SM-02   | lifecycle    | Every forbidden transition is rejected; terminal statuses never change.                                                             |
| SM-03   | lifecycle    | Graph terminal precedence matches section 3.3 for all combinations of completed, failed, blocked, cancelled, and interrupted facts. |
| SM-04   | lifecycle    | One terminal node event per attempt, one terminal graph event per run, no events after finalization.                                |
| SP-01   | scheduler    | For any generated DAG, dependencies precede starts and implementer dependencies have successful applies first.                      |
| SP-02   | scheduler    | Active read-only nodes never exceed three.                                                                                          |
| SP-03   | scheduler    | Implementer exclusivity holds across child Run and apply; no read-only node overlaps either.                                        |
| SP-04   | scheduler    | FIFO/no-overtaking, writer anti-starvation, and apply-first ordering hold for arbitrary ready-set arrival orders.                   |
| SP-05   | scheduler    | No `node_started` or `apply_started` occurs after cancellation takes effect.                                                        |
| SP-06   | scheduler    | Every node attempt reaches a terminal status or quiescent interruption; the graph cannot stall.                                     |
| SP-07   | scheduler    | Terminal classification is deterministic across valid event interleavings.                                                          |
| SP-08   | scheduler    | Reservations never exceed the graph token allowance at admission; unused reservations are released exactly once.                    |
| VC-01   | validation   | Duplicate ids are rejected.                                                                                                         |
| VC-02   | validation   | Unknown dependency ids are rejected.                                                                                                |
| VC-03   | validation   | Self-dependencies are rejected.                                                                                                     |
| VC-04   | validation   | Cycles are rejected.                                                                                                                |
| VC-05   | validation   | Unknown subagent types are rejected.                                                                                                |
| VC-06   | validation   | Empty prompts are rejected.                                                                                                         |
| VC-07   | validation   | Node-count and prompt-size caps are rejected.                                                                                       |
| VC-08   | validation   | All validation problems are reported together.                                                                                      |
| VC-09   | validation   | No child starts, no graph record, no budget use, and no workspace mutation on rejection.                                            |
| VC-10   | validation   | Implementer nodes in plan mode are rejected at preflight.                                                                           |
| VC-11   | validation   | Non-git implementer graphs are rejected by default; the #59 opt-in is explicit and warned.                                          |
| VC-12   | validation   | A second `task_plan` while a graph is active is rejected; the active graph is unaffected.                                           |
| FL-01   | failure      | Terminal provider errors mark only the node and its downstream; independent branches continue.                                      |
| FL-02   | failure      | Terminal tool or engine errors mark the node failed; ordinary tool errors remain tool results.                                      |
| FL-03   | failure      | Missing, invalid, or absent `submit_result` and step-limit exhaustion fail the node deterministically.                              |
| FL-04   | failure      | Worktree or execution-root failure is `ready` to `failed` with no `node_started`.                                                   |
| FL-05   | failure      | Incomplete baseline capture rejects the graph before any node starts.                                                               |
| FL-06   | failure      | A failure blocks only downstream nodes; their reason identifies the failed upstream.                                                |
| FL-07   | failure      | Unrelated branches run to completion after another branch fails.                                                                    |
| FL-08   | failure      | Zero completed nodes gives `failed`; one or more completed nodes gives `partial`.                                                   |
| BG-01   | budget       | Node token exhaustion returns `budget_exceeded` with the partial result and releases the unused reservation.                        |
| BG-02   | budget       | Node time exhaustion returns `budget_exceeded` with the partial result and aborts promptly.                                         |
| BG-03   | budget       | Graph token exhaustion marks every unstarted node `budget_exceeded` and lets admitted nodes finish.                                 |
| BG-04   | budget       | Graph time exhaustion marks every unstarted node `budget_exceeded` and lets admitted nodes finish.                                  |
| BG-05   | budget       | Concurrent admissions cannot oversubscribe the graph token allowance.                                                               |
| BG-06   | budget       | Owed applies settle after exhaustion; an apply is not abandoned mid-flight.                                                         |
| BG-07   | budget       | Exhaustion returns a structured graph result, not an exception; classification follows section 8.3.                                 |
| BG-08   | budget       | Unused reservations enable later work when they are released; full time allowance is required for admission.                        |
| CN-01   | cancel       | Pending and ready nodes become `cancelled` without starting.                                                                        |
| CN-02   | cancel       | Running read-only and implementer nodes abort to `cancelled` with partial usage preserved.                                          |
| CN-03   | cancel       | Completed nodes and their results are preserved through cancellation.                                                               |
| CN-04   | cancel       | No starts occur after the request, including a same-tick readiness race.                                                            |
| CN-05   | cancel       | A pending apply is skipped; a running apply settles; the workspace is never half-applied.                                           |
| CN-06   | cancel       | Cancellation precedence and the final `cancelled` result match section 3.3; a settled graph is not relabeled.                       |
| IS-01   | isolation    | Baseline capture completeness is checked and failure rejects the plan.                                                              |
| IS-02   | isolation    | Worktree creation, reuse, and failure cleanup produce the documented node outcome without leaking debris.                           |
| IS-03   | isolation    | Tools, shell cwd, transcripts, and checkpoints resolve inside the implementer root; non-git behavior fails closed.                  |
| AP-01   | apply        | A clean apply lands in dependency order and releases dependents.                                                                    |
| AP-02   | apply        | Merge conflicts preserve worktree, patch, and diff context; dependents block; no auto-resolution.                                   |
| AP-03   | apply        | Baseline drift becomes a `baseline_drift` conflict and blocks dependents.                                                           |
| AP-04   | apply        | Apply I/O failure becomes `failed`, distinct from `conflict`, and blocks dependents.                                                |
| AP-05   | apply        | Ask-mode denial skips apply; auto-mode creates the safety checkpoint before applying; both follow #59.                              |
| AP-06   | apply        | Apply ordering and implementer exclusivity hold; applied work is never reapplied.                                                   |
| AP-07   | apply        | Rollback is recorded as an audit action without inventing a new apply status or changing the node status.                           |
| CR-01   | crash-resume | A crash during a read-only node reconstructs `interrupted` and never `completed`.                                                   |
| CR-02   | crash-resume | A crash during an implementer child Run reconstructs `interrupted`; the old worktree is preserved per #58/#59.                      |
| CR-03   | crash-resume | A crash during apply normalizes to pending or conflict per #58; resume either reapplies safely or surfaces a conflict.              |
| CR-04   | crash-resume | Half-written or contradictory records fail closed to `interrupted`; no fabricated completion.                                       |
| CR-05   | crash-resume | Run-lock loss or a stale lock reconstructs interruption and does not allow two graphs.                                              |
| CR-06   | crash-resume | Resume preserves completed and applied nodes, reruns only interrupted nodes, and never retries failed nodes.                        |
| CR-07   | crash-resume | Interrupted graph status and precedence match sections 3.3 and 3.4.                                                                 |
| EV-01   | events       | Per-node event sequence and dependency ordering match section 11.3.                                                                 |
| EV-02   | events       | `graph_started`/`graph_rejected` behavior and exactly one final graph event.                                                        |
| EV-03   | events       | Apply events occur only after completed implementers and exactly once per attempt.                                                  |
| EV-04   | events       | `graphSeq` is contiguous, monotonic, and matches commit order.                                                                      |
| EV-05   | events       | stream-json emits graph events and the final result with the #56 shape.                                                             |
| EV-06   | tui          | The TUI graph panel renders status, duration, tokens, reason, apply badge, and transcript pointer from the events.                  |
| EV-07   | events       | Session records reconstruct the same statuses and never rewrite history; unknown records remain tolerable.                          |
| EVAL-01 | eval         | An offline graph scenario covers validation, a mid-graph failure, a cancellation, and a conflict end to end.                        |
| EVAL-02 | eval         | A small live graph scenario runs against a real OpenAI-compatible provider for the release gate (#61).                              |

### 12.3 Transition coverage

The `Tests` column of the node, apply, and graph transition tables is the
per-transition mapping. `SM-01` and `SM-02` are the exhaustive model tests; the
other ids are the behavioral tests that pin the externally visible consequence.
A new transition or status cannot merge without adding a row here and a covering
test id. Failure-injection scenarios required by Stage 7 reuse the same ids and
run them through the eval harness.

## 13. Coordination with companion tickets

| Owner | Owns                                                                                                                                          | This document depends on                                                              |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| #56   | Plan and node schema, protocol version, validation error object, graph result, stable error codes, caps.                                      | `planId`, node ids/types/dependencies, error `code`, bounded summaries.               |
| #58   | Session record schema, schema version, attempt numbering, reader reconstruction, resume algorithm, durable cancellation intent.               | Status values, event order, interrupted classification, apply recovery normalization. |
| #59   | Baseline capture, worktree lifecycle, apply mechanics, drift detection, conflict artifacts, approvals, checkpoints, rollback, non-git opt-in. | Apply statuses, gating on apply success, `empty_patch` and reason vocabulary.         |
| #60   | Threat model, path escape, approval bypass, plan injection, worktree escape.                                                                  | No status or event changes.                                                           |
| #61   | Evaluation matrix, offline and live scenarios, golden expectations.                                                                           | Test ids and event-order guarantees.                                                  |
| #62   | ADR-0015, glossary additions, design review.                                                                                                  | This state machine as the accepted source of truth.                                   |

The existing `task` tool keeps its schema, behavior, result shape, and
single-node scheduling. This document does not change `task`; the graph engine
is additive.

## 14. Decisions recorded by this document

1. **Apply is orthogonal to node completion.** A node can be `completed` with
   apply `conflict`, `failed`, or `skipped`. No node status such as `conflict`
   exists; issue #54's wording "marks the node `conflict`" is superseded by the
   #57 apply dimension and RFC invariant I9.
2. **Graph finalization counts completed subagents, not landed changes.** A
   graph with a completed implementer whose apply conflicted is `partial`, not
   `failed` or `completed`.
3. **`failed` means no node completed.** A graph with any completed node and a
   non-successful remainder is `partial`. This is the simplest deterministic
   split and makes graph status directly readable from node facts.
4. **Cancellation is effective, not merely requested.** It must sweep and
   finalize; a request that races with an already-settled graph is a no-op.
   Crash after a request yields `interrupted` with resume action `cancel`.
5. **Interruption is absence of a valid finalization.** It never competes with
   `partial` or `failed`; the engine fails closed rather than fabricating a
   terminal result from partial records.
6. **Budget admission uses full-allowance, full-timeout reservation.** A node
   starts only if the graph can fund its entire node allowance and its entire
   timeout. Unused token reservation is released on completion. Applies for
   already-completed implementers settle after exhaustion because they consume no
   model tokens.
7. **Graph budget exhaustion before any completion is `failed`; after at least
   one completion it is `partial`.** Unstarted nodes become `budget_exceeded`
   without a blocked cascade.
8. **Implementer exclusivity includes the apply phase.** It prevents read-only
   observers from seeing a workspace while it is being mutated or awaiting a
   landing decision.
9. **A running apply is not cancelled mid-flight.** Cancellation lets it settle
   to `applied`, `conflict`, or `failed`; only a pending apply is skipped.
10. **Empty-patch skip is a success.** `skipped(empty_patch)` satisfies
    dependents and can still yield a `completed` graph. Every other skip blocks.
11. **A graph and `task` share the Run's delegation gate.** An implementer
    graph node and a `task` implementer are mutually exclusive; read-only graph
    nodes and read-only `task` calls share the read-only cap. The graph does not
    create a second scheduler, so exclusivity and fairness hold across both
    delegation surfaces.

## 15. References

- Parent spec: #54
- Stage 0 tickets: #55 RFC, #56 protocol, #57 this document, #58 persistence,
  #59 isolation and apply, #60 threat model, #61 evaluation, #62 ADR and review
- Module RFC: `docs/design/delegation-engine.md`
- ADR-0011: subagent task contract and transcripts
- ADR-0012: session continuity, compaction, and resume
- ADR-0013: prepared tool calls and module boundaries
- Glossary: Delegation plan, Delegation node, Delegation graph, Graph result,
  Worktree baseline, Apply conflict, Blocked node
