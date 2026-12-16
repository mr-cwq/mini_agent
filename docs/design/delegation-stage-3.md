# Delegation Engine Stage 3 implementation design

- Status: approved 2026-12-16 (grilling rounds 1–3). Parent spec: #54. Prior stages: [1](./delegation-stage-1.md), [2](./delegation-stage-2.md).
- Scope: durable graph records and recorder, reconstruction, interrupted derivation, explicit resume, run-lock integration, checkpoint boundary, and crash/half-write tests.
- Normative contracts: [persistence](./delegation-persistence.md) (records, reconstruction, resume policy), [state machines](./delegation-state-machine.md) (`CR-01..07`, `F-17/F-18`), [protocol](./delegation-protocol.md), and [ADR-0018](../adr/0018-durable-graph-records-and-resume.md). This document owns implementation seams only.
- Non-goals: worktrees and apply recovery (Stages 4–5), graph events/stream-json/TUI (Stage 6), automatic resume on session load, cross-session resume, record retention/GC.

## Module map

```text
packages/core/src/delegation/
  records.ts      + cancel_requested, graph_resumed; node_started.resumed; node_finished.envelope
  recorder.ts     durable per-plan recorder: graphSeq seeding, attempt, fail-closed append
  reconstruct.ts  tolerant record scan and pure graph reconstruction
  resume.ts       resume seed and resumeGraph composition
  graph-state.ts  seed terminal nodes and blocked dependents; per-node attempt numbers
  graph-engine.ts seeded loop; abandon-without-finalization path
packages/core/src/session.ts      one ordered append sink for delegation records
apps/cli/src/graph-command.ts     graph list | show | resume
apps/cli/src/runtime.ts           session-backed recorder, lock checks, runtime for resume
```

## Records

`recordVersion` stays `1`; all changes are additive and older records reconstruct.

| Record             | Additive fields                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `node_started`     | `resumed: boolean` (`attempt > 1`; absent or `false` on a first attempt)                          |
| `node_finished`    | optional bounded `envelope` (the projected node envelope; absent on Stage 2 records → `null`)     |
| `cancel_requested` | new: `source: "parent_run" \| "user"`, optional `reason`; written before the cancellation sweep   |
| `graph_resumed`    | new: `priorGraphAttempt`, `resumeAction: "continue" \| "cancel"`; first record of the new attempt |

- `graph_interrupted` is never written in Stage 3; reconstruction ignores it if present. The interruption reason is not knowable after a crash.
- `graphSeq` starts at 1 per plan id, never resets across attempts; `graphAttempt` is the new attempt number on `graph_resumed` and that attempt's records.
- Parent abort with a durable recorder appends `cancel_requested(source: "parent_run")` before any sweep record. `source: "user"` is reserved for a future explicit graph-cancel command; `graph resume --cancel` uses `graph_resumed(resumeAction: "cancel")` only.

## Recorder and fail-closed durability

- A recorder is created per plan run with `planId`, `graphAttempt`, the next `graphSeq`, the clock, and an append sink. Resume constructs it from the reconstructed next sequence; a first attempt starts at 1.
- `record(body)` awaits the append. On failure the session is non-durable: the engine stops admissions, cancels in-flight children, appends nothing further, releases leases, and returns a tool error `{ status: "error", code: "session_not_durable", message, planId }` with `isError: true` (no `graph_finished`). `graph resume` exits non-zero with the same code.
- `graph_resumed` must be durable before any node in a resumed attempt starts; a failed append takes the same error path.
- `plan_rejected` stays best-effort: a rejection starts no work, so a failed append still returns the rejection with a warning.
- Without a session sink (tests, `--no-session`) there is no durability and no resume, as today.
- Live `task_plan` never returns `interrupted`; that status is derived only by reconstruction.

## Reconstruction

`scanDelegationRecords(session)` reads tolerant JSONL (malformed lines become warnings, unknown types and fields are ignored, `recordVersion: 1` only) and returns the known delegation records. `reconstructGraph(records, planId)` is pure:

1. Sort by `graphSeq`; equal duplicate `(planId, graphSeq)` is ignored, a conflicting duplicate is corrupt. A `graphSeq` gap before the last visible record is corrupt; a torn trailing line is tail truncation.
2. `plan_rejected` stands alone; any other record without `plan_started`, or a rejected plan beside graph records, is corrupt.
3. `plan_started` supplies the immutable plan, budgets, permission mode, isolation mode, and warnings. The latest `graph_resumed` selects the current attempt.
4. Rebuild node attempts from `node_started`/`node_finished`; the effective attempt is the highest terminal attempt, else the highest attempt. A `completed` finish without a start, or any transition violating record ordering, is corrupt.
5. A `graph_finished` is accepted only if it is last for its attempt, carries a live terminal status, and matches the recomputed status, counts, and usage. Timings and summary are advisory.
6. Derive `interrupted` when no valid final exists (never reconstruct `pending`/`ready`/`running`). `resumeAction: "cancel"` when `cancel_requested` exists, otherwise `"continue"`.
7. Corrupt plans are `interrupted` with `resumable: false` and a reason; tail truncation and complete unfinished prefixes are `interrupted` with `resumable: true`. `recordVersion > 1` yields `unsupported`; no records for a plan yields `none`.
8. Prompts, transcripts, tool arguments, and recorded envelopes are never read for state; envelopes only populate preserved results.

