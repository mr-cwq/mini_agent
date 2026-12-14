# ADR-0009: Approval and todo events on the agent event stream

- Status: accepted
- Date: 2026-12-14

## Context

Approval decisions and todo updates must be observable by every surface: the
CLI, the session transcript, and the future TUI. The agent event stream is the
normalized protocol those surfaces consume. Adding variants is a protocol
change and must be recorded.

## Decision

- Add `approval_requested` and `approval_resolved` events.
- `approval_resolved` carries a typed resolution:
  - `allowed` with scope `once`, `session`, or `workspace`;
  - `allowed-by-rule` when a saved approval rule suppressed the prompt;
  - `denied`.
    A rule match is a resolution source, not an approval scope.
- Add `todo_updated` carrying the complete todo list.
- Sessions record approval resolutions (including their previews) and todo
  lists, so the transcript can be audited after the run.
- Future event variants are protocol changes and require an ADR.

## Consequences

- CLI, session, and TUI share one approval/todo contract.
- Consumers must handle the new variants; unknown variants should be ignored
  rather than crashing a renderer.
- Approval previews may include short content previews, so session transcripts
  and local logs can contain fragments of the content being written.
- Rule-based approvals remain distinguishable from explicit user decisions in
  the session record.
