# Configuration

mini-agent reads JSON configuration from three layers and applies CLI flags on
top. Secrets come from environment variables, never from configuration files.

## Layers and precedence

From lowest to highest precedence:

1. `~/.config/mini-agent/config.json`
2. `<workspace>/.mini-agent/config.json`
3. `MINI_AGENT_*` environment variables
4. CLI flags

Files are merged, not replaced: `models` merges per profile, `roles` merges per
role, and `compaction` and `subagents` merge per key. Other top-level keys take
the higher layer's value.

A missing file is not an error. Invalid JSON, an unknown shape, or a failed
validation produces a readable error that names the offending path.

## Full schema

```json
{
  "models": {
    "main": {
      "provider": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "model": "deepseek-chat",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "headers": { "X-Example": "value" },
      "contextWindow": 128000,
      "temperature": 0.2,
      "maxOutputTokens": 8192,
      "pricing": {
        "inputPerMillion": 0.27,
        "outputPerMillion": 1.1,
        "currency": "USD"
      }
    }
  },
  "roles": {
    "orchestrator": "main",
    "subagent": "main",
    "compact": "main"
  },
  "maxSteps": 50,
  "permissions": "plan",
  "compaction": {
    "threshold": 0.8,
    "keepMessages": 6
  },
  "subagents": {
    "maxTokens": 100000,
    "timeoutMs": 600000
  },
  "delegation": {
    "nonGitImplementers": "reject",
    "graphMaxTokens": 500000,
    "graphTimeoutMs": 1800000
  }
}
```

### `models`

A record of named **model profiles**. Every profile uses the
`openai-compatible` provider.

| Key               | Type    | Default                | Meaning                                                                                                                                                                |
| ----------------- | ------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`        | string  | `openai-compatible`    | The only v1 wire format.                                                                                                                                               |
| `baseURL`         | URL     | required               | API base URL, for example `https://api.deepseek.com`.                                                                                                                  |
| `model`           | string  | required               | Model name sent to the provider.                                                                                                                                       |
| `apiKeyEnv`       | string  | `MINI_AGENT_API_KEY`   | Environment variable that holds the API key.                                                                                                                           |
| `headers`         | object  | none                   | Extra HTTP headers.                                                                                                                                                    |
| `contextWindow`   | integer | 128000 when compacting | The model's hard context limit, in tokens.                                                                                                                             |
| `temperature`     | number  | provider default       | 0 to 2.                                                                                                                                                                |
| `maxOutputTokens` | integer | provider default       | Output token cap per response.                                                                                                                                         |
| `pricing`         | object  | none                   | Optional cost display: `inputPerMillion`, `outputPerMillion`, optional `cacheReadPerMillion` and `cacheWritePerMillion` (currency per million tokens), and `currency`. |

The API key itself is never read from JSON. `apiKeyEnv` names the environment
variable; a missing variable fails startup with a clear error.

### `roles`

Maps three roles to profile names:

| Role           | Used for              | Fallback                                           |
| -------------- | --------------------- | -------------------------------------------------- |
| `orchestrator` | The top-level agent.  | `models.main`, else first profile                  |
| `subagent`     | Delegated subagents.  | The orchestrator profile                           |
| `compact`      | Compaction summaries. | The `subagent` role, then the orchestrator profile |

A reviewer is a subagent **type**, not a model role.

### Other keys

| Key                             | Default    | Meaning                                                  |
| ------------------------------- | ---------- | -------------------------------------------------------- |
| `maxSteps`                      | `50`       | Maximum model steps in one Run.                          |
| `permissions`                   | `plan`     | `plan`, `ask`, or `auto`.                                |
| `compaction.threshold`          | `0.8`      | Fraction of the context window that triggers compaction. |
| `compaction.keepMessages`       | `6`        | Recent messages kept after compaction.                   |
| `subagents.maxTokens`           | `100000`   | Token budget for one subagent.                           |
| `subagents.timeoutMs`           | `600000`   | Time budget for one subagent, in milliseconds.           |
| `delegation.nonGitImplementers` | `reject`   | `reject` or `serial-unisolated` in a non-git workspace.  |
| `delegation.graphMaxTokens`     | `500000`   | Token allowance for all nodes in one graph.              |
| `delegation.graphTimeoutMs`     | `1800000`  | Admission window for one graph, in milliseconds.         |
| `delegation.applyMaxPatchBytes` | `10485760` | Maximum gzip-compressed `change.patch` bytes per apply.  |
| `delegation.applyMaxPatchFiles` | `5000`     | Maximum files changed per apply patch.                   |

## Environment variables

