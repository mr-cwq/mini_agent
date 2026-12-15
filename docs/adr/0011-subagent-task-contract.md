# ADR-0011: Subagent task contract and transcripts

- Status: accepted
- Date: 2026-12-14
- Implementation: the task contract, the read-only `explore`, `reviewer`, and
  `planner` types, budgets, cancellation, failure envelopes, and the
  missing-result reminder ship in #17, #18, and #19. `implementer` remains
  future work.

## Context

ADR-0004 established orchestrator-plus-typed-subagents. M3 needs a precise
interface between the orchestrator and a subagent: what the `task` tool accepts,
how a subagent signals completion, what each type may do, and where the
delegation is recorded. Leaving these implicit makes results hard to validate
and failures hard to diagnose.

## Decision

- `task` accepts `{ type, prompt }`. The orchestrator puts relevant paths and
  context in the prompt. Per-call budgets are not exposed to the model; budgets
  come from configuration.
- The `task` call is a control operation, not a workspace change. The parent
  does not approve the delegation itself; the subagent's own tool calls are
  gated by the inherited policy.
- Subagents share the parent run's checkpoint coordinator. The first
  state-changing call in any subagent creates the one checkpoint for the parent
  run, so restoring the run also undoes subagent writes.
- Type tool sets are fixed:
  - `explore`, `reviewer`, `planner`: `read_file`, `list_dir`, `glob`, `grep`,
    `repo_map`.
  - `implementer`: the read-only tools plus `write_file`, `edit_file`, `shell`.
  - No subagent gets `todo_write` or `task`.
- A subagent finishes by calling `submit_result` with
  `{ summary, findings[], files_touched?, next_steps? }`. The result is
  validated against a schema. If the subagent ends without calling it, it is
  reminded once; after that the delegation returns a structured error.
- Each delegation has a token and time budget (default 100k tokens and 10
  minutes). Exhaustion stops the subagent and returns its partial result with
  `status: budget_exceeded`.
- Delegation results are tagged: `completed`, `budget_exceeded`, `cancelled`, or
  `error`. The task tool marks every non-completed envelope as an error result
  while still including the partial payload.
- Subagents inherit the run's permission mode and approval rules; any approval
  is attributed to the subagent.
- Cancellation propagates through `AbortSignal`; an aborted child returns a
  `cancelled` envelope. Each delegation writes its own JSONL under
  `.mini-agent/subagents/<session-id>/<tool-call-id>.jsonl`; the parent session
  records only the `task` call and its result.

## Consequences

- `submit_result` gives the orchestrator a reliable, validated result and a
  clear terminal condition, at the cost of one extra tool and prompt instruction.
- Fixed tool sets make each type's capabilities obvious and testable; adding a
  capability to a type is a deliberate change.
- Separate transcripts keep the parent context clean and make a single
  delegation replayable, at the cost of more local files that may contain
  sensitive workspace content.
- A subagent that never calls `submit_result` still terminates with a
  structured error, so the orchestrator is never left waiting on free text.
