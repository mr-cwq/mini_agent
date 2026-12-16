# Delegation Engine: Worktree Isolation, Apply, and Rollback

- Status: Stage 0 design for the #59 design gate
- Owner ticket: #59
- Parent spec: #54
- Module RFC: `docs/design/delegation-engine.md`
- Related decisions: ADR-0005, ADR-0006, ADR-0010, ADR-0013
- Date: 2026-12-16

This document decides the isolation and landing model for implementer nodes. It
defines the worktree baseline, worktree lifecycle, per-node execution root,
patch generation, three-way apply, baseline drift, approval, safety checkpoints,
rollback, conflict handling, file-type rules, the non-git policy, and the
security boundaries. It does not change product code. The state machine and
event names remain owned by #57; durable record schemas remain owned by #58.
Where this document proposes names or fields for those surfaces, they are
explicitly provisional.

## 1. Scope and acceptance map

The module RFC fixes the architecture: baseline is HEAD plus tracked
working-tree changes plus untracked files; landing is patch-based; drift is
detected before apply; isolation fails closed. This document supplies the
algorithm and the edge-case rules.

| #59 acceptance criterion                                                        | Section      |
| ------------------------------------------------------------------------------- | ------------ |
| Baseline is HEAD plus tracked changes plus untracked files, with excludes       | 3            |
| Baseline capture is verifiable; incomplete capture rejects the graph pre-start  | 3.4-3.6      |
| Worktree creation, reuse, success cleanup, failure cleanup, interruption        | 4            |
| Per-node tools, shell cwd, transcripts, and checkpoints resolve in the worktree | 5            |
| Patch generation, `git apply --check`, three-way apply, dependency order        | 6, 7         |
| Drift re-check before apply and `baseline_drift` conflict                       | 8            |
| Conflicts preserve worktree, patch, and diff context; dependents blocked        | 10           |
| Rollback semantics and safety-checkpoint interaction                            | 9            |
| Binary, submodule, symlink, mode, and outside-workspace rules                   | 11           |
| Non-git rejection by default; explicit serialised-unisolated opt-in             | 12           |
| Apply approval decision                                                         | 13           |
| Security boundaries                                                             | 14           |
| Spike on Windows and Linux with results                                         | Appendix A-C |

Non-goals for this ticket: automatic conflict resolution, semantic merges,
parallel unisolated implementers, workspace-level OS sandboxing, and submodule
support. Those remain out of scope for v0.2.0 per #54.

## 2. Definitions

**Graph baseline**: the source snapshot captured once at graph admission when
the plan contains at least one implementer. It proves that isolation is
possible before any node starts and pins the graph's HEAD.

**Node baseline**: the source snapshot captured immediately before an
implementer node provisions its worktree. Because implementers are exclusive
and apply before releasing exclusivity (section 7.7), the node baseline is the
parent workspace exactly as the node will see it. It includes every earlier
apply that landed before the node started.

**Baseline fingerprint**: a SHA-256 digest over the baseline tree object, HEAD,
capture policy version, and repository/platform metadata. It is recomputable and
is the identity used for drift detection.

**Worktree execution root**: the linked git worktree directory that becomes
`workspaceRoot` for one implementer child Run and for every tool, shell cwd,
transcript, and node checkpoint in that Run.

**Apply**: landing one node's patch on the parent workspace with a three-way,
staged merge, after approval in `ask` mode or a safety checkpoint in `auto`
mode.

**Baseline drift**: the parent workspace fingerprint no longer equals the node
baseline fingerprint when apply is attempted.

**Apply conflict**: a condition in which the patch cannot be merged or landed
without a human decision. It is a terminal apply outcome for the node, not a
retry loop.

**Apply journal**: the durable record of each apply's pre-image tree, post-image
tree, patch hash, fingerprints, files, and outcome. It is the basis for rollback
and crash recovery.

**Preserved worktree**: a worktree intentionally left on disk after failure,
conflict, cancellation, or interruption, with its transcript and patch
artifacts, for inspection and audit.

**Baseline chain**: the ordered sequence of node baselines and applies in one
graph. It is linear because implementers are exclusive and apply synchronously.

## 3. Baseline definition and capture

### 3.1 Composition

The baseline is exactly:

1. The tree of `HEAD`, including files the user has committed.
2. Tracked working-tree modifications and deletions relative to `HEAD`.
3. Untracked, non-ignored regular files, subject to the excludes and caps
   below.

The baseline is materialised as a git tree object, not as a directory copy.
That tree is the single source of truth for worktree provisioning, patch
generation, and drift detection. Its object ID is a verifiable content
fingerprint (paths, blob contents, executable bits, symlinks, and gitlinks).

The capture is per repository root. In v0.2.0 an implementer graph is rejected
unless the workspace root is the git top-level directory. A workspace that is a
subdirectory of a larger repository is fail-closed until a later stage defines
partial-repository worktrees; silently widening the worktree to the whole
repository would change what the implementer can see and what patches may land.

### 3.2 Excludes

Excludes apply to the **capture delta**: tracked changes and untracked files.
They exist so a worktree never receives generated state, secrets, ignored
build output, or files too large to handle deterministically.

| Class              | Rule                                                                                                                                                                                                | Effect on baseline                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Ignored files      | `git ls-files --others --exclude-standard`, which honors `.gitignore`, `.git/info/exclude`, and global excludes                                                                                     | Untracked ignored files are not captured.                                                                                                |
| Agent state        | `.mini-agent/` at the repository root, including `sessions/`, `checkpoints/`, `subagents/`, `tool-output/`, `permissions.json`, `run.lock`, `repo-map.json`, `worktrees/`, and delegation artifacts | Never captured, never diffed, never applied.                                                                                             |
| Secret-like files  | `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, `.netrc` (the fixed set in `FIXED_WORKSPACE_IGNORES`)                                                                                      | Untracked files are not captured; tracked changes to a matching path make capture incomplete.                                            |
| Oversized files    | A single file larger than 2 MB, or the capture exceeding 50 MB / 20,000 files                                                                                                                       | Untracked oversized files are excluded and recorded; a tracked change to an oversized file or a cap exceedance makes capture incomplete. |
| Untracked symlinks | Any untracked symlink, including a symlink to a file inside the repository                                                                                                                          | Excluded and recorded; never followed.                                                                                                   |

The first four classes mirror the checkpoint policy in ADR-0006 and ADR-0010.
The deliberate exclusions (ignored, agent state, secret-like, oversized,
untracked symlink) do not by themselves make capture incomplete. Only a cap
exceedance, a tracked change to an excluded path, or an I/O/git failure makes
it incomplete. This distinction is important: excluded files are a known policy,
while an incomplete capture means the engine does not know what the baseline is.

Tracked files are special. A tracked file is part of `HEAD`; removing it from
the worktree would make the worktree stop representing the repository. The
engine therefore checks out tracked files even if their names match an exclude.
If such a path also has an uncommitted change, capture fails closed instead of
silently dropping the change from the baseline and the eventual patch. A tracked
secret-like file that is unchanged is already committed history; it is not a new
leak introduced by isolation. A tracked file larger than 2 MB that is unchanged
is checked out but never snapshotted by checkpoints.

### 3.3 Agent state and worktrees

The worktree root lives under `.mini-agent/worktrees/` (section 4.1). The fixed
`.mini-agent/` exclude keeps that directory out of baselines, patches, drift
fingerprints, checkpoints, and the repo map. A node's own worktree therefore
does not see the parent's agent state, and a node's generated `.mini-agent`
state is not landed back.

### 3.4 Capture algorithm

The same routine is used for the graph baseline, each node baseline, drift
re-checks, and the pre-apply snapshot. Reusing one routine is what makes the
fingerprint comparable across phases.

```text
captureSourceTree(workspaceRoot):
  repoRoot = git -C workspaceRoot rev-parse --show-toplevel
  require realpath(repoRoot) == realpath(workspaceRoot)
  head = git -C workspaceRoot rev-parse --verify HEAD
  require repository is not unborn
  require no gitlinks in HEAD and no .gitmodules   # v0.2.0 submodule rule

  index = privateTempFile(agentState, mode 0600)
  env GIT_INDEX_FILE = index:
    git read-tree HEAD

    # Refuse any tracked working-tree change that policy cannot carry.
    for path in git diff --name-only -z HEAD:
      if excludedDeltaPath(path): fail baseline_incomplete

    git add -u

    # Enumerate untracked files with git's ignore rules, then apply policy.
    for path in git ls-files --others --exclude-standard -z:
      if fixedExcluded(path) or secretLike(path) or agentState(path):
        recordExcluded(path)
      else if isSymlink(path):
        recordExcluded(path, "untracked-symlink")
      else if size(path) > 2 MB:
        recordExcluded(path, "oversized")
      else:
        count += 1; bytes += size(path)
        if count > 20000 or bytes > 50 MB: fail baseline_incomplete
        git add -- path

    tree = git write-tree
  removeTempFile(index)
  return { head, tree, manifest, fingerprint }
