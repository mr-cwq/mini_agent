# CLI reference

```
mini-agent [options]
mini-agent restore <checkpoint-id> [--dry-run] [--force]
mini-agent graph list [--session <ref>] [--output-format text|json]
mini-agent graph show <plan-id> --session <ref> [--output-format text|json]
mini-agent graph resume <plan-id> --session <ref> [--cancel] [--force] [--output-format text|json]
```

Without `-p/--print`, mini-agent starts the interactive terminal UI. It requires
both stdin and stdout to be a TTY; otherwise it exits with code 2 and points at
`-p`. With `-p`, the prompt runs headlessly, streams output, and exits when the
Run reaches a terminal outcome.

## Options

| Option                     | Default                | Meaning                                                               |
| -------------------------- | ---------------------- | --------------------------------------------------------------------- |
| `-p, --print <prompt>`     | none                   | Run one prompt non-interactively.                                     |
| `--permission-mode <mode>` | config, else `plan`    | `plan`, `ask`, or `auto`.                                             |
| `--model <profile>`        | orchestrator role      | Select a named model profile for the orchestrator.                    |
| `--output-format <format>` | `text`                 | `text`, `json`, or `stream-json`.                                     |
| `--session-dir <dir>`      | `.mini-agent/sessions` | Session transcript directory.                                         |
| `--no-session`             | sessions enabled       | Disable session persistence for this process.                         |
| `--resume <session>`       | none                   | Resume by full id, unique id prefix, or `.jsonl` path.                |
| `--force`                  | off                    | Resume despite a workspace or model profile mismatch. Only with `-p`. |
| `--max-steps <n>`          | config, else `50`      | Maximum model steps.                                                  |
| `-V, --version`            |                        | Print the version.                                                    |
| `-h, --help`               |                        | Print help.                                                           |

`--force` requires `--resume` and `--print`; interactive resume refuses a
mismatch instead of overriding it.

## Permission modes

| Mode   | Read-only tools | State-changing tools                        |
| ------ | --------------- | ------------------------------------------- |
| `plan` | Allowed         | Denied with a tool error                    |
| `ask`  | Allowed         | Approval required                           |
| `auto` | Allowed         | Allowed after the run checkpoint is created |

Headless runs without a TTY have no approver. In `ask` mode, a state-changing
call is then denied. In `auto` mode it runs after the checkpoint. In `plan` mode
it is always denied.

When `-p` runs in a TTY, approval prompts appear on stderr:

```
[o] once  [s] session  [w] workspace  [d] deny (default: deny):
```

## Delegation plans

The orchestrator can call `task_plan` with up to eight subagent nodes. Each node
has a kebab-case id, a type, a prompt, and `dependsOn` ids; a node starts only
after its dependencies complete. The Graph result follows plan order and reports
every node's status, usage, timings, transcript path, error, and bounded result,
with a deterministic summary. Accepted plans return `isError: false` even when
the graph is `partial` or `failed`; a rejection or malformed arguments are tool
errors.

Independent read-only nodes run concurrently, up to three per Run. An implementer
waits for in-flight read-only nodes, runs alone, and blocks new read-only starts;
admission follows plan order, so a later node never overtakes an earlier ready
node of its class. `task` and `task_plan` share one capacity gate. Same-turn
completions commit in plan order, and node timings exclude gate queueing.

Each graph has a token budget and an admission window. A node must reserve its
full allowance (`subagents.maxTokens`) against `delegation.graphMaxTokens` and
still fit a full `subagents.timeoutMs` before `delegation.graphTimeoutMs`. Set
them in configuration or with `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS` and
`MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS`. A node the graph cannot fund never
starts and reports `budget_exceeded` with `graph_budget_exceeded` and
`details.dimension` of `tokens` or `time`; admitted nodes finish, and there is no
blocked cascade for the graph budget. See [configuration.md](configuration.md).

Cancelling the Run stops admissions, drains in-flight nodes with their partial
usage and transcripts, cancels unstarted nodes, and preserves completed work.
The plan itself cannot be amended or cancelled through the tool.

Plan and node records (`plan_started`, `plan_rejected`, `node_started`,
`node_finished`, `graph_resumed`, `cancel_requested`, `graph_finished`) are
appended to the session JSONL through a fail-closed per-plan recorder: each
append is awaited, durable cancellation intent precedes its sweep, and a failed
append stops admissions, cancels in-flight children, appends nothing further,
and surfaces `session_not_durable` without `graph_finished`. Node transcripts
live under
`.mini-agent/subagents/<session-id>/<plan-id>/<node-id>/attempt-<n>.jsonl`.
A parent abort with a durable recorder writes `cancel_requested` before the
cancellation sweep; `graph resume --cancel` uses `graph_resumed(resumeAction:
"cancel")` only.

