# Delegation Engine RFC

- Status: draft for the Stage 0 design gate
- Owner ticket: #55
- Parent spec: #54
- Companion tickets: #56 protocol, #57 state machines and failure matrix, #58
  persistence and resume, #59 isolation and apply, #60 threat model, #61
  evaluation matrix, #62 ADR/glossary and design review
- Date: 2026-12-16

## Summary

The Delegation Engine turns the one-at-a-time `task` tool into an immutable,
dependency-aware graph of typed subagent runs. It executes with bounded
concurrency, per-node permissions, a durable lifecycle, isolated implementer
worktrees, deterministic apply and conflict semantics, and observable graph
results.

The model-facing entry point is a new `task_plan` tool. The existing `task` tool
keeps its exact contract. The engine is delivered as the v0.2.0 module program
across eight stages, with alpha, beta, and final releases.

## Problem

mini-agent 0.1 can delegate one bounded task at a time. The orchestrator cannot
express that one task depends on another, that two investigations are
independent and safe to run in parallel, or that a failure should block only its
own downstream work.

The consequences are concrete:

- Large refactors are sequenced by hand through conversation, which is slow and
  fragile.
- A failed subagent can waste unrelated work that could have continued.
- Implementers share one mutable workspace, so concurrent writes are unsafe.
- An interrupted delegation has no durable graph state to inspect or resume.
- The user has no structured view of delegated work in progress or of why a
  delegation stopped.

This is the gap between a multi-agent prototype and a production-grade
multi-agent engine.

## Goals

1. Let the orchestrator submit an immutable plan with explicit node
   dependencies.
2. Execute that plan with correct, fair, bounded concurrency.
3. Isolate implementer worktrees and make landing changes deterministic.
4. Persist the graph so an interrupted run can be inspected and resumed.
5. Make every graph and node state observable through events, results, and the
   TUI.
6. Preserve `task`, existing sessions, and existing configuration.
7. Version the protocol and module boundaries so future capabilities can be
   added without silent breakage.
8. Ship with conformance tests, failure injection, cross-platform coverage, and
   a live graph evaluation.

## Non-goals

- Additional model providers or wire formats.
- A general context-engine redesign beyond the delegation module's bounded
  dependency handoff.
- MCP, web tools, hooks, learned memory, or worktree isolation outside the
  Delegation Engine.
- Nested delegation deeper than one level.
- In-flight graph mutation; adaptation happens by submitting another plan.
- Automatic conflict resolution or semantic merging.
- Parallel implementers without isolation.
- A web UI or IDE surface.
- Cross-version session migration beyond additive records and readable old
  sessions.
- Model-quality scoring or judging subagent answer quality.

## Module boundary

### Public surfaces

These are contracts that other modules, the model, or the user can depend on:

1. **`task_plan` tool contract.** An immutable plan goes in; a bounded graph
   result comes out. Validation failures are structured tool errors.
2. **Graph event protocol.** Graph and node lifecycle events are first-class
   agent events consumed by stream-json, the TUI, session recording, and tests.
3. **Graph result.** Every node's status, apply status, bounded envelope,
   usage, timing, transcript pointer, and error, plus a deterministic graph
   summary.
4. **Resume entry.** An explicit `graph resume <planId>` command and a TUI
   equivalent. Loading a session never resumes a graph implicitly.
5. **Durable session records.** Plan, node, apply, and graph records are part of
   the readable session history.

### Private surfaces

These are implementation details the engine may change without a protocol or
user-facing contract:

- Plan validation internals and error rendering.
- The single-graph lease used to enforce one active graph per Run.
- The ready-set scheduler, fairness policy, and budget ledger.
- The child-Run construction and per-node execution context.
- The worktree manager, baseline fingerprinting, and cleanup.
- The apply engine, patch generation, drift detection, and rollback.
- The session writer, reader reconstruction, and summary builder.
- Transcript layout inside agent state.

Private surfaces may be redesigned inside a stage as long as the public
surfaces and invariants hold.

### Composition with existing modules

- The engine composes the existing Run execution context, permission policy,
  approval model, subagent execution, session persistence, checkpoints, and
  compaction.
- It does not own provider selection, context budgeting, or the general
  permission model. It applies those per node.
- The existing `task` tool remains the single-node adapter. `task_plan` is
  additive.