```

Notes:

- `git read-tree HEAD` plus `git add -u` stages tracked modifications and
  deletions without touching the user's real index.
- `git add` is given explicit paths. This avoids pathspec surprises with names
  containing newlines, spaces, or leading dashes.
- `git write-tree` fails on unmerged entries; capture treats that as
  incomplete.
- The temporary index must be an absolute path on a normal filesystem. Put it
  under `.mini-agent/tmp/` with mode `0600` and delete it after the tree is
  written or the capture aborts.
- The capture must not run `git stash`, `git reset`, `git checkout`, `git
  clean`, or any command that mutates the user's index, refs, or working tree.
  The spike confirmed that `GIT_INDEX_FILE` plus `read-tree`, `add`, and
  `write-tree` is non-destructive.

### 3.5 Fingerprint and verifiability

The fingerprint is:

```text
fingerprint = "bl1-" + sha256(JSON({
  version: 1,
  head: <HEAD object id>,
  tree: <baseline tree object id>,
  policy: "delegation-baseline-v1",
  objectFormat: "sha1" | "sha256",
  coreFileMode: true | false,
  coreSymlinks: true | false,
  coreAutocrlf: <configured value or "unset">,
  platform: "win32" | "linux" | "darwin"
}))
```

The tree object ID is already a verifiable content identity for paths, blobs,
modes, symlinks, and gitlinks. The digest adds HEAD and the platform/repository
configuration so a fingerprint cannot compare equal across incompatible
checkouts. The manifest, not the digest, carries the human-readable evidence:
included paths and sizes, excluded paths and reasons, counts, bytes, HEAD, tree,
and policy version.

Verification:

1. `git cat-file -e <tree>^{tree}` proves the tree still exists.
2. Re-running `captureSourceTree` produces a tree and digest that can be
   compared field by field.
3. The tree is kept reachable for the graph's lifetime with a private ref under
   `refs/mini-agent/delegation/<planId>/<nodeId>/baseline`. Baseline and apply
   images need to survive auto-gc for resume and rollback. The ref is not a
   branch, is never checked out, and is removed when the graph's rollback
   window closes. Creating it does not rewrite history. `git push --mirror` is
   outside the engine's control; Stage 7 should revisit whether an isolated
   object directory is preferable.

The graph baseline is captured at admission. The node baseline is captured
immediately before worktree creation. If the parent fingerprint still equals
the graph fingerprint, the engine records the node baseline as a reuse of the
same tree and creates no new object. Otherwise it records a new node baseline
tree. Both trees are recorded so the audit trail shows exactly what each
implementer saw.

### 3.6 Incomplete capture rejects the graph before any node starts

If the plan contains any implementer, baseline capture runs during validation,
before the graph is admitted and before any node, read-only or implementer,
starts. Any of the following rejects the whole graph with a structured tool
error and no workspace mutation:

| Code                      | Meaning                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `non_git_workspace`       | The workspace is not a git repository and the non-git opt-in is off.                                                                     |
| `workspace_not_repo_root` | The workspace is a subdirectory of a git repository (v0.2.0 constraint).                                                                 |
| `baseline_unborn`         | The repository has no `HEAD` commit.                                                                                                     |
| `baseline_incomplete`     | Caps exceeded, unmerged temp index, I/O failure, or an excluded path has a tracked change.                                               |
| `baseline_unsupported`    | Gitlinks/submodules, a Windows checkout containing tracked symlinks, or an object-format/platform combination the engine cannot support. |
| `worktree_unavailable`    | Git worktree creation is not available or the computed worktree path is invalid or too long.                                             |

The error payload lists every reason found, the paths or counts that caused
them (secret contents are never included), and the counts of included and
excluded files. A read-only-only plan does not capture a baseline and is not
affected by these failures.

## 4. Worktree lifecycle

### 4.1 Location, naming, and isolation scope

- Root: `<workspace>/.mini-agent/worktrees/<planId>/<nodeId>/attempt-<n>`.
- `planId` and `nodeId` are engine-generated, restricted to `[a-z0-9-]`, and
  bounded in length. They are never taken verbatim from model input.
- The path is canonicalised with `realpath` before use and must resolve inside
  the parent agent-state directory.
- Worktrees are created from the node baseline tree, not by copying the live
  working tree. This removes the seed/overlay race described in section 14.3.
- The worktree shares the parent repository's object database and refs. That is
  what makes three-way apply possible, and it is also why worktree isolation is
  not a security sandbox (section 14.5).

### 4.2 Creation

```text
git -C <workspace> worktree add --detach <worktreePath> <HEAD>
git -C <worktreePath> read-tree --reset -u <nodeBaselineTree>
```

The first command creates an empty-per-worktree checkout at the graph HEAD. The
second replaces its index and working tree with the captured baseline, including
dirty tracked content, deletions, and allowed untracked files. The spike
verified that this reproduces the baseline exactly and does not copy excluded
files.

Creation failures are fatal for implementer graphs when they occur in
preflight. If the plan was admitted but a later node cannot create its worktree,
the node fails with a structured error, its dependents are blocked, and
unrelated branches continue. The engine never falls back to an unisolated
implementer without the explicit non-git opt-in (section 12).

### 4.3 Reuse

- A node owns exactly one worktree for its whole execution: child-Run retries,
  the missing-`submit_result` reminder run, and patch generation all reuse it.
- Worktrees are not shared between nodes.
- On resume, the default policy from the RFC applies: an interrupted implementer
  restarts from a fresh node baseline in a new `attempt-<n+1>` worktree, while
  the old worktree is preserved and renamed or recorded as
  `attempt-<n>-interrupted`. The preserved worktree is for audit, not automatic
  reuse.
- Reusing a preserved worktree in place after an interruption is deliberately
  not offered in v0.2.0. It would require treating pre-interruption changes as a
  new baseline and deciding whether they are kept, discarded, or re-patched.
  That is a resume-policy decision for #58 and can be added later.

### 4.4 Cleanup on success

After an apply succeeds and its journal record is durable:

1. Copy the live transcript, patch, apply log, and manifest into
   `<workspace>/.mini-agent/delegation/<planId>/<nodeId>/`.
2. `git -C <workspace> worktree remove --force <worktreePath>`.
3. `git -C <workspace> worktree prune` best effort.
4. Remove the worktree's private refs after the rollback window closes.

The force is required because an implementer worktree is normally dirty
relative to its detached HEAD even after a successful apply; the node's changes
have landed in the parent, not in its own checkout. The spike confirmed that
`git worktree remove` refuses a dirty worktree (exit 128) and that `--force`
removes it. Cleanup happens only after artifacts are archived and the apply
record is written. If cleanup fails on Windows because a file handle is open,
retry with bounded backoff; a cleanup failure is a warning and does not change
the successful apply outcome.

### 4.5 Cleanup on failure

A failed node, a conflict, a denied apply, or an unsupported change preserves
the worktree. The engine does not force-remove it. The worktree path, baseline
fingerprint, transcript, patch, and apply log are recorded in the graph result.
Preservation is the deliberate safe default: the refusal of
`git worktree remove` to delete a dirty worktree is a useful safety property,
not an obstacle. A maintainer or user can inspect and remove it later through an
explicit cleanup command. The exact command surface is owned by #58/Stage 5.

### 4.6 Interrupted-worktree preservation

On cancellation, process crash, or an interrupted apply:

- Never auto-remove a worktree that may contain unapplied work.
- Record the worktree and journal state durably.
- On resume, classify the node as interrupted. Read-only nodes restart from
  scratch; implementer nodes follow section 4.3 and the RFC's clean-restart
  policy.
- If an apply was interrupted, use the pre/post tree journal (section 10.4) to
  decide whether it landed, did not land, or is in an unknown mixed state.

### 4.7 Windows and Linux path constraints

| Concern           | Windows                                                                                                                                                                                                               | Linux                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Path length       | Keep the whole worktree path under roughly 240 characters where possible. Longer paths require `core.longpaths`; if worktree creation fails, reject with `worktree_unavailable` rather than creating a half-worktree. | PATH_MAX is normally 4096; still bound engine-generated ids and temp paths.          |
| Reserved names    | Reject engine ids/patch paths containing `CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, trailing dots, or trailing spaces.                                                                                 | Not applicable, but the same path validation keeps patches portable.                 |
| Case sensitivity  | The filesystem is normally case-insensitive. Reject patches that add two paths differing only by case.                                                                                                                | Case-sensitive; still reject duplicate paths in a patch.                             |
| Symlinks          | `core.symlinks=false` is common. Creating a symlink may produce a regular file. Reject tracked symlink baselines and symlink patches (section 11.3).                                                                  | Symlinks are supported when the target is relative and resolves inside the worktree. |
| File modes        | `core.fileMode=false` is common. Executable-bit changes are not observable or landable. Reject mode changes (section 11.4).                                                                                           | `core.fileMode=true`; support `100644`/`100755`.                                     |
| Locking/removal   | Editors, antivirus, and indexers can hold handles. Use bounded retries; preserve on persistent failure.                                                                                                               | Deletion is normally reliable; still preserve on failure.                            |
| Filesystem        | Worktree and repository must be on a filesystem git can use. Network shares and unusual mounts are not guaranteed; fail closed if worktree creation fails.                                                            | Same, plus permissions on agent-state directories (`0700`).                          |
| Paths with spaces | Supported; always pass paths as arguments, never through a shell string.                                                                                                                                              | Supported; same rule.                                                                |