A plan with implementer nodes requires worktree isolation. In a git-top-level
workspace, preflight captures the graph baseline and each implementer attempt
runs in its own worktree under
`.mini-agent/worktrees/<plan-id>/node-<node-id>/attempt-<n>/`; its file tools,
shell cwd, repo map, prompt, transcript, and node checkpoint resolve there.
Dirty completed, failed, cancelled, budget-exceeded, and interrupted
worktrees are preserved for review; only completed unchanged worktrees with an
archived transcript are removed. Records and Graph results carry bounded
worktree evidence, and transcripts archive under
`.mini-agent/delegation/<plan-id>/node-<node-id>/attempt-<n>/transcript.jsonl`.
Baseline or worktree failures reject the plan before any node starts with
`isolation_unavailable` and a specific `details.reason` (for example
`non_git_workspace`, `git_subdirectory`, `baseline_unborn`,
`baseline_incomplete`, `baseline_unsupported`, `worktree_unavailable`, or
`worktree_path_too_long`). A non-git workspace rejects implementers by default
and may opt into serial, unisolated execution with
`delegation.nonGitImplementers: "serial-unisolated"` or
`MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS`; `task` implementers stay in the
parent workspace. See [configuration.md](configuration.md).

Stage 4 limits: one graph per Run, no apply/conflict/rollback, no graph events,
stream-json, or TUI graph panel, and no automatic resume on session load.
Preserved worktrees stay in place until explicit later cleanup. Stage 4
evidence lives in `packages/core/src/delegation/baseline.test.ts`,
`worktree.test.ts`, `isolation.test.ts`, `isolation.property.test.ts`,
`worktree-records.test.ts`, `packages/tools/src/task-plan-isolation.test.ts`,
`apps/cli/src/graph-resume.test.ts`, and the offline `delegation-isolation`
eval on ubuntu and windows; see [delegation-evaluation.md](design/delegation-evaluation.md).
Stage 5 adds apply/conflict/rollback, Stage 6 adds graph events/stream-json/TUI,
and Stage 7 adds orphan retention/GC, live-graph evidence, performance, and the
security review.

## Delegation graph history and resume

`mini-agent graph list [--session <ref>]` and
`mini-agent graph show <planId> --session <ref>` reconstruct graphs from session
records offline: no provider, credentials, or Run lock. They support
`--output-format text|json` only. A live Run lock is reported only as a
`liveRun` hint, never relabeling the status. Derived statuses are `completed`,
`partial`, `failed`, `cancelled`, `interrupted`, `rejected`, `unsupported`, and
`none`. `interrupted` is derived whenever no valid final record exists; corrupt
or conflicting records set `resumable: false` with `reason: "record_corrupt"` or
`"record_conflict"`. A torn or malformed trailing line stays resumable; a
malformed record before later records leaves a sequence gap and fails closed.
`recordVersion` above 1 is `unsupported`. Old sessions without delegation
records load unchanged and reconstruct `none`.

`mini-agent graph resume <planId> --session <ref> [--cancel] [--force]` loads
the current runtime, re-validates the recorded plan (current config must permit
the recorded isolation mode; implementer plans are refused under `plan`
permission; workspace/model mismatch follows the session `--resume` + `--force`
rule), and acquires the workspace Run lock for the whole attempt. It appends the
new attempt's records to the same session with no `run_start`/`run_end`,
messages, or usage writes, and prints the result. Completed, failed, blocked,
cancelled, and budget-exceeded nodes stay terminal and never re-run; interrupted
and never-started nodes run with the next node attempt. Recorded budgets,
permission mode, and isolation mode are used as the accepted plan contract; the
current runtime supplies provider, model, node allowance, permission mode,
approval rules, and checkpoints. Implementer approvals and checkpoint creation
follow the current runtime's permission mode: headless `ask` denies state
changes, and `auto` creates a checkpoint on a state-changing tool call. Resume
itself creates and restores no checkpoint; the original Run checkpoint remains
for apply recovery. The lock is verified before the attempt, before each node
admission, while waiting for children, and before finalization; lock loss
cancels in-flight children, writes no `graph_finished`, and exits non-zero
(`run_lock_lost`).
When the recorded graph uses worktree mode and any implementer is pending or
interrupted, resume re-validates the repository, worktree capability, full
baseline capture, baseline metadata compatibility, and the next-attempt path
before writing `graph_resumed` or starting any node; validation capture defines
a fresh node baseline per attempt and does not replace `plan_started`. Each
resumed implementer runs in a new `attempt-<n+1>` worktree; the old
`attempt-<n>` worktree stays untouched in place, and a missing old worktree adds
a warning to the `graph_resumed` record and result. `--cancel`, durable
`cancel_requested`, or a resume with only terminal implementers skips isolation
validation.
`--cancel` or durable `cancel_requested` starts no nodes, keeps started
interrupted attempts, cancels never-started nodes, and finalizes `cancelled`.
Refusals exit non-zero with stable codes: `graph_not_resumable`,
`record_schema_unsupported`, `graph_lock_held`, `isolation_unavailable`,
`session_not_durable`, `run_lock_lost`, `session_mismatch`. An
`isolation_unavailable` refusal includes the specific baseline/worktree reason
and details for the failing gate.