- Subagents do not receive `task_plan`; nesting depth remains 1.
- The engine never grants a node more permission than the parent Run has.

## Invariants

| Id  | Invariant                                                              | Consequence                                                             |
| --- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| I1  | A plan is immutable once accepted.                                     | Adaptation happens through another plan, not mutation.                  |
| I2  | Plan ids are engine-generated.                                         | Forged or reused identities cannot corrupt audit or resume.             |
| I3  | One graph is active per Run.                                           | Two schedulers cannot contend for the workspace, budgets, or approvals. |
| I4  | Nesting depth is one.                                                  | A subagent cannot start another graph or delegate further.              |
| I5  | Every node passes the parent Run's permission policy.                  | Graph execution cannot widen permissions.                               |
| I6  | A node starts only when every dependency has completed.                | Dependency ordering is not advisory.                                    |
| I7  | Implementer nodes are exclusive.                                       | No two writers mutate the same workspace concurrently.                  |
| I8  | A dependent of an implementer starts only after its apply succeeds.    | Dependents see the real applied state.                                  |
| I9  | Node `completed` means the subagent finished, not that changes landed. | Apply status is a separate and visible fact.                            |
| I10 | Graph results are bounded and never truncated into invalid JSON.       | The model receives usable evidence and pointers, not broken data.       |
| I11 | Graph records are append-only and read tolerantly.                     | A crash or half-written record cannot fabricate completion.             |
| I12 | Only interrupted graphs can resume.                                    | Terminal failures are not silently retried by resume.                   |
| I13 | Implementer isolation is real or the graph is rejected.                | The engine never pretends isolation exists.                             |
| I14 | The engine never resolves apply conflicts automatically.               | A conflict stops for review rather than guessing.                       |
| I15 | Nodes, prompts, transcripts, budgets, and concurrency are bounded.     | A plan cannot exhaust the machine or the context.                       |
| I16 | Status transitions are deterministic and documented.                   | TUI, tests, persistence, and the model see one truth.                   |
| I17 | `task`, old sessions, and additive configuration keep working.         | The module is a minor-version addition, not a reset.                    |

## Lifecycle

1. **Submit.** The orchestrator calls `task_plan` with a plan. The tool is
   read-only, but it acquires the Run's single graph lease.
2. **Validate.** Static validation returns every problem at once. Permission
   preflight rejects a plan containing implementer nodes in plan mode. If the
   plan contains implementers, baseline capture and worktree availability are
   checked before any node starts.
3. **Admit.** The graph record starts. The scheduler computes the ready set.
4. **Run.** A read-only node starts immediately when capacity exists. An
   implementer node acquires exclusivity, creates its worktree baseline, and
   runs in its own execution root.
5. **Complete.** The node's envelope, usage, timing, transcript, and status are
   recorded. An implementer enters the apply phase.
6. **Apply.** Patch generation, drift check, approval (ask), safety checkpoint
   (auto), and a three-way apply. Dependents become ready only after a successful
   apply.
7. **Terminate.** The graph reaches `completed`, `partial`, `failed`,
   `cancelled`, or `interrupted`. The graph result and summary are produced and
   recorded.
8. **Resume.** An `interrupted` graph can be explicitly resumed. Completed
   nodes and applied changes are preserved. Interrupted read-only nodes restart
   from scratch; interrupted implementers restart from a clean baseline worktree
   while preserving the old worktree for audit. An interrupted apply recovers
   from its safety checkpoint or becomes a conflict.

## Architecture overview

```text
 model
   |
   v
 task_plan adapter -----> plan validator -----> permission preflight
                                 |
                                 v
                         graph lease (one per Run)
                                 |
                                 v
                      scheduler + budget ledger
                        /                     \
             read-only nodes            implementer nodes
                (parallel, cap 3)        (exclusive, one)
                        \                     /
                         \                   /
                     child Runs with per-node context
                              |          |
                       transcripts   worktree manager
                                          |
                                     apply engine
                                          |
                                   parent workspace

 recorder <---- graph/node/apply events ----> stream-json / TUI / session
```

### Component responsibilities

