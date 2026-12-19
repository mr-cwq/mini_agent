# Architecture

This guide explains how mini-agent is put together, what one Run does, and
where to change it. Decisions with lasting consequences live in
[`docs/adr/`](adr/); domain terms live in [`GLOSSARY.md`](../GLOSSARY.md).

## Repository map

```
apps/cli                 mini-agent: argument parsing, TUI, runtime assembly, Run recording
packages/core            agent loop, execution context, tools contract, permissions,
                         sessions, compaction, checkpoints, delegation, subagents
packages/providers       LLMProvider, OpenAI-compatible adapter, FakeProvider
packages/tools           built-in tools and the workspace jail
evals                    private fixture eval suite; not part of the product build
```

Dependency direction is `apps/cli → packages/tools, packages/providers →
packages/core`. `packages/core` does not depend on a wire format or on any
concrete tool.

The CLI is distributed as one self-contained tarball: `@mini-agent/*` packages
are inlined at build time, and prompt files are copied next to the bundle. The
internal packages remain separate source modules, not separate release
artifacts. See [ADR-0014](adr/0014-m5-distribution-eval-and-release.md).

## One Run

A Run starts from a prompt and ends at a terminal outcome. `runAgent` in
`packages/core/src/loop.ts` is the integration seam.

1. **Assemble the runtime** (`apps/cli/src/runtime.ts`). Load configuration,
   resolve the orchestrator profile and API key, build the provider, load
   approval rules, create the checkpoint manager, and create or resume the
   Session.
2. **Start the Run record.** The CLI Run interface writes `run_start` and owns
   every later session write.
3. **Build context.** Compose the system prompt from project instructions and
   the permission mode. Append the prompt.
4. **Step loop** (up to `maxSteps`):
   - Compact first when the context budget is exhausted.
   - Ask the provider to stream one response.
   - Collect text and tool calls. The loop pairs every call with exactly one
     result in the message history.
   - For each call: parse arguments, evaluate the permission policy, prepare
     state-changing calls, request approval when needed, create the shared
     checkpoint, execute the prepared call, and append a tool result. Tool
     failures become `is_error` results instead of crashing the loop.
   - Run independent read-only calls concurrently and state-changing calls
     serially.
5. **Terminate** on no tool calls (`completed`), the step limit
   (`max_steps`), cancellation, budget exhaustion, or an unrecoverable error.
6. **Finish the Run record.** The CLI Run interface writes `run_end`, awaits one
   flush, and returns the final messages, usage, and system prompt.

Retries wrap provider calls: 429, 5xx, and timeouts retry with exponential
backoff and jitter, honoring `Retry-After`, up to three attempts by default.

### Prepared state-changing calls

A state-changing tool (`write_file`, `edit_file`, `shell`) exposes
`prepare(args, context)` and returns an approval preview plus an executor bound
to the state that produced the preview. The loop prepares once, shows that
preview to approval rules and the user, creates the checkpoint, then invokes the
executor. `edit_file` refuses if the file changed after preparation, and
writable tools re-confine paths at execution. A read-only or control tool
exposes `execute` instead; a tool cannot declare both. See
[ADR-0013](adr/0013-m4-architecture-deepening.md).

## Context and compaction

- `packages/core/src/compaction.ts` owns the context budget. It compacts at 80%
  of the profile's `contextWindow` (128k when unspecified) by default.
- The `compact` role produces a structured summary: goal, settled decisions,
  relevant files, pending work, and errors.
- After compaction the loop keeps the system prompt, the summary, and the last
  six messages, and never splits a tool call from its result.
- A failed summary aborts the Run instead of silently truncating context.
- A `compaction` event carries the summary, covered count, and kept messages.
  Resume reconstructs the compacted context from that event.

## Sessions and resume

- One Session is one JSONL file under `.mini-agent/sessions/`. A file has one
  `session_start`, then one `run_start`/`run_end` pair per Run, interleaved with
  messages, usage, approvals, todos, checkpoints, and compaction records.
- `SessionStore` only appends. One Session reader scans a file once and produces
  the header, records, warnings, usage, compaction context, and mismatch data.
  Listing, resume, and id resolution all compose that reader.
- `--resume` validates the workspace, model, and profile recorded in the
  Session and refuses on mismatch unless `--force` is passed.
- Malformed records become warnings; they do not change what listing or id
  resolution do.

