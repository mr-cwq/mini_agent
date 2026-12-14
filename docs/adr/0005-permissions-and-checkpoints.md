# ADR-0005: Permission modes and patch checkpoints

- Status: accepted
- Date: 2026-12-14
- Amended by: [ADR-0006](0006-run-level-file-snapshots.md) (checkpoint
  mechanism) and [ADR-0007](0007-approval-rules.md) (approval rules)

## Context

A coding agent that can write files and run commands is dangerous by default.
v1 does not include an OS-level sandbox, so the design needs explicit gates and
a recovery mechanism.

## Decision

- Three modes: `plan` (read-only), `ask` (approval for writes and commands),
  `auto` (no prompts, checkpoint first).
- Approval scopes: once, session, project-persistent, deny.
- Non-interactive runs must specify the mode; the default is `plan`.
- Paths are realpath-normalized and must stay inside the workspace, including
  through symlinks. The shell tool is additionally gated by approval because it
  can reach outside the workspace.
- Child processes receive a filtered environment; known secrets are redacted
  from tool output.
- Before mutations, write a patch checkpoint under `.mini-agent/checkpoints/`
  with a restore command. Never rewrite the user's git history.
- Maintain a catastrophic-command deny list as defense in depth only.

## Consequences

- Safe defaults for unattended runs and a clear rollback story.
- The deny list is not a sandbox; documentation must not claim otherwise.
- Interactive approval UI arrives with M2, so `ask` denies writes until then.