| Component           | Responsibility                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Tool adapter        | Accept the plan, render validation and result shapes, map engine outcomes to a tool result.                  |
| Plan validator      | Enforce schema, identity, dependency, size, and preflight rules; report all errors together.                 |
| Graph lease         | Enforce one active graph per Run and reject concurrent `task_plan` calls.                                    |
| Scheduler           | Ready set, dependency gating, read-only cap, implementer exclusivity, fairness, cancellation, and admission. |
| Budget ledger       | Per-node and graph token/time accounting, admission, exhaustion outcomes.                                    |
| Node runner         | Build the child Run and per-node execution context; preserve the fresh-context rule.                         |
| Worktree manager    | Baseline fingerprint, worktree lifecycle, per-node roots, cleanup, interrupted preservation.                 |
| Apply engine        | Patch generation, drift check, three-way apply, conflict, rollback, audit.                                   |
| Recorder and reader | Append-only graph records, tolerant reconstruction, resume state.                                            |
| Events and summary  | Lifecycle events, bounded graph result, TUI/stream-json surfaces.                                            |

## Public interface sketches

The exact schema and caps are owned by #56. The architecture fixes these
properties:

- A plan carries `protocolVersion: 1`, an engine-generated plan id, and a node
  list. A node carries an id, a subagent type, a prompt, and dependency ids.
- A graph result carries the plan id, graph status, counts, total usage,
  timings, a bounded summary, and one entry per node with status, apply status,
  bounded envelope, usage, transcript pointer, and structured error.
- Validation failures are tool errors with stable codes and every problem
  listed.
- A second `task_plan` call while a graph is active is a tool error, not a
  queue.
- `task` is untouched.

The exact event names and state names are owned by #57. The architecture fixes
that graph and node lifecycle events are first-class agent events and that
`completed` and `applied` are distinct facts.

The exact record schema and resume algorithm are owned by #58. The architecture
fixes append-only records, tolerant reading, explicit resume, and deterministic
restart policies.

The exact worktree and apply algorithm is owned by #59. The architecture fixes
the baseline definition (HEAD plus tracked working-tree changes plus untracked
files), patch-based three-way apply, drift detection, and fail-closed
isolation.

## Delivery plan

| Stage                                          | Outcome                                                                                                            | Release gate                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| 0 — RFC and design gate                        | Architecture, protocol, state machine, persistence, isolation/apply, threat model, and evaluation matrix accepted. | #62 closes; Stage 1 may start.                               |
| 1 — Protocol and sequential execution          | `task_plan` validates plans and runs nodes in dependency order; graph result and first records exist.              | CI green; conformance for validation and ordering.           |
| 2 — Concurrent scheduler and failure semantics | Read-only parallelism, implementer exclusivity, fairness, cancellation, budgets, blocked propagation.              | `0.2.0-alpha.1`; property tests and failure scenarios green. |
| 3 — Durability, crash recovery, resume         | Graph records reconstruct; interrupted graphs can be inspected and resumed.                                        | Crash/restart and old-session tests green.                   |
| 4 — Implementer worktree isolation             | Each implementer runs in its own worktree; non-git behavior is explicit.                                           | Windows and Linux isolation tests green.                     |
| 5 — Apply, conflict, rollback                  | Changes land in dependency order or stop as reviewable conflicts.                                                  | `0.2.0-beta.1`; apply/conflict/rollback tests green.         |
| 6 — Result composition and observability       | Bounded dependency handoff, graph summary, stream-json events, TUI graph panel.                                    | Event, summary, and TUI tests green.                         |
| 7 — Hardening and release                      | Failure injection, security review, performance, live graph eval, docs, release.                                   | `0.2.0` published with module DoD satisfied.                 |

Each stage is independently mergeable and must keep the existing test, eval, and
packed-artifact surfaces green. Alpha and beta releases are installable but do
not promise API stability.

## Compatibility

- **`task`**: schema, behavior, result shape, and prompts are unchanged.
- **`task_plan`**: additive, versioned protocol. Future revisions are additive
  or explicitly migrated.
- **Sessions**: new graph records are additive. Sessions without them remain
  readable. The reader ignores unknown record types with a warning.
- **Configuration**: new options are additive. Non-git implementer graphs are
  rejected by default and require an explicit opt-in.
- **CLI/TUI**: `graph resume` and the TUI equivalent are additive. No existing
  command changes meaning.