## Delegation

The orchestrator delegates through the `task` tool.

- `packages/tools/src/delegation.ts` owns one delegation: budget accounting,
  cancellation, scheduling, the missing-`submit_result` reminder, transcripts,
  and the tagged result envelope.
- `packages/tools/src/task.ts` is only a schema-and-result adapter.
- Built-in subagent types: `explore`, `reviewer`, and `planner` are read-only;
  `implementer` may write and run commands.
- Read-only subagents run concurrently (maximum 3). An implementer waits for
  active read-only delegations and blocks new ones until it finishes.
- A child Run receives a derived `RunExecutionContext`; per-run values (signal,
  tools, system prompt, callbacks, approval attribution) stay beside it.
- Each delegation writes its own transcript under
  `.mini-agent/subagents/<session-id>/<tool-call-id>.jsonl`. The parent Session
  records only the `task` call and its result.
- Nesting depth is 1: a subagent cannot delegate further.

The orchestrator runs plans through `task_plan`.

- `packages/core/src/delegation/` owns the protocol, engine-minted plan ids,
  all-at-once validation, graph state, the pure admission scheduler, the token
  ledger, the concurrent engine, baseline capture and worktree isolation
  services, the bounded Graph result, durable graph records and the fail-closed
  recorder, tolerant reconstruction, the seeded resume engine, implementer
  preflight, patch/apply primitives and evidence, CR-03 apply recovery,
  terminal-graph rollback, the dependency digest, Graph report, Transcript
  index, and graph lifecycle event projection. Core never imports tools.
- `packages/tools/src/task-plan.ts` adapts the tool: control checks, the Run's
  single graph lease, preflight/baseline capture, and the executor that wraps
  subagent execution (forwarding the engine-resolved worktree execution root).
- One graph per Run. Up to three read-only nodes run concurrently; an
  implementer runs alone, waits for in-flight read-only work, and blocks new
  read-only starts. Admission follows plan order without overtaking, and
  same-turn completions commit in plan order.
- Every node acquires a lease on the Run's shared delegation gate before it is
  `running`, so `task` and `task_plan` share the same capacity. A failed node
  blocks its dependents while independent branches continue.
- Graph budgets bound admissions: each node reserves its full allowance against
  `delegation.graphMaxTokens` and must fit a full node timeout before
  `delegation.graphTimeoutMs` (or the `MINI_AGENT_DELEGATION_GRAPH_*` variables).
  A node the graph cannot fund never starts and reports `budget_exceeded` with
  `graph_budget_exceeded` and the exhausted dimension.
- The Run's abort stops admissions, drains in-flight nodes with their partial
  usage and transcripts, cancels unstarted nodes, and preserves completed work.
- The engine writes `plan_started`, `node_ready`, `node_started`,
  `node_finished`, `graph_resumed`, `cancel_requested`, and `graph_finished` to
  the session
  through a fail-closed recorder; a validation or preflight rejection writes
  only `plan_rejected`. Every append is awaited; a failed append stops
  admissions, cancels in-flight children, appends nothing further, and reports
  `session_not_durable` without `graph_finished`. Node finishes keep a bounded
  envelope for later reconstruction.
- `scanDelegationRecords` and `reconstructGraph` derive graph state from
  records alone. `interrupted` is derived, never live; torn tails stay
  resumable while gaps, conflicting duplicates, contradictory finals, illegal
  ordering, and unsupported record versions fail closed. Prompts, transcripts,
  and envelopes never determine state; old sessions without delegation records
  reconstruct `none` with no new warnings.
- `graph show` and `graph list` are offline and lock-free, reporting a live Run
  lock only as a hint. `graph resume` re-validates the recorded plan, takes and
  verifies the Run lock for the whole attempt, continues `graphSeq` and
  `graphAttempt`, preserves terminal nodes, accumulates prior token usage while
  resetting the admission deadline and node allowance, and appends only graph
  records to the same session. Lock loss cancels in-flight children, writes no
  `graph_finished`, and surfaces `run_lock_lost`. Resume uses recorded budgets,
  permission mode, and isolation mode as the accepted plan contract while the
  current runtime supplies provider, model, node allowance, permission mode,
  approvals, and checkpoints; implementer approvals and checkpoint creation
  follow the current runtime's permission mode (headless `ask` denies state
  changes, `auto` creates one), and resume creates or restores no checkpoint of
  its own. For worktree-mode graphs with pending implementers, resume
  re-validates repository, worktree capability, full baseline capture, and
  baseline metadata compatibility before `graph_resumed`/starts; resumed
  implementers run in fresh `attempt-<n+1>` worktrees from fresh node baselines,
  leaving old `attempt-<n>` worktrees untouched (missing old worktrees add a
  durable warning).