| Variable                                      | Effect                                                  |
| --------------------------------------------- | ------------------------------------------------------- |
| `MINI_AGENT_PERMISSION_MODE`                  | Overrides `permissions`.                                |
| `MINI_AGENT_MAX_STEPS`                        | Overrides `maxSteps`.                                   |
| `MINI_AGENT_SUBAGENT_MAX_TOKENS`              | Overrides `subagents.maxTokens`.                        |
| `MINI_AGENT_SUBAGENT_TIMEOUT_MS`              | Overrides `subagents.timeoutMs`.                        |
| `MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS`  | Overrides `delegation.nonGitImplementers`.              |
| `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS`      | Overrides `delegation.graphMaxTokens`.                  |
| `MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS`      | Overrides `delegation.graphTimeoutMs`.                  |
| `MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES` | Overrides `delegation.applyMaxPatchBytes`.              |
| `MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES` | Overrides `delegation.applyMaxPatchFiles`.              |
| `MINI_AGENT_BASE_URL`                         | Sets `models.main.baseURL`.                             |
| `MINI_AGENT_MODEL`                            | Sets `models.main.model`.                               |
| `MINI_AGENT_API_KEY_ENV`                      | Sets `models.main.apiKeyEnv`.                           |
| `<apiKeyEnv>`                                 | The API key read by the selected profile.               |
| `BASH`                                        | Overrides the `bash` executable used by the shell tool. |

`MINI_AGENT_BASE_URL`, `MINI_AGENT_MODEL`, and `MINI_AGENT_API_KEY_ENV` create or
update the `main` profile. That makes a configuration file optional when those
three variables are set.

## Delegation

`delegation.nonGitImplementers` decides whether `task_plan` may run implementer
nodes in a non-git workspace. The default, `reject`, refuses the whole plan with
`isolation_unavailable`; `serial-unisolated` runs implementers serially and
directly in the workspace, reports apply `not_applicable`, and adds the
isolation warning to the Graph result. A git-top-level workspace always uses
worktree isolation and ignores this opt-in; a repository subdirectory or a
failed repository probe rejects implementers. The policy is config-only:
plans, prompts, and model input cannot enable it.

Each graph also has a token budget and an admission window
(`delegation.graphMaxTokens` / `delegation.graphTimeoutMs`). A node's allowance
still comes from `subagents.maxTokens` and `subagents.timeoutMs`; the graph
limits decide how many nodes may be admitted. A node the graph cannot fund never
starts and reports `budget_exceeded` with `graph_budget_exceeded` and the
exhausted dimension (`tokens` or `time`); admitted nodes finish and unstarted
nodes do not block downstream.

Admission is concurrent and fair: up to three read-only nodes run at once, an
implementer runs alone after in-flight read-only work drains, and plan order
breaks ties without overtaking. The graph and `task` share one capacity gate.
The graph time limit is an admission deadline, not a hard kill: every admitted
node must still fit its full `subagents.timeoutMs` before it starts, so admitted
node timers expire at or before the deadline. The model cannot raise or lower
these limits; they come only from configuration and environment variables.

Git-top-level implementer plans also use ordered apply. `delegation.applyMaxPatchBytes`
(default `10485760`, gzip-compressed `change.patch` bytes) and
`delegation.applyMaxPatchFiles` (default `5000`) cap each apply patch; exceeding
either is a pre-materialization `conflict(patch_too_large)`, and invalid values
fail closed as positive integers. `ask` requires a dedicated per-apply approval
preview/attribution and never reads or writes approval rules; `auto` requires
one complete parent safety checkpoint per graph attempt. `graph rollback` is an
explicit terminal-graph audit action with no apply approval or rollback
checkpoint. Stage 5 evidence for AP-01..07, F-13..16, and CR-03 is recorded in
[delegation-evaluation.md](design/delegation-evaluation.md): `config.test.ts`
apply caps, `patch.test.ts` patch/file-type/symlink/mode caps,
`apply.test.ts`/`apply-service.test.ts` clean/conflict/drift/race/I/O,
`graph-engine.apply.test.ts` and `task-plan-isolation.test.ts`
approval/checkpoint/ordering, `reconstruct.apply.test.ts`/`resume-apply.test.ts`
CR-03 recovery, `rollback.test.ts`/`rollback.property.test.ts` and
`apps/cli/src/graph-rollback.test.ts` suffix/conflict/audit, plus the offline
`delegation-apply` eval. Stage 5 limits: no
automatic conflict resolution and no apply/rollback for `task` or non-git
`serial-unisolated` implementers. Apply/rollback evidence and preserved
worktrees are retained until explicit Graph GC.