The engine passes every path as an argv element and never interpolates a path
into a shell command. `--relative-paths` and similar newer worktree features are
not required; absolute paths are used for compatibility.

### 4.8 Orphan handling

At startup the engine may scan `.mini-agent/worktrees/` and remove only
worktrees that satisfy all of: the directory is under the agent-state root, the
owning graph is terminal, and the apply journal says the worktree's artifacts
are archived. It runs `git worktree prune` for administrative entries whose
directories are gone. It never removes an unknown or user-created directory. A
background or manual garbage-collection policy is an open question with #58.

## 5. Per-node execution root

An implementer child Run is built from a derived `RunExecutionContext`:

```text
childExecution = {
  ...parentExecution,
  workspaceRoot: worktreePath,
  checkpoint: new NodeCheckpoint(worktreePath),
  subagentProvider: ...,
  subagentModel: ...
}
```

Because `runAgent` passes `execution.workspaceRoot` into every `ToolContext` and
because every built-in tool confines paths against `context.workspaceRoot`, this
single override moves the whole tool set inside the worktree. The following
resolutions are mandatory for an implementer node:

| Surface                           | Resolution                                                        | Notes                                                                                                 |
| --------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `ToolContext.workspaceRoot`       | Worktree root                                                     | Read, write, edit, glob, grep, list, repo map, shell all jail against it.                             |
| Shell cwd                         | `resolveInsideWorkspace(worktreeRoot, cwd)`                       | Re-confined at execution as today. Shell is not an OS sandbox; absolute paths remain a residual risk. |
| System prompt `{{workspaceRoot}}` | Worktree root                                                     | The implementer is told the real root it operates in.                                                 |
| Transcript                        | `<worktree>/.mini-agent/subagents/<sessionId>/<toolCallId>.jsonl` | Live transcript is inside the worktree; archived to parent agent state before cleanup.                |
| Node checkpoint                   | `CheckpointManager({ workspaceRoot: worktreeRoot })`              | Protects writes inside the worktree. It is node-scoped, not the parent run checkpoint.                |
| Repo map cache                    | `<worktree>/.mini-agent/repo-map.json`                            | Generated inside the worktree and excluded from patch generation.                                     |
| Shell output logs                 | `<worktree>/.mini-agent/tool-output/...`                          | Excluded from patch generation; archived only if needed.                                              |
| Approval attribution              | Parent session plus node id and original tool-call id             | The existing `subagent` attribution is extended with the node id at the graph adapter.                |
| Parent session records            | Parent Run recorder                                               | The child does not write graph records directly; the engine does.                                     |

Two checkpoint scopes must not be conflated:

1. **Node checkpoint.** A worktree-scoped checkpoint created before the first
   state-changing call inside the node. It lets a node roll back its own
   worktree. It is not the run-level checkpoint and it is deleted with the
   worktree.
2. **Parent apply safety checkpoint.** The existing run-level checkpoint of the
   parent workspace, created before the first apply as described in section
   7.3. It snapshots the parent source tree and excludes `.mini-agent/`, so it
   never includes worktrees.

Without the node checkpoint override, the existing shared checkpoint gate would
snapshot the parent workspace when an implementer first writes inside its
worktree. That would be both wrong (the parent did not change) and expensive.
The override is therefore part of correctness, not an optimization.

Transcript retention: before a successful cleanup, the live transcript is
copied to
`<workspace>/.mini-agent/delegation/<planId>/<nodeId>/transcript.jsonl`. The
graph result and audit records point at the archived path. On conflict or
failure, both the live worktree path and the archived copy are recorded. This
satisfies "transcripts resolve inside the worktree" during execution while
keeping the result readable after cleanup.

## 6. Patch generation

### 6.1 Result snapshot

Patch generation is non-destructive. It snapshots the worktree into a temporary
index seeded from the node baseline tree:

```text
env GIT_INDEX_FILE = resultIndex:
  git -C <worktree> read-tree <nodeBaselineTree>
  git -C <worktree> add -A -- . ':(exclude).mini-agent'
  # Remove any excluded path the result snapshot picked up.
  removeExcludedPathsFromIndex(resultIndex)
  resultTree = git -C <worktree> write-tree
git -C <worktree> diff --binary --no-renames <nodeBaselineTree> <resultTree>
```

The resulting patch uses full-index lines (`--binary` also emits binary
deltas), a deterministic delete/add representation for renames, and no
dependency on rename detection. The worktree's real index is not required for
this operation.

### 6.2 Patch contents and metadata

The patch artifact records:

- base tree and fingerprint, result tree, patch SHA-256;
- file list with change kind (add, modify, delete), insertions/deletions;
- binary paths;
- mode changes;
- symlink paths and targets;
- submodule/gitlink paths if any (normally rejected earlier);
- excluded paths that were not captured, with reasons;
- the node id, plan id, and attempt.

The patch is stored under
`<workspace>/.mini-agent/delegation/<planId>/<nodeId>/change.patch` with mode
`0600`. Agent state is excluded from the patch itself.

### 6.3 Validation before apply

Every diff path is validated before it can reach the apply engine:

- repo-relative, forward-slash normalised, no absolute path, drive letter, UNC
  prefix, NUL, or `..` traversal;
- not `.git/`, `.mini-agent/`, or another fixed exclude;
- not a Windows reserved name, trailing dot/space, or case-colliding duplicate;
- no path outside the parent workspace after `realpath` of the nearest existing
  ancestor;
- no gitlink/submodule entry;
- no symlink whose relative target escapes the worktree;
- no mode change the current platform cannot represent.

Any violation is an `unsupported_change`/`conflict` outcome. The patch is kept
for review; it is never partially applied or silently filtered.

### 6.4 Changes to excluded tracked paths

If the implementer modifies a tracked path that the baseline excluded (for
example a tracked `.env`), the result snapshot sees the change. Patch generation
must not drop it silently. The engine compares the included path set against
the full diff and fails the node with `unsupported_excluded_path`, preserving
the worktree. The user can move the change to a supported path or handle it
manually.

### 6.5 Patch size cap

A patch larger than 10 MB (compressed bytes) or containing more than 5,000 files
is not landed automatically. It becomes a conflict with
`patch_too_large` and the worktree is preserved. This is a resource guard, not
a judgment about the change. The exact cap can be tuned in Stage 5.

## 7. Apply

### 7.1 Preconditions

A node reaches apply only when:

1. The child Run completed and called `submit_result`.
2. Patch generation and validation succeeded.
3. The graph still holds its single-graph lease and the implementer's exclusive
   phase is still active.
4. The node is the next apply in the baseline chain (section 7.7).
5. No earlier apply in the graph is unresolved.

### 7.2 Approval decision

In `ask` mode, apply requires **per-node, per-apply** approval. The decision and
its justification are in section 13. In `plan` mode an implementer plan is
rejected by permission preflight, so there is no apply. In `auto` mode there is
no prompt; the safety checkpoint in section 7.3 is the gate.

### 7.3 Safety checkpoint

Before the first apply in a graph, the engine invokes the parent run's
`CheckpointManager.createCheckpoint()`, the same run-level checkpoint defined by
ADR-0006 and ADR-0010:

- If a checkpoint already exists for the run, it is reused; the engine does not
  take a second checkpoint per apply. ADR-0006 defines one checkpoint per run.
- In `auto` mode, an incomplete checkpoint is fatal for apply. The node reports
  a conflict with `safety_checkpoint_incomplete`; the worktree and patch are
  preserved.
- In `ask` mode, approval is the gate. An incomplete checkpoint is recorded as
  a warning and apply may proceed, matching ADR-0010's behavior for `ask`.
