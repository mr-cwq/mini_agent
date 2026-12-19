# Delegation Engine RFC

- Draft for the Stage 0 design gate. Owner: #55. Parent spec: #54. Date: 2026-12-16. Companions: #56 protocol, #57 state machines, #58 persistence/resume, #59 isolation/apply, #60 threat model, #61 evaluation, #62 ADR/glossary.

## Context

Read this first before changing the Delegation Engine: it is the architecture contract and index. Details live in [protocol v1](./delegation-protocol.md), [state machines](./delegation-state-machine.md), [persistence/resume](./delegation-persistence.md), [isolation/apply](./delegation-isolation-apply.md), and the [threat model](./delegation-threat-model.md).

## Summary

The engine turns the one-at-a-time `task` tool into an immutable, dependency-aware graph of typed subagent runs with bounded concurrency, per-node permissions, durable lifecycle, isolated implementer worktrees, deterministic apply/conflict semantics, and observable results. The model-facing entry point is the versioned `task_plan` tool; `task` keeps its exact schema, behavior, and result shape. Delivery is one v0.2.0 module program across eight stages, with alpha, beta, and final releases.

Goals: explicit DAG plans; fair bounded concurrency; real implementer isolation and deterministic landing; durable inspectable graphs; observable graph/node state; compatibility with `task`, sessions, config; versioned protocol; conformance, failure-injection, cross-platform, and live-eval coverage. Non-goals: new providers, general context-engine redesign, MCP/web/hooks/memory, nested delegation >1, in-flight mutation, automatic conflict resolution, parallel unisolated implementers, web/IDE UI, cross-version migration beyond additive records, model-quality scoring.

## Module boundary

**Public:** `task_plan` contract (immutable plan in, bounded graph result out, structured validation errors); first-class graph/node lifecycle events; graph result (per-node status, applyStatus, bounded envelope, usage, timing, transcript pointer, error, deterministic summary); explicit `graph resume <planId>` (loading a session never resumes implicitly); durable plan/node/apply/graph records in readable session history.

**Private:** validation internals, single-graph lease, ready-set scheduler/fairness/ledger, child-Run context, worktree manager/baseline/cleanup, apply engine/rollback, session reader/writer, transcript layout. Private surfaces may change within a stage if public surfaces and invariants hold.

**Composition:** the engine composes the existing Run context, permission policy, approvals, subagent execution, sessions, checkpoints, and compaction; it does not own provider selection, context budgeting, or the general permission model, and applies them per node. `task` remains the single-node adapter; subagents never receive `task_plan`; the engine never grants a node more permission than the parent Run has.

## Invariants

| Id  | Invariant                                                             | Consequence                                                     |
| --- | --------------------------------------------------------------------- | --------------------------------------------------------------- |
| I1  | A plan is immutable once accepted.                                    | Adaptation means another plan, not mutation.                    |
| I2  | Plan ids are engine-generated.                                        | Forged/reused identities cannot corrupt audit or resume.        |
| I3  | One graph is active per Run.                                          | No two schedulers contend for workspace, budgets, or approvals. |
| I4  | Nesting depth is one.                                                 | A subagent cannot delegate further.                             |
| I5  | Every node passes the parent Run's permission policy.                 | Execution never widens permissions.                             |
| I6  | A node starts only when every dependency has completed.               | Ordering is not advisory.                                       |
| I7  | Implementer nodes are exclusive.                                      | No concurrent writers.                                          |
| I8  | A dependent of an implementer starts only after its apply succeeds.   | Dependents see the real applied state.                          |
| I9  | `completed` means the subagent finished, not that changes landed.     | `applyStatus` is a separate visible fact.                       |
| I10 | Graph results stay bounded and are never truncated into invalid JSON. | The model gets usable evidence and pointers.                    |
| I11 | Graph records are append-only and read tolerantly.                    | A crash cannot fabricate completion.                            |
| I12 | Only interrupted graphs can resume.                                   | Terminal failures are not silently retried.                     |
| I13 | Isolation is real or the graph is rejected.                           | The engine never pretends isolation exists.                     |
| I14 | The engine never resolves apply conflicts automatically.              | A conflict stops for review.                                    |
| I15 | Nodes, prompts, transcripts, budgets, and concurrency are bounded.    | A plan cannot exhaust the machine or context.                   |
| I16 | Status transitions are deterministic and documented.                  | TUI, tests, records, and the model see one truth.               |
| I17 | `task`, old sessions, and additive configuration keep working.        | The module is additive, not a reset.                            |

## Lifecycle

