# Delegation Engine Stage 1 implementation design

- Status: implemented 2026-12-16; #76 is the conformance gate. Parent spec: #54.
- Scope: `task_plan` protocol v1, all-at-once validation, dependency-order sequential execution, bounded graph result, first session records.
- Normative contracts: [protocol](./delegation-protocol.md), [state machines](./delegation-state-machine.md), [persistence](./delegation-persistence.md), [isolation/apply](./delegation-isolation-apply.md), [design review](./delegation-design-review.md), and [ADR-0016](../adr/0016-delegation-protocol-bounds.md) for bounded rejections and v1 field names. This document owns implementation seams and does not restate those contracts.
- Non-goals: concurrency, graph budgets, durable fail-closed writes, resume/reconstruction, worktrees/apply, graph events, stream-json, TUI, bounded handoff.

## Module map and dependency direction

```text
packages/core/src/delegation-scheduler.ts   existing scheduler, moved from delegation.ts
packages/core/src/delegation/
  protocol.ts      plan/node/status/result types, limits, strict shape schema
  plan-id.ts       engine-generated plan id
  validate.ts      pure all-at-once validation and error ordering
  graph-state.ts   pure graph/node/apply state, readiness, blocked, finalization
  graph-result.ts  pure graph-result projection, summary, caps and reduction
  rejection.ts     bounded rejection projection and errorsOmitted
  text.ts          code-point counting and truncation
  graph-engine.ts  sequential orchestration over an injected NodeExecutor
  node-executor.ts executor seam types and execution facts
  records.ts       record types and graphSeq recorder
  preflight.ts     implementer availability and non-git policy
  runtime.ts       per-Run scheduler, graph lease, delegation depth
  index.ts
packages/tools/src/task-plan.ts   tool schema, lease, preflight, executor adapter
packages/tools/src/delegation.ts  runDelegationExecution facts; task adapter unchanged
```

Core never imports tools. `task-plan.ts` injects a `NodeExecutor` that wraps the existing
subagent execution. `task` keeps its schema, envelope, and behavior; only its internal
scheduler handle moves to `DelegationRuntime`.

## Seams

```ts
interface DelegationRuntime {
  run<T>(
    kind: DelegationKind,
    work: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>;
  tryAcquireGraph(planId: string): boolean; // synchronous, before any await
  releaseGraph(planId: string): void;
  readonly activePlanId: string | undefined;
  readonly depth: number; // 0 orchestrator, 1 subagent
}

interface NodeExecutor {
  execute(input: NodeExecutionInput): Promise<NodeExecutionOutcome>;
}

interface NodeExecutionInput {
  planId: string;
  node: DelegationNode;
  attempt: number; // 1 in Stage 1
  sessionId?: string;
  signal: AbortSignal;
}

interface NodeExecutionOutcome {
  envelope: SubagentTaskResult;
  usage: Usage;
  transcriptPath?: string;
  budgetExceededBy?: "tokens" | "time";
  failure?: {
    code: "subagent_error" | "missing_subagent_result";
    message: string;
  };
}
```

Other injected dependencies: `Clock` (`nowIso`, `monotonicMs`), `IdSource`, `GraphRecorder`
sink, and `RepositoryProbe`. Production uses `Date`, `performance.now`, Web Crypto, the
session store, and an argv-only `git` probe; tests use fakes. Injecting them keeps the
engine deterministic and removes provider, filesystem, and wall-clock coupling.

## Validation pipeline

1. **Shape** — strict zod object; unknown fields (including a model `planId`) and wrong
   types are generic tool-argument errors with no protocol envelope. The schema is
   permissive on semantic limits (id length, prompt size, node count, string values) so
   those become protocol errors with stable codes. Safety-only caps bound argument
   parsing (256 nodes, 64 dependencies per node, 64,000 code points per string); values
   inside those caps are still validated in full, including 9–256 nodes.
2. **Version gate** — a present integer other than 1 yields only
   `protocol_version_unsupported`.
3. **Semantic collector** — plan-level, then node-local in node order, then dependency
   errors, then one `dependency_cycle` per SCC; reports every problem. Plan-mode
   implementer rejection is appended last.
4. **Environment preflight** — only after semantic and pure-policy checks pass; may await
   the repository probe. A rejection releases the lease before returning.

`createPlanId` runs before validation so a validation rejection has identity. Control
rejections (`delegation_unavailable`, `nested_delegation_forbidden`,
`graph_already_active`) use `planId: null` and acquire no graph record.

## Engine

1. Acquire the Run's graph lease synchronously; a second graph is rejected, not queued.
2. Validate and preflight; on rejection release and return the rejection envelope.
3. Record `plan_started`; capture the graph clock.
4. Repeatedly compute the ready set from dependency facts, ordered by plan position, and
   execute exactly one node at a time. A started node gets `node_started`, the executor,
   then `node_finished`. The engine stamps node timings around the executor call.
5. A failed, blocked, cancelled, budget-exceeded, or unsuccessful-apply node blocks its
   dependents transitively; independent branches continue. Cancellation stops admissions,
   cancels the running node, and cancels every unstarted node.
6. Finalize only when every node and apply is terminal. Apply is `not_applicable` for
   every Stage 1 node. Record `graph_finished`, project the result, release the lease.
7. An executor throw becomes `failed(internal_error)`. An unexpected engine failure still
   produces a terminal `failed` result; an accepted graph never returns a tool error. It
   writes no `graph_finished`, so the reader derives `interrupted` from the missing final
   record instead of trusting a claim finalization never made.