Stage 6 observability adds **no configuration keys or environment variables**.
Dependency digest bounds, Graph report fields, Graph lifecycle events,
`GraphResult.transcriptIndexPath`, the Transcript index artifact, and the TUI
graph panel are fixed contracts and engine-generated values; the model, plans,
and prompts cannot change them. Stage 6 evidence (DG-01..03, EV-01..08,
GR-01..02, TI-01..02, PS-01) is recorded in
[delegation-evaluation.md](design/delegation-evaluation.md) and
[delegation-threat-model.md](design/delegation-threat-model.md), including the
offline `delegation-observability` eval on ubuntu and windows.

Stage 7 adds **no configuration keys or environment variables**. Graph GC is
invoked explicitly with `mini-agent graph gc` (dry-run by default; `--apply`
requires `--plan` or `--older-than` and holds the Run lock; preserved worktrees
require `--include-worktrees`), and the live `live-graph` eval uses the existing
live environment variables (`MINI_AGENT_API_KEY` / `MINI_AGENT_API_KEY_ENV`,
`MINI_AGENT_BASE_URL`, `MINI_AGENT_MODEL`). Failure injection, crash tests,
performance bounds, and security checks are fixed contracts, not runtime
configuration. Stage 7 evidence (GC-01..08, F-01..F-18 gaps, PERF-01..03,
T1–T16, cross-platform, live EVAL-02) is recorded in
[delegation-evaluation.md](design/delegation-evaluation.md),
[delegation-threat-model.md](design/delegation-threat-model.md), and
[docs/releases/0.2.0.md](releases/0.2.0.md).

## CLI overrides

These flags win over every configuration layer:

- `--permission-mode <plan|ask|auto>`
- `--max-steps <n>`
- `--model <profile>`

See [cli.md](cli.md).

## Permissions and approval rules

Permission modes:

- `plan` — read-only tools only.
- `ask` — state-changing calls need approval.
- `auto` — state-changing calls run after the run checkpoint.

Workspace approval rules persist in `.mini-agent/permissions.json`:

```json
{
  "version": 1,
  "rules": [
    { "match": "path", "value": "src/generated.ts" },
    { "match": "command", "value": "pnpm test" },
    { "match": "tool", "value": "shell" }
  ]
}
```

- `path` matches one exact workspace-relative file path.
- `command` matches one exact trimmed command string.
- `tool` matches every call to one tool.

A matching rule skips the approval prompt. Rules created with the “session”
scope live in memory only; “workspace” scope rewrites this file. A malformed
rules file is ignored with a warning rather than failing the run.

## Agent state and on-disk layout

All generated state lives under `.mini-agent/` in the workspace:

| Path                                                               | Contents                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------- |
| `sessions/<timestamp>-<id>.jsonl`                                  | Session records                                         |
| `checkpoints/<checkpoint-id>/`                                     | File snapshots and manifests                            |
| `permissions.json`                                                 | Workspace approval rules                                |
| `run.lock`                                                         | Marker for an active Run                                |
| `subagents/<session-id>/<tool-call-id>.jsonl`                      | Per-delegation transcripts                              |
| `subagents/<session-id>/<plan-id>/<node-id>/attempt-<n>.jsonl`     | Graph node transcripts                                  |
| `worktrees/<plan-id>/node-<node-id>/attempt-<n>/`                  | Isolated implementer worktrees                          |
| `delegation/<plan-id>/baseline.json`                               | Graph baseline manifest (`0600`)                        |
| `delegation/<plan-id>/node-<node-id>/attempt-<n>/transcript.jsonl` | Archived node transcripts                               |
| `delegation/<plan-id>/transcript-index.json`                       | Derived Transcript index artifact (`0600`, dir `0700`)  |
| `delegation/<plan-id>/node-<node-id>/attempt-<n>/apply-<m>/`       | Apply patch/manifest/log/conflict artifacts (`0600`)    |
| `delegation/<plan-id>/rollback/<rollback-id>/`                     | Rollback manifest/reverse patches/log/conflict (`0600`) |
| `tool-output/<session-id>/<tool-call-id>.*.log`                    | Full shell output                                       |
| `repo-map.json`                                                    | Cached repo map                                         |

These files are agent state, not source content. They are excluded from
checkpoint snapshots and the repo map. The Transcript index artifact is a
derived convenience copy; durable session records remain authoritative.

## Secrets

- Accept model API keys only from environment variables.
- The shell tool removes environment variables whose names look like secrets
  (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`) from child processes.
- Known secret values are redacted from shell output.
- Configuration files must not contain credentials.

This is secret containment, not a guarantee that a determined command cannot
read a secret. See [ADR-0008](adr/0008-secret-containment.md).