- Implementers require worktree isolation. In a git-top-level workspace,
  preflight captures a dirty/untracked graph baseline (excluding agent state,
  secret-like, ignored, and oversized paths) and rejects the whole plan with
  `isolation_unavailable` and a specific reason when capture is unsupported or
  incomplete. Each implementer attempt gets an engine-provisioned worktree from
  a fresh node baseline; file tools, repo map, shell cwd, child prompt, live
  transcript, and a lazily created node checkpoint resolve against the
  worktree while parent session records stay parent-scoped. Worktree children
  inherit no parent approval rules: `ask` requires explicit plan/node-attributed
  approval per state-changing call, and `auto` uses the node checkpoint.
  Transcripts archive under `.mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/`
  before cleanup; only completed unchanged archived worktrees are removed, and
  dirty/failed/cancelled/budget-exceeded/interrupted worktrees are preserved
  with evidence. `graph resume` re-validates isolation and provisions fresh
  `attempt-<n+1>` worktrees while leaving old ones untouched. A non-git
  workspace rejects implementers unless configuration opts into serial,
  unisolated execution; `task` implementers stay in the parent workspace.
- Completed implementer worktrees land in ordered apply. While an apply is
  `pending`, the engine generates and validates the result patch, enforces
  compressed-byte/file caps, skips empty diffs, runs the first drift check, asks
  for per-node apply approval in `ask`, and obtains one complete parent safety
  checkpoint per graph attempt in `auto` (incomplete is a conflict; `ask` treats
  it as advisory). Apply approval uses a `kind: "apply"` preview and
  plan/node/apply attribution, never reads or writes approval rules, and treats
  approver session/workspace scopes as `once`; denial records `skipped` and
  blocks dependents. Passing gates assigns monotonic `applySequence`, writes
  `apply_started`/`apply_prepared`, runs the cached three-way merge in a private
  temp index, retains pre/post tree refs, writes immutable `change.patch`,
  manifest, and log artifacts (`0600`), materializes only differing paths, and
  verifies the post-fingerprint. Conflicts preserve the worktree, patch,
  manifest, log, transcript, and `conflictRef`; `applied` and
  `skipped(empty_patch)` remove the worktree only after evidence is archived.
  Dependents wait for a successful apply; cancellation skips pending applies but
  lets a running apply settle. `plan_started.applyMode: "pending"` marks Stage 5
  plans; old sessions reconstruct applies as `not_applicable`.
- `apply_recovered` and CR-03 resume resolve interrupted applies against the
  parent fingerprint: post-fingerprint becomes recovered `applied` and never
  reapplies; pre-fingerprint becomes recovered `pending` and retries as
  `applyAttempt + 1` with the validated stored patch and a new `applyId`; an
  ambiguous parent restores the recorded complete safety checkpoint only through
  an owner-aware live-lock check, replays already-applied patches in sequence,
  and retries, or records an `apply_interrupted` conflict when evidence or
  restore/replay is missing. Owner-aware restore never runs implicitly outside
  CR-03 recovery.
- `graph rollback <planId> --session <ref> [--from <nodeId>]` is an offline,
  lock-held audit action over terminal graphs. It rolls back active applied
  nodes in reverse `applySequence` order (or a suffix from `--from`) with
  post-fingerprint checks, validated reverse patches/stage-then-land, and
  pre-fingerprint post-checks; reverse conflicts replay already-reversed steps
  forward, restoring the pre-rollback state when possible or preserving state
  and evidence. A durable manifest and `0600` artifacts make interrupted
  rollback alignable by parent fingerprint (completed audited, initial
  discarded, otherwise refused). Post-terminal `apply_rollback_finished` records
  append after `graph_finished` with contiguous `graphSeq` and unchanged
  `graphAttempt`, never change graph/apply state, and are exposed by
  reconstruction and `graph show`. Rollback needs no apply approval or rollback
  checkpoint.
