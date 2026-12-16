# ADR-0018: Durable graph records, reconstruction, and resume

- Status: accepted. Date: 2026-12-16. Extends [ADR-0015](0015-delegation-engine.md),
  [ADR-0016](0016-delegation-protocol-bounds.md), and
  [ADR-0017](0017-concurrent-admission-and-graph-budgets.md).
- Context: Stage 3 makes delegation graphs survive process loss. Reconstruction must
  never invent success, resume must not re-run completed work, and the durable trail
  must stay honest when writes fail. The choices below had real alternatives.

## Decision

1. **Graph attempts under one plan id.** A resume opens the next `graphAttempt` for the
   same plan id and continues `graphSeq`; `graph_resumed` is the first record of the new
   attempt. Completed, failed, blocked, cancelled, and budget-exceeded nodes are terminal
   and never re-run; an interrupted node gets a new node attempt (highest prior + 1, or 1
   if never started) and `node_started.resumed` marks the retry.
2. **Budgets by attempt.** The graph token limit accumulates across attempts (prior
   consumed usage counts against the plan limit); the admission time window and per-node
   allowance reset per attempt. `plan_started` budgets, permission mode, and isolation
   mode are the immutable plan contract; current config supplies provider, model, node
   allowance, and re-validates that the recorded isolation mode is still permitted.
3. **Records are the only state source.** Reconstruction derives graph, node, and apply
   state from durable records alone, never from transcripts, prompts, or tool output.
   `interrupted` is derived and is never a live result. A `graph_finished` is accepted
   only when it is last for its attempt, live-terminal, and agrees with recomputed
   status, counts, and usage. Tail truncation leaves a resumable interrupted graph;
   missing plans, sequence gaps before the tail, conflicting duplicates, contradictory
   finals, and illegal ordering fail closed as non-resumable `interrupted`.
4. **Fail-closed recorder.** Accepted graphs write through a per-plan durable recorder
   that continues `graphSeq` and awaits each append. Any append failure marks the
   session non-durable: stop admissions, cancel in-flight children, append nothing
   further, return `session_not_durable`, and write no `graph_finished`. `plan_rejected`
   stays best-effort; runs without a session keep today's behavior.
5. **Durable cancellation intent.** A parent abort writes `cancel_requested` before the
   sweep. Reconstruction with durable cancellation intent resumes only to finalize
   `cancelled` without starting nodes. `graph_interrupted` is never written; the reason
   cannot be known after a crash, and the derived status carries the fact.
6. **Explicit inspection and resume.** `graph show` and `graph list` are read-only,
   offline, and lock-free; a live Run lock is reported as a hint, never as `running`.
   `graph resume <planId>` is explicit, acquires and verifies the Run lock for the
   attempt, appends to the same session without `run_start`/`run_end`, and never runs
   automatically from session resume.
7. **Checkpoints stay untouched.** Stage 3 resume never creates, reads, or restores a
   checkpoint. Resumed implementers pass approval and checkpoint rules of the current
   runtime; the original Run's checkpoint remains for Stage 5 apply recovery.

## Alternatives considered

- **Auto-resume on session load**: convenient, but resuming can mutate the workspace and
  must not happen without an explicit command.
- **Reset the graph token budget per attempt**: simpler, but a crash would become a way
  to bypass the plan's budget.
- **Retry failed or blocked nodes on resume**: hides terminal facts and violates the
  never-retry contract for failed work.
- **Write `graph_interrupted` on inspection or recovery**: inspection must not mutate,
  and a crash leaves no trustworthy reason to record.
- **Best-effort graph records**: keeps a broken append from failing a run, but then
  inspection and resume trust a partial trail and can re-run completed work.

## Consequences

- A crash after the last node finish but before `graph_finished` is resumable and
  finalizes from recomputed facts without starting nodes.
- A plan can exhaust its token budget on resume; remaining nodes then become
  `budget_exceeded` and the graph finalizes `partial` or `failed`.
- Stage 4/5 add worktree and apply records through the same recorder and reconstruction
  seams; apply recovery consumes the original Run's checkpoint.
- A torn final line never yields `completed`; a live graph inspected from another
  process reports derived `interrupted` with a live-lock hint.

## References

[Stage 3 design](../design/delegation-stage-3.md),
[persistence](../design/delegation-persistence.md),
[state machines](../design/delegation-state-machine.md),
[protocol](../design/delegation-protocol.md),
[GLOSSARY.md](../../GLOSSARY.md).
