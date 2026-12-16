# Delegation Engine design review

- Status: accepted. Stage 0 design gate (#62); Stage 1 outcome recorded below (#76).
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

| Area        | Question                                                                                             | Outcome |
| ----------- | ---------------------------------------------------------------------------------------------------- | ------- |
| Boundary    | Is one active graph per Run, depth 1, and `task` compatibility explicit?                             | Pass    |
| Protocol    | Are plan identity, limits, validation, result caps, and `isError` semantics unambiguous?             | Pass    |
| States      | Are graph/node/apply statuses orthogonal, transitions closed, and terminal precedence deterministic? | Pass    |
| Scheduling  | Are dependency gating, caps, fairness, cancellation, and budget reservation specified?               | Pass    |
| Failure     | Does every failure map to a node/apply/graph outcome and a test?                                     | Pass    |
| Persistence | Can the reader reconstruct completed/interrupted/apply-running graphs without tool text?             | Pass    |
| Resume      | Are terminal refusals, restart policies, and apply recovery deterministic?                           | Pass    |
| Isolation   | Is the baseline verifiable, dirty-workspace safe, and non-git fail-closed?                           | Pass    |
| Apply       | Is landing staged, drift-checked, approval-gated, conflict-preserving, and rollback-audited?         | Pass    |
| Security    | Are trust boundaries, path/permission/resource threats, and residual risk recorded?                  | Pass    |
| Evaluation  | Does every Stage 0 failure map to a test, with CI/live separation and property invariants?           | Pass    |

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

| Item                                          | Owner               |
| --------------------------------------------- | ------------------- |
| Artifact/transcript retention and GC          | Stage 5/7 (#58/#59) |
| Exact `graph resume` flags and TUI shape      | Stage 3 (#58)       |
| Rollback audit event naming                   | Stage 5 (#57/#58)   |
| Graph budget reset vs accumulate on resume    | Stage 3 (#57)       |
| Approval preview representation for apply     | Stage 5 (#59)       |
| Native Linux worktree/apply CI verification   | Stage 4/5           |
| Live graph determinism and provider variation | Stage 7 (#61)       |
| TUI graph-panel layout and keyboard           | Stage 6             |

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

## Gate decision

Stage 0 is accepted. Stage 1 implemented the `task_plan` protocol, all-at-once
validation, sequential execution, the graph result, and first session records,
and is accepted under the outcome above; Stage 2 may start. The deferred items
above are stage-specific and do not change the Stage 1 contract.
