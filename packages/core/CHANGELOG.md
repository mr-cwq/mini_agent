# @mini-agent/core

## 0.2.0

### Minor Changes

- 6ac5f2e: Add Stage 6 delegation observability. `task_plan` dependent child prompts now
  append a bounded, untrusted-labeled Dependency digest of direct dependencies in
  plan order (summary/findings/files and status/apply facts; no `next_steps`,
  errors, or transcripts); the immutable plan prompt and `task` are unchanged.
  Add a structured diagnostic Graph report built from live or reconstructed facts,
  and a derived Transcript index artifact written atomically as private state
  after durable `graph_finished` with an optional Graph result
  `transcriptIndexPath`; the model-facing Graph result `summary` remains
  deterministic and never embeds the report.

  Unify graph lifecycle records and public events into one contiguous commit
  sequence with matching `planId`/`graphAttempt`/`graphSeq`/`at`, including an
  additive `node_ready` record, `apply_prepared`/`apply_recovered`/`graph_resumed`
  events, and a no-`graphSeq` `graph_result` payload emitted after
  `graph_finished` and before the `task_plan` tool result. Stream-json emits graph
  events unchanged with the outer Run `result` unchanged; CLI text stderr adds
  compact lifecycle lines and the report summary. The TUI gains an event-driven
  graph panel that freezes on `graph_result`, interrupted-graph banners, `Ctrl+G`,
  and `/graph list|show|resume [--cancel]` over the active session reusing the CLI
  Run lock, approval, cancellation, and refusal semantics; `graph show` exposes the
  derived report and Transcript index. The TUI commands are `/graph list`,
  `/graph show <planId>`, and `/graph resume <planId> [--cancel]`.

  Add conformance coverage and the offline `delegation-observability` eval on
  ubuntu and windows. Stage 6 adds no configuration keys or package version bump;
  this changeset is kept for the Stage 7 `0.2.0` release. Orphan retention/GC,
  live-graph evidence, performance limits, and the full security review remain
  Stage 7.
- Add Stage 7 Delegation Engine hardening and release readiness.
  - Add explicit offline Graph GC: `mini-agent graph gc` dry-run inventory and
    text/JSON reports across session files with `--session`, `--plan`, and
    `--older-than` filters; Run-locked `--apply` removes selected terminal plans'
    managed archives and plan-scoped private refs; `--include-worktrees` removes
    managed preserved worktrees with discard warnings. Unrecorded orphans are
    warning-only and session records are never rewritten. `graph rollback` fails
    closed with `rollback_evidence_missing` or `rollback_evidence_mismatch` when
    purge removed or altered private tree evidence.
  - Add deterministic test-only failure injection for remaining F-01..F-18 gaps,
    a real built-CLI crash/restart suite (`pnpm test:crash`) run in CI verify and
    release verification, large-graph performance and bounded-memory checks
    (PERF-01..03), `graph-security.*` suites with reconstruction and protected
    workspace-state path hardening, and Windows/Linux worktree/apply gap tests.
  - Add the live `live-graph` EVAL-02 scenario and fixture, Stage 7 design docs,
    ADR-0022, and glossary terms. Stage 7 adds no configuration keys; no package
    is published to a registry.

## 0.2.0-beta.1

### Minor Changes

- b8a6524: Make delegation graphs durable and resumable. Graph records now append through
  a fail-closed per-plan recorder; a failed append aborts in-flight children,
  appends nothing further, and surfaces `session_not_durable` without
  `graph_finished`. `scanDelegationRecords` and `reconstructGraph` derive
  completed, partial, failed, cancelled, interrupted, rejected, unsupported, and
  none from session records alone, keeping tail truncation resumable while gaps,
  conflicting duplicates, contradictory finals, illegal ordering, and unsupported
  record schemas fail closed. `resumeGraph` opens the next graph attempt without
  re-running terminal nodes, continues `graphSeq` and node attempts, accumulates
  prior token consumption while resetting the admission deadline and node
  allowance, finalizes all-terminal or cancelled resumes without starting nodes,
  and keeps a second interruption resumable. Add offline `mini-agent graph
  list`/`show`, and `mini-agent graph resume <planId> --session <ref> [--cancel]
  [--force]` with plan re-validation, Run lock ownership verification through the
  attempt, stable refusal codes, and no run-boundary, message, usage, or
  checkpoint writes. Run locks now carry an ownership token and `verify()`; the
  engine cancels in-flight children on lock loss and writes no `graph_finished`.