`graph show` emits `{ result, graphAttempt, resumable, resumeAction }` in JSON, where `result` is a protocol-valid Graph result: an unterminated graph is `interrupted`, nodes derive `interrupted` with `error.code: "interrupted"` and apply `not_applicable` (Stage 3), and completed nodes keep recorded envelopes, usage, and timings. Rejected and unsupported plans use their own stable envelopes, never a fabricated Graph result.

## Resume

Preconditions: an explicit `graph resume <planId>` on a graph reconstructed as `interrupted` and `resumable`. Terminal graphs, rejected plans, corrupt records, unsupported versions, and live Run locks are refused with stable error codes.

- **Lock**: the attempt acquires the workspace Run lock for its whole duration, including read-only and `plan` graphs. Before each node admission and before finalization the lock is verified to still belong to this process; loss stops admissions, cancels in-flight children, writes no `graph_finished`, and exits non-zero (reconstruction later derives `interrupted`).
- **Re-validation**: current config must still permit the recorded isolation mode, and an implementer plan is refused under `plan` permission (recorded or current runtime); workspace/model mismatch with the session follows the `--resume` mismatch + `--force` rule. A cancel resume starts no nodes, so it skips isolation and plan-permission re-validation and only appends and finalizes `cancelled`.
- **Plan contract**: recorded `plan_started` budgets, permission mode, and isolation mode are used as accepted. Current runtime supplies provider, model, and per-node allowance (`subagents`). If prior consumed tokens exhaust the graph limit, remaining nodes become `budget_exceeded`.
- **Seed**: completed and other terminal nodes keep their effective attempt, status, envelope, usage, transcript, and timings and never run; dependents of terminal failures stay blocked; interrupted and never-started nodes become pending. A previously started node's new attempt is `maxAttempt + 1`; a never-started node's first attempt is `1`. Token ledger starts with prior cumulative consumption; the admission deadline starts at resume acceptance.
- **New attempt**: append `graph_resumed` with the new `graphAttempt`, then run the normal engine. Records continue `graphSeq`; new `node_started` records carry the node attempt and `resumed: attempt > 1`. The result's `usage` is cumulative across attempts; graph `timings` cover the current attempt; node timings are their effective attempt's.
- **All nodes terminal, no final**: resume continue appends `graph_resumed`, starts nothing, recomputes finalization, appends `graph_finished`, and returns the result.
- **Cancel resume**: `--cancel` or a durable `cancel_requested` appends `graph_resumed(resumeAction: "cancel")`, starts nothing, keeps prior terminal and `interrupted` nodes as recorded, marks never-started nodes `cancelled`, and finalizes `cancelled`.
- **Checkpoints**: resume creates and restores no checkpoints. Implementer approval and checkpoint creation follow the current runtime's permission mode (headless `ask` denies state changes; `auto` creates one); the original Run's checkpoint stays untouched for Stage 5.
- **Session**: append records to the same session JSONL; write no `run_start`/`run_end` and no messages or usage records.

## CLI

- `mini-agent graph list [--session <ref>] [--output-format text|json]` scans the session directory (or one session) and lists each plan's id, derived status, attempt, and resumability.
- `mini-agent graph show <planId> --session <ref> [--output-format text|json]` reads one plan. `show` and `list` are offline: they construct no provider and require no credentials, take no Run lock, and add a `liveRun` hint when a live lock exists without relabeling the status.
- `mini-agent graph resume <planId> --session <ref> [--cancel] [--force] [--output-format text|json]` loads the full runtime, acquires the lock, resumes, and prints the resulting Graph result. Refusals exit non-zero with a stable code (`graph_not_resumable`, `record_schema_unsupported`, `graph_lock_held`, `isolation_unavailable`, `session_not_durable`, `run_lock_lost`, `session_mismatch`).
- Session references use the existing `SessionStore` resolution (id, unique prefix, or path); `--session-dir` matches the main CLI. Interactive/TUI commands are Stage 6.

## Test seams

| Layer       | Seam                                       | Coverage                                                            |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------- |
| Records     | recorder over a failing sink               | fail-closed, seq continuity, resume-before-start, cancel intent     |
| Reconstruct | pure function over record arrays/fixtures  | CR-01..07, F-17/F-18, corrupt vs resumable, old sessions, versions  |
| Engine      | `resumeGraph` with seeded state            | attempt numbers, budget accumulation, cancel resume, no reruns      |
| CLI         | commands through the runtime               | show/list offline, lock refusal/loss, re-validation, mismatch/force |
| Eval        | `delegation-resume` scenario               | interrupted fixture resumed without rerunning the completed node    |
| Property    | random record sets and interruption points | deterministic reconstruction; terminal nodes never execute again    |

## Ticket map

| #   | Issue | Ticket                                                            | Blocked by | Outcome                                                         |
| --- | ----- | ----------------------------------------------------------------- | ---------- | --------------------------------------------------------------- |
| 1   | #93   | Durable graph records and fail-closed recorder                    | —          | Records, seq seeding, `cancel_requested`, `session_not_durable` |
| 2   | #94   | Graph reconstruction and read-only inspection                     | #93        | Pure reconstruction, `graph show` / `graph list`                |
| 3   | #95   | Resume engine: new graph attempt without rerunning terminal nodes | #93, #94   | Seeded engine, attempts, budget, cancel/all-terminal resume     |
| 4   | #96   | CLI `graph resume` with lock, re-validation, and approvals        | #95        | End-to-end resume command, lock verification, refusals          |
| 5   | #97   | Stage 3 conformance gate, offline eval, and docs                  | #93–#96    | `delegation-resume` eval, evidence, docs, changeset             |
