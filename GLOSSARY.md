# mini-agent

A coding agent that works inside a workspace under an explicit permission policy.
This context fixes the vocabulary used in code, issues, and design documents.

## Agency and runs

**Agent**:
An actor that repeatedly asks a model what to do next and executes the resulting
tool calls until a terminal outcome.
_Avoid_: assistant, bot, worker

**Orchestrator**:
The top-level agent that owns the user conversation and may delegate bounded work
to subagents.
_Avoid_: main agent, controller

**Subagent**:
An agent with a fresh context and a restricted tool set, spawned to complete one
bounded task.
_Avoid_: child agent, helper, worker

**Delegation**:
The orchestrator handing a bounded task to a subagent.
_Avoid_: handoff, spawn

**Delegation plan**:
An immutable set of Delegation nodes and their dependencies submitted as one
unit.
_Avoid_: task graph, job, work plan

**Delegation node**:
One typed subagent task in a Delegation plan, with a prompt and dependencies.
_Avoid_: task (the tool), job, step

**Delegation graph**:
The runtime execution of one Delegation plan, including scheduling, statuses,
applies, and results.
_Avoid_: plan (that is static), DAG

**Plan order**:
The order in which nodes appear in a Delegation plan. It fixes result order and
tie-breaking between otherwise equally ready nodes; it is not an execution order.
_Avoid_: execution order, priority

**Dependency order**:
The execution order a Delegation plan's dependencies impose: a node may start
only after all its dependencies have completed successfully.
_Avoid_: plan order, schedule

**Graph result**:
The bounded summary of a Delegation graph: node statuses, envelopes, apply
facts, usage, timings, and transcript pointers.
_Avoid_: envelope (that is one node), report

**Worktree baseline**:
The commit and allowed working-tree state an implementer node's worktree starts
from; later nodes include prior applies. Its graph and node forms are the graph
baseline and node baseline.
_Avoid_: snapshot (that is a checkpoint), branch

**Graph baseline**:
The workspace state captured when a plan with implementer nodes is admitted; it
anchors the baseline chain and audit.
_Avoid_: snapshot (that is a checkpoint), node baseline

**Node baseline**:
The workspace state captured immediately before an implementer attempt
provisions its worktree; it includes earlier applied changes.
_Avoid_: graph baseline, checkpoint

**Baseline fingerprint**:
A `bl1-` SHA-256 digest over a baseline's head, tree, capture policy, object
format, and repository/platform metadata; recomputable to detect drift or
incompatible resume.
_Avoid_: hash, tree id

**Baseline manifest**:
The private `baseline.json` artifact for a captured baseline: included and
excluded paths with reasons, counts, tree, fingerprint, and repository metadata.
_Avoid_: snapshot, checkpoint

**Private ref**:
A `refs/mini-agent/delegation/...` ref that keeps baseline trees reachable
without being a branch or user ref.
_Avoid_: tag, branch

**Node worktree**:
The isolated linked git worktree that is the workspace for one implementer
attempt, including its tools, shell working directory, transcript, and node
checkpoint.
_Avoid_: sandbox, branch, copy

**Node execution root**:
The workspace root a node's child Run resolves against: the node worktree for
an isolated implementer, otherwise the parent workspace.
_Avoid_: cwd, workspace copy

**Preserved worktree**:
A node worktree kept after its attempt ends because it may contain unapplied
changes or audit evidence.
_Avoid_: leftover, artifact

**Apply**:
Landing one completed implementer node's worktree change onto the parent
workspace through a patch-based three-way merge; independent of node
completion.
_Avoid_: merge (unqualified), deploy, sync

**Apply attempt**:
One try at landing a node attempt's change, tracked separately from the node
attempt so an interrupted apply can be retried without rerunning the node.
_Avoid_: retry, node attempt

**Apply mode**:
Whether a graph owes ordered landing for its worktree implementers (`pending`)
or has no apply dimension (`not_applicable`).
_Avoid_: apply enabled, auto apply

**Apply sequence**:
The monotonic landing order of apply attempts within one graph; the
baseline-chain and suffix-rollback order key.
_Avoid_: apply order, index

**Change patch**:
The Git patch produced from an implementer's node baseline to its result tree,
used to land or review its changes.
_Avoid_: diff (display), commit

**Apply journal**:
The durable evidence of an apply attempt—patch, pre/post trees, fingerprints,
changed files, log, and outcome—used for review, crash recovery, and rollback.
_Avoid_: changelog, log file