`graph-state.ts` owns every live status change and finalization precedence; the engine only
sequences calls and awaits I/O. A ready node may fail before start when its execution root
cannot be prepared. `interrupted`, graph-budget exhaustion, and resume are not live Stage 1
transitions: the session reader derives interruption (#58) and the scheduler adds budgets
(Stage 2). Stage 2 replaces the single-loop admission rule with the concurrent scheduler
without changing state transitions, results, or records.

## Result projection

The projector builds entries in plan order, then reduces until the node entry is at most
8,192 bytes and the compact JSON result at most 49,152 bytes. Size means
`TextEncoder().encode(JSON.stringify(value)).byteLength`; projection happens before the
single final serialization. The fixed reduction order and summary rules are the protocol's.
`apply` is always an object `{status, error, conflictRef}`. `warnings?: string[]` is
additive for the non-git opt-in and a failed record write; at most 10 warnings of 500
code points, included in the cap. `truncation` uses
`{applied, capBytes, finalBytes, rounds}`. All status values, including
`not_applicable`, are snake_case in results and records. Rejections use the same 49,152-byte
cap through the separate `rejection.ts` projector: messages shorten first, then the error
suffix is dropped, `errorsOmitted` counts it, and the full list remains in `plan_rejected`.

Top-level `truncation` reports whole-result or summary reductions; a node's field and
envelope reductions are reported by that node's `omitted`. Round names follow the protocol,
with `summary_truncated`/`summary_drop_lines` for summary-only reductions and
`graph_summary_final_1000` for the final summary pass. `transcriptPath` and `conflictRef`
are never truncated; if a pathological value makes a cap unsatisfiable, projection fails
closed with `GraphResultError` instead of emitting a misleading pointer.

## Records

Stage 1 writes `plan_started`, `plan_rejected`, `node_started`, `node_finished`, and
`graph_finished` through one recorder that assigns `graphSeq` in append order. No apply
records. The engine writes through the Run's record sink; durable session wiring,
`plan_rejected`, and the flush are #74. A record write is best-effort: a failure adds a
Graph result warning and leaves a sequence gap, but does not abort the graph; a failed
`plan_rejected` append has no warning channel. Stage 3 replaces this with fail-closed
durability. `plan_rejected` is the only record for that plan. Blocked and cancelled
`node_finished` records carry the state machine's reason vocabulary, and a cancelled
`graph_finished` carries `graph_cancelled`. Records are appended through
the existing session write queue; a session-less run writes none. Graph transcripts are
keyed by `(planId, nodeId, attempt)` under
`.mini-agent/subagents/<sessionId>/<planId>/<nodeId>/attempt-<n>.jsonl`; `task` keeps its
existing `<toolCallId>.jsonl` layout. Approval attribution carries the parent `task_plan`
call id plus the node id.

## Preflight, config, portability

- Implementers are unavailable in a git workspace until Stage 4: reject the whole plan
  with `isolation_unavailable`. A non-git workspace may opt in through
  `delegation.nonGitImplementers: "reject" | "serial-unisolated"` (default `reject`,
  environment `MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS`).
- The probe runs `git -C <root> rev-parse --show-toplevel` with an argv array, no shell,
  a timeout, and `windowsHide`. A workspace that is a git subdirectory, or that contains
  `.git` while the probe fails, is fail-closed. Missing git in a non-git workspace is the
  opt-in case.
- Protocol paths are workspace-relative POSIX. Code-point caps use `Array.from`, byte
  caps use `TextEncoder`, durations use `performance.now`, ids use
  `globalThis.crypto.getRandomValues`. No shell interpolation and no platform-specific
  separators cross the protocol boundary.

## Test seams

| Layer      | Seam                                       | Coverage                                               |
| ---------- | ------------------------------------------ | ------------------------------------------------------ |
| Validation | pure `validatePlan`                        | VC-01–VC-10, ordering, over-cap, code points, cycles   |
| State      | pure `graph-state`                         | SM-01–SM-04, readiness, blocked, precedence            |
| Result     | pure projector                             | caps, reduction rounds, summary, valid JSON            |
| Engine     | fake `NodeExecutor`, fake clock, fake sink | order, failure, cancellation, records, lease           |
| Tool       | scripted provider through `runAgent`       | one end-to-end plan, `task` compatibility              |
| Preflight  | fake `RepositoryProbe`                     | git/subdirectory/non-git/opt-in, no node before reject |
| Projector  | property tests                             | random DAGs respect dependencies                       |

## Ticket map

| #   | Issue | Ticket                                          | Blocked by | Outcome                                         |
| --- | ----- | ----------------------------------------------- | ---------- | ----------------------------------------------- |
| 1   | #68   | Runtime and execution-facts prefactor           | —          | Task behavior unchanged; engine facts available |
| 2   | #69   | Protocol types, plan id, all-at-once validation | —          | Pure conformance-tested validation              |
| 3   | #70   | Graph state machine                             | #69        | Pure transitions, readiness, finalization       |
| 4   | #71   | Graph result projection                         | #70        | Bounded, deterministic, valid JSON              |
| 5   | #72   | `task_plan` tool and sequential engine          | #68–#71    | First end-to-end read-only graph                |
| 6   | #73   | Failure, blocked, and cancellation semantics    | #72        | Honest terminal graphs under failures           |
| 7   | #74   | Session records                                 | #72        | Append-only, ordered, best-effort audit facts   |
| 8   | #75   | Implementer gating and non-git serial execution | #72, #74   | Explicit isolation policy, no silent fallback   |
| 9   | #76   | Stage 1 conformance and documentation gate      | #73–#75    | Stage 2 may start                               |
