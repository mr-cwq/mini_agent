# CLI reference

```
mini-agent [options]
mini-agent restore <checkpoint-id> [--dry-run] [--force]
mini-agent graph list [--session <ref>] [--output-format text|json]
mini-agent graph show <plan-id> --session <ref> [--output-format text|json]
mini-agent graph resume <plan-id> --session <ref> [--cancel] [--force] [--output-format text|json|stream-json]
mini-agent graph rollback <plan-id> --session <ref> [--from <node-id>] [--output-format text|json]
mini-agent graph gc [--session <ref>] [--plan <plan-id>] [--older-than <days>] [--apply] [--include-worktrees] [--output-format text|json]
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

Plan and node records (`plan_started`, `plan_rejected`, `node_ready`,
`node_started`, `node_finished`, `graph_resumed`, `cancel_requested`,
`graph_finished`) are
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

Completed implementer worktrees land through the engine's ordered apply. Patch
generation/validation, compressed size/file caps, empty-patch detection, the
first drift check, `ask` apply approval, and the `auto` safety checkpoint happen
while an apply is `pending`. Apply approval uses a dedicated `kind: "apply"`
preview (patch pointer, changed files, insertions/deletions, warnings, baseline
fingerprint) attributed to `planId`, `nodeId`, `applyId`, and `taskCallId`; it
never reads or writes approval rules, and approver session/workspace scopes
count as `once`. `auto` requires one complete parent safety checkpoint per graph
attempt; `ask` treats an incomplete checkpoint as a warning. Passing gates
assigns monotonic `applySequence`, writes `apply_started`/`apply_prepared`,
merges in a private temp index, materializes only differing paths, and verifies
the post-fingerprint. Conflicts preserve the worktree, `change.patch`, manifest,
log, transcript, and `conflictRef` (`conflict.json` when present) and block
dependents; `applied` and `skipped(empty_patch)` clean up the worktree only after
evidence is archived. `graph resume` resolves interrupted applies by parent
fingerprint (post → recovered `applied`, never reapplied; pre → recovered
`pending` retry with the validated stored patch; ambiguous → owner-aware
safety-checkpoint restore and ordered patch replay when complete, otherwise
`apply_interrupted` conflict). Legacy Stage 4 sessions reconstruct applies as
`not_applicable`.

Stage 5 limits: one graph per Run, no automatic conflict resolution, and no
apply or per-node rollback for `task` or non-git `serial-unisolated`
implementers. Apply/rollback evidence, private tree refs, preserved worktrees,
and archived transcripts are now managed by explicit `graph gc` retention.
Stage 5 evidence (AP-01..07, F-13..16, CR-03) lives in
`packages/core/src/delegation/patch.test.ts`, `apply.test.ts`,
`apply-service.test.ts`, `graph-engine.apply.test.ts`,
`reconstruct.apply.test.ts`, `apply-reconstruction.property.test.ts`,
`resume-apply.test.ts`, `rollback.test.ts`, `rollback.property.test.ts`,
`packages/tools/src/task-plan-isolation.test.ts`,
`apps/cli/src/graph-rollback.test.ts`, and the offline `delegation-apply` eval
on ubuntu and windows; see [delegation-evaluation.md](design/delegation-evaluation.md).

Stage 6 adds dependency digests, the Graph report and Transcript index, unified
graph lifecycle events and `graph_result`, stream-json/text observability, the
TUI graph panel, and `/graph` commands, with no new configuration keys.
Conformance evidence (DG-01..03, EV-01..08, GR-01..02, TI-01..02, PS-01) lives
in the core/CLI/TUI suites and the offline `delegation-observability` eval
(`delegation-project`, ubuntu and windows); see
[delegation-evaluation.md](design/delegation-evaluation.md) and
[delegation-threat-model.md](design/delegation-threat-model.md).

Stage 7 adds explicit `graph gc` retention, rollback evidence fail-closed
checks, failure-injection and real crash/restart suites, PERF scale checks,
`graph-security.*` hardening, cross-platform verification, and the live
`live-graph` scenario; no new configuration keys are added. See
[delegation-evaluation.md](design/delegation-evaluation.md),
[delegation-threat-model.md](design/delegation-threat-model.md), and
[docs/releases/0.2.0.md](releases/0.2.0.md).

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
records load unchanged and reconstruct `none`. `graph show` also reports
post-terminal `apply_rollback_finished` audit facts (`rollbacks` in JSON and a
`Rollbacks:` block in text) without changing graph or apply status. It derives
the diagnostic Graph report and Transcript index from records: JSON adds
optional `report` and `transcriptIndex`, and text renders the Graph summary,
report, rollbacks, and transcript index. The per-plan
`.mini-agent/delegation/<planId>/transcript-index.json` artifact is written
atomically as private `0600` state (`0700` directory) only after durable
`graph_finished`; write failures warn only, records remain authoritative, and a
missing or stale artifact never changes reconstructed state. `GraphResult.summary`
stays deterministic; no `report` field is embedded in the Graph result.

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

`mini-agent graph rollback <planId> --session <ref> [--from <nodeId>] [--output-format text|json]`
reconstructs a terminal graph offline, takes the workspace Run lock for the whole
attempt, and rolls back active applied nodes in reverse `applySequence` order
with parent `postFingerprint` checks, validated reverse patches, stage-then-land
materialization, and `preFingerprint` post-checks. Without `--from` it targets
all active applied nodes; `--from` targets that effective applied implementer
and every later active apply (suffix). A durable `0600` manifest and artifacts
live under `.mini-agent/delegation/<planId>/rollback/<rollbackId>/`
(`reverse.patch`, `rollback-manifest.json`, `rollback.log`, optional
`conflict.json`). An interrupted manifest is aligned on the next rollback by
parent fingerprint: completed rollback is audited and finalized, initial
fingerprint discards the manifest, any other state refuses with
`rollback_conflict`. On a reverse conflict the command replays already-reversed
steps forward; success restores the pre-rollback state, failure preserves the
current state and all evidence. Session `apply_rollback_finished` records append
after `graph_finished` with contiguous `graphSeq` and unchanged `graphAttempt`;
they never change graph/apply state (`applied` remains). Rollback needs no apply
approval or additional safety checkpoint. Refusals and conflicts exit non-zero with
stable codes `graph_not_rollbackable`, `nothing_to_rollback`,
`rollback_conflict`, `graph_lock_held`, `session_mismatch`, and `run_lock_lost`.
`graph_not_rollbackable` carries `details.reason` including
`rollback_evidence_missing` when private pre/post tree refs were purged (or never
existed) and `rollback_evidence_mismatch` when a retained ref was altered.

## Delegation Graph GC and retention

`mini-agent graph gc [--session <ref>] [--plan <planId>] [--older-than <days>] [--apply] [--include-worktrees] [--output-format text|json]`
is the explicit offline retention command. Dry-run is the default: it scans all
session files in the workspace session directory (or only `--session`, while
still classifying other sessions' recorded plans as non-orphans), selects with
`--plan` and/or `--older-than <non-negative integer days>` based on the plan's
last durable record timestamp (including post-terminal rollback audit), and
prints eligible terminal graphs (`completed`, `partial`, `failed`, `cancelled`)
with managed archive files/bytes, Transcript index, plan-scoped private refs,
preserved worktrees, rollback manifests/audit, totals, and orphan warnings.
Interrupted, rejected, unsupported, corrupt, and incomplete/ambiguous rollback
plans are ineligible; unrecorded orphan directories/refs are warnings and are
never deleted. Dry-run never mutates sessions, artifacts, refs, or worktrees and
acquires no Run lock; a live lock is only reported as a hint.

`--apply` requires `--plan` or `--older-than`, acquires the workspace Run lock,
and removes selected eligible plans' `.mini-agent/delegation/<planId>/` archive
directory and plan-scoped private refs `refs/mini-agent/delegation/<planId>/*`.
Preserved worktrees are retained by default and removed only with
`--include-worktrees`; that flag deletes only identity-derived managed worktrees
under `.mini-agent/worktrees/<planId>/...`, using safe managed-path checks,
symlink/unknown-directory refusal, Windows cleanup retries, admin prune, and
empty-parent cleanup. Dry-run reports reclaimable worktrees and dirty-state
warnings; applied output reports removed counts. Deletion is best-effort,
idempotent, and never rewrites session records; failures are collected and exit
non-zero (`graph_lock_held`, `run_lock_lost`, `gc_incomplete`). After a purge,
`graph rollback` refuses affected plans with `rollback_evidence_missing`.
There is no automatic/background GC, TUI GC command, or new configuration key.

## Output formats

### `text`

Assistant text goes to stdout. Tool, approval, todo, checkpoint, graph
lifecycle (`[graph]`, `[node]`, `[apply]`), and completion summaries go to
stderr; `graph_result` prints the final Graph report summary. The final stderr
line reports the terminal reason, token usage, and session id.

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
`subagent_event`, `compaction`, `graph_started`, `graph_rejected`,
`graph_resumed`, `graph_cancel_requested`, `node_ready`, `node_started`,
`node_finished`, `apply_started`, `apply_prepared`, `apply_finished`,
`apply_recovered`, `graph_finished`, `graph_result`, `error`, and `done`.
Graph lifecycle events share the committed records' `planId`, `graphAttempt`,
`graphSeq`, and `at`; `graph_result` is a payload event without `graphSeq`
carrying `result` and `report`. The outer `result` stays unchanged.
`graph resume --output-format stream-json` emits the same graph event stream plus
`graph_result` (no outer Run `result` line).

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
- `Ctrl+C` cancels the active Run; during `/graph resume` it cancels the graph
  and denies an open approval dialog; in other approval dialogs it denies the
  request.
- `Ctrl+D` exits.
- `Ctrl+G` toggles the graph panel; it is ignored while an approval dialog is
  open.
- While idle, `/help`, `/model`, `/permissions`, `/resume`, `/compact`, and
  `/graph` are available. Unknown slash commands show help instead of running
  as a prompt.
- The status bar shows the active profile, permission mode, token usage,
  optional cost, and session id.
- The approval dialog shows the prepared file preview or command and defaults to
  deny: `a` once, `s` session, `p` workspace, `d` or `Esc` deny.

Slash commands and their effects:

| Command        | Effect                                                                     |
| -------------- | -------------------------------------------------------------------------- |
| `/help`        | Show command help.                                                         |
| `/model`       | List profiles; `/model <name>` switches the orchestrator profile.          |
| `/permissions` | Show the mode; `/permissions <mode>` switches it.                          |
| `/resume`      | List recent sessions; `/resume <id                                         | path>` loads one. |
| `/compact`     | Compact the current session context immediately.                           |
| `/graph`       | Show graph help; `list`, `show <planId>`, or `resume <planId> [--cancel]`. |

Commands run only while idle. `/model` and `/permissions` affect later Runs;
roles stay fixed. `/compact` records a `compaction` event in the session.

The graph panel sits above the input and below the transcript and todos. Its
header shows the short plan id, attempt, status, live elapsed time from event
timestamps, tokens/budget, and counts. Plan-order rows show the dependency
marker, node type, status, apply badge, duration, tokens, reason/error code, and
a truncated transcript pointer. It freezes on `graph_result` and shows the
Graph report summary. On TUI start and after runs or resumes, interrupted
graphs in the active session show a banner with the `/graph resume <planId>`
hint when resumable (non-resumable interruptions are marked without a hint);
scan failures only warn as system lines.

`/graph list` and `/graph show <planId>` read only the active persisted session
and never mutate session state. `/graph resume <planId> [--cancel]` runs on the
active session, holds the workspace Run lock, reuses the CLI resume validation,
seed, apply, cancellation, and error-code semantics, routes approvals through
the approval dialog, blocks concurrent input/commands, and aborts on `Ctrl+C`
with graph cancellation. TUI resume has no `--session` selector, transcript
viewer, or TUI rollback.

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
