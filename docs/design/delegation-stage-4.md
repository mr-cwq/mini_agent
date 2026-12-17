# Delegation Engine Stage 4 implementation design

- Status: approved 2026-12-17 (grilling rounds 1–3). Parent spec: #54. Prior stages: [1](./delegation-stage-1.md), [2](./delegation-stage-2.md), [3](./delegation-stage-3.md).
- Scope: implementer worktree isolation for `task_plan`: baseline capture, worktree provisioning and cleanup, per-node execution roots, tool/shell confinement, node checkpoint and transcript scoping, approval boundary, resume worktrees, Windows path safety, and conformance tests.
- Normative contracts: [isolation/apply](./delegation-isolation-apply.md), [persistence](./delegation-persistence.md), [protocol](./delegation-protocol.md), [state machines](./delegation-state-machine.md), [ADR-0015](../adr/0015-delegation-engine.md), and [ADR-0019](../adr/0019-worktree-isolation-boundary.md). This document owns Stage 4 implementation seams and resolved edge cases.
- Non-goals: apply, conflict, drift, rollback (Stage 5); graph events, stream-json, TUI (Stage 6); worktree isolation for the `task` tool; OS sandboxing or shell containment; automatic orphan GC/retention; parallel implementers.

## Module map

```text
packages/core/src/delegation/
  baseline.ts      git baseline capture, fingerprint, private refs, result-tree capture
  worktree.ts      worktree manager: create/materialize/inspect/preserve/remove/prune
  isolation.ts     engine-facing provisioner contract and lifecycle values
  records.ts       + isolationMode "worktree", baseline/worktree/preserved/live transcript fields
  reconstruct.ts   + worktree-mode validation, baseline/worktree reconstruction, derived worktree facts
  graph-result.ts  + optional bounded node worktree evidence
  graph-engine.ts  engine-owned prepare/finalize hooks around node execution
  resume.ts        resume isolation re-validation and fresh-attempt worktrees
packages/core/src/checkpoint.ts  attempt-scoped memoizing node checkpoint wrapper
packages/core/src/subagent.ts    safe transcript segments and archive-or-live transcript paths
packages/tools/src/delegation.ts child execution root override, approval-store cutoff, archive handoff
packages/tools/src/task-plan.ts  preflight baseline capture and isolation wiring
apps/cli/src/runtime.ts          isolation service assembly for resume
apps/cli/src/graph-command.ts    resume re-validation before graph_resumed
```

## Baseline and worktree identity

- **Graph baseline:** captured by preflight for an accepted git-top-level implementer plan before `plan_started`. It is `HEAD` plus tracked working-tree modifications/deletions and allowed untracked non-ignored files. Full capture rules, exclusions, caps, and fingerprint inputs are owned by [isolation/apply](./delegation-isolation-apply.md); the manifest is an agent-state artifact under `.mini-agent/delegation/<planId>/baseline.json` (`0600`), while the record stores only `{tree, fingerprint}`.
- **Node baseline:** captured immediately before each implementer attempt provisions its worktree. It includes prior applies and any current allowed workspace changes; capture is non-destructive (private temp index, `read-tree`, `write-tree`) and never touches the user's index, refs, or working tree.
- **Rejected baselines:** incomplete capture, unborn HEAD, git subdirectory, unsupported gitlinks/symlinks, invalid paths, or path length limits reject the whole plan before `plan_started`/any node with `isolation_unavailable` and `details.reason` in `non_git_workspace`, `git_subdirectory`, `repository_probe_failed`, `baseline_unborn`, `baseline_incomplete`, `baseline_unsupported`, `worktree_unavailable`, or `worktree_path_too_long`. No node or worktree exists after a rejection.
- **Private refs:** graph baseline `refs/mini-agent/delegation/<planId>/baseline`; node baseline `refs/mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/baseline`. Refs point at baseline tree objects and keep them reachable; they are never branches and never user refs. Graph baseline refs live while the graph or any preserved worktree evidence needs them; node refs live while their worktree or preserved evidence exists; removing a clean unchanged worktree removes its node ref. Stage 5/7 owns retention and explicit cleanup of preserved evidence.
- **Path layout:** `<workspace>/.mini-agent/worktrees/<planId>/node-<nodeId>/attempt-<n>`, canonicalised inside the parent agent-state directory. `node-<nodeId>` namespacing keeps valid protocol ids such as `con`, `aux`, `nul`, and `com1` valid on Windows. The same `node-<nodeId>` segment is used for parent delegation artifacts and refs; live transcripts inside a worktree keep the existing layout except reserved/case-hostile segments are prefixed safely.

## Worktree lifecycle and execution root

