# ADR-0017: Concurrent admission, graph budgets, and the shared delegation gate

- Status: accepted. Date: 2026-12-16. Extends [ADR-0015](0015-delegation-engine.md) and [ADR-0016](0016-delegation-protocol-bounds.md).
- Context: Stage 2 replaces Stage 1's one-node-at-a-time loop with bounded concurrency and adds
  graph-level token and time budgets. Three questions had real alternatives: which component
  owns capacity, whether a graph-budget refusal gets its own stable code, and how cancellation
  settles in-flight children.

## Decision

1. **Lease-based shared gate.** `DelegationScheduler.acquire(kind)` returns a lease whose
   idempotent `release()` returns that capacity. The engine acquires the node's kind before
   marking it `running` and releases on every termination path; a node is `running` only
   while it holds capacity. The graph and `task`
   share one gate, so read-only work never exceeds three and an implementer never overlaps
   read-only work across both tools.
2. **Pure admission and ledger.** A pure scheduler decides admissions from a snapshot (states,
   in-flight kinds, ledger, deadline, signal); a pure ledger holds reserved and consumed
   tokens. The engine only sequences I/O, batches same-tick completions in plan order, and
   writes records. Deterministic decisions stay testable without clocks or providers.
3. **Reserve full, charge observed.** Admission reserves the node's full token allowance;
   termination releases it and charges observed usage. Observation may overshoot, so
   `available` may go negative and is not clamped. Token exhaustion requires that no in-flight
   node could still release a reservation; time exhaustion is immediate when a full node
   allowance no longer fits before the deadline.
4. **One new stable code.** A node that never starts because the graph budget is exhausted is
   `budget_exceeded` with `graph_budget_exceeded` and `details.dimension`. A node exhausting its
   own budget keeps `node_budget_exceeded`. The two facts differ for the model and for audit.
5. **Cancellation drains.** After abort, the engine admits nothing, awaits every in-flight
   settlement, records cancelled nodes with their partial usage, then cancels unstarted nodes
   and finalizes. No settlement timeout; durability and crash semantics stay in Stage 3.

## Alternatives considered

- Engine-owned counters with child Runs queueing inside the gate: simpler, but `running` would
  include queue waiting, node timings would be wrong, and capacity would have two truths.
- Reusing `node_budget_exceeded` with a scope detail: fewer codes, but conflates "this node used
  its allowance" with "the graph could not fund a start".
- Killing admitted nodes when graph time expires: simpler finalization, but contradicts the
  admission-deadline model and destroys partial results the model may need.
- Abort without draining: faster cancellation, but loses partial usage/transcripts and risks
  unhandled settlements.

## Consequences

- Capacity, statuses, and timings have one source of truth; `task` behavior is unchanged.
- A cancellation's latency is bounded by how quickly child Runs observe the abort.
- Graph budgets are configuration-only; plans and prompts cannot raise them.
- A node the graph budget never admits has no apply phase and reports
  `not_applicable`, even when it is an implementer.
- The ledger is an internal accounting device, not a billing record; overshoot is visible in
  `available`, not clamped.
- Stage 3 must persist cancellation intent and reconcile a crash during the drain.

## References

[Stage 2 design](../design/delegation-stage-2.md), [protocol v1](../design/delegation-protocol.md),
[state machines](../design/delegation-state-machine.md), [evaluation](../design/delegation-evaluation.md),
[GLOSSARY.md](../../GLOSSARY.md).
