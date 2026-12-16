# ADR-0010: Checkpoint events, run locks, and restore

- Status: accepted
- Date: 2026-12-14

## Context

ADR-0006 defined run-level file-snapshot checkpoints. The implementation needs
to expose checkpoint creation to the CLI and session, and must prevent a restore
from racing a run that is still mutating the workspace. Adding a checkpoint
event to the agent event stream is a protocol change.

## Decision

- Add a `checkpoint_created` event carrying the checkpoint outcome: id when
  complete, a completeness flag, a reason when incomplete, and file/byte counts.
- Session transcripts record checkpoint outcomes.
- The CLI holds a **run lock** at `.mini-agent/run.lock` containing its process
  id for the duration of a mutating run (`ask` or `auto`). Plan runs are
  read-only and do not lock. The lock is acquired with exclusive file creation,
  so two runs cannot overwrite each other's lock. It also carries an opaque
  ownership token: `verify()` checks that the file still holds this
  acquisition's token, and `release()` removes the file only while ownership
  holds. `graph resume` always acquires the lock (including read-only and plan
  graphs) and verifies it before opening the attempt, before each node
  admission, and before finalization; loss cancels in-flight children, writes
  no `graph_finished`, and surfaces `run_lock_lost`. Restore refuses while the
  lock's process is alive. A lock whose process is gone is stale: restore
  ignores it with a warning, and the next run replaces it. An unreadable or
  invalid lock blocks restore; a new run replaces it with a warning.
- Excluding gitignored, secret-like, and oversized files is deliberate and does
  not make a snapshot incomplete; only exceeding the file or byte cap does.
  Negations in the root `.gitignore` cannot re-include a fixed exclusion.
- `auto` mode fails closed when the checkpoint is incomplete; `ask` mode
  continues with the incomplete outcome recorded and displayed.
- Restore takes a safety checkpoint first and aborts if that checkpoint is
  incomplete. `--dry-run` reports counts without writing or taking a safety
  checkpoint. Excluded and oversized files remain untouched.
- Restore requires interactive confirmation; headless restore requires
  `--force`.

## Consequences

- The CLI and session share a typed checkpoint outcome.
- A crashed run can leave a stale lock; the next run or restore detects it and
  proceeds after warning.
- Restore is prevented from racing an active run, at the cost of requiring the
  run to be stopped first.
- Dry-run and restore perform separate scans, so the counts shown may differ
  from the applied restore if the workspace changes in between.
