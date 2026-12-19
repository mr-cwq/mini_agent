# Delegation Engine Stage 7 implementation design

- Status: accepted 2026-12-18 (grilling rounds 1–3; implemented #134–#143; gated by #144). Parent spec: #54. Prior stages: [1](./delegation-stage-1.md), [2](./delegation-stage-2.md), [3](./delegation-stage-3.md), [4](./delegation-stage-4.md), [5](./delegation-stage-5.md), [6](./delegation-stage-6.md).
- Scope: Graph GC and retention, failure injection and crash tests, large-graph performance and memory checks, security review and suites, Windows/Linux worktree/apply verification, live graph eval EVAL-02, docs, glossary, migration/release notes, and the `0.2.0` release.
- Normative contracts: [protocol](./delegation-protocol.md), [state machines](./delegation-state-machine.md), [persistence](./delegation-persistence.md), [isolation/apply](./delegation-isolation-apply.md), [threat model](./delegation-threat-model.md), [evaluation](./delegation-evaluation.md), [ADR-0015](../adr/0015-delegation-engine.md), [ADR-0022](../adr/0022-graph-retention-and-hardening-boundary.md). This document owns Stage 7 implementation seams and resolved edge cases.
- Non-goals: automatic/background GC, configuration keys, TUI GC, auto-deleting unrecorded orphans, production fault-injection flags or environment variables, OS sandbox/shell confinement/prompt-injection detection/multi-tenant isolation, new providers or models, macOS/other CI runners, automatic conflict resolution, new session record types, npm/registry publish, retroactive beta tag, or a separate migration file.

## Module map

```text
packages/core/src/delegation/
  graph-gc.ts          pure GC inventory, eligibility, report and path planning
  graph-gc-delete.ts   managed archive/private-ref/worktree deletion primitives
  rollback.ts          rollback evidence ref-presence check and refusal reason
  baseline.ts/worktree.ts/isolation-paths.ts   existing safe ref/worktree helpers reused
apps/cli/src/
  graph-gc-command.ts  graph gc CLI parsing, Run lock, text/JSON output
  graph-gc-text.ts     text rendering
packages/core/src/delegation/graph-security.*.test.ts   threat-driven suites
packages/core/src/delegation/graph-performance.perf.test.ts  PERF-01..03 suite
apps/cli/src/crash.graph.test.ts + vitest.crash.config.ts   real subprocess crash suite
evals/src/scenarios/live-graph.ts + evals/fixtures/live-graph/
```

## Graph GC and retention

- **Command:** `mini-agent graph gc [--session <ref>] [--plan <planId>] [--older-than <days>] [--apply] [--include-worktrees] [--output-format text|json]`. Dry-run is the default; TUI exposes no GC command.
- **Scope:** `--session` is optional. Omitting it scans all session files in the workspace session directory like `graph list` and de-duplicates by `planId`; `--session` narrows to one session while other sessions' recorded plan ids still classify orphan warnings. `--plan` selects one plan. `--older-than` accepts a non-negative integer number of days up to the 100,000,000-day date range (larger values fail configuration with an explicit error) and compares `now - days` against the plan's last durable record timestamp `at` (including post-terminal rollback audit records); a plan without a parseable timestamp is ineligible with a warning.
- **Eligibility:** only terminal graphs (`completed`, `partial`, `failed`, `cancelled`) are eligible. `interrupted`, `rejected`, `unsupported`, and `corrupt` plans are reported ineligible with their reason. A plan with an incomplete or ambiguous rollback manifest is ineligible until rollback is settled. Unrecorded orphan directories/refs are warning-only and are never deleted in `0.2.0`; there is no force-delete flag for them.
- **Dry-run:** offline, loads no provider/config, mutates nothing, and acquires no Run lock; a live Run lock is reported only as a hint. It inventories managed archive files/bytes, transcript index, plan-scoped private refs, preserved worktrees (identity, existence, retained-by-default warning), rollback manifests/audit facts, eligibility reasons, totals, and scan/orphan warnings.
- **Report schema:** `gcVersion: 1`, `applied: boolean`, filters, `plans[]` with identity/status/session/eligibility/artifacts/worktrees/private refs/bytes/warnings, `totals`, and `warnings`. Text and JSON projections derive from the same report. No session record or state file is written.
- **Apply gates:** `--apply` requires `--plan` or `--older-than` (otherwise a stable configuration error) and acquires the workspace Run lock for the whole mutation, with ownership verification before each plan and release of only its own token. Lock loss stops further deletion and exits non-zero (`run_lock_lost`); already-deleted items remain idempotently deleted. Session files, checkpoints, non-selected plans, and unknown paths are untouched.
- **Purge units:** for each selected terminal plan, `--apply` removes `.mini-agent/delegation/<planId>/` (archived transcripts, patch/apply/conflict/rollback artifacts, baseline manifest, transcript index) and every private ref under `refs/mini-agent/delegation/<planId>/`. Preserved worktrees are retained by default and removed only with `--include-worktrees`; that flag deletes only recorded or identity-derived managed worktrees under `.mini-agent/worktrees/<planId>/...`, using the existing safe removal rules (recomputed path, canonical root, symlink/unknown-directory refusal, Windows retry bounds, prune, empty-parent cleanup) and warns when discarded worktrees may contain unapplied changes.
- **Safety and ordering:** all deletion paths are recomputed from validated plan/node/attempt identities, checked against the agent-state root and private-ref prefix, and refuse symlinks or non-directories. With worktrees included, removal order is managed worktrees, archive directory, private refs, then empty parents/prune. Each item is best-effort and idempotent: missing items are success, warnings/errors are collected per item, other items/plans continue, and any failure exits non-zero.
- **Rollback fail-closed:** `graph rollback` verifies the required private tree refs/evidence before starting. After a purge it deterministically returns `graph_not_rollbackable` with `reason: "rollback_evidence_missing"`, rather than relying on objects not yet collected by git. Existing `apply_evidence_incomplete` and rollback behavior are unchanged when evidence exists.
- **Retention semantics:** session records remain the historical source of truth; purged plans keep their recorded statuses, and `graph show` continues to reconstruct them while artifact/worktree pointers may no longer exist. No new configuration keys or automatic GC policy are added. Tests: GC-01..08 in evaluation.

## Failure injection and crash tests

- **Fault injection is test-only.** Use existing public seams (scripted providers, injected isolation/apply/fs/git wrappers, AbortSignal, session-record fixtures) and test helpers. Do not add production fault flags, environment variables, config keys, or hooks.
- **Matrix coverage:** Stage 7 fills remaining F-01..F-18 gaps with deterministic tests: provider/tool/step/budget/cancel races, baseline/worktree provisioning and cleanup, artifact write failures, git/apply/materialization failures, lock loss, torn/contradictory records, and interrupted resume combinations. Tests assert observable statuses, records/events, workspace/worktree/artifacts, locks, and resume outcomes; in-scope defects are fixed with regressions.
- **Real subprocess crash suite:** `pnpm test:crash` spawns the built CLI against a local mock OpenAI-compatible HTTP server on loopback, waits for durable `node_started` / `apply_prepared` facts in the session or artifact evidence, kills the CLI process at deterministic points, and verifies `graph show` reconstruction (`interrupted`, derived apply state, no false `completed`), Run lock release/ownership, and `graph resume` behavior. It uses no network credentials, cleans up temporary workspaces/processes, and runs on Ubuntu and Windows.
- **CI placement:** default `pnpm test` stays build-independent and excludes crash tests; the Stage 7 test config uses a 60s timeout and caps vitest workers (`min(8, max(2, availableParallelism - 1))`) to bound contention from real-git and transcript-heavy suites across high-core and CI hosts. CI `verify` runs `test:crash` after Build on both platforms; the release workflow Verify runs it before creating a release. Failure-injection and crash tests stay out of `pnpm eval` to preserve determinism and its 2-minute budget.

## Performance and bounded memory

- **Suite:** a dedicated `pnpm test` performance/scale suite (included in normal test runs on Ubuntu and Windows; no new offline eval scenario) covers PERF-01..03: an 8-node graph with maximum prompts, a 10 MiB / 5,000-file patch, and transcript volume. Expected values come from independent fixtures/assertions, not from recomputing with the code under test.
- **Budgets:** 8-node scripted graph completes under 5 seconds on CI-class hardware; heap/peak memory growth stays within 256 MiB; Graph results/envelopes remain bounded; patch/file caps reject oversized input before apply; transcript growth stays within node budget and produces no timeout cascade. If Windows CI measurements require a different wall-clock threshold, record measured evidence in evaluation docs before changing it.
- **Offline eval:** the full `pnpm eval` suite stays under 2 minutes on Ubuntu and Windows; the gate records CI timing (Stage 6 baseline: ~23 s Ubuntu, ~1 m 30 s Windows). Completed transcript bytes are not retained in memory by the graph path; pointer-only results and GC bound on-disk growth.

## Security review and suites

- **Existing surfaces (T1–T15):** add `graph-security.*` suites for plan injection/untrusted Dependency digest, path escape (`..`/absolute/drive/UNC/NUL/symlink swap), approval bypass and attribution, worktree boundary, secret redaction, and audit integrity. Map every threat to control, test, and residual risk in the threat model; fix confirmed in-scope defects with regression tests; keep documented residual risks explicit (heuristic redaction, path jail not an OS sandbox, shell reach, prompt injection, local non-tamper-proof session).
- **GC deletion surface (new T16 or updated T7/T8/T15):** adversarial tests for forged/unsafe plan/node ids, symlinked managed roots or worktrees, unknown directories, private-ref namespace escape, rollback evidence tampering, and Run lock races. Controls are recomputed managed paths, canonical root checks, symlink/non-directory refusal, private-ref prefix validation, Run lock ownership, and never auto-deleting unrecorded orphans.
- **Boundary:** no OS sandbox, shell confinement, prompt-injection detection, multi-tenant isolation, or Windows ACL hardening beyond the user profile is added. Cross-platform security tests keep POSIX-only mode/symlink checks explicit and run Windows path/retry checks.

## Cross-platform verification and live graph eval

- **Platforms:** no macOS or other runner is added. Existing `ubuntu-latest` and `windows-latest` verify and offline eval matrices are authoritative; the cross-platform ticket audits real-git worktree/apply/rollback suites, fills remaining gap tests, keeps POSIX-only skips explicit, and records evidence. GC cross-platform deletion tests live in the GC tickets; the gate consolidates the evidence.
- **Live graph eval (`EVAL-02`):** add fixture `live-graph` (two independent read areas and one editable file) and live-only scenario `live-graph`. Fixed plan: `explore` A and B in parallel, `implementer` C depends on A, `reviewer` D depends on C. The parent orchestrator's `task_plan` call is scripted to submit this fixed plan; all child executions and the final parent synthesis use the real OpenAI-compatible provider under `ask` with an allow-once approver.
- **Assertions and run:** `completed` graph, A/B completed, C apply `applied`, D completed, archived transcripts exist, the workspace contains C's change, and Graph result caps hold. Manual only via `pnpm eval:live --scenario live-graph`; never CI; missing credential is a documented skip, not a pass; failures are recorded without automatic retry; provider errors never expose credentials or response bodies. At the gate, `docs/releases/0.2.0.md` records date, provider/model, pass/fail, tokens, and any limitations; no secret is printed or committed.

## Release, migration, and documents

- **Version:** `pnpm version-packages` moves the fixed package group from `0.2.0-beta.1` to `0.2.0`, consuming the Stage 6 and Stage 7 changesets and updating CHANGELOGs. No package is published to npm or any registry.
- **Release notes:** `docs/releases/0.2.0.md` carries highlights, compatibility, migration from `0.1.0`/alpha/beta, known limitations, verification with the actual live-graph result, and install. Migration notes are a release-notes section, not a separate file. ADR-0022 records retention/GC, test-only fault injection, unchanged security boundaries, and release mechanics; GLOSSARY gains Graph GC, orphan artifact, rollback evidence, fault injection, and live graph eval terms.
- **Tag and close:** after the gate PR merges to `master`, pushing `v0.2.0` triggers the release workflow; verify the GitHub Release tarball and `SHA256SUMS`, then close parent #54. Do not retroactively tag `v0.2.0-beta.1`.

## Test seams and ticket map

| Seam             | Coverage                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| Graph GC core    | inventory/eligibility/filters/report schema, managed-path safety, deletion idempotency, rollback fail-closed |
| CLI `graph gc`   | dry-run/apply flags, Run lock, text/JSON, refusals, cross-platform paths                                     |
| Fault injection  | F-01..F-18 gaps through public seams, observable behavior only                                               |
| Crash subprocess | built CLI + local mock provider, kill mid-node/apply, reconstruction/lock/resume                             |
| Performance      | PERF-01..03 budgets, bounded memory/results, no timeout cascade                                              |
| Security         | `graph-security.*` T1–T16 suites and threat-model evidence                                                   |
| Live eval        | `live-graph` EVAL-02 fixed plan, real provider, semantic assertions, manual evidence                         |

| Issue | Ticket                                                                         | Blocked by | Outcome                                                                   |
| ----- | ------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------- |
| #134  | Add read-only graph artifact inventory and `graph gc` dry-run                  | —          | Text/JSON inventory and eligibility without mutation                      |
| #135  | Execute `graph gc --apply` with Run lock, private refs, rollback fail-closed   | #134       | Lock-held archive/ref purge and deterministic rollback refusal            |
| #136  | Add preserved-worktree purge to `graph gc --include-worktrees`                 | #135       | Safe explicit managed-worktree deletion with warnings                     |
| #137  | Add deterministic failure-injection conformance for F-01..F-18 gaps            | —          | Test-only fault injection closing failure-matrix gaps                     |
| #138  | Add real subprocess crash/restart suite and `pnpm test:crash` gate             | —          | Cross-platform CLI crash/restart evidence in CI and release verify        |
| #139  | Add large-graph performance and bounded-memory checks                          | —          | PERF-01..03 budgets and bounded-memory evidence                           |
| #140  | Add delegation `graph-security` suites and threat-model audit (existing)       | —          | T1–T15 security tests, fixes, and residual-risk record                    |
| #141  | Harden graph GC deletion-surface security                                      | #136       | T16/adversarial GC safety tests and threat-model evidence                 |
| #142  | Add live graph eval `live-graph` (EVAL-02)                                     | —          | Live-only scenario and fixture; result recorded at gate                   |
| #143  | Verify Windows and Linux worktree/apply coverage and platform boundaries       | —          | Gap tests and explicit platform/skip evidence                             |
| #144  | Gate hardening conformance, docs, ADR-0022, glossary, migration/release, 0.2.0 | #134–#143  | Full evidence, `0.2.0` version/notes, tag/release verification, #54 close |

Frontier: #134, #137, #138, #139, #140, #142, #143. GC chain: #134 → #135 → #136 → #141. Gate: #144 after all.

## Outcome

Implemented in #134–#143 (integrated via PR #145) and gated in #144 with
conformance evidence recorded in [delegation-evaluation.md](./delegation-evaluation.md)
and [delegation-threat-model.md](./delegation-threat-model.md). The offline
`delegation-observability` eval and 19-scenario `pnpm eval` suite pass on
ubuntu and windows; `pnpm test:crash` runs in CI verify and release verification;
`PERF-01..03` and `graph-security.*` suites run on both platforms. The fixed
package group is at `0.2.0` with Stage 6 and Stage 7 changesets consumed; the
manual live `live-graph` result is recorded in
[0.2.0 release notes](../releases/0.2.0.md). Stage 7 is accepted; no new
configuration keys or registry publish were introduced, and parent #54 closes
after the `v0.2.0` release is verified.