- 720b67f: Run `task_plan` implementers in isolated git worktrees. Preflight captures a
  dirty/untracked graph baseline with a stable fingerprint, private manifest, and
  private ref, or rejects the whole plan with `isolation_unavailable` and a
  specific reason. Each implementer attempt gets an engine-provisioned worktree
  from a fresh node baseline; file tools, repo map, shell cwd, child prompt,
  live transcript, and a lazily created node checkpoint resolve against the
  worktree while parent session state stays parent-scoped. Worktree children
  inherit no parent approval rules: `ask` requires explicit plan/node-attributed
  approval per state-changing call, and `auto` uses the node checkpoint.

  Transcripts archive under `.mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/`
  before cleanup; only completed unchanged worktrees with an archived transcript
  are removed, while dirty, failed, cancelled, budget-exceeded, and interrupted
  worktrees are preserved with evidence. Additive `isolationMode: "worktree"`,
  baseline/worktree/preserved/live-transcript record fields, and bounded node
  worktree evidence in Graph results stay within `recordVersion: 1` and preserve
  old-session, `task`, and non-git `serial-unisolated` compatibility. `graph
  resume` re-validates repository, worktree, baseline, and metadata before
  starting pending implementers, provisions fresh `attempt-<n+1>` worktrees, and
  leaves old worktrees untouched with a durable warning if missing. The offline
  `delegation-isolation` eval and CI offline eval matrix now cover ubuntu and
  windows. Stage 4 has no apply, conflict, drift, or rollback; those remain
  Stage 5.
- 422c3db: Land isolated implementer worktree changes in ordered apply and roll them back.
  `task_plan` now prepares pending applies with validated text/binary patches,
  path/file-type/mode/symlink checks, and configurable compressed size/file caps
  (`delegation.applyMaxPatchBytes`/`applyMaxPatchFiles` and their
  `MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_*` overrides); skips empty diffs; runs
  double drift checks; requires a dedicated per-apply `ask` approval preview and
  attribution without approval rules, or one complete parent safety checkpoint per
  graph attempt in `auto`; assigns monotonic `applySequence`; runs cached
  stage-then-land in a private temp index; verifies post fingerprints; archives
  immutable `0600` `change.patch`/manifest/log/conflict artifacts and pre/post
  tree refs; removes worktrees only after durable applied/empty outcomes; and
  blocks dependents on non-successful applies. Add additive `applyMode`,
  `apply_started`/`apply_prepared`/`apply_finished`/`apply_recovered` records,
  offline apply reconstruction, and CR-03 resume recovery by parent fingerprint
  with owner-aware safety-checkpoint restore, validated stored-patch replay/retry,
  and `apply_interrupted` conflicts. Add `mini-agent graph rollback <planId>
  --session <ref> [--from <nodeId>] [--output-format text|json]` for lock-held
  terminal-graph suffix rollback with reverse stage-then-land, durable rollback
  manifests, forward restoration on reverse conflict, and post-terminal
  `apply_rollback_finished` audit records exposed by `graph show` without changing
  graph/apply status. Legacy Stage 4 sessions reconstruct applies as
  `not_applicable`; `task` and non-git `serial-unisolated` implementers are
  unchanged.

## 0.2.0-alpha.1

### Minor Changes

- 3bf48cd: Complete the sequential Delegation engine's failure semantics: stable failure codes for missing results, provider/tool errors, and engine throws; structured node budget dimensions; blocked dependents that carry `blocked_by_dependency` with upstream ids; documented `completed`/`partial`/`failed` precedence; and cancellation that preserves completed work and cannot relabel a settled graph. Add seeded property tests over random DAGs for readiness, blocked propagation, finalization, and determinism.
- 013f5a4: Add bounded, deterministic Graph result projection: plan-order node entries, apply facts, counts, summary, UTF-8 caps, and truncation/omitted reporting.
- 989926a: Add the pure Delegation graph state machine: immutable plans, node and apply transitions, readiness, blocked propagation, cancellation, finalization precedence, and counts.
- 0f176cf: Gate implementer plans on explicit isolation. A git workspace (including a
  subdirectory or a failed probe) rejects implementers with
  `isolation_unavailable`; a non-git workspace rejects them by default and may
  opt into serial, unisolated execution through
  `delegation.nonGitImplementers` / `MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS`.
  Accepted opt-in graphs record the isolation mode and its config source, carry
  the isolation warning in the Graph result, and report the implementer's apply
  as `not_applicable`.