- The checkpoint precedes the first apply, not every apply. Per-apply rollback
  uses the apply journal (section 9), not repeated whole-workspace snapshots.

The checkpoint's fixed `.mini-agent/` exclude means worktrees, sessions, and
delegation artifacts are not part of the snapshot.

### 7.4 Drift check

Immediately before approval/checkpoint and again immediately before the staged
merge, the engine calls `captureSourceTree` on the parent workspace and compares
its fingerprint to the node baseline. Any difference is `baseline_drift`
(section 8). The double check bounds the approval and checkpoint windows; it
cannot eliminate a concurrent writer racing the final merge.

### 7.5 Stage-then-land apply algorithm

The spike showed that `git apply --3way` on the live working tree can write
conflict markers and partially land changes before failing. The engine
therefore computes the merge in a temporary index, where failure has no
worktree effect, and materialises only after success. Commands below are the
normative shape:

```text
# 1. Capture the current parent source state. This is the pre-image.
captured = captureSourceTree(workspaceRoot)
preTree = captured.tree
fingerprint = captured.fingerprint
assert fingerprint == nodeBaseline.fingerprint

# 2. Build the apply index with the same capture rules. It must mirror the
#    current worktree; refresh stat data so --3way can compare it.
applyIndex = buildSourceIndex(workspaceRoot)
GIT_INDEX_FILE=applyIndex git update-index -q --refresh --unmerged

# 3. Required preflight. A failure here is not terminal by itself: three-way
#    merge may still succeed when an upstream apply shifted context.
git apply --check <patch>            # record exit code and stderr

# 4. Three-way merge into the temporary index only. The working tree is untouched.
git apply --cached --3way <patch>

# 5. On non-zero exit or unmerged entries: conflict. Discard the temp index.
#    The working tree is exactly the pre-image. No conflict markers were written.

# 6. On success: write the merged tree and validate it.
mergedTree = git write-tree

# 7. Materialise only paths that differ between preTree and mergedTree.
for path in git diff --name-only -z --no-renames preTree mergedTree:
  if path exists in mergedTree:
    git restore --source=<mergedTree> --worktree -- <path>
  else:
    remove <path> and prune empty parent directories up to the workspace root

# 8. Recompute the parent fingerprint. It must equal the mergedTree snapshot.
#    Record postApplyTree = mergedTree and the apply journal entry.
```

The spike verified on Git 2.56.1.windows.2 that:

- `git apply --cached --3way` with an index mirroring the current worktree
  merges a separated upstream change correctly.
- On a true conflict it exits non-zero, leaves conflict entries only in the
  temporary index, and writes zero conflict markers to the worktree.
- The user's real `.git/index` is untouched throughout (its SHA-256 is
  unchanged).

Step 2 is mandatory. The spike showed that a temp index without refreshed stat
data makes `git apply --3way` fail with `does not match index`, and a temp index
seeded only from the baseline (rather than the current worktree) fails the same
way whenever upstream changes exist.

Materialisation is the only step that writes the parent working tree. If it
fails after some paths were written, the engine restores the affected paths
from `preTree`, removes paths absent from `preTree`, and reports a conflict. If
a concurrent external edit is detected (the post-materialisation fingerprint is
neither the pre-image nor the merged image), the engine does not auto-restore,
because that could overwrite the external edit; it reports `apply_race` and
preserves the evidence.

### 7.6 Worktree and index guarantees

- The user's real index is never modified by apply or rollback. All index
  work uses `GIT_INDEX_FILE` under agent state.
- The worktree remains intact through approval, drift checks, preflight, and the
  cached merge. It is only removed after a successful apply and artifact
  archival.
- On conflict the worktree is byte-for-byte the pre-apply worktree for all
  paths, because the failed merge never wrote it.

### 7.7 Dependency order and exclusivity

Implementer exclusivity spans the entire phase: baseline capture, worktree
creation, child Run, patch generation, approval, apply, and dependent
readiness. No second implementer starts until the first apply has succeeded,
been denied, or become a conflict.

Consequences:

- Applies occur in completion order, and completion order respects dependencies
  because a dependent cannot start before its upstream apply succeeds (RFC I8).
- Independent implementers also serialize. The second one's node baseline
  includes the first one's applied changes, so it sees the real workspace.
- A long approval wait holds the implementer slot but not the parent
  conversation. This is the same exclusivity behavior as a running
  implementer today, extended through apply.
- If an apply conflict blocks one branch, unrelated ready branches may still
  run once the failed node's exclusive phase ends, per the scheduler's failure
  semantics.

This linear baseline chain is deliberate. It is also the one place where the
parent spec's phrase "from the same baseline" needs interpretation; see section
16.2.

### 7.8 Apply record

Each successful apply records:

```text
{
  applyId, planId, nodeId, applySequence,
  patchHash, preFingerprint, postFingerprint,
  preTree, postTree, files, binaryFiles, modeChanges, symlinks,
  approval: { required, outcome, attributedTo } | { notRequired },
  checkpointId?, startedAt, finishedAt
}
```

The record is stored in the session (schema owned by #58) and in the delegation
artifact directory. `applySequence` is monotonic per graph and is the rollback
order key.

## 8. Baseline drift

Baseline drift is detected when the parent workspace fingerprint at apply time
differs from the node baseline fingerprint. It is a conflict, not a retry.

Causes include a user edit, an external editor, another agent process, a new
commit, or a concurrent writer. Excluded and ignored files do not cause drift
because they are not part of the fingerprint; a new allowed untracked file does.
The engine checks the whole baseline, not only the paths in the patch. This is
conservative but correct: a concurrent change anywhere signals that the
workspace is being mutated, and landing only some paths while ignoring the rest
would make the result ambiguous.

On drift:

- do not run `git apply` at all;
- report `baseline_drift` as the conflict reason, with both fingerprints and
  the changed path summary from the two manifests;
- preserve the worktree, patch, transcript, and apply log;
- block dependents;
- record the drift in the graph result and audit record;
- do not rebase, merge, or re-capture automatically.

The user's resolution options are to discard the node, re-run it from a new
plan/baseline, or apply and reconcile the patch manually. A later stage may add
an explicit "rebase worktree onto new baseline" operation; it is not in v0.2.0.

## 9. Rollback

### 9.1 Journal

Rollback depends on the apply journal, not on the worktree. Each apply records
its `preTree`, `postTree`, patch hash, fingerprints, and `applySequence`. The
private refs keep those trees verifiable for the rollback window.

### 9.2 Scope

v0.2.0 supports **suffix rollback**:

- `graph rollback <planId>` rolls back every applied node in reverse
  `applySequence` order.
- Rolling back one node also rolls back every later applied node, because later
  patches may depend on or overlap it. A node cannot be rolled back alone while
  later applies remain.
- Nodes whose apply never succeeded are not rolled back; their worktrees are
  already preserved as conflicts/failures.
- The command shape is illustrative; #58 owns CLI/TUI syntax.

### 9.3 Algorithm

For each apply in reverse order:

1. Recompute the parent fingerprint and require it to equal the apply's
   `postFingerprint`. If not, stop with `baseline_drift` and preserve.
2. Build a reverse patch from `postTree` to `preTree`:
   `git diff --binary --no-renames <postTree> <preTree>`.
3. Run the same stage-then-land algorithm as section 7.5: `git apply --check`,
   `git apply --cached --3way`, materialise on success.
4. Mark the apply `rolled_back`, record the rollback time and reason.
5. Continue with the previous apply whose `postFingerprint` should now match.

Using a generated reverse patch rather than reversing the original patch makes
rollback independent of the original merge result and keeps the operation
symmetric with apply. The reverse patch is validated by the same path and
file-type rules.

If a reverse step conflicts, the engine stops and records `rollback_conflict`.
It attempts to re-apply the already reversed steps forward to return to the
pre-rollback state. If that also fails, the workspace is left as-is, all
evidence is preserved, and the result recommends restoring the safety
checkpoint. It never auto-resolves overlapping changes.

### 9.4 Interaction with the safety checkpoint

- The run-level safety checkpoint is a last-resort whole-workspace restore. It
  is not used automatically by rollback.
- Rollback never deletes the checkpoint.
- If a user invokes `mini-agent restore <checkpointId>`, that is outside the
  graph's apply journal. The graph must detect the workspace change (next drift
  check), mark itself interrupted/rolled back, and refuse to continue. Restore
  already takes its own safety checkpoint and refuses while a run lock is live,
  per ADR-0010.
- In the serialised-unisolated non-git mode there is no apply journal; the run
  checkpoint is the only rollback mechanism, and this limitation is part of the
  recorded warning.

### 9.5 Outcomes

