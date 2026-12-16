# Delegation Engine Stage 2 implementation design

- Status: approved 2026-12-16 (grilling rounds 1–3). Parent spec: #54. Stage 1: [delegation-stage-1](./delegation-stage-1.md).
- Scope: concurrent admission (read-only ≤3, one exclusive implementer), FIFO/no-overtaking fairness, graph token and time budgets, and cancellation under concurrency.
- Normative contracts: [protocol](./delegation-protocol.md), [state machines](./delegation-state-machine.md) (S1–S12, ledger, F-10/F-11, CN-*), [persistence](./delegation-persistence.md), and [ADR-0017](../adr/0017-concurrent-admission-and-graph-budgets.md). This document owns implementation seams only.
- Non-goals: graph events/TUI/stream-json (Stage 6), durability and resume (Stage 3), worktrees/apply (Stages 4–5), provider/tool failure-code taxonomy, configurable concurrency.

## Module map

```text
packages/core/src/delegation/
  scheduler.ts    pure admission decision over a snapshot
  budget.ts       graph token ledger and admission deadline
  graph-engine.ts concurrent loop, in-flight tracking, records, result
  graph-state.ts  + markUnstartedBudgetExceeded(dimension)
  delegation-scheduler.ts (../)  lease-based acquire/release shared with `task`
  runtime.ts      routes the lease
packages/tools/src/delegation.ts  accepts a pre-acquired lease per node
packages/tools/src/task-plan.ts   passes graph budget config through execution
packages/core/src/config.ts       delegation.graphMaxTokens / graphTimeoutMs
packages/core/src/delegation/records.ts  plan_started.budgets
```

`task` keeps its schema, behavior, and results; only its internal scheduler handle moves to
`acquire`/`release`.

## Admission

A snapshot has: plan nodes and states, in-flight node kinds, the token ledger, the graph
deadline, and the parent signal. `scheduler.ts` returns an ordered admission list plus a
waiting or exhaustion conclusion; it performs no I/O.

- Cancellation is checked before every admission; after the abort takes effect no node starts.
- Candidates are `ready` nodes in plan position order; the head is the earliest.
- An implementer head admits only when no read-only node is in flight; it then runs alone.
- A read-only head admits while `inFlightReadOnly + admissions < 3`; later read-only nodes admit
  in plan order. A node that cannot be admitted for capacity or budget stops later admissions
  within the same class (no overtaking).
- The token gate requires `available >= nodeAllowance`. The time gate requires
  `now + nodeTimeout <= deadline`, checked twice: at decision time and immediately before
  the child starts.
- An admission acquires the shared delegation gate lease for the node's kind **before**
  `startNode`; the node is `running` only while it holds capacity, so node timings exclude
  queueing. The lease is released on every termination path.
- A child's settlement is its terminal instant: it stamps `finishedAt`/`durationMs` and
  releases the lease. The apply pass only moves statuses and records, so batching lag never
  inflates a node's timing or holds capacity.

Completion events are batched: after a settlement wakes the loop, one event-loop turn lets
every child that finished in the same turn mark itself; the loop then applies all of them in
plan position order (status, records, blocked propagation) before one new admission decision.
Identical outcomes therefore produce identical statuses and record order.

## Graph budget

- Limits: `graphMaxTokens` (default 500,000) and `graphTimeoutMs` (default 1,800,000), from
  configuration or `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS` /
  `MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS`; both must be positive integers. The model cannot
  supply them.
- Node allowance: `subagents.maxTokens`; node timeout: `subagents.timeoutMs`.
- Ledger: `reserved` (full allowance of admitted, non-terminal nodes) and `consumed`
  (observed usage of terminal nodes); `available = limit - consumed - reserved`. Admission
  reserves, termination charges observed usage and releases the reservation. Observational
  overshoot may push `available` below zero; it is not clamped, and admission only tests
  `available >= allowance`.
- Token exhaustion is declared only when an otherwise admissible node cannot be funded and no
  in-flight node remains that could release a reservation. Time exhaustion is immediate when
  a full node allowance no longer fits before the deadline.
- On exhaustion, every unstarted node becomes `budget_exceeded` with
  `graph_budget_exceeded` and `details.dimension: "tokens" | "time"` and apply
  `not_applicable`; there is no blocked cascade. `graph-state.markUnstartedBudgetExceeded` owns the transition and sets
  `reason: graph_tokens | graph_time`.
- The deadline starts at acceptance, before `plan_started`; `plan_started` records
  `budgets: { tokens, timeMs }`.

## Cancellation

- The engine waits on completions raced with the parent abort. Once aborted it admits nothing,
  drains every in-flight node (`allSettled`), records each as `cancelled` with its partial
  usage, transcript, and evidence, then cancels every unstarted node and finalizes.
- Each settlement commits as it is applied: a node whose terminal status already committed
  keeps it, while a settlement that is still `running` when the abort is observed is
  relabeled `cancelled` and left to the sweep. Cancellation therefore depends on the node's
  state at the abort, not on when its promise resolved.
- A genuinely completed node is preserved. Cancellation wins over a failure or budget outcome
  for work still running when the abort is observed. An abort after all work is terminal is
  a no-op.
- A capacity lease is released at settlement; an admission lease taken for a node that aborts
  before it starts is released before the sweep. Settlement promises never reject, and the
  drain uses `allSettled`, so a broken child cannot leave an unhandled rejection.
- No settlement timeout is introduced; child Runs already observe the parent signal. Stage 3
  owns durable cancellation intent and crash-time semantics.

## Engine and result

- The loop decides, starts, races, batches, and finalizes; `graph-state` owns every status
  change, including exhaustion and cancellation sweeps.
- Result and record schemas are unchanged except `plan_started.budgets` and the new stable
  error code; capacity only changes how many entries are `running` at once.
- Finalization follows the existing precedence. An unexpected engine failure still returns a
  terminal result and writes no `graph_finished`.

## Test seams

| Layer       | Seam                                      | Coverage                                               |
| ----------- | ----------------------------------------- | ------------------------------------------------------ |
| Scheduler   | pure decision over a snapshot             | capacity, exclusivity, no overtaking, gates, cancel    |
| Budget      | ledger + deadline                         | reserve/charge/release, overshoot, both exhaustions    |
| Engine      | deferred executors, fake clock, fake sink | concurrency, batching, blocking, cancellation, records |
| Tool / eval | scripted providers through `runAgent`     | overlap peak, order, statuses, budgets                 |
| Property    | random graphs, capacities, outcomes       | invariants and determinism                             |

## Ticket map

| #   | Issue | Ticket                                     | Blocked by | Outcome                                                                |
| --- | ----- | ------------------------------------------ | ---------- | ---------------------------------------------------------------------- |
| 1   | #84   | Lease-based shared delegation gate         | —          | Lease seam; graph wiring lands in #86                                  |
| 2   | #85   | Graph budgets and exhaustion semantics     | —          | Token/time limits, records, stable code                                |
| 3   | #86   | Concurrent admission and fairness          | #84, #85   | Pure `delegation/scheduler.ts`, shared-gate leases, plan-order batches |
| 4   | #87   | Cancellation under concurrency             | #86        | Batch-sampled cancellation, partial evidence, lease release            |
| 5   | #88   | Stage 2 conformance gate and alpha release | #86, #87   | Evidence, docs, `0.2.0-alpha.1`                                        |
