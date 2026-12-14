# ADR-0007: Approval rules are exact-match and workspace-local

- Status: accepted
- Date: 2026-12-14
- Amends: [ADR-0005](0005-permissions-and-checkpoints.md)

## Context

Persistent approvals can silently broaden what the agent may do. A rule keyed
only by tool name would let "allow shell for this workspace" approve every
future command. Approval prompts also need to be useful without becoming a
second configuration system.

## Decision

- Prompt scopes: allow once, allow for the session, allow persistently for the
  workspace, or deny.
- Rule keys are exact and shared where the risk is the same:
  - File tools (`write_file`, `edit_file`): one normalized workspace-relative
    path rule, shared by both tools.
  - `shell`: the exact command string.
  - Other state-changing tools: the tool name.
- M2 supports no wildcards, directory prefixes, or command-pattern matching.
- Session rules live in memory. Workspace rules persist in
  `.mini-agent/permissions.json`, which is local generated state and is not
  committed. The file stores `{ version, rules }`, where each rule is
  `{ match, value }` and `match` is `path`, `command`, or `tool`. Paths are
  POSIX workspace-relative; commands are trimmed at both ends but not otherwise
  normalized.
- Session and workspace rules are additive: any match suppresses the prompt.
  Denials are never persisted and apply only to the current call.
- Corrupt or unknown-version rule files are ignored with a warning, so the
  system fails closed to prompting.
- `auto` never prompts. A headless `ask` run denies because no approver exists.
- Multiple state-changing calls in one step are approved one at a time.
- The approval prompt shows the unified diff for file edits and the full
  command, cwd, and timeout for shell calls.

## Consequences

- Approvals cannot silently expand beyond the exact path or command the user saw.
- Repetitive work requires repeated approvals when commands or paths vary.
- Stale rules are harmless: they simply stop matching.