Rollback changes apply facts, not node execution facts. A node stays
`completed`; its apply status becomes `rolled_back`. Node and graph terminal
status names remain owned by #57; this document requires that "applied" and
"rolled back" are visible separately from "completed" and that after a rollback
the graph cannot silently continue as if the changes were still present.

## 10. Conflict and failure handling

### 10.1 Matrix

| Situation                                           | Node status                            | Apply status                                | Worktree                | Dependents | Parent workspace         |
| --------------------------------------------------- | -------------------------------------- | ------------------------------------------- | ----------------------- | ---------- | ------------------------ |
| Baseline incomplete at admission                    | Graph rejected, no nodes               | n/a                                         | None                    | None start | Unchanged                |
| Worktree provisioning fails                         | `failed`                               | `not_applied`                               | None or partial removed | Blocked    | Unchanged                |
| Child Run failed, cancelled, or budget exceeded     | `failed`/`cancelled`/`budget_exceeded` | `not_applied`                               | Preserved               | Blocked    | Unchanged                |
| Apply approval denied                               | `completed`                            | `denied`                                    | Preserved               | Blocked    | Unchanged                |
| `git apply --check` fails but cached 3-way succeeds | `completed`                            | `applied`                                   | Cleaned after archive   | Unblocked  | Merged                   |
| Three-way conflict                                  | `conflict`                             | `conflict`                                  | Preserved               | Blocked    | Unchanged (cached merge) |
| Baseline drift                                      | `conflict`                             | `conflict` (`baseline_drift`)               | Preserved               | Blocked    | Unchanged                |
| Unsupported file/mode/symlink/submodule/path        | `conflict`                             | `conflict`                                  | Preserved               | Blocked    | Unchanged                |
| Patch too large                                     | `conflict`                             | `conflict` (`patch_too_large`)              | Preserved               | Blocked    | Unchanged                |
| Safety checkpoint incomplete (`auto`)               | `conflict`                             | `conflict` (`safety_checkpoint_incomplete`) | Preserved               | Blocked    | Unchanged                |
| Apply interrupted by crash                          | `interrupted`/`conflict` after resume  | Journal-derived                             | Preserved               | Blocked    | Depends on journal check |
| Cleanup failure after successful apply              | `completed`                            | `applied`                                   | Preserved with warning  | Unblocked  | Applied                  |

Node status names are illustrative for #57; the required distinctions are the
apply status and the preserved state.

### 10.2 Preserved evidence

Every conflict or apply failure preserves:

- the worktree;
- `change.patch`;
- `apply.log` containing the `--check` and cached-3way output;
- the manifest with base/result/pre/post trees and fingerprints;
- the transcript archive;
- the list of files that would have changed, including binary/mode/symlink
  warnings.

The graph result points at these paths. Because the cached merge never writes
conflict markers, the parent workspace is not left with `<<<<<<<` markers or
`.rej` files. The conflict is a clean stop, not a half-applied merge.

### 10.3 No automatic conflict resolution

The engine does not run `git merge`, choose ours/theirs, apply fuzz, use
`--reject`, or retry with a rebased baseline. The user reviews the patch and
worktree and decides. This follows RFC I14.

### 10.4 Crash during apply

The apply journal is written before materialisation with `preTree`, the
expected `mergedTree`, the patch hash, and fingerprints. On resume:

1. Recompute the parent fingerprint.
2. If it equals `preTree`'s fingerprint, the apply did not materialise. Mark the
   apply interrupted; an explicit resume may retry after a fresh drift check.
3. If it equals `postTree`'s fingerprint, the apply completed. Mark it applied;
   do not re-apply.
4. If it equals neither, the materialisation was partial or an external writer
   raced it. Preserve the workspace, mark `apply_interrupted` conflict, and do
   not guess. If the journal shows no external writer and the engine can prove
   it wrote a known prefix, restore the affected paths from `preTree` and report
   a conflict; otherwise leave the evidence untouched.

No crash path may produce a graph that appears completed without a durable apply
record.

## 11. File-type and path rules

| Kind                        | Capture                                                  | Patch                                         | Apply                                    | Conflict behavior                                       |
| --------------------------- | -------------------------------------------------------- | --------------------------------------------- | ---------------------------------------- | ------------------------------------------------------- |
| Text                        | Included                                                 | Text hunks, full-index lines                  | Cached three-way merge, then materialise | Standard conflict; worktree untouched                   |
| Binary                      | Included if tracked or untracked and within size cap     | `--binary` emits GIT binary patch             | Applied by git; no textual merge         | Binary 3-way may fail; conflict with no markers         |
| Submodule / gitlink         | Rejected at admission in v0.2.0                          | Not produced                                  | Not applied                              | `baseline_unsupported` or `conflict`                    |
| Symlink (Linux)             | Tracked symlink part of HEAD; untracked symlink excluded | Mode 120000; target must stay inside worktree | Restored as a symlink                    | Conflict if target escapes or platform cannot represent |
| Symlink (Windows)           | `core.symlinks=false`; tracked symlink baseline rejected | Rejected                                      | Not applied                              | `baseline_unsupported` / `unsupported_symlink`          |
| File mode (Linux)           | Tree records `100644`/`100755`                           | Mode change in patch                          | Restored with mode                       | Conflict if mode cannot be set                          |
| File mode (Windows)         | `core.fileMode=false`; mode changes invisible            | Rejected if a mode change is present          | Not applied                              | `unsupported_file_mode`                                 |
| Rename                      | Delete + add (`--no-renames`)                            | Delete + add                                  | Materialise delete/add                   | Standard conflict                                       |
| Path outside repo/workspace | Never captured                                           | Rejected by path validation                   | Never applied                            | `unsupported_path`                                      |
| Agent state                 | Excluded                                                 | Excluded                                      | Never applied                            | n/a                                                     |
| Secret-like                 | Untracked excluded; tracked change rejected              | Not produced for excluded paths               | Never applied                            | `baseline_incomplete` / `unsupported_excluded_path`     |
| Oversized                   | Untracked excluded; tracked change rejected              | Not produced; patch size cap                  | Not applied                              | `baseline_incomplete` / `patch_too_large`               |

### 11.1 Binary files

Binary changes are supported because git's binary patches are deterministic when
full-index and `--binary` are used. There is no semantic merge for binary
content: if a binary file changed in both the node baseline and the parent since
the node started, the three-way merge fails and the node becomes a conflict.
The engine never picks a side.

### 11.2 Submodules and gitlinks

v0.2.0 rejects implementer graphs when `HEAD` contains gitlink entries or the
repository has a `.gitmodules` file. A linked worktree does not initialise
submodules, so an implementer would see empty directories and could produce
patch entries the engine cannot safely land. Read-only plans are unaffected.
Submodule support is a later-stage feature and must define initialisation,
network access, gitlink patches, and secret handling before it is enabled.

### 11.3 Symlinks

- Untracked symlinks are excluded from capture and never followed. This
  prevents the baseline from copying content from outside the workspace and
  avoids Windows/Linux divergence.
- Tracked symlinks are part of `HEAD`. On Windows, a checkout with
  `core.symlinks=false` may turn them into regular files, so a baseline whose
  tree contains mode `120000` is rejected as unsupported.
- On Linux, a new or changed symlink is allowed only when its target is
  relative, lexically normalises inside the worktree, and does not escape
  through `..`. Absolute targets, targets with a drive/UNC prefix, and targets
  that resolve outside the worktree are rejected at patch validation.
- A dangling relative target that would resolve inside the worktree is allowed;
  the path jail will still reject attempts to follow it outside later.
- Existing tracked symlinks that point outside are not removed, but tools cannot
  follow them through the path jail. Shell behaviour remains the residual risk
  described in section 14.5.

### 11.4 File mode changes

On Linux, the executable bit is part of the tree and is applied. On Windows,
`core.fileMode=false` means a `chmod` is not observed by git and a mode-only
patch cannot be represented. The engine inspects the result tree and the patch:
if a mode change is present on a platform that cannot represent it, the node
becomes `unsupported_file_mode` and the worktree is preserved. It does not
silently land a content change while dropping the executable bit.

### 11.5 Paths outside the workspace

Paths are repo-relative by construction. Validation rejects:

- absolute paths, drive letters, UNC prefixes, and URL-like paths;
- `..` segments that escape the root;
- `.git/` and `.mini-agent/`;
- Windows reserved names, trailing dots/spaces, and case-only duplicates on
  case-insensitive filesystems;
- any path whose nearest existing ancestor `realpath` is outside the workspace.

The untracked scan only sees repository paths, so a file outside the repository
cannot enter the baseline. Shell commands are a separate residual risk.

### 11.6 Line endings and case