**Safety checkpoint**:
The parent Run checkpoint reserved as the restore point before the first apply
in a graph; complete and required in `auto`, best-effort in `ask`.
_Avoid_: apply checkpoint, node checkpoint

**Conflict pointer**:
An opaque reference to the preserved evidence for an apply conflict, present
only when that evidence exists.
_Avoid_: conflict path, error

**Apply conflict**:
A failure to land an implementer node's change cleanly, preserved for review.
It is an apply status, not a node status.
_Avoid_: merge conflict (one cause), failure

**Rollback**:
An audit action that reverses applied node changes without changing their
apply status.
_Avoid_: undo, revert (git command), apply status

**Suffix rollback**:
Rolling back every applied node from the end of the apply sequence down to a
chosen applied node; later applied nodes reverse with it.
_Avoid_: partial rollback, selective rollback

**Reverse patch**:
A validated patch from an apply's post tree back to its pre tree, generated
and staged in the same way as the original change patch.
_Avoid_: undo diff, revert patch

**Rollback manifest**:
The durable per-rollback step ledger and artifact layout under
`.mini-agent/delegation/<planId>/rollback/<rollbackId>/` used to align an
interrupted rollback by parent fingerprint.
_Avoid_: undo log, rollback journal

**Blocked node**:
A node that cannot start because an upstream node failed, was cancelled,
exhausted its budget, or failed to apply.
_Avoid_: skipped, cancelled

**Step**:
One model response together with the tool calls it requests and their results.
_Avoid_: turn, iteration

**Run**:
The execution of an agent loop from one prompt or delegation until a terminal
outcome.
_Avoid_: conversation, request, turn

**Run execution context**:
The configuration and dependencies a Run shares with every child Run it
delegates to: provider and model selection, budgets, permissions, approvals,
checkpoint, compaction, and limits. Per-run values stay outside it.
_Avoid_: run config, delegation host

**Terminal outcome**:
The condition that ends a run: completion, step limit, cancellation, budget
exhaustion, or an unrecoverable error.
_Avoid_: done reason, exit status

**Session**:
A persisted agent conversation that can contain one or more runs.
_Avoid_: transcript, log, history

**Resume**:
Starting a new run in an existing session, using that session's prior messages as
context. Distinct from Graph resume, which opens a new attempt for one plan.
_Avoid_: replay, continue

**Headless run**:
A run with no human available to approve actions, which therefore requires an
explicit permission mode.
_Avoid_: batch run, non-interactive run

**Prompt**:
The request that starts a run: the user's message in the orchestrator, or the
delegation text in a subagent.
_Avoid_: query, input

**Slash command**:
A directive typed in the interactive terminal that controls the agent or its
context without starting a run.
_Avoid_: command (that is a shell command), prompt

