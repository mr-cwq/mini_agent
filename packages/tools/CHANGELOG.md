# @mini-agent/tools

## 0.1.0

### Minor Changes

- a1dcfdb: Add the approval pipeline, `write_file`, and the todo list with normalized
  approval and todo events.
- eeceb81: Add atomic multi-edit, shell execution with safety rails, and the interactive
  Ink TUI.
- 3613d8c: Add the writable `implementer` subagent, delegation concurrency limits,
  attributed approvals, and one checkpoint shared by the orchestrator and all
  subagents in a run.
- b775200: Reconstruct resumed contexts from compaction events and enforce per-subagent
  token and time budgets, cancellation, and failure envelopes.
- 8329231: Resume sessions, compact long contexts, and delegate bounded exploration to a
  subagent through the task tool.
- f85b98d: Add read-only `reviewer` and `planner` subagent types with type-specific
  prompts, selectable through the `task` tool.
- b77818b: Continue one conversation across runs, record per-run session boundaries, and
  add an on-demand repo map tool.
- 173274e: Extract the Delegation runner from the task tool. A Delegation module now owns
  subagent token and time budgets, cancellation, scheduling, the missing-result
  reminder, transcript writes, progress events, and tagged result envelopes; the
  task tool validates its schema and maps the result to a Tool result. Envelope
  tags, transcript records, approval attribution, shared checkpoints, and
  read-only/implementer concurrency limits are unchanged.
- 84e5e07: Prepare state-changing tool calls once. The `Tool` interface now has exactly one
  execution shape per tool: `write_file`, `edit_file`, and `shell` declare
  `prepare` and return an approval preview bound to an executor for the same
  prepared state; read-only and control tools keep `execute`. Approval previews
  still truncate for display, but the applied change is always the full prepared
  change. `edit_file` now refuses to overwrite a file that changed after
  preparation, and preparation failures surface as tool errors before approval or
  a checkpoint.
- 68a5e26: Share one Run execution context with delegated tools. `AgentOptions` now carries
  a `RunExecutionContext` for provider and model selection, subagent
  provider/model/budget, permissions, workspace root, approval rules and approver,
  checkpoint, compaction, retries, step and output limits, and temperature; each
  Run supplies only its signal, tools, session id, messages, system prompt,
  callbacks, and per-delegation attribution. The mirrored delegation host is
  gone: the Delegation runner builds a child Run from the same execution context,
  so a new Run dependency is threaded once. Tool behavior, events, approvals,
  checkpoints, transcripts, budgets, and subagent results are unchanged.
- 84e5e07: Add one workspace walker that owns fixed and `.gitignore` matching, sorted
  traversal, symlink containment, entry/file/byte caps, and abort checks.
  Checkpoint snapshots and the repo map now consume it as visitors, so workspace
  policy cannot drift between them.

### Patch Changes

- 9346857: Report a missing bash executable with actionable guidance, honor the `BASH`
  environment variable on every platform, and cover Windows path-case, CRLF
  session, and missing-shell behavior with tests.
- Updated dependencies [a1dcfdb]
- Updated dependencies [975aaa6]
- Updated dependencies [eeceb81]
- Updated dependencies [3613d8c]
- Updated dependencies [b775200]
- Updated dependencies [8329231]
- Updated dependencies [f85b98d]
- Updated dependencies [b77818b]
- Updated dependencies [f85b98d]
- Updated dependencies [84e5e07]
- Updated dependencies [68a5e26]
- Updated dependencies [84e5e07]
- Updated dependencies [84e5e07]
  - @mini-agent/core@0.1.0