The fingerprint records `core.autocrlf`, `core.fileMode`, `core.symlinks`, and
the object format. Patch generation and apply use git's normal blob
normalisation; the engine does not override the user's line-ending
configuration. The Windows spike produced the usual LF-to-CRLF warnings while
patch and apply still round-tripped correctly. A graph cannot resume on a
platform with different baseline metadata; that is treated as drift or an
unsupported resume, not silently re-normalised. Case-only collisions are
rejected on both platforms for portability.

## 12. Non-git workspaces

### 12.1 Default: reject implementer graphs

When a plan contains an implementer and the workspace is not a git repository,
the engine rejects the whole graph before any node starts with
`non_git_workspace`. Read-only graphs continue to work because they need no
worktree. Mixing read-only and implementer nodes does not make the graph
partially admissible: the user must split the plan or opt in explicitly. This
is RFC I13: isolation is real or the graph is rejected.

### 12.2 Opt-in: serialised, unisolated implementers

Configuration surface (Stage 4):

```json
{
  "delegation": {
    "nonGitImplementers": "reject"
  }
}
```

| Value                 | Behavior                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `"reject"` (default)  | Implementer graphs on a non-git workspace are rejected.                                                                              |
| `"serial-unisolated"` | Implementers run one at a time directly in the parent workspace, with no worktree, baseline, patch, apply, drift, or conflict stage. |

Environment override:
`MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS=reject|serial-unisolated`.

There is no CLI flag and no model-facing input for this option in v0.2.0. The
model cannot grant itself unisolated execution.

### 12.3 Recorded warning and semantics

On opt-in admission the engine records and emits a warning that is visible in
the graph result, events, and TUI:

> implementer isolation disabled: non-git workspace opt-in; changes are written
> directly and cannot be rolled back per node.

In this mode:

- implementers remain exclusive, so they are serialised;
- the permission mode, approval rules, deny list, shell filtering, and run
  checkpoint are unchanged;
- `completed` means the changes are already in the parent workspace;
- apply status is `not_applicable`; there is no patch artifact or
  `baseline_drift`;
- dependents start after completion (there is no apply gate);
- rollback is only the existing whole-run checkpoint restore;
- the graph result carries the warning and the configuration source.

If the workspace is a git repository but worktree creation fails, the engine
does not fall back to this mode. Opt-in is specifically for non-git
workspaces; silently unisolating a git workspace would violate the user's
expectation.

## 13. Apply approval decision

**Decision: apply approval is per node, per apply, in `ask` mode.** One node has
at most one successful apply in a graph, so this is effectively per-node
approval.

Why not per graph:

- The diffs do not exist when the plan is submitted. A graph-level approval
  would be blanket consent to unknown changes, defeating the approval model.
- A later node may be the one that introduces the sensitive change. Approving
  it upfront gives the user no chance to reject only that change.

Why not per batch:

- Implementers are exclusive and appliers are sequential. Batching independent
  applies would delay dependents and conflate attribution.
- If one patch in a batch conflicts, the user needs to know exactly which node
  and which patch failed. Per-node approval keeps that mapping one-to-one.
- Batch approval does not materially reduce prompt count: a graph has at most
  eight nodes, and only implementer nodes apply.

Why per node is acceptable:

- It matches user stories 31, 32, 35, and 36: a reviewable diff, attribution to
  the node, and an audit trail of which node landed which files.
- It localises denial: the node's worktree and patch are preserved, dependents
  are blocked, and unrelated branches continue.
- Eight nodes is a hard cap, so approval fatigue is bounded.

The approval request names the plan id, node id, node type, patch path, changed
file count, insertions/deletions, binary files, mode changes, symlink warnings,
and the baseline fingerprint. The exact `ApprovalRequest` representation is a
Stage 5 protocol detail; the minimum is a node-attributed request hewing to the
existing approver and approval-event model. v0.2.0 offers once/deny for apply;
session-wide or graph-wide blanket approval is not offered. Whether a
session-scoped apply rule should exist is an open question.

In `auto` mode there is no approval prompt. The complete safety checkpoint in
section 7.3 is the gate. In `plan` mode implementers are rejected before
execution.

## 14. Security boundaries

### 14.1 Path escape

- Every tool path is resolved with `resolveInsideWorkspace` against the node
  worktree, including realpath of the nearest existing ancestor and a final
  realpath check. This is the existing workspace jail.
- Every patch path is validated independently before apply. `git apply` is
  never given `--unsafe-paths`; `git restore` is called with validated,
  repo-relative paths.
- Agent state, `.git`, absolute paths, `..`, UNC/drive paths, and case collisions
  are rejected.
- Path validation happens on the patch path list, not by parsing shell-like
  text, so quoting and newline tricks cannot smuggle a second path.

### 14.2 Symlink swap

- Prepared state-changing calls re-confine their target at execution, so a
  symlink swapped during an approval wait cannot redirect the executor outside
  the worktree. This is the existing ADR-0013 guarantee, now anchored at the
  worktree root.
- New or changed symlinks are validated at patch generation. Untracked
  symlinks are excluded from the baseline.
- The worktree root itself is canonicalised before use; a worktree directory
  replaced by a symlink after provisioning is detected by the next realpath
  check and fails closed.
- A symlink inside the worktree that points outside is rejected when a tool
  follows it. Commands run through `shell` are not path-confined internally;
  see 14.5.

### 14.3 Seed and overlay races

- The baseline is captured into immutable git tree objects. Worktree
  provisioning uses `read-tree --reset -u <tree>`, not `cp` from the live
  working tree. A user edit after capture cannot change the tree the worktree
  receives.
- The node baseline is captured immediately before worktree creation; the
  graph baseline is captured at admission. If the parent changed between
  admission and node start, the node baseline records the new state and the
  node's apply is drift-checked against that state.
- The capture itself is a read of the live workspace. If a file changes during
  the read, git captures one consistent blob for that path at read time. The
  resulting fingerprint defines what the worktree sees; any later difference
  is drift.
- The apply pre-image is captured immediately before the merge, so a workspace
  change between the node baseline and apply is caught even if it happens
  before approval.

### 14.4 Concurrent external edits

The run lock from ADR-0010 prevents another mutating mini-agent run from racing
this one. It does not stop editors, IDEs, build watchers, or other tools. The
engine mitigates the remaining race as follows:

- drift check before approval/checkpoint and immediately before the merge;
- the three-way merge is computed in a temporary index, so a conflict or merge
  failure cannot write conflict markers or partial content;
- materialisation is limited to the paths that differ and is followed by a
  post-fingerprint check;
- if the post-fingerprint is neither pre nor merged, the engine reports
  `apply_race`, preserves all evidence, and does not auto-restore over the
  external edit;
- the user's real index is never mutated, so an interrupted apply cannot leave
  a half-staged index.

No design can make a multi-file materialisation atomic against an arbitrary
external writer without an OS-level transaction or sandbox. The engine fails
closed and reports rather than pretending atomicity.

### 14.5 Worktree isolation is not a security sandbox

A linked worktree shares the parent repository's object database, refs, config,
hooks, and worktree administration. An implementer with `shell` can:

- write via absolute paths outside the worktree;
- run `git` commands that create refs, rewrite config, run hooks, or manipulate
  the shared object database;
- read the `.git` file and discover the parent repository.

Tool path jails confine file-tool paths; they do not confine arbitrary shell
commands. Worktree isolation prevents concurrent working-tree writes and makes
landing reviewable; it is not containment. This must be stated in
documentation and in the Stage 7 security review. An OS sandbox or a separate
object directory is future work.

### 14.6 Secrets

- Secret-like files are excluded from untracked capture; tracked changes to
  them reject the graph. This is a containment policy, not a guarantee that a
  determined command cannot read a secret.
- Shell child processes keep the existing filtered environment and output
  redaction.
- Agent-state directories use `0700`; patches, manifests, and archived
  transcripts use `0600`.
- Patch content can contain secrets accidentally written into ordinary files;
  review and redaction follow the existing tool-output model, not a new
  guarantee.

### 14.7 Approval bypass and plan injection

- Only the engine can apply; the model cannot call an apply tool, and no plan
  field names a patch path or worktree path.
- Node ids and plan ids are engine-generated or validated against a restricted
  charset; they are never interpolated into shell strings.
- All git and file operations use argument arrays, not shell string
  concatenation.
- The single-graph lease and implementer exclusivity prevent two apply engines
  from contending.
- The non-git opt-in is configuration-only, never model-controlled.

### 14.8 Resource caps

Baseline capture is capped at 20,000 files and 50 MB. Single-file capture is
capped at 2 MB. Patches are capped by size and file count. Worktrees are
bounded by the plan's node cap (eight) and are cleaned or preserved with an
explicit audit record. A malicious implementer can still fill its worktree
within permission limits; permission policy and the deny list remain the
defenses, and the worktree is removed or preserved under agent state.

