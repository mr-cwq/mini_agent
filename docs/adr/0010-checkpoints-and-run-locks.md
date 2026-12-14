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
- A run holds a **run lock** at `.mini-agent/run.lock` containing its process id
  for the duration of the run. Restore refuses while the lock's process is
  alive. A lock whose process is gone is stale: restore ignores it with a
  warning and replaces it when the next run starts.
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
