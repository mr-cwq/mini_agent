# ADR-0004: Orchestrator plus typed subagents

- Status: accepted
- Date: 2026-12-14

## Context

"Multi-agent" can mean a fixed role pipeline, a free-for-all swarm, a dynamic
task graph, or an orchestrator that delegates to isolated subagents. The design
must stay debuggable and safe for a coding workspace.

## Decision

- The orchestrator delegates through a `task` tool.
- Subagents get a fresh context, a type-specific system prompt, and a filtered
  tool set.
- Built-in types: `explore`, `reviewer`, `planner` (read-only) and `implementer`
  (writable).
- Only read-only subagents run in parallel; writable subagents are serialized.
- Maximum depth 1, concurrency 3, with per-subagent token/time budgets.
- Subagents inherit the run's permission mode and approval rules; state-changing
  calls surface for approval attributed to the subagent.
- Results are structured: `{ summary, findings[], files_touched?, next_steps? }`.
- Cancellation propagates via AbortSignal; transcripts are persisted.
- Shared workspace in v1; worktree isolation is deferred.

## Consequences

- Context isolation is explicit and cheap to reason about.
- Parallel writes cannot corrupt the workspace by construction.
- A single level of nesting limits orchestration power but keeps behavior predictable.