## Output formats

### `text`

Assistant text goes to stdout. Tool, approval, todo, checkpoint, and completion
summaries go to stderr. The final stderr line reports the terminal reason,
token usage, and session id.

```bash
mini-agent -p "Summarize src/loop.ts" --permission-mode plan
```

### `json`

Stdout is one JSON object after the Run:

```json
{
  "text": "final text response",
  "reason": "completed",
  "usage": { "inputTokens": 1200, "outputTokens": 300, "totalTokens": 1500 },
  "sessionId": "…",
  "sessionPath": ".mini-agent/sessions/…jsonl"
}
```

Errors produce `{ "error": "message" }`.

### `stream-json`

Stdout is newline-delimited JSON: one object per agent event, then one
`{ "type": "result", ... }` record. Event types include `text_delta`,
`tool_call_start`, `tool_call_end`, `tool_result`, `usage`, `todo_updated`,
`checkpoint_created`, `approval_requested`, `approval_resolved`,
`subagent_event`, `compaction`, `error`, and `done`.

## Exit codes

| Code  | Meaning                                                                   |
| ----- | ------------------------------------------------------------------------- |
| `0`   | The Run completed.                                                        |
| `1`   | Configuration, provider, or unrecoverable execution error.                |
| `2`   | The Run hit `max_steps`, or interactive mode was requested without a TTY. |
| `130` | The user cancelled or a restore approval was declined.                    |

## Sessions and resume

Sessions are JSONL files under `.mini-agent/sessions/` by default. One file
holds one `session_start` and one `run_start`/`run_end` pair per Run.

```bash
mini-agent -p "Continue the refactor" --resume 1a2b3c4d --permission-mode ask
mini-agent -p "Continue" --resume .mini-agent/sessions/2026-12-16T10-00-00.000Z-1a2b3c4d.jsonl
```

Resume validates the recorded workspace root, model, and profile. A mismatch
fails with a readable error unless `--force` is passed. `--force` applies the
loaded context anyway and records a warning.

`--no-session` runs without reading or writing a session. `--session-dir`
changes both the lookup and the write location. Session resume never resumes a
delegation graph automatically; use `graph resume` explicitly.

The interactive `/resume` command lists recent sessions and loads one into the
current session context.

## Interactive TUI

- Type a prompt and press Enter to submit.
- `Ctrl+C` cancels the active Run; it also denies an open approval dialog.
- `Ctrl+D` exits.
- While idle, `/help`, `/model`, `/permissions`, `/resume`, and `/compact` are
  available. Unknown slash commands show help instead of running as a prompt.
- The status bar shows the active profile, permission mode, token usage,
  optional cost, and session id.
- The approval dialog shows the prepared file preview or command and defaults to
  deny: `a` once, `s` session, `p` workspace, `d` or `Esc` deny.

Slash commands and their effects:

| Command        | Effect                                                            |
| -------------- | ----------------------------------------------------------------- |
| `/help`        | Show command help.                                                |
| `/model`       | List profiles; `/model <name>` switches the orchestrator profile. |
| `/permissions` | Show the mode; `/permissions <mode>` switches it.                 |
| `/resume`      | List recent sessions; `/resume <id                                | path>` loads one. |
| `/compact`     | Compact the current session context immediately.                  |

Commands run only while idle. `/model` and `/permissions` affect later Runs;
roles stay fixed. `/compact` records a `compaction` event in the session.

## Restore

Checkpoint ids appear in `[checkpoint] …` output and in session records.

```bash
mini-agent restore 1f3c9a2b --dry-run
mini-agent restore 1f3c9a2b
```

- Restore previews the diff counts first.
- Without `--force`, an interactive approval is required. A non-TTY
  restore refuses to proceed without `--force`.
- Restore takes a safety checkpoint first, so it can be undone.
- Restore refuses while a Run lock is live.
- Gitignored, secret-like, and oversized files are not restored.

## Examples

```bash
# Read-only investigation
mini-agent -p "Where is the session reader used?" --permission-mode plan

# Approve writes interactively
mini-agent -p "Fix the failing test" --permission-mode ask

# Unattended run with a checkpoint
mini-agent -p "Apply the migration" --permission-mode auto

# Machine-readable stream
mini-agent -p "Review this change" --output-format stream-json

# Resume with a different profile
mini-agent -p "Continue" --resume 1a2b3c4d --model cheap
```