- Stage 5 limits: one graph per Run, no automatic conflict resolution, no apply
  or per-node rollback for `task` or non-git `serial-unisolated` implementers,
  and no automatic artifact retention/GC, live-graph evidence, performance
  limits, or full security review yet.
- Stage 6 observability: dependent child prompts append a bounded untrusted
  Dependency digest of direct dependencies in plan order (no `next_steps`,
  errors, or transcripts); `GraphResult.summary` stays deterministic while a
  diagnostic Graph report is derived from live or reconstructed facts; the
  Transcript index is derived from records and written atomically as a private
  per-plan artifact only after durable `graph_finished` (an optional
  `GraphResult.transcriptIndexPath` warns without changing graph status on
  failure). A unified commit sequence emits one public event per committed
  lifecycle record with matching `planId`/`graphAttempt`/`graphSeq`/`at`
  (no-sink runs sequence contiguously); additive `node_ready`,
  `apply_prepared`/`apply_recovered`, and `graph_resumed` keep streams aligned,
  while `graph_result` is a no-`graphSeq` payload emitted after
  `graph_finished` and before the `task_plan` tool result. Stream-json emits
  graph events unchanged with the outer Run `result` unchanged; text stderr
  prints compact lifecycle and report summaries; the TUI adds an event-driven
  frozen graph panel, interrupted banner, `Ctrl+G`, and `/graph list|show|resume`
  over the active session. Stage 6 adds no configuration keys.
- Stage 7 hardening: explicit offline `mini-agent graph gc` provides dry-run
  inventory (session/plan/older-than filters, text/JSON) and Run-locked
  `--apply` for terminal plans' managed archives and plan-scoped private refs;
  preserved worktrees are removed only with `--include-worktrees`; unrecorded
  orphans are warning-only; `graph rollback` fails closed with
  `rollback_evidence_missing`/`rollback_evidence_mismatch`. Failure-injection
  tests (`failure-injection.test.ts`, `task-plan-failure-injection.test.ts`),
  the built-CLI crash/restart suite (`crash.graph.test.ts` via `pnpm test:crash`
  after Build in CI/release), PERF-01..03 (`graph-performance.perf.test.ts`),
  `graph-security.*` suites (with reconstruction and protected `.git`/
  `.mini-agent` path hardening), and the live-only `live-graph` scenario
  (`evals/fixtures/live-graph`). Stage 7 adds no configuration keys.
- Stage 5 evidence: `patch.test.ts`, `apply.test.ts`, `apply-service.test.ts`,
  `graph-engine.apply.test.ts`, `reconstruct.apply.test.ts`,
  `apply-reconstruction.property.test.ts`, `resume-apply.test.ts`,
  `rollback.test.ts`, `rollback.property.test.ts`,
  `task-plan-isolation.test.ts`, and `apps/cli/src/graph-rollback.test.ts`
  cover AP-01..07, F-13..16, and CR-03; the offline `delegation-apply` eval runs
  on ubuntu and windows.
- Stage 6 evidence: `dependency-digest.test.ts`, `graph-report.test.ts`,
  `transcript-index.test.ts`, `transcript-index.artifact.test.ts`,
  `graph-events.test.ts`, `graph-result.test.ts`,
  `packages/tools/src/task-plan.test.ts`, `apps/cli/src/render.test.ts`,
  `graph-event-text.test.ts`, `graph-report-text.test.ts`,
  `transcript-index-text.test.ts`, `graph-resume.test.ts`, `graph-command.test.ts`,
  `graph-panel.test.tsx`, `tui-graph.test.tsx`, and
  `interactive-session-graph.test.ts` cover DG-01..03, EV-01..08, GR-01..02,
  TI-01..02, and PS-01; the offline `delegation-observability` eval runs on
  ubuntu and windows. See [delegation-evaluation.md](design/delegation-evaluation.md)
  and [delegation-threat-model.md](design/delegation-threat-model.md).
- Stage 7 evidence: `graph-gc.test.ts`, `graph-gc-delete.ts`,
  `apps/cli/src/graph-gc-command.test.ts`, `graph-security.*.test.ts`,
  `graph-performance.perf.test.ts`, `failure-injection.test.ts`,
  `apps/cli/src/crash.graph.test.ts`, and the live EVAL-02 scenario cover
  GC-01..08, F-01..F-18 gaps, PERF-01..03, T1–T16, cross-platform boundaries,
  and live results recorded in [0.2.0 release notes](releases/0.2.0.md).
  Remaining: none; Stage 7 is accepted and parent #54 closes with the `0.2.0`
  release.