## 15. Records, events, and result fields (provisional)

The following are handoffs to #57 and #58, not final names:

- Events: `baseline_captured`, `baseline_rejected`, `worktree_created`,
  `worktree_removed`, `worktree_preserved`, `apply_requested`,
  `apply_approved`, `apply_denied`, `apply_started`, `apply_applied`,
  `apply_conflict`, `apply_rolled_back`, `baseline_drift`.
- Records: baseline manifest (head, tree, fingerprint, exclusions); node
  worktree record; apply record from section 7.8; rollback record; warning
  record for non-git opt-in.
- Graph result per node: status, apply status, patch path, transcript path,
  worktree path on conflict/preservation, conflict reason, changed files,
  binary/mode/symlink flags, baseline and post fingerprints, approval
  attribution.
- Graph summary: applied/conflicted/denied/rolled-back counts, and the
  non-git-unisolated warning when present.

These fields support user stories 31, 33, 34, 35, and 36 without changing the
`task` tool.

## 16. Interaction with the RFC and existing ADRs

### 16.1 Alignments

- RFC I7 (implementer exclusivity) is extended through apply and cleanup.
- RFC I8 (dependent starts only after upstream apply) is enforced by the
  scheduler and the baseline chain.
- RFC I9 (`completed` is not `applied`) is enforced by separate node and apply
  statuses.
- RFC I13 (isolation is real or the graph is rejected) is the non-git and
  worktree-failure policy.
- RFC I14 (no automatic conflict resolution) is the staged-merge and rollback
  policy.
- ADR-0005/ADR-0013 path jail and prepared-call re-confinement are reused, with
  the jail root moved to the node worktree.
- ADR-0006/ADR-0010 keep one run-level checkpoint, exclude `.mini-agent`, fail
  closed in `auto`, and record incomplete outcomes in `ask`. This design reuses
  that checkpoint before the first apply and adds a per-node checkpoint inside
  the worktree, not a second parent checkpoint.
- The RFC's interrupted-implementer policy (clean restart with preserved old
  worktree) is adopted in section 4.3.

### 16.2 One ambiguity to resolve at the design gate

The parent spec says "Each implementer node gets its own git worktree from the
same baseline." A literal graph-wide identical baseline conflicts with RFC I8
and parent-spec user story 34: a dependent must see the upstream applied state.
This
document therefore defines a **baseline chain**: every node's worktree comes
from the baseline in force when that node starts, which is the graph baseline
for the first implementer and the graph baseline plus prior applies for later
implementers. Because implementers and applies are serialised, the chain is
well-defined and drift-checked at each step.

This is a clarification of the intent, not a contradiction of the RFC. If the
design gate wants a literally identical graph baseline for independent nodes,
the alternative is to compute every independent patch against the graph
baseline and three-way merge it onto the current parent; that reintroduces
stale build/test state and makes drift detection path-scoped. The baseline chain
is the safer v0.2.0 choice.

No other contradiction with the RFC was found.

## 17. Stage 4/5 implementation and test handoff

### 17.1 Stage 4: isolation

- `captureSourceTree`, fingerprinting, private refs, and pre-start rejection.
- Worktree manager: create, materialise baseline, preserve, clean, prune,
  Windows path checks.
- Per-node execution root: workspace, tools, shell cwd, transcript archive,
  node checkpoint.
- Non-git default rejection and the `delegation.nonGitImplementers` opt-in with
  warning.
- Windows and Linux isolation tests.

### 17.2 Stage 5: apply, conflict, rollback

- Patch generation, validation, and artifacts.
- Stage-then-land apply with a temporary index.
- Per-node apply approval in `ask`; safety checkpoint in `auto`.
- Drift detection and `baseline_drift`.
- Apply journal, rollback suffix, crash recovery.
- Conflict preservation and dependent blocking.
- Audit records and result fields.

### 17.3 Required test families

| Family         | Cases                                                                                                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Baseline       | dirty tracked + untracked capture; ignored/secret/oversized excludes; caps; tracked excluded change; unborn HEAD; subdirectory workspace; submodule repo; incomplete rejection before nodes                  |
| Worktree       | create/materialise; reuse within node; success cleanup refusal/force; failure preservation; interruption; Windows path with spaces and long path; orphan pruning                                             |
| Per-node root  | file tools, shell cwd, repo map, transcript path, node checkpoint; adjacent node worktrees do not collide                                                                                                    |
| Patch          | add/modify/delete; text/binary; mode on Linux; symlink inside/outside; rename as delete/add; excluded path change; path traversal; case collision; size cap                                                  |
| Apply          | clean apply; `--check` fail but 3-way success; true conflict with untouched worktree; real index unchanged; approval allow/deny; auto checkpoint complete/incomplete; drift before approval and before merge |
| Rollback       | whole-graph and suffix; reverse conflict; checkpoint fallback; rolled-back apply facts; dependent blocking                                                                                                   |
| Crash          | crash before merge, during materialisation, after merge before journal; resume classification                                                                                                                |
| Non-git        | default reject; opt-in warning; serialised execution; no apply artifacts; checkpoint-only rollback                                                                                                           |
| Cross-platform | Windows mode/symlink rejection; Linux mode/symlink success; CRLF round-trip; path length                                                                                                                     |

All apply and rollback tests assert the parent workspace, the real index, the
worktree preservation state, and the structured result, not private engine
internals. This follows the parent spec's testing seams.

## 18. Open questions