- The **engine owns provisioning and finalization** through an injected isolation service. `prepare` captures the node baseline and creates/materialises the worktree before `node_started`; `finalize` archives evidence, captures the result tree, and preserves or removes the worktree before `node_finished`. Executors only receive a resolved execution root and never create or delete worktrees.
- Creation: `git -C <workspace> worktree add --detach <path> <HEAD>` then `git -C <path> read-tree --reset -u <nodeBaselineTree>`. Git operations use argv arrays, never shell strings. Worktrees share the parent object database and refs; they are not an OS sandbox.
- **Start order:** admission lease + token reservation + lock check -> node baseline + worktree + execution root ready -> `node_started` with worktree facts -> child Run. Provisioning failure before `node_started` records `node_finished` for the pending attempt as `failed` with `error.code = worktree_creation_failed` (baseline capture, worktree add/materialize, path checks) or `execution_root_failed` (transcript/checkpoint/root preparation); `error.details.reason` carries the specific cause. No `node_started` or result `worktree` field is written; dependents become blocked, independent branches continue, and partial directories/admin entries created by this attempt are cleaned.
- **Execution root:** implementer child `RunExecutionContext` has `workspaceRoot = worktreeRoot`. File tools, repo map, shell cwd (default and re-confined at execution), subagent system prompt `{{workspaceRoot}}`, live transcript, and node checkpoint all resolve against the worktree. Parent session/records remain parent-scoped. Existing `task` implementers and non-git `serial-unisolated` implementers keep their current parent-workspace behavior and carry no worktree facts.
- **Node checkpoint:** one worktree-scoped `CheckpointManager({workspaceRoot: worktreeRoot})` per implementer attempt, memoized across the primary and missing-result reminder child Runs. `auto` creates it lazily before the first state-changing call; existing checkpoint caps apply; incomplete checkpoint fails the node and preserves the worktree. It lives in the worktree's agent state, is deleted with a clean worktree removal, never crosses resume, is not written as a graph record, and never creates or reuses the parent Run checkpoint.
- **Approval boundary:** worktree child execution receives no parent `ApprovalRuleStore`. Parent workspace/session rules never auto-allow worktree calls; in `ask`, every state-changing worktree call requires explicit approval, approver `session`/`workspace` scopes downgrade to `once`, and no child approval writes parent `.mini-agent/permissions.json`. `SubagentApproval` gains optional `planId`; graph nodes keep `type`, `taskCallId`, `nodeId`, and plan attribution (including resumed nodes). Preview paths/cwd remain worktree-relative. `auto` uses the node checkpoint as its gate.
- **Transcripts:** the child writes its live transcript inside the worktree. On every terminal node outcome the engine archives it atomically to `<workspace>/.mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/transcript.jsonl` (`0600`) before any cleanup; `transcriptPath` in records/results is the workspace-relative canonical archive path. Preserved worktrees also record `liveTranscriptPath`. If archiving fails, the worktree is preserved, `transcriptPath` falls back to the workspace-relative live path, and a bounded warning is emitted; evidence is never deleted.
- **Cleanup and preserve:** Stage 4 has no apply. Only (a) partial directories/admin entries from failed provisioning and (b) a `completed` implementer whose result tree equals its node baseline and whose transcript is archived are removed automatically; the latter removes its node ref and records `worktreePreserved: false`. Completed dirty, failed, cancelled, budget-exceeded, conflict, and interrupted worktrees are preserved (`worktreePreserved: true`) with evidence; interrupted reconstruction derives `preserved`. Cleanup failure after completion keeps the worktree, leaves status `completed`, records `worktreePreserved: true`, and adds a warning. Cleanup retries are bounded for Windows `EBUSY`/`EPERM`/`EACCES`/`ENOTEMPTY`; `git worktree prune` is best-effort admin cleanup only. Unknown/user directories are never deleted, and general orphan GC/retention is deferred to Stage 5/7.
- **Result-tree capture:** the baseline capture routine is reused on the worktree (excluding its `.mini-agent`) to compute a result tree for the clean/dirty decision. Stage 4 does not persist the result tree in records/results; Stage 5 reuses the routine for patches and journals. Result-tree capture failure is treated as dirty/unknown: preserve the worktree with a warning.

## Records, result, and reconstruction

`recordVersion` stays `1`; every addition is optional and old sessions reconstruct unchanged.