**Todo list**:
The agent's ordered list of intended work items and their statuses.
_Avoid_: task list (the task tool delegates to subagents), plan (that is a
permission mode or a planner's output)

## Context

**Context**:
The system prompt and message history presented to the model for one step.
_Avoid_: prompt (the user request), memory

**Session context**:
The message history and system prompt carried from one Run to the next in a
Session.
_Avoid_: conversation, context (unqualified)

**Session reader**:
The single JSONL decoder used by resume, recent-Session listing, and id
resolution.
_Avoid_: session parser, log loader

**Interactive Session**:
The in-process owner of Session context, orchestrator profile, permission mode,
usage, status, and Run submission for the TUI.
_Avoid_: controller, app state

**Context budget**:
The token allowance for a step's context before compaction or a terminal outcome.
_Avoid_: context window (the model's hard maximum)

**Context window**:
The model's hard maximum number of tokens for one request.
_Avoid_: context budget (the policy limit that triggers compaction)

**Compaction**:
Replacing older context with a structured summary when the context budget is
nearly exhausted.
_Avoid_: summarization (the summary is the artifact), truncation (that applies to
tool output)

**Compaction summary**:
The structured artifact that replaces older context during compaction: goal,
settled decisions, relevant files, pending work, and errors.
_Avoid_: summary (unqualified), transcript

**Project instructions**:
Standing guidance committed in the workspace and loaded at the start of every run.
_Avoid_: memory, rules, config

**Learned memory**:
Knowledge the agent records for its own future runs. Deferred beyond v1.
_Avoid_: memory (unqualified)

**Repo map**:
A compact structural overview of the workspace used to decide what to read next.
_Avoid_: index, symbol table

## Models

**Provider**:
An adapter that connects the agent to a model API and normalizes its streaming
output.
_Avoid_: backend, vendor, client

**Model**:
The language model that generates responses for a step.
_Avoid_: LLM, provider

**Model profile**:
A named way to reach a model: provider, endpoint, model name, and credential
reference.
_Avoid_: model config, endpoint

**Model role**:
The named responsibility that selects a model profile: orchestrator, subagent, or
compact.
_Avoid_: reviewer as a model role (reviewer is a subagent type)

## Tools

**Tool**:
A capability the model can invoke, described by a name, purpose, and input schema.
_Avoid_: function, capability, command

**Tool call**:
A model's request to invoke one tool with specific arguments.
_Avoid_: invocation, action

**Tool result**:
The outcome of a tool call returned to the model, marked as an error when the call
failed.
_Avoid_: output, response

**Prepared tool call**:
A state-changing tool call whose approval preview and executor were derived from
the same workspace state, so the approved change is the applied change.
_Avoid_: pending action, dry run

**Read-only tool**:
A tool that does not change the workspace's source content, and is allowed in
every permission mode. Writing agent state does not make a tool state-changing.
_Avoid_: safe tool

**State-changing tool**:
A tool that changes the workspace's source content or runs a command, and is
gated by the permission mode.
_Avoid_: write tool (shell changes state without writing), mutating tool

## Safety and permissions

**Agent state**:
Generated local data the agent keeps for itself, such as sessions, checkpoints,
approval rules, and caches. It is not source content.
_Avoid_: metadata, cache

**Workspace**:
The directory tree the agent may operate in.
_Avoid_: project, repo, sandbox, cwd

**Workspace walker**:
The shared traversal that applies ignore, symlink, cap, and abort policy for
checkpoint snapshots and the repo map.
_Avoid_: file scanner, crawler

**Workspace jail**:
The enforcement that every file path resolves inside the workspace, including
through symlinks. It is not an OS sandbox.
_Avoid_: sandbox, chroot

**Run lock**:
A workspace-local marker that identifies a live run and blocks restore while
that run may still mutate the workspace.
_Avoid_: mutex, session lock

**Permission mode**:
The policy that decides which tool calls may run without a human: plan (read-only),
ask (state changes need approval), or auto (state changes run after a checkpoint).
_Avoid_: safety level, approval mode

**Approval**:
A human decision to allow one state-changing tool call once, for the session,
persistently for the workspace, or not at all.
_Avoid_: consent, confirmation

**Approval rule**:
A remembered decision that lets a matching state-changing tool call run without
prompting again. A rule matches an exact workspace path, an exact command, or
one tool, and belongs to the workspace where it was granted; a node worktree
does not inherit it.
_Avoid_: permission rule, allowlist

**Checkpoint**:
A file snapshot of the workspace taken before a run's first state-changing
operation, so the run can be undone. An implementer attempt takes a separate
node checkpoint of its node worktree.
_Avoid_: snapshot, backup, patch

**Node checkpoint**:
A file snapshot of one implementer attempt's node worktree taken before its
first state-changing operation, distinct from the Run checkpoint.
_Avoid_: run checkpoint, backup

**Deny list**:
A list of catastrophic commands rejected regardless of permission mode; defense in
depth, not a sandbox.
_Avoid_: blocklist, blacklist

## Subagent types

**Subagent type**:
A template for a subagent that fixes its prompt and tool set.
_Avoid_: agent kind, role

**Explore**:
A read-only subagent type that searches the workspace and reports findings.
_Avoid_: search agent

**Reviewer**:
A read-only subagent type that inspects code or changes for defects.
_Avoid_: critic, auditor

**Planner**:
A read-only subagent type that produces an implementation plan.
_Avoid_: architect, designer

**Implementer**:
A writable subagent type that carries out a delegated task. An isolated graph
implementer runs in its node worktree; a `task` implementer or non-git opt-in
implementer runs in the current workspace.
_Avoid_: coder, worker

**Read-only delegation**:
A delegation whose subagent cannot change source content. Up to three run in
parallel.
_Avoid_: parallel agent

**Exclusive delegation**:
A delegation that may change source content. It waits for active read-only
delegations and blocks new ones until it finishes.
_Avoid_: writer lock, mutex

**Isolation mode**:
The execution arrangement for implementer nodes: none for read-only plans,
worktree isolation for graph implementers in a git workspace, and serial
unisolated execution in a non-git workspace that explicitly opts in.
_Avoid_: sandbox (isolation is not containment)

**Admission**:
The decision and act of starting a ready Delegation node once its dependency,
capacity, exclusivity, budget, and cancellation gates all allow it.
_Avoid_: scheduling, dequeue

**Reservation**:
The full token allowance a running Delegation node holds against the graph
budget until it terminates, when observed usage replaces it.
_Avoid_: allocation, quota (the limit itself)

**Graph budget**:
The token and time allowances for one Delegation graph that bound admissions,
distinct from a node's own subagent budget.
_Avoid_: plan limit, global budget

**Capacity lease**:
The right to run one delegation under the Run's shared capacity: up to three
read-only leases at once, or one exclusive lease that excludes every read-only
lease. Held from admission until that delegation finishes.
_Avoid_: queue slot, worker

**Graph lease**:
The one Delegation graph a Run may own at a time. A second plan is refused
while the lease is held; it is never queued behind the active graph.
_Avoid_: lock, mutex

**Graph record**:
A persisted audit fact of one Delegation plan's lifecycle, ordered by its
sequence number and never rewritten.
_Avoid_: event (events are published, records are committed), log line

**Graph attempt**:
One live execution of a Delegation plan. The first is attempt 1; each Graph
resume opens the next attempt under the same plan id and graph sequence.
_Avoid_: retry (nodes retry in a new attempt), graph run

**Interrupted**:
The derived status of a graph or node whose durable records contain no valid
finalization. It is never a live outcome and may be followed by a Graph resume.
_Avoid_: crashed, aborted (that is cancellation)

**Reconstruction**:
Deriving graph, node, and apply state from durable graph records alone, never
from transcripts, prompts, or tool output.
_Avoid_: replay, rebuild

**Graph resume**:
An explicit action that opens a new Graph attempt for an Interrupted graph
without re-running terminal nodes. Distinct from Resume (session).
_Avoid_: retry, replay, continue

**Control rejection**:
A refusal before a plan is admitted, such as having no delegation context, a
child Run, or an already-active graph. It has no plan identity.
_Avoid_: validation error, preflight failure

**Preflight rejection**:
A refusal of a validated plan whose environment cannot run it, such as
unavailable implementer isolation. It keeps the plan identity so the refusal is
attributable.
_Avoid_: validation error, control rejection

**Subagent budget**:
The token and time allowance for one subagent, after which it stops and returns
a partial result.
_Avoid_: timeout, limit

**Subagent transcript**:
The persisted record of one delegation's messages, separate from the parent
session.
_Avoid_: subagent log, child session

**Live transcript**:
A subagent transcript written inside the executing workspace or node worktree
while the child runs.
_Avoid_: raw log, temp transcript

**Archived transcript**:
The canonical transcript copy under
`.mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/transcript.jsonl`,
written before worktree cleanup.
_Avoid_: backup transcript, transcript

**Subagent result**:
The structured summary a subagent returns: findings, files it touched, and
recommended next steps.
_Avoid_: output, response

## Quality and release

**Eval suite**:
The runnable set of eval scenarios that guards cross-module behavior. The
offline suite runs deterministically in CI; the live suite runs selected
scenarios against a real model, gated by environment credentials, and is never a
CI gate.
_Avoid_: test suite, benchmark

**Eval scenario**:
One fixture repository plus a scripted provider and a set of assertions that
verifies one cross-module behavior end to end.
_Avoid_: test case, benchmark, sample

**Fixture repository**:
A small, pinned workspace copied into a temporary directory for a test or eval
run, so the scenario starts from known content.
_Avoid_: sample repo, test repo

**Golden expectation**:
A checked-in expected structure — event order, tool-call sequence, or final
message — compared after volatile fields such as timestamps, absolute paths, and
session ids are stripped.
_Avoid_: snapshot (that is a checkpoint), baseline

**Release artifact**:
The installable package produced by CI for a version: the CLI tarball and its
checksums.
_Avoid_: build output, bundle

**Supported platform**:
A platform tier with an explicit guarantee. First-class platforms are tested in
CI; best-effort platforms are usable but unverified; unsupported platforms make
no guarantee.
_Avoid_: OS target, environment