1. Final event and record names, and whether apply approval needs a new
   `ApprovalPreview` kind or can reuse a `tool` preview (Stage 5, #57/#58).
2. Private refs under `refs/mini-agent/` versus an isolated object store;
   `git push --mirror` exposure and cleanup policy (Stage 7 security review).
3. Orphan-worktree garbage collection and retention after a graph ends
   (#58/Stage 5).
4. Whether a workspace that is a subdirectory of a repository should be
   supported in a later stage.
5. Whether `ask` mode should ever offer a session-scoped apply approval.
6. The exact patch size/file caps and whether they are configurable.
7. Whether symlinks pointing inside the worktree should be supported on Windows
   when developer mode is enabled (the default fail-closed rule is simpler).
8. Whether "continue in place" on an interrupted implementer should be added
   after Stage 3 resume semantics are settled.
9. Whether the node checkpoint needs a smaller cap than the run checkpoint,
   given that it lives inside the worktree.

## Appendix A: Windows worktree/apply spike

### A.1 Environment

```text
OS:      Windows 11 Home China 10.0.26300
Shell:   MINGW64 (Git Bash), MSYS 3.6.12
Git:     2.56.1.windows.2
Node:    26.15.0
Config:  core.fileMode=false, core.symlinks=false, core.autocrlf=true
Temp:    C:\Users\Administrator\AppData\Local\Temp\mini-agent-spike-59.8jcmYN
```

All work was in a fresh temporary repository outside the mini-agent repository.
No destructive command was run in the repository.

### A.2 Commands and results

Setup and baseline capture:

```bash
git init scratch && cd scratch
# Commit a tracked file, src/app.ts, and deleted.txt.
# Commit .gitignore (node_modules/, ignored.txt, *.log).
printf 'alpha\nBETA-WORKSPACE\ngamma\n' > tracked.txt   # tracked modification
printf 'untracked baseline content\n' > untracked.txt    # untracked
printf 'notes\n' > notes.md                               # untracked
printf 'ignored\n' > ignored.txt                          # ignored
printf 'SECRET=1\n' > .env                                # secret-like
head -c 3000000 /dev/zero | tr '\0' 'x' > oversized.bin   # oversized

GIT_INDEX_FILE=baseline-index git read-tree HEAD
GIT_INDEX_FILE=baseline-index git add -u
GIT_INDEX_FILE=baseline-index git add untracked.txt notes.md
GIT_INDEX_FILE=baseline-index git write-tree
# => ba9be347f19d6570fb52ce21a7ccefeb440cb9bd
```

Observed: `.env`, `ignored.txt`, and `oversized.bin` were excluded;
`untracked.txt` and `notes.md` were included; the tracked modification was
staged. HEAD was `387a602f9bbffabcf2eadf550cb4792dcbd16b8a`.

Worktree provisioning:

```bash
git -C scratch worktree add --detach wt-node HEAD
git -C wt-node read-tree --reset -u ba9be347f19d6570fb52ce21a7ccefeb440cb9bd
```

Observed: `tracked.txt` contained `BETA-WORKSPACE`, `untracked.txt` was present,
and `.env`, `ignored.txt`, and `oversized.bin` were absent.

Patch generation:

```bash
# In wt-node: modify tracked.txt, modify untracked.txt, add newfile.txt,
# delete deleted.txt.
GIT_INDEX_FILE=result-index git -C wt-node read-tree ba9be347...
GIT_INDEX_FILE=result-index git -C wt-node add -A -- . ':(exclude).mini-agent'
GIT_INDEX_FILE=result-index git -C wt-node write-tree
# => ae3de9a4cd94b9b930a839ac31cf57f899fba5a6
git -C wt-node diff --binary ba9be347... ae3de9a4... > change.patch
# => 4 files changed, 4 insertions(+), 2 deletions(-)
```

Apply:

```bash
git -C scratch apply --check change.patch           # exit 0
GIT_INDEX_FILE=apply-index git -C scratch read-tree HEAD
GIT_INDEX_FILE=apply-index git -C scratch add -A
GIT_INDEX_FILE=apply-index git -C scratch update-index -q --refresh --unmerged
GIT_INDEX_FILE=apply-index git -C scratch apply --3way change.patch  # exit 0
```

Observed: `tracked.txt` and `untracked.txt` updated, `newfile.txt` created,
`deleted.txt` deleted. The real `.git/index` SHA-256 was unchanged.

Failures and design changes observed:

1. Seeding `GIT_INDEX_FILE` from the real index or only from the baseline tree
   produced `error: ... does not match index` from `git apply --3way`. The index
   must mirror the current worktree and be refreshed with
   `git update-index -q --refresh`.
2. A deliberate external edit made `git apply --check` fail. Running
   `git apply --3way` on the working tree then wrote conflict markers and
   applied an unrelated file before exiting non-zero. This forced the
   stage-then-land design in section 7.5.
3. A separated edit at line 5 of a 20-line file made `--check` fail but
   `--3way` succeeded and preserved the upstream change.

Cached-merge test (the adopted design):

```bash
# Temp index mirrors the current worktree.
GIT_INDEX_FILE=idx git -C workspace read-tree HEAD
GIT_INDEX_FILE=idx git -C workspace add -A
GIT_INDEX_FILE=idx git -C workspace update-index -q --refresh
GIT_INDEX_FILE=idx git -C workspace apply --cached --3way patch
```

Observed:

- Non-conflicting separated edit: exit 0, worktree untouched, `write-tree`
  contained the merged line and the new file.
- True conflict: exit 1, worktree untouched, zero `<<<<<<<` markers, unmerged
  entries only in the temporary index.
- Materialising with `git restore --source=<mergedTree> --worktree -- <path>`
  produced the expected content.

Conflict and rollback (before the cached design):

```text
apply --check: exit 1
apply --3way:  exit 1, conflict markers in tracked.txt, untracked.txt partially applied
restore affected paths from pre-apply tree:
  restored tracked.txt, untracked.txt, deleted.txt
  removed newfile.txt
```

Cleanup:

```bash
git -C scratch worktree remove wt-node         # exit 128 (dirty worktree)
git -C scratch worktree remove --force wt-node # exit 0
```

Mode and symlink checks:

- `chmod -x script.sh` produced no git status change; `core.fileMode=false`.
- `ln -s target.txt link.txt` produced a regular file with `100644` content;
  `core.symlinks=false`. A symlink patch is not representable on this checkout.

Binary and drift checks:

- A binary file with NUL bytes produced a `GIT binary patch`; `git apply
  --3way` applied both the binary and text files cleanly.
- Adding a new file changed the `write-tree` ID, confirming tree-based drift
  detection.

## Appendix B: Linux worktree/apply spike (WSL2)

### B.1 Environment

```text
WSL:      Ubuntu-24.04 on WSL2
Kernel:   6.18.58.1-microsoft-standard-WSL2
Git:      2.43.0
User:     root
Config:   core.fileMode=true, core.symlinks unset (enabled), core.autocrlf unset
Temp:     /tmp/mini-agent-spike-59.9iOsLV (ext4, not /mnt/c)
Docker:   not installed; `docker --version` returned command not found
```

WSL is supplementary Linux evidence, not native Linux CI. The commands below
must be repeated on `ubuntu-latest` in Stage 4/5/7 (Appendix C).

### B.2 Commands and results

Setup mirrored Appendix A, with the addition of a mode change and symlink:

```bash
chmod 755 wt-node/script.sh
ln -s notes.md wt-node/link.txt
# patch summary:
#   deleted.txt   | 1 -
#   link.txt      | 1 +
#   newfile.txt   | 1 +
#   script.sh     | 0
#   tracked.txt   | 3 ++-
#   untracked.txt | 1 +
#   delete mode 100644 deleted.txt
#   create mode 120000 link.txt
#   mode change 100644 => 100755 script.sh
```

Apply:

```text
git apply --check change.patch: exit 0
git apply --3way change.patch:  exit 0
script.sh mode:                 755
link.txt readlink:              notes.md
real .git/index SHA-256:        unchanged
```

Observed harmless messages: `repository lacks the necessary blob to perform
3-way merge` followed by `Falling back to direct application` for newly added
files, which have no pre-image.

Conflict and rollback from a clean baseline:

```text
git apply --check: exit 1 (external edit)
git apply --3way:  exit 1
  tracked.txt received conflict markers
  newfile.txt, link.txt, and the script mode change were partially applied
rollback from pre-apply tree:
  restored deleted.txt, script.sh (mode 644), tracked.txt, untracked.txt
  removed link.txt and newfile.txt
  tracked.txt returned to the external BETA-CONFLICT content
```

The partial-apply result again confirms that the cached merge in section 7.5 is
required; the worktree must not be written until the merge is known to succeed.

Cleanup:

```text
git worktree remove wt-node          -> exit 128 (dirty worktree)
git worktree remove --force wt-node  -> exit 0
git worktree add ... 'wt with space' -> exit 0
git worktree remove --force ...      -> exit 0
```

## Appendix C: Native Linux CI validation for Stage 4/5

The following must run on `ubuntu-latest` (and the equivalent assertions on
`windows-latest`) before Stages 4 and 5 close:

```bash
git --version
node --version
pnpm lint
pnpm typecheck
pnpm test
```

A focused apply test (or the Stage 5 conformance suite) must assert:

```bash
# Setup a temp repo outside the checkout with a dirty tracked file and untracked file.
# Capture the baseline tree; create a worktree with read-tree --reset -u.
# Modify the worktree (text, new file, delete, binary, executable bit, symlink).
# Generate the patch with git diff --binary --no-renames.
# Assert: git apply --check exits 0 or the expected failure.
# Assert: git apply --cached --3way merges in a temp index and leaves the worktree untouched.
# Assert: git write-tree from the temp index contains the expected blobs and modes.
# Materialise with git restore --source=<tree> --worktree -- <paths>.
# Assert: stat -c %a and readlink match the result tree.
# Assert: sha256sum .git/index is unchanged before and after.
# Assert: a deliberate conflict exits non-zero, writes zero conflict markers,
#         leaves the worktree unchanged, and leaves only temp-index unmerged entries.
# Assert: rollback restores the pre-image and removes added paths.
```

These assertions are marked for Stage 4/5 CI verification. The WSL evidence in
Appendix B is not a substitute for native CI.

## Appendix D: Design changes forced by the spike

1. **Temporary apply index must mirror the current worktree and be refreshed.**
   A baseline-only or real-index copy fails `--3way` with `does not match
   index`.
2. **`git apply --check` is a preflight, not the merge decision.** It can fail
   while three-way merge succeeds; both results are recorded.
3. **`git apply --3way` on the live worktree is not safe on failure.** It can
   write conflict markers and partially apply before exiting. The design
   computes the merge with `git apply --cached --3way` in a temporary index,
   then materialises only after success.
4. **The real index must never be used for apply.** A temporary `GIT_INDEX_FILE`
   leaves the user's index byte-identical, verified by SHA-256 before and after.
5. **Dirty worktrees are not removable without `--force`.** Success cleanup
   archives artifacts then force-removes; failure and interruption preserve by
   relying on the refusal.
6. **Windows mode and symlink semantics are different.** `core.fileMode=false`
   and `core.symlinks=false` make mode-only and symlink patches unrepresentable;
   reject them explicitly instead of claiming they landed.
7. **`read-tree --reset -u <baselineTree>` is the reliable overlay.** It
   materialises dirty tracked state, deletions, and allowed untracked files
   without copying excluded files from the live workspace.
8. **Binary patches work** with `--binary` and full-index lines, but binary
   conflicts have no textual merge and must become conflicts.
9. **WSL is available but is not native Linux CI.** The Linux spike was run in
   WSL2 on ext4; native `ubuntu-latest` verification remains required.
