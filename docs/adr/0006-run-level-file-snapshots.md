# ADR-0006: Run-level file snapshots for checkpoints

- Status: accepted
- Date: 2026-12-14
- Amends: [ADR-0005](0005-permissions-and-checkpoints.md)

## Context

ADR-0005 called for patch checkpoints. That works for file tools whose targets
are known, but the shell tool can modify arbitrary files. Patch-based snapshots
also depend on git and handle untracked, ignored, and binary files poorly.
M2 needs deterministic rollback in workspaces that may not be git repositories.

## Decision

- Take **one checkpoint per run**, immediately before the first state-changing
  tool call.
- A checkpoint is a **file snapshot**: copy workspace files into
  `.mini-agent/checkpoints/<checkpoint-id>/` with a manifest.
- Exclude `.git`, `node_modules`, `dist`, `coverage`, `.mini-agent`, files
  larger than 2 MB, and patterns from the workspace's root `.gitignore`.
- Also exclude secret-like files: `.env`, `.env.*`, `*.pem`, `*.key`,
  `id_rsa*`, `.npmrc`, `.netrc`.
- Cap a snapshot at 50 MB and 20,000 files.
- Create `.mini-agent` with mode 0700 where the platform supports it.
- If a complete snapshot cannot be taken, `auto` mode refuses to proceed and
  tells the user to use `ask` or `plan`. `ask` and `plan` are not blocked.
- `mini-agent restore <checkpoint-id>` restores the whole snapshot. It takes a
  safety checkpoint first, refuses while a run is active, shows restored /
  deleted / unchanged counts for confirmation, and requires `--force` when
  headless. `--dry-run` lists the changes without applying them.
- Files inside the snapshot's scope follow the snapshot. Excluded directories
  and oversized files are left untouched and documented as such.
- Record the checkpoint id in the session transcript.
- M2 does not automatically garbage-collect checkpoints.

## Consequences

- Rollback is deterministic and does not require git or rewrite git history.
- Snapshots cost disk space and time on large workspaces; the caps fail closed
  in `auto` mode rather than pretending a partial snapshot is complete.
- Secret-like and gitignored files are not restorable; this is an explicit
  safety trade-off.
- Granularity is per run, not per step. Finer-grained checkpoints can be added
  later without changing the restore contract.
