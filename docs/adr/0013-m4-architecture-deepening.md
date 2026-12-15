# ADR-0013: Prepared tool calls and M4 architecture deepening

- Status: accepted
- Date: 2026-12-15
- Implementation: all six M4 slices ship: prepared tool calls (#29), one CLI
  Run recording interface (#30), one Session reader (#31), one workspace walker
  (#32), the interactive Session (#33, #34), the Delegation runner (#35), and
  the shared Run execution context (#36).

## Context

M1 through M3 grew mini-agent around six responsibilities that were spread
across modules: approval evidence and tool execution, CLI Run recording,
Session JSONL reading, interactive command effects, subagent delegation, and
workspace traversal. The feature set works, but the seams duplicate policy. The
most serious symptom is that a state-changing tool computed its approval
preview and its executed change in two independent passes, so a file changed
during approval could produce a different result than the one approved.

M4 deepens those six areas in vertical slices. This ADR records the decisions
that change interfaces or protocols; the remaining slices preserve behavior.

## Decision

### Prepared tool calls

- A Tool has exactly one execution shape. A state-changing tool declares
  `prepare`; a read-only or control tool declares `execute`. The interface
  forbids declaring both.
- `prepare` validates the arguments, confines paths, reads the current
  workspace state, and returns an approval preview plus an executor bound to
  that prepared state.
- The loop prepares once after argument parsing and permission evaluation,
  before approval and checkpoint. Approval rules and the approver see the
  prepared preview; the checkpoint is created after approval; the prepared
  executor applies exactly that state.
- `edit_file` captures the original content and refuses to apply if the file
  changed after preparation. `write_file` writes the prepared content, and
  `shell` runs the prepared command, cwd, and timeout.
- Preparation failures are tool errors before any prompt or checkpoint.
  Read-only and control tools keep the tool-summary preview.
- Writable tools re-confine their target path at execution, so an approval wait
  cannot be used to swap a path outside the workspace.

### CLI Run recording

- The CLI Run interface owns Run recording: start and end, messages, usage,
  approvals, todos, checkpoints, and compaction.
- Callers pass the prompt and view inputs: signal, approver, system, initial
  messages, and an event listener. They do not wire recorder callbacks or track
  pending session writes.
- Run facts are recorded best-effort and awaited through one flush. A
  command-level compaction record reports its write failure so the command can
  surface it.

### Session reader

- One Session reader scans a JSONL file once and produces the header, records,
  warnings, summary counts, usage, and compaction context.
- Resume, recent-Session listing, and id resolution compose the reader.
  `SessionStore` is the append handle and does not parse.
- The on-disk format is unchanged.

### Run execution context

- `RunExecutionContext` holds the configuration and dependencies a parent Run
  and every delegated child Run share: provider and model selection, subagent
  provider/model and budget, permissions, workspace root, approval rules and
  approver, checkpoint, compaction, retry policy, step and output limits, and
  temperature.
- `AgentOptions` composes that context with the values that belong to one Run
  alone: tools, signal, session id, initial messages, system prompt, callbacks,
  and approval attribution.
- The Delegation runner derives a child execution context from the shared one:
  the subagent provider and model when configured, the reminder step limit when
  needed, and the child signal plus per-delegation attribution. The mirrored
  delegation host is removed, so adding a Run dependency changes one interface.

### Workspace walker

- One workspace walker owns fixed and `.gitignore` matching, sorted traversal,
  symlink policy, entry/file/byte caps, and abort checks.
- Checkpoint snapshots and the repo map are visitors. Their output formats,
  manifests, caches, and limits are unchanged.
- Symlinked entries are skipped entirely and symlinked directories are never
  descended through. This preserves the checkpoint's safe snapshot semantics
  and the repo map's existing symlink behavior, and keeps cap accounting
  aligned with what visitors actually consume.

### Sequencing

- Prepared tool calls land first because they close the approval evidence gap.
- Run recording lands before interactive Session extraction, which is its first
  consumer.
- The Session reader and workspace walker are independent and may land in
  parallel with the CLI work.
- The Delegation runner follows prepared tool calls; the shared Run execution
  context follows the runner.

## Consequences

- The Tool interface is a breaking change for custom tools. A read-only tool
  keeps `execute`; a state-changing tool replaces its preview/execute pair with
  `prepare`.
- Approval evidence and execution are the same object. An edit that cannot be
  applied to the current file fails instead of silently overwriting newer
  content.
- TUI and headless recording cannot drift, and one flush point covers both.
- Resume, listing, and id resolution share malformed/legacy handling and read
  each candidate file once.
- Checkpoint snapshots and the repo map share workspace policy; symlinks remain
  excluded from both.
- Prepared state holds file content in memory, bounded by the existing text file
  limit.