1. **Submit** `task_plan` (read-only) acquires the Run's single graph lease.
2. **Validate** all errors at once; plan-mode preflight; for implementers, baseline and worktree availability before any node starts.
3. **Admit** start the graph record, compute the ready set, then **run** read-only nodes up to capacity or an exclusive implementer in its own execution root.
4. **Complete/apply** record envelope, usage, timing, transcript, status; an implementer then runs patch, drift check, approval (ask) or safety checkpoint (auto), and three-way apply; dependents become ready only on success.
5. **Terminate/resume** to `completed`, `partial`, `failed`, `cancelled`, or `interrupted`, with result and summary recorded. Only an `interrupted` graph resumes: completed nodes and applied changes are preserved; read-only nodes restart from scratch; implementers take a clean baseline while preserving the old worktree; an interrupted apply recovers from checkpoint or becomes a conflict.

## Fixed interfaces

- A plan carries `protocolVersion: 1`, an engine-generated plan id, and a node list; a node carries id, subagent type, prompt, dependency ids.
- A graph result carries plan id, graph status, counts, usage, timings, bounded summary, and one entry per node with status, applyStatus, bounded envelope, usage, transcript pointer, and structured error.
- Validation failures are tool errors with stable codes listing every problem. A second `task_plan` while active is a tool error, not a queue. `task` is untouched.
- Status/event names are owned by #57; `completed` and `applied` are distinct facts. Record schema/resume are owned by #58. Worktree/apply algorithm is owned by #59: baseline is HEAD plus tracked working-tree changes plus untracked files; landing is patch-based three-way apply; drift is checked before apply; isolation fails closed.
- **Baseline chain:** "from the same baseline" means the baseline in force at node start: the graph baseline for the first implementer, plus prior applies for later ones. This follows from I8.

## Delivery plan

| Stage                                  | Outcome                                                                                                 | Release gate                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0 RFC/design gate                      | Architecture, protocol, state machine, persistence, isolation/apply, threat model, evaluation accepted. | #62 closes; Stage 1 may start.                       |
| 1 Protocol, validation, sequential     | `task_plan` validates and runs in dependency order; result and first records.                           | CI green; validation/ordering conformance.           |
| 2 Concurrent scheduler and failure     | Read-only parallelism, implementer exclusivity, fairness, cancellation, budgets, blocked propagation.   | `0.2.0-alpha.1`; property/failure tests green.       |
| 3 Durability, crash recovery, resume   | Records reconstruct; interrupted graphs inspectable and resumable.                                      | Crash/restart and old-session tests green.           |
| 4 Implementer isolation                | Each implementer runs in its own worktree; non-git behavior explicit.                                   | Windows/Linux isolation tests green.                 |
| 5 Apply, conflict, rollback            | Changes land in dependency order or stop as reviewable conflicts.                                       | `0.2.0-beta.1`; apply/conflict/rollback tests green. |
| 6 Result composition and observability | Bounded handoff, summary, stream-json events, TUI graph panel.                                          | Event/summary/TUI tests green.                       |
| 7 Hardening and release                | Graph GC, failure injection, crash/performance/security conformance, live graph eval, docs, release.    | `0.2.0` with module DoD (delivered).                 |

## Compatibility

`task` schema/behavior/result/prompts unchanged. `task_plan` is additive and versioned; future revisions are additive or explicitly migrated. New session records are additive; unknown record types are ignored with a warning and old sessions stay readable. New configuration is additive; non-git implementer graphs require explicit opt-in. `graph resume` and the TUI equivalent are additive. Existing approval scopes and checkpoint behavior remain; graphs add attribution and apply approval, not a parallel permission system.

## Open

Whether a live `task_plan` can return `interrupted` and how it is surfaced (#58). Resolved in Stage 7: conflict-artifact/transcript retention and GC via the explicit `graph gc` command; live-graph scenario and release evidence via manual `live-graph` (EVAL-02); TUI panel layout/keyboard delivered in Stage 6. Stage 7 is complete; parent #54 closes with the `0.2.0` release.

## Definition of Done

Stages 1–7 merged and CI green on Windows and Linux; conformance/failure-injection covers validation, scheduling, failure, cancellation, budgets, resume, isolation, apply, conflict, events; a live graph eval ran against an OpenAI-compatible provider; `task` compatibility and old-session load pass; worktree/apply work cross-platform or the limitation is documented and fails closed; RFC, ADR-0015, glossary, CLI/config/architecture docs, release notes, and migration notes are complete; no open v0.2.0 implementation issues.

## References

- [Protocol v1](./delegation-protocol.md), [state machines and failure matrix](./delegation-state-machine.md), [persistence and resume](./delegation-persistence.md), [isolation and apply](./delegation-isolation-apply.md), [threat model](./delegation-threat-model.md), [evaluation matrix](./delegation-evaluation.md), [design review](./delegation-design-review.md).
- ADR-0011 (subagent task contract), ADR-0012 (session continuity/compaction/resume), ADR-0013 (prepared tools/module boundaries), ADR-0014 (distribution/eval), ADR-0015 (Delegation Engine).
- Glossary: Delegation plan, Delegation node, Delegation graph, Graph result, Worktree baseline, Apply conflict, Blocked node.
