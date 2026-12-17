# ADR-0015: Delegation Engine for v0.2.0

- Status: accepted
- Date: 2026-12-16
- Implementation: Stage 0 design gate (#62). Implementation starts at Stage 1.

## Context

mini-agent 0.1 delegates one bounded task at a time through `task`. The
orchestrator cannot express dependencies between delegated tasks, run
independent read-only work concurrently with a safe writer, isolate implementers
in separate worktrees, land changes deterministically, or resume a durable
delegation graph after a crash.

v0.2.0 deepens one module: the Delegation Engine. Stage 0 produced an RFC, a
protocol, state machines, a failure matrix, persistence/resume semantics,
isolation/apply mechanics, a threat model, and an evaluation matrix.

## Decision

### Module boundary

- Add a new `task_plan` tool for immutable dependency graphs. `task` keeps its
  schema, behavior, result shape, and single-node scheduling.
- One graph may be active per Run. A second concurrent `task_plan` call is
  rejected; there is no queue.
- Graphs may contain at most 8 nodes. Subagents cannot receive `task_plan`;
  nesting depth stays 1.
- Graph and `task` share the Run's delegation gate: implementers are mutually
  exclusive across both, and read-only work shares the cap.

### Protocol v1

- A plan carries `protocolVersion: 1`, an engine-generated plan id, and nodes
  `{id, type, prompt, dependsOn}`.
- Limits: 8 nodes, 64-code-point ids, 7 dependencies per node, 8,000 code
  points per prompt, 32,000 per plan.
- Validation is all-at-once with stable error codes; no child starts on any
  validation or preflight failure.
- The graph result carries statuses, counts, usage, timings, bounded envelopes,
  apply facts, and transcript pointers. The whole result is capped at 49,152
  bytes and reduced object-wise; JSON is never truncated.
- An accepted graph returns `isError: false` even when failed or partial. Only
  a rejection is a tool error.

### States and scheduling

- Node status and apply status are orthogonal. `completed` means the subagent
  finished, not that changes landed. There is no `conflict` node status.
- Graph terminal precedence: effective cancellation, then no completed nodes →
  `failed`, then all completed and applied → `completed`, otherwise `partial`.
  A missing valid final record derives `interrupted`.
- Read-only nodes run up to 3; implementers are exclusive through their apply.
  Scheduling is FIFO with no overtaking and plan-order tie-break.
- Budgets: 100k tokens / 10 min per node; 500k / 30 min per graph. Admission
  reserves a node's full token allowance and timeout. Admitted nodes finish;
  unstarted nodes become `budget_exceeded`; applies settle.
- Failure blocks only downstream nodes. Independent branches continue. There
  is no node-level automatic retry beyond provider retries.

### Persistence and resume

- Graph records are append-only, versioned, ordered by `graphSeq`, and
  reconstructed by the session reader without tool-result text.
- Only `interrupted` graphs resume. `completed`, `partial`, `failed`, and
  `cancelled` are terminal.
- Completed nodes and applied changes are preserved. Interrupted read-only
  nodes restart from scratch. Interrupted implementers preserve the old
  worktree for audit but restart from a clean baseline. An interrupted apply
  recovers from its safety checkpoint or becomes a conflict.
- Resume is explicit (`graph resume <planId>`); loading a session never
  resumes a graph.

### Isolation and apply

- An implementer works in its own git worktree. The baseline is HEAD plus
  allowed tracked changes and untracked files; incomplete capture rejects the
  graph before any node starts.
- Later implementers use the baseline in force at their start (the graph
  baseline plus prior applies), not a literal identical graph-wide baseline.
- Apply uses a temporary index and `git apply --cached --3way`; the working
  tree is materialised only after a successful merge. Drift is checked before
  approval/checkpoint and before materialisation.
- Conflict, drift, unsupported change, patch overflow, or checkpoint failure
  preserves the worktree, patch, and evidence and blocks dependents. Conflicts
  are never auto-resolved.
- Apply approval is per node, per apply, in ask mode. Auto mode uses the run
  safety checkpoint. Rollback is a suffix journal operation recorded as an
  audit fact; the apply status remains `applied`.
- Non-git workspaces reject implementer graphs by default; an explicit opt-in
  allows serialised unisolated implementers with a recorded warning.
- Stage 4 implementation refinements — engine-owned worktree lifecycle before
  `node_started`, worktree-local node checkpoints, no inheritance of parent
  approval rules, pre-apply cleanup boundary, and Windows-safe node segments —
  are recorded in [ADR-0019](0019-worktree-isolation-boundary.md) and
  [delegation-stage-4.md](../design/delegation-stage-4.md).

### Observability and delivery

- Graph/node/apply lifecycle events are first-class agent events with a total
  `graphSeq` order. They feed stream-json, session records, and a TUI graph
  panel.
- Delivery is eight stages: design gate; protocol/sequential execution;
  scheduler/failure semantics; durability/resume; worktree isolation; apply/
  conflict/rollback; observability; hardening/release.
- Releases: `0.2.0-alpha.1` after Stage 2, `0.2.0-beta.1` after Stage 5,
  `0.2.0` after Stage 7.

## Alternatives considered

- Extend `task` with a `tasks[]` array. Rejected: different input/result shape,
  harder validation and model guidance, and higher compatibility risk.
- Sequence tasks through conversation only. Rejected: no dependency, failure,
  cancellation, or resume semantics.
- Parallel implementers without isolation. Rejected: concurrent workspace
  mutation is unsafe.
- Cherry-pick instead of patch apply. Rejected: requires a clean parent and
  conflicts with dirty workspaces.
- Automatic conflict resolution. Rejected: silently changes user code.
- Deepen the provider or context module first. Rejected: 0.1 already works with
  any OpenAI-compatible endpoint, while delegation is the product's defining
  module and is verifiable with the existing provider.
- Skip the design gate. Rejected: protocol, durability, worktree, and apply
  decisions are expensive to change after implementation.

## Consequences

- The tool surface grows by one tool and one explicit resume command.
- Implementation is a multi-stage program with significant cross-platform and
  crash-recovery work. It is not a single feature ticket.
- Graph results, node statuses, apply facts, and resume evidence become part of
  the observable contract; tests and docs must evolve with them.
- Stage 1 can start. Provider, context, session-persistence, and permissions
  module deepening remain candidates for later versions.
- The design documents are AI-first and compact; their decisions are normative,
  examples are omitted, and canonical state names live in the state-machine
  document.

## References

- Spec: #54
- RFC: `docs/design/delegation-engine.md`
- Protocol: `docs/design/delegation-protocol.md`
- State machines and failure matrix:
  `docs/design/delegation-state-machine.md`
- Persistence and resume: `docs/design/delegation-persistence.md`
- Isolation and apply: `docs/design/delegation-isolation-apply.md`
- Threat model: `docs/design/delegation-threat-model.md`
- Evaluation: `docs/design/delegation-evaluation.md`
- Design review: `docs/design/delegation-design-review.md`