- 6fcb846: Add the delegation runtime, graph lease, execution facts, protocol v1 validation, plan ids, and bounded rejection envelopes.
- 3bf48cd: Record the Delegation graph lifecycle in the parent session. Accepted plans
  append `plan_started`, `node_started`, `node_finished`, and `graph_finished`
  records with contiguous `graphSeq` values; validation and preflight rejections
  append a single `plan_rejected` record carrying every validation error, even
  when the model-facing envelope was capped. Records flow through the session
  write queue and flush before the run ends, while failed appends stay
  best-effort, surface a Graph result warning, and leave a sequence gap. The
  session reader explicitly ignores delegation records, so old sessions and
  session-less runs are unchanged.
- b839871: Add the `task_plan` tool and its sequential graph engine: engine-minted plan ids, all-at-once validation and bounded rejections, preflight, the single graph lease, dependency-order read-only execution, graph records, and a bounded Graph result. Implementer plans are rejected until worktree isolation ships.
- c087c22: Cancel concurrent graphs without losing evidence. A parent abort stops
  admissions, drains every in-flight node, and records cancelled nodes with their
  partial usage, transcript, and evidence before sweeping unstarted nodes. A
  completed result is preserved; work still running when the abort is observed
  is relabeled `cancelled`, while a node whose terminal status already committed
  keeps it, so cancellation never relabels a settled graph. Capacity leases are
  released at settlement and on every pre-start abort path.
- da5e9ba: Admit independent read-only graph nodes concurrently. A pure admission
  scheduler starts up to three read-only nodes at once, runs an implementer alone
  after in-flight read-only work drains, and never overtakes an earlier ready
  node within its class. The engine acquires a lease on the Run's shared
  delegation gate for every node before it starts, so `task` and `task_plan`
  share one capacity budget. Same-tick completions are applied in plan order, so
  identical outcomes produce identical statuses and record order, and node
  timings exclude gate queueing.
- b1e2dc8: Bound `task_plan` graphs with an admission budget. Configuration gains
  `delegation.graphMaxTokens` (default 500,000) and `delegation.graphTimeoutMs`
  (default 1,800,000) plus the `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS` and
  `MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS` overrides. A node is admitted only
  when the graph can reserve its full token allowance and fit its full timeout
  before the deadline. A node that never starts because the graph is exhausted
  reports `budget_exceeded` with `graph_budget_exceeded` and
  `details.dimension` (`tokens` or `time`), without a blocked cascade;
  `plan_started` records the resolved budgets.
- b1e2dc8: Hold the shared delegation gate by lease. `DelegationScheduler` and
  `DelegationRuntime` expose `acquire(kind, signal)` with an idempotent
  `release()`, while `run` keeps its existing capacity, FIFO, exclusivity, and
  abort behavior. A delegation execution can accept a pre-acquired lease for its
  kind so it runs under that capacity instead of entering the scheduler queue
  again; the lease is released on success, error, and abort. `task` and the
  sequential Graph path are unchanged when no lease is passed.

## 0.1.0

### Minor Changes

- a1dcfdb: Add the approval pipeline, `write_file`, and the todo list with normalized
  approval and todo events.
- 975aaa6: Add run-level file-snapshot checkpoints, the restore command, run locks, and
  auto mode support.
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
- f85b98d: Add slash commands and TUI controls: `/help`, `/model`, `/permissions`,
  `/resume`, and `/compact`, with recent-session listing and a status bar that
  tracks the active profile, permission mode, and session.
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
- 84e5e07: Read sessions through one internal reader: recent-session listing, id
  resolution, and resume now share a single JSONL scan per file and one
  malformed/legacy record policy.
- 84e5e07: Add one workspace walker that owns fixed and `.gitignore` matching, sorted
  traversal, symlink containment, entry/file/byte caps, and abort checks.
  Checkpoint snapshots and the repo map now consume it as visitors, so workspace
  policy cannot drift between them.