## Permissions, checkpoints, and the workspace

- `plan` allows read-only tools; `ask` requires approval for state-changing
  calls; `auto` allows them after a checkpoint.
- Approval scopes are once, session, workspace-persistent, and deny. A workspace
  rule matches one exact path, one exact command, or one tool, and persists in
  `.mini-agent/permissions.json`.
- The checkpoint manager takes one run-level file snapshot before the first
  state-changing call. The orchestrator and every delegated child share that
  snapshot. Restore returns the workspace to the snapshot, takes a safety
  checkpoint first, and refuses while a run lock is live.
- Checkpoint snapshots and the repo map share one workspace walker for ignore,
  symlink, cap, and abort policy. Symlinks are skipped.
- Every file path is realpath-normalized and must stay inside the workspace.
  This is a path jail, not an OS sandbox.
- Shell output is capped, secret values are redacted, and child processes get a
  filtered environment.

## Provider boundary

`LLMProvider.stream(request)` is the only model entry point. It yields
normalized events: text deltas, tool-call deltas and ends, usage, and done. The
OpenAI-compatible adapter owns HTTP, streaming, retries, and wire-format
translation. `FakeProvider` scripts turns for tests and evals.

Prompts are versioned Markdown files under `packages/core/prompts/` and load
through `loadPrompt`, never as scattered string literals.

## Eval architecture

`evals/` is a private workspace package:

- A fixture loader copies a pinned fixture repository into a temporary
  workspace and removes it afterward.
- A scenario registry runs offline scenarios by default and live scenarios only
  when `--live` is explicit.
- Assertions are semantic: event order, tool-call sequences, file contents,
  permission outcomes, session records, and delegation envelopes.
- Golden expectations cover stable structures only; timestamps, ids, and the
  workspace path are stripped before comparison.
- Most offline scenarios drive `runAgent` or the CLI Run interface;
  configuration and session-format scenarios exercise `loadConfig` and the
  Session reader directly. The installed binary is exercised by installing the
  packed artifact and running it against a local mock provider.
- `delegation-graph` covers dependency order and records; `delegation-concurrency`
  observes real read-only overlap, implementer exclusivity, plan-order records,
  and a graph-budget refusal; `delegation-isolation` isolates implementers and
  archives worktree evidence; `delegation-apply` verifies approval-gated clean
  apply, dependent observation of landed state, archived apply evidence, and
  reconstructed apply records; `delegation-resume` resumes a committed interrupted
  session through reconstruction and the seeded engine; `delegation-observability`
  verifies the dependency digest in the dependent request, unified graph events,
  `graph_result`/Graph report, stored Transcript index, and reconstruction;
  `delegation-limits` covers `task` outcomes. Live `live-graph` (EVAL-02) runs
  the fixed four-node graph against a real provider manually; `pnpm test:crash`
  exercises built-CLI crash/restart through the separate `vitest.crash.config.ts`.

The offline suite is deterministic and never retries. Live scenarios run only
with `--live`, are manual, and are not a CI gate. See
[ADR-0014](adr/0014-m5-distribution-eval-and-release.md).

## Extension points

### Add a tool

1. Create the tool under `packages/tools/src/`.
2. Choose one execution shape: `readOnly: true` with `execute`, or
   `readOnly: false` with `prepare`.
3. Re-confine every path inside the execution function. Return a tool result,
   not a thrown error, for ordinary failures.
4. Export it and register it in `createBuiltinTools` or a subagent tool set.
5. Add an outcome test through `runAgent` or the tool's public interface.

### Add a provider

1. Implement `LLMProvider.stream` and normalize the wire format to provider
   events.
2. Keep HTTP, retries, and authentication inside the adapter.
3. Add the adapter to `packages/providers` and select it from `ModelProfile`.
4. Test it with a local mock server; never call a real provider in CI.

### Add a subagent type

1. Add a prompt under `packages/core/prompts/`.
2. Add the type to the subagent registry with its tool set and read-only flag.
3. Keep delegation mechanics in `packages/tools/src/delegation.ts`; the type
   only fixes a prompt and a tool set.
4. Cover the type through the `task` tool.

