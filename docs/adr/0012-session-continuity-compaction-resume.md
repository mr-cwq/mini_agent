# ADR-0012: Session continuity, compaction, and resume

- Status: accepted
- Date: 2026-12-14
- Implementation: session continuity (#12), resume (#14), compaction core
  (#15), resume reconstruction from a compaction event (#16), and the TUI slash
  commands (#21) ship.

## Context

M1 and M2 treated a run as the unit of conversation: every `runAgent` call
started from an empty message history. M3 adds compaction, `--resume`, and
multi-run sessions, which only make sense if runs in one session share a
conversation. The session file format and the compaction artifact are protocol
decisions that are expensive to change after sessions exist.

## Decision

- A session is one conversation. Multiple runs in a session share one message
  history; each new prompt continues the prior messages. `runAgent` accepts
  initial messages so the TUI and `--resume` use the same path.
- A session JSONL has one `session_start`, then a `run_start`/`run_end` pair per
  run. Resuming appends to the same file rather than forking a new session.
- `--resume <session-id|path>` loads the prior messages, validates the workspace
  and model profile, and refuses on mismatch unless `--force`. The TUI's
  `/resume` loads a session as the current context and rebinds the recorder.
- The TUI's `/compact` records the same compaction event as an automatic
  compaction. `/model` switches the orchestrator profile and its context window
  for later runs while leaving the compact and subagent roles unchanged.
- Compaction triggers at 80% of the model profile's `contextWindow`
  (configurable, default 128k when unspecified). It uses the `compact` model
  role to produce a summary with goal, settled decisions, relevant files,
  pending work, and errors. The kept context is the system prompt, the summary,
  and the last 6 messages; a tool call and its result are never split.
- A failed summary aborts the run. Context is not silently truncated.
- Compaction records a `compaction` event with the summary, the covered message
  count, and the kept messages. Resume reconstructs the compacted context from
  that event instead of summarizing again. The original messages stay in the
  JSONL.
- A run returns its final system prompt together with its messages. The TUI
  carries that prompt into later runs, so a compaction summary survives across
  runs instead of being recomputed. Resume recovery of that prompt is #16.

## Consequences

- Resume is cheap and faithful: it reuses the summary the run actually used.
- Session files grow because raw messages are retained; pruning is a later
  concern.
- The `compaction` event and the `run_start`/`run_end` records are protocol
  changes; consumers must handle them and ignore unknown variants.
- Changing a profile's `contextWindow` changes when future runs compact, but
  existing sessions keep the summaries they recorded.
- Refusing a workspace or model mismatch protects against misleading context;
  `--force` is the explicit escape hatch.