- **Permissions and checkpoints**: existing approval scopes and checkpoint
  behavior remain in force; the graph adds attribution and apply approval, not a
  parallel permission system.

## Risks and mitigations

| Risk                                                                                   | Mitigation                                                                                              |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Dirty baseline or untracked files are missed, so worktrees start from the wrong state. | Explicit baseline fingerprint and capture step; fail closed when incomplete.                            |
| Patch apply corrupts or partially lands changes.                                       | Preflight check, three-way apply, safety checkpoint, conflict status, rollback, and no auto-resolution. |
| Concurrent implementers or scheduler races violate isolation.                          | Implementer exclusivity, single graph lease, property tests, and no parallel unisolated implementers.   |
| Crash or half-written records fabricate completion.                                    | Append-only records, tolerant reader, graph status derived from node facts, run lock.                   |
| Budget oversubscription across concurrent nodes.                                       | Admission control and a graph ledger; the reservation algorithm is decided in #57/#58.                  |
| Graph results blow up the orchestrator context.                                        | Per-node and whole-graph caps; omit detail rather than truncate JSON.                                   |
| The model writes invalid or pathological plans.                                        | All-at-once validation, node and prompt caps, permission preflight, stable error codes.                 |
| Worktree and apply differ on Windows.                                                  | Cross-platform spikes in Stage 0 and tests in Stages 4/5/7.                                             |
| Approval fatigue from per-node and apply prompts.                                      | Batch where safe, clear previews, and reuse existing approval scopes; exact batching is decided in #59. |
| Session growth from plans, envelopes, and transcripts.                                 | Bounded records, transcript pointers, and retention policy decided in #58/#61.                          |
| Protocol churn during implementation.                                                  | Versioned protocol, design gate, and additive evolution rule.                                           |

## Open questions

| Question                                                                      | Owner    |
| ----------------------------------------------------------------------------- | -------- |
| Exact prompt cap and graph-result caps.                                       | #56      |
| Exact event names, fields, and ordering guarantees.                           | #57      |
| Budget reservation algorithm for concurrent nodes.                            | #57, #58 |
| Whether apply approval is per node, per batch, or per graph.                  | #59      |
| Exact behavior for binary files, submodules, symlinks, and file mode changes. | #59      |
| Exact non-git opt-in configuration name and warning surface.                  | #59      |
| Exact `graph resume` flags and TUI command shape.                             | #58      |
| Session record schema version and unknown-record handling.                    | #58      |
| TUI graph panel layout and keyboard interaction.                              | Stage 6  |
| Live graph provider/model and release-note evidence format.                   | #61      |

## Definition of Done for the module

- The Stage 0 design gate is closed.
- Stages 1–7 are merged; CI is green on Windows and Linux.
- Conformance and failure-injection suites cover validation, scheduling,
  failure, cancellation, budgets, resume, isolation, apply, conflict, and
  events.
- A live graph evaluation has run against a real OpenAI-compatible provider.
- `task` compatibility tests pass and old sessions load.
- Worktree and apply work on Windows and Linux, or the limitation is documented
  and fails closed.
- RFC, ADR-0015, glossary, CLI/configuration/architecture docs, release notes,
  and migration notes are complete.
- No open v0.2.0 implementation issues remain; the parent spec closes after the
  release.

## References

- Parent spec: #54
- Companion Stage 0 tickets: #56–#62
- Protocol v1: `docs/design/delegation-protocol.md`
- State machines and failure matrix: `docs/design/delegation-state-machine.md`
- Worktree isolation and apply: `docs/design/delegation-isolation-apply.md`
- Design baseline: `docs/design-baseline.md`
- Related decisions: ADR-0011 (subagent task contract), ADR-0012 (session
  continuity, compaction, resume), ADR-0013 (prepared tools and module
  boundaries), ADR-0014 (distribution and eval)
- Future decision record: ADR-0015 (Delegation Engine)
- Glossary terms: Delegation plan, Delegation node, Delegation graph, Graph
  result, Worktree baseline, Apply conflict, Blocked node

### Baseline clarification

The parent spec's phrase "from the same baseline" is refined by the isolation
and apply design: an implementer node starts from the baseline in force at node
start — the graph baseline for the first implementer, and the graph baseline
plus prior applies for later implementers. This baseline chain is required by
invariant I8: a dependent must see the applied state of its dependencies.