### Add a slash command

1. Add its usage and description to `apps/cli/src/slash.ts`.
2. Implement the effect in `apps/cli/src/interactive-session.ts`, not in the
   TUI view.
3. Update `docs/cli.md` and the slash-command tests.

## Where to start reading

- `packages/core/src/loop.ts` — the loop and prepared-call lifecycle
- `packages/core/src/execution-context.ts` — what a Run shares with its children
- `packages/core/src/session.ts` and `session-reader.ts` — persistence and resume
- `packages/core/src/compaction.ts` — context budgeting
- `packages/tools/src/delegation.ts` — subagent execution
- `packages/core/src/delegation/` — protocol, validation, graph engine, durable records/recorder, reconstruction, resume, apply/recovery, rollback, Graph GC inventory/deletion, dependency digest, Graph report, Transcript index, and graph events
- `packages/core/src/run-lock.ts` — workspace Run lock ownership and verification
- `packages/tools/src/task-plan.ts` — the `task_plan` tool adapter
- `apps/cli/src/graph-command.ts` and `graph-gc-command.ts`/`graph-gc-text.ts` — offline `graph list`/`show`, `graph resume`, `graph rollback`, and `graph gc`
- `apps/cli/src/graph-event-text.ts`, `graph-report-text.ts`, and `transcript-index-text.ts` — compact lifecycle, Graph report, and Transcript index text rendering
- `apps/cli/src/graph-show-text.ts` — shared graph show/resume/result text rendering
- `apps/cli/src/graph-resume-core.ts` — shared CLI/TUI resume lock, validation, seed, and event core
- `apps/cli/src/graph-panel.tsx` — pure graph-event reducer, TUI panel, and interrupted banner
- `apps/cli/src/runtime.ts` — runtime assembly and Run recording
- `apps/cli/src/interactive-session.ts` — TUI commands, `/graph` session commands, and session state

## ADR index

| ADR                                                        | Decision                                       |
| ---------------------------------------------------------- | ---------------------------------------------- |
| [0001](adr/0001-from-scratch-agent-loop.md)                | Build the agent loop from scratch              |
| [0002](adr/0002-openai-chat-completions-wire-format.md)    | OpenAI Chat Completions is the v1 wire format  |
| [0003](adr/0003-monorepo-layout.md)                        | Four-package monorepo                          |
| [0004](adr/0004-subagent-execution-model.md)               | Orchestrator plus typed subagents              |
| [0005](adr/0005-permissions-and-checkpoints.md)            | Permission modes and checkpoints               |
| [0006](adr/0006-run-level-file-snapshots.md)               | One run-level file snapshot                    |
| [0007](adr/0007-approval-rules.md)                         | Approval scopes and matching rules             |
| [0008](adr/0008-secret-containment.md)                     | Filtered environment and output redaction      |
| [0009](adr/0009-approval-and-todo-events.md)               | Approval and todo events                       |
| [0010](adr/0010-checkpoints-and-run-locks.md)              | Checkpoints and run locks                      |
| [0011](adr/0011-subagent-task-contract.md)                 | The task tool and result contract              |
| [0012](adr/0012-session-continuity-compaction-resume.md)   | Session continuity, compaction, resume         |
| [0013](adr/0013-m4-architecture-deepening.md)              | Prepared tools and M4 module boundaries        |
| [0014](adr/0014-m5-distribution-eval-and-release.md)       | Distribution, eval gating, 0.1 release         |
| [0015](adr/0015-delegation-engine.md)                      | Delegation Engine for v0.2.0                   |
| [0016](adr/0016-delegation-protocol-bounds.md)             | Bounded delegation rejections, v1 field names  |
| [0017](adr/0017-concurrent-admission-and-graph-budgets.md) | Concurrent admission and graph budgets         |
| [0018](adr/0018-durable-graph-records-and-resume.md)       | Durable graph records, reconstruction, resume  |
| [0019](adr/0019-worktree-isolation-boundary.md)            | Worktree isolation execution boundary          |
| [0020](adr/0020-apply-and-rollback-boundary.md)            | Ordered apply, conflict, and rollback boundary |
| [0021](adr/0021-graph-observability-boundary.md)           | Graph observability and report/index boundary  |
| [0022](adr/0022-graph-retention-and-hardening-boundary.md) | Graph retention, GC, and hardening boundary    |