| Surface           | Additive fields                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan_started`    | `isolationMode: "worktree"`; optional `baseline: { tree, fingerprint }` required for accepted worktree plans                                              |
| `node_started`    | optional `worktree: { path, nodeBaselineTree, baselineFingerprint }` required for implementer starts in worktree mode; `path` is workspace-relative POSIX |
| `node_finished`   | optional `worktreePreserved: boolean` required for implementer finishes with a recorded worktree start; optional `liveTranscriptPath` when preserved      |
| Graph result node | optional bounded `worktree: { path, baselineFingerprint, status: "preserved" \| "removed" }` on implementer entries                                       |

- `IsolationMode` becomes `"none" | "worktree" | "serial-unisolated"`. Read-only plans stay `"none"`; non-git opt-in stays `"serial-unisolated"`; git implementer plans use `"worktree"`.
- Reconstruction accepts the new mode and fields, validates shapes and identity, and fails closed as corrupt when a worktree-mode implementer start lacks valid worktree facts or a worktree finish lacks `worktreePreserved`. A reconstructed interrupted implementer reports its recorded worktree with status `"preserved"` and `transcriptPath: null` until a finish archives it. Reconstruction never reads worktree files or transcripts.
- Provisioning failures with no start remain valid only for the existing provisioning error codes (`worktree_creation_failed`, `execution_root_failed`, `worktree_error`) and graph-budget/blocked/cancelled cases; no-start failures carry no worktree result field.

## Resume

- `graph resume` re-validates the recorded plan and isolation contract before writing `graph_resumed` or starting any node whenever any implementer is pending/interrupted: repository probe, worktree capability, and full baseline capture validation must pass, or the command exits with `isolation_unavailable` and the specific reason. It writes no new `plan_started`; validation capture is not persisted; each implementer attempt captures a fresh node baseline immediately before provisioning.
- If every implementer is already terminal (only read-only work remains) or the resume is `--cancel` / durable cancel, isolation and baseline validation are skipped as Stage 3 specifies.
- Interrupted implementer worktrees stay untouched in place at `attempt-<n>` and are marked preserved/interrupted; the resumed attempt is `attempt-<n+1>` in a new worktree from a fresh node baseline and never reuses old changes. A missing old worktree does not block the new attempt but records an audit warning.
- Resume uses the current runtime for provider/model/approval handler/permission behavior; worktree approvals follow the same no-inherited-rules boundary, and node checkpoints are fresh worktree-local attempts.

## Windows and cross-platform coverage

- Fixed exclude/secret-like matching is case-insensitive on Windows. Preflight rejects paths that fail Windows reserved-name/trailing dot-space/case-collision checks and paths whose canonical worktree path exceeds the bounded platform budget (`worktree_path_too_long`); actual attempt paths are rechecked before creation.
- Tracked symlinks are detected from the git tree (`120000`) and rejected on Windows as `baseline_unsupported` without requiring OS symlink privileges; gitlinks/submodules and unsupported modes fail closed. Linux-specific mode/symlink behavior stays explicit.
- Tests run real git repositories in both verify jobs. Offline eval gains a `delegation-isolation` scenario and the CI offline eval job runs on `ubuntu-latest` and `windows-latest`.

## Test seams

| Layer          | Seam                                              | Coverage                                                                                                                                                                                         |
| -------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Baseline       | real temp git repos, scripted filesystem failures | dirty/untracked/excludes/caps/fingerprint/refs, unborn/subdirectory/gitlink/symlink/path/Windows checks                                                                                          |
| Worktree       | real git worktree manager and engine hooks        | create/materialize/result-tree/preserve/remove/prune, partial cleanup, retries, no debris/unknown deletion                                                                                       |
| Execution root | `runAgent` + `task_plan` + real git workspace     | tools/repo-map/prompt/shell-cwd confined to worktree; parent workspace untouched; node checkpoint/transcript/approval isolation; provisioning failure before start; record/result/reconstruction |
| Resume         | CLI `graph resume` / `resumeGraph`                | revalidation refusal before starts, fresh attempt worktree, old preserved in place, missing warning, cancel/read-only skip                                                                       |
| Eval           | offline `delegation-isolation` scenario           | end-to-end isolated implementer run in real git workspace with worktree evidence and cleanup                                                                                                     |
| Cross-platform | verify + offline eval matrices                    | real git behavior and Windows path/symlink/encoding cases on ubuntu and windows                                                                                                                  |

## Ticket map

| #   | Issue | Ticket                                                         | Blocked by | Outcome                                                                                      |
| --- | ----- | -------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------- |
| 1   | #103  | Baseline capture, worktree manager, and safe paths             | —          | Git baseline/tree/ref capture and worktree lifecycle primitives with Windows-safe paths      |
| 2   | #104  | Worktree evidence in records, reconstruction, and Graph result | —          | Additive `worktree` mode/baseline/worktree fields survive reconstruction and show/list       |
| 3   | #105  | Run `task_plan` implementers in isolated worktree roots        | #103, #104 | End-to-end isolated execution, confinement, checkpoint/transcript/approval scope, cleanup    |
| 4   | #106  | Resume isolated graphs in fresh worktrees                      | #105       | Resume revalidation, preserved old worktree, new attempt worktree, CLI/runtime wiring        |
| 5   | #107  | Stage 4 conformance, Windows eval matrix, docs, and changeset  | #105, #106 | Offline isolation eval, property/cross-platform coverage, docs/evaluation, release changeset |
