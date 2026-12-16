# Delegation protocol v1: the `task_plan` tool

- Status: draft for the Stage 0 design gate
- Owner ticket: #56
- Parent spec: #54
- Module RFC: [delegation-engine.md](./delegation-engine.md)
- Companion Stage 0 tickets: #55 RFC, #57 state machines and events, #58
  persistence and resume, #59 isolation and apply, #60 threat model, #61
  evaluation, #62 ADR/glossary and design review
- Date: 2026-12-16

## Summary

This document defines protocol v1 of the `task_plan` tool: the plan a model
submits, the engine-generated plan identity, the node schema and limits, the
complete validation error surface, the bounded Graph result, stable error codes,
and the tool semantics that make a Delegation graph safe to start.

The protocol is additive. The existing `task` tool keeps its schema, result
shape, budgets, concurrency, and behavior. `task_plan` is a separate,
versioned, read-only tool available only to the orchestrator.

The exact graph, node, and apply state machines and the event names are owned by
#57. The session record schema and resume policy are owned by #58. Worktree,
baseline, apply, conflict, and rollback mechanics are owned by #59. This
document references those contracts and does not redefine them.

Vocabulary is used as defined in [GLOSSARY.md](../../GLOSSARY.md): Delegation,
Delegation plan, Delegation node, Delegation graph, Graph result, Blocked node,
Run, Run execution context, Subagent, Read-only tool, Permission mode, Agent
state, and Subagent transcript.

## Scope and non-goals

In scope:

- The `task_plan` input plan shape and its immutable accepted form.
- Node identity, type, prompt, and dependency rules.
- Plan and result limits, and the deterministic result reduction algorithm.
- Stable validation, execution, apply, and conflict error codes.
- Tool-level admission rules: read-only, one active graph per Run, plan-mode
  rejection, concurrent-call rejection.
- The Graph result shape returned to the orchestrator.
- Compatibility with `task`.

Out of scope:

- In-flight mutation, graph cancellation commands, or a plan queue.
- Model-supplied budgets or concurrency.
- Exact event names, event fields, and ordering (owned by #57).
- Exact session record types and resume behavior (owned by #58).
- Baseline capture, worktree lifecycle, patch application, approval batching,
  conflict resolution, and rollback mechanics (owned by #59).
- Nested delegation: a subagent never receives `task_plan`.
- Threat modelling and evaluation scenarios (#60, #61).

## Protocol versioning

A plan declares `protocolVersion`. Protocol v1 is the only version this release
accepts.

| Rule                        | Decision                                                                                                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current version             | `1`.                                                                                                                                                                                                       |
| Request field               | `protocolVersion` is a required integer.                                                                                                                                                                   |
| Missing version             | Rejected by the shared tool-argument shape check as a missing required field; no graph starts.                                                                                                             |
| Non-integer version         | Rejected by the shared tool-argument shape check; no graph starts.                                                                                                                                         |
| Unsupported integer         | Rejected with `protocol_version_unsupported` and no other validation is attempted, because unknown semantics make v1 checks unsafe.                                                                        |
| Result version              | Every `task_plan` result, including rejections, carries `protocolVersion: 1`, the version of the result shape.                                                                                             |
| Silent upgrade or downgrade | Never. A future version is rejected, not best-effort parsed.                                                                                                                                               |
| Future evolution            | Within v1, changes are additive: new optional fields, new error codes, new status values, and new result fields. A change that would make a v1 consumer misinterpret data requires a new protocol version. |

A present but unsupported integer is reported in
`errors[].details.requested`, not by changing the result's `protocolVersion`.

## Tool semantics

`task_plan` is a control operation, like `task`, not a workspace write. It is
declared `readOnly: true` because it does not change the workspace's source
content. It writes only Agent state: graph records, per-node transcripts, and
worktree state. Per the glossary, writing Agent state does not make a tool
state-changing. Any source change is made by an implementer node's own tool
calls, under the inherited permission policy and approval model.

| Semantic                  | v1 rule                                                                                                                                                                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool availability         | Orchestrator only. Subagent tool sets never include `task_plan`; nesting depth remains one. A defensive call from a child Run is rejected with `nested_delegation_forbidden`.                                                                                                                      |
| Read-only declaration     | `readOnly: true`, so the permission policy allows the call in `plan`, `ask`, and `auto`. The tool enforces the plan-mode rule below itself.                                                                                                                                                        |
| Approval of the tool call | None. Like `task`, the control operation is not approved; the nodes' own tool calls and any apply are gated by the existing model. Apply approval is #59.                                                                                                                                          |
| One active graph per Run  | A Run holds at most one active Delegation graph. The engine acquires the graph lease after control checks and before validation, and holds it until the terminal Graph result is produced. A rejected plan releases it.                                                                            |
| Second concurrent call    | Rejected immediately with `graph_already_active`, `isError: true`, and `planId: null`. There is no queue, no partial admission, and no node starts. The active graph id is reported in `details.activePlanId`.                                                                                     |
| Atomic admission          | The lease is acquired atomically before any asynchronous work. When several `task_plan` calls arrive in one tool batch, exactly one is admitted; the rest are rejected. The admitted call is deterministic (model call order).                                                                     |
| Plan mode                 | If the permission mode is `plan` and any node has `type: "implementer"`, the whole plan is rejected with `plan_mode_implementer_forbidden` before any node starts, even if other validation errors also exist. A plan with only read-only node types is allowed.                                   |
| No in-flight mutation     | The accepted plan cannot be changed, extended, or cancelled through `task_plan`. Adaptation means submitting another plan after the graph reaches a terminal status.                                                                                                                               |
| Cancellation              | Only the Run's `AbortSignal` cancels a graph. Running and pending nodes follow the cancellation rules owned by #57; completed nodes are preserved.                                                                                                                                                 |
| Budgets                   | Never model-supplied. Node budgets come from configuration and graph budgets from policy and configuration, as fixed by the RFC. Plan fields named `budget`, `maxTokens`, or similar are unknown fields and are rejected by the shape check.                                                       |
| Nested plans              | Forbidden. A subagent cannot start a graph.                                                                                                                                                                                                                                                        |
| Permissions               | Every node runs under the parent Run's permission policy. The graph never widens permissions.                                                                                                                                                                                                      |
| Re-submission             | After a graph reaches a terminal status, the orchestrator may submit another plan. It receives a new plan id even when the JSON is identical. Each accepted submission is a distinct Delegation graph.                                                                                             |
| Interaction with `task`   | `task` is unchanged. A graph does not alter `task`'s schema, result, budgets, or single-delegation behavior. Where a graph and `task` calls coexist in one Run, both are subject to the Run's existing delegation concurrency and implementer exclusivity; the exact scheduler interaction is #57. |

## Delegation plan

### Submitted input and accepted plan

The model submits a plan without an identity. The engine mints the plan id and
produces the immutable accepted plan.

```json
{
  "protocolVersion": 1,
  "nodes": [
    {
      "id": "scan-auth",
      "type": "explore",
      "prompt": "Map every authentication entry point under src/. Report file paths and handler names.",
      "dependsOn": []
    },
    {
      "id": "review-auth",
      "type": "reviewer",
      "prompt": "Review the authentication flow named in the upstream findings for bypasses and missing checks.",
      "dependsOn": ["scan-auth"]
    },
    {
      "id": "plan-auth-tests",
      "type": "planner",
      "prompt": "Plan regression tests for the authentication flow using the upstream findings.",
      "dependsOn": ["scan-auth"]
    }
  ]
}
```

The accepted plan is the same node list, in the submitted order, plus the
engine-generated identity:

```json
{
  "protocolVersion": 1,
  "planId": "plan_01JC9X4T7M2Q8V3N6B1S5D0FGH",
  "nodes": ["…the submitted nodes, unchanged…"]
}
```

| Plan field        | Type              | Source | Rule                                                                                                                              |
| ----------------- | ----------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `protocolVersion` | integer           | model  | Must be exactly `1`; see [Protocol versioning](#protocol-versioning).                                                             |
| `planId`          | string            | engine | Engine-generated at submission, before validation. The model must not send it; a `planId` field in the input is an unknown field. |
| `nodes`           | Delegation node[] | model  | 1 to 8 nodes, in submission order. Order is preserved in the Graph result and is not an execution order.                          |

### Plan identity

| Property     | Rule                                                                                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generator    | The engine. Never the model, never derived from prompt text or workspace content.                                                                                                                                                                                    |
| Format       | `plan_` followed by 26 Crockford base32 characters (a ULID): `^plan_[0-9A-HJKMNP-TV-Z]{26}$`. The value is opaque to the model; consumers treat it as a stable string.                                                                                               |
| Lifetime     | One plan id per submission that reaches plan validation. It is stable for audit, records, transcripts, and resume.                                                                                                                                                   |
| Uniqueness   | Never reused across submissions, retries, resume, or worktree activity.                                                                                                                                                                                              |
| Rejections   | A validation or policy-preflight rejection still carries the plan id, so the plan-rejected record (#58) has an identity. Control rejections before admission (`graph_already_active`, `delegation_unavailable`, `nested_delegation_forbidden`) carry `planId: null`. |
| Immutability | After acceptance the plan, its node order, ids, types, prompts, and dependency lists never change.                                                                                                                                                                   |

The exact mutation-storage and resume use of the plan id is #58. The format
above is part of the protocol so that audit tools can identify a plan id
without parsing free text; generation details remain engine-private.

### Delegation node

| Node field  | Type     | Required | Rule                                                                                                                                                                                                                           |
| ----------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`        | string   | yes      | Kebab-case, 1 to 64 Unicode code points, matching `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`: lowercase segments separated by single hyphens, starting with a letter. Unique within the plan.                                           |
| `type`      | string   | yes      | One of the registered subagent types: `explore`, `reviewer`, `planner`, `implementer`. Unknown values are rejected, not coerced.                                                                                               |
| `prompt`    | string   | yes      | Must contain at least one non-whitespace character and be at most 8,000 Unicode code points. Stored exactly as submitted; the cap counts the raw string.                                                                       |
| `dependsOn` | string[] | yes      | Zero to seven entries. Each entry must be the id of another node in the same plan. No duplicates, no self-reference, no cycles. An empty array makes a root explicit; a single-node plan is a valid plan with `dependsOn: []`. |

Additional rules:

- A node list of one is valid and executes as a single-node graph.
- A node may depend on one or more nodes, including several nodes of any type.
  Dependency gating and apply ordering are #57 and #59.
- The field set is closed. Unknown plan or node fields make the shape invalid.
  This is what prevents a model from supplying a plan id, budgets, or
  concurrency controls.
- Node ids are scoped to their plan. The same id may appear in a later plan; it
  is a different Delegation node.
- `dependsOn` entries are exact string matches. Ids are lowercase by grammar, so
  there is no case-folding ambiguity.
- `type` semantics (tool set, read-only versus exclusive) are fixed by ADR-0011
  and the existing subagent registry. Adding a new subagent type later is an
  additive protocol capability; the allowed set is reported in
  `unknown_node_type.details.allowed`.

## Limits

All limits are enforced before any node starts. Limits are measured on the
submitted values, never on a normalized rewrite.

| Limit                        | v1 value          | Unit                | Rationale                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | ----------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Minimum nodes                | 1                 | nodes               | A single-node plan is explicitly allowed; an empty plan is not a graph.                                                                                                                                                                                                                                                                            |
| Maximum nodes                | 8                 | nodes               | Fixed by the module RFC. It keeps a plan reviewable, bounds result size and concurrency planning, and matches one orchestrator's useful working set.                                                                                                                                                                                               |
| Maximum node id length       | 64                | Unicode code points | Ample for descriptive kebab ids while keeping dependency references, logs, and transcripts bounded.                                                                                                                                                                                                                                                |
| Maximum `dependsOn` entries  | 7                 | entries per node    | Derived from the node cap: a node cannot depend on itself, so an 8-node plan offers at most 7 other nodes.                                                                                                                                                                                                                                         |
| Maximum prompt per node      | 8,000             | Unicode code points | About 2,000 English tokens. Typical delegation prompts are far smaller; this leaves generous room for paths, acceptance criteria, and upstream context without letting one prompt dominate the node's 100k-token default budget.                                                                                                                   |
| Maximum total prompt size    | 32,000            | Unicode code points | About 8,000 English tokens across the whole plan. The model must emit the entire plan as one tool call; this leaves output budget for JSON syntax and the rest of the response. It also bounds validation time, recording size, and replay cost. Eight nodes cannot each take the maximum, so a plan must allocate its prompt budget deliberately. |
| Maximum plan bytes (derived) | well below 64 KiB | UTF-8               | The node cap, id cap, dependency cap, and total prompt cap bound the serialized plan without a separate byte limit.                                                                                                                                                                                                                                |

The total prompt cap is the whole-plan size decision. The node cap bounds graph
shape; the total prompt cap bounds content. A plan can spend its 32,000
code points unevenly, for example seven short prompts and one 8,000-code-point
prompt.

Code points, not bytes or UTF-16 units, are used for prompt and id limits so
that non-ASCII prompts are not penalized and an engine truncation can never
split a surrogate pair.

## Validation

### Validation boundary

The protocol distinguishes shape errors from plan validation errors.

| Layer                            | Handles                                                                                                                                                           | Result form                                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| JSON and argument shape          | Malformed JSON; missing required fields; wrong JSON types; unknown plan or node fields; a model-supplied `planId`.                                                | The shared tool-argument error for `task_plan`. No graph starts and no protocol result is produced. |
| Engine version gate              | `protocolVersion` is a present integer other than `1`.                                                                                                            | Structured `rejected` result with `protocol_version_unsupported`.                                   |
| Engine plan validation           | Duplicate ids, invalid ids, unknown types, empty or oversized prompts, total prompt overflow, empty plans, node cap, duplicate/self/unknown dependencies, cycles. | Structured `rejected` result with **every** problem and stable codes.                               |
| Policy and environment preflight | Implementers in plan mode; implementers without usable isolation; incomplete baseline capture.                                                                    | Structured `rejected` result. Trigger details for isolation and baseline are owned by #59.          |

The semantic checks deliberately run in the engine rather than in the argument
schema. The argument schema enforces JSON shape and types but leaves semantic
constraints (version value, type membership, prompt emptiness and length, node
counts) to the engine. Otherwise a shape validator would return the first
offending field and the "all errors at once" guarantee would be lost.

Shape validation is all-or-nothing at its own layer: if the plan is not a
shape-valid v1 object, no semantic validation runs, because there is no reliable
node list to validate. Once the shape is valid, all semantic and pure-policy
errors are collected and returned together.

### All-at-once guarantee

For a shape-valid plan:

- Every node is checked, including nodes beyond the node cap, so the model can
  fix everything in one pass.
- Dependency references, self-dependencies, duplicate entries, and cycles are
  checked across the whole plan even when other errors exist.
- The plan-mode preflight is pure and is reported in the same error list.
- No node starts, no transcript is written, no worktree is created, and no
  graph execution record is produced. Only a plan-rejected record may be
  written (#58).
- The lease is released before the rejection is returned.

Environment preflight that needs the workspace (baseline capture, worktree
availability) runs only after semantic and pure-policy validation pass. Its
failures use the same `rejected` envelope and the error codes fixed by #59.

### Error order

The engine reports errors in a deterministic order so that golden tests and
session diffs are stable:

1. `protocol_version_unsupported` alone, if the version is unsupported.
2. Plan-level errors: `plan_empty`, `node_limit_exceeded`,
   `plan_prompt_too_long`.
3. Node-local errors in node submission order, and within a node in the order
   `id`, `type`, `prompt`: `node_id_invalid`, `duplicate_node_id`,
   `unknown_node_type`, `empty_prompt`, `prompt_too_long`.
4. Dependency errors in node submission order: `duplicate_dependency`,
   `self_dependency`, `unknown_dependency`.
5. Cycle errors, one per strongly connected component, ordered by the
   lexicographically smallest node id in the component: `dependency_cycle`.
6. Pure policy errors: `plan_mode_implementer_forbidden`.

The order is a presentation guarantee. Consumers must use `code`, not array
position, and must tolerate additional codes and `details` keys.

### Boundary cases

| Case                                        | Behavior                                                                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Duplicate node id                           | `duplicate_node_id` is reported on the later occurrence(s); `details.firstIndex` identifies the first. Dependency checks treat the declared id set as one id. |
| Self-dependency                             | Reported as `self_dependency`. It is not also reported as a cycle.                                                                                            |
| Duplicate entry inside one `dependsOn`      | `duplicate_dependency`; the dependency is not silently deduplicated because the plan is immutable.                                                            |
| Dependency on a malformed or absent id      | `unknown_dependency`. The malformed value is reported in `details.dependency`.                                                                                |
| Cycle among more than two nodes             | One `dependency_cycle` per strongly connected component; `details.nodeIds` lists all members sorted.                                                          |
| Node count over the cap                     | `node_limit_exceeded` is reported, and every supplied node is still validated.                                                                                |
| Prompt of only whitespace                   | `empty_prompt`. The prompt must contain at least one non-whitespace character.                                                                                |
| Prompt at exactly the cap                   | Allowed. The cap is inclusive.                                                                                                                                |
| Plan with implementers in plan mode         | `plan_mode_implementer_forbidden`; even a correct plan is rejected, because plan mode cannot write.                                                           |
| Plan with only read-only nodes in plan mode | Allowed; read-only nodes may execute.                                                                                                                         |
| Second `task_plan` while a graph is active  | `graph_already_active`; the second plan is not validated. Control checks precede validation.                                                                  |

### Rejection envelope

A rejected `task_plan` call returns `isError: true` and JSON content of this
shape. `status: "rejected"` is a tool-level outcome, not a Delegation graph
status.

| Field             | Type               | Notes                                                                                                    |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------------------- |
| `protocolVersion` | `1`                | The result shape version.                                                                                |
| `planId`          | string or `null`   | The engine-minted id once the submission reaches validation; `null` for pre-admission control rejection. |
| `status`          | `"rejected"`       | Distinguishes a rejection from a Graph result.                                                           |
| `errors`          | validation error[] | One or more errors, never empty.                                                                         |

Each error has:

| Error field | Type    | Notes                                                                                                                                                             |
| ----------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`      | string  | Stable machine-readable code from the tables below. This is the contract.                                                                                         |
| `message`   | string  | Human-readable detail. Not stable; clients must not parse it. Bounded to 1,000 Unicode code points.                                                               |
| `path`      | string? | Location in the submitted plan, for example `nodes[4].dependsOn[0]`. Present when a location is meaningful.                                                       |
| `nodeId`    | string? | Node id when the error is attributable to a node and an id is readable.                                                                                           |
| `details`   | object? | Code-specific structured facts such as limits, actual counts, allowed types, duplicate positions, cycle members, or active plan id. Unknown keys must be ignored. |

## Graph result

An accepted plan runs to a terminal status and returns a Graph result as the
`task_plan` tool result. `isError` is `false` for every accepted graph,
including `partial`, `failed`, `cancelled`, and recorded `interrupted` results.
The graph is what the tool produced; the orchestrator decides what the graph
status means for the user. Only a rejection is a tool error. This differs
deliberately from `task`, whose single envelope is marked as an error when it
is not `completed`; the `task` contract is unchanged.

Graph status values, node status values, apply status values, and terminal
rules are owned by #57. A live `task_plan` call returns a terminal graph status:
`completed`, `partial`, `failed`, or `cancelled`. `interrupted` is a terminal
graph status produced by interruption and reconstruction; #58 owns when and how
it is surfaced. `running` never appears in a returned Graph result; it exists
only in live events and records.

### Top level

| Field             | Type          | Notes                                                                                                                    |
| ----------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `protocolVersion` | `1`           | Result shape version.                                                                                                    |
| `planId`          | string        | The accepted plan id.                                                                                                    |
| `status`          | graph status  | Terminal Delegation graph status defined by #57.                                                                         |
| `counts`          | object        | Node and apply counts; see below.                                                                                        |
| `usage`           | Usage         | Aggregate of node usage in this graph execution: `inputTokens`, `outputTokens`, `totalTokens`. Resume accounting is #58. |
| `timings`         | object        | `startedAt` (ISO 8601 UTC), `finishedAt` (ISO 8601 UTC), `durationMs` (non-negative integer).                            |
| `summary`         | string        | Bounded, deterministic graph summary; see below.                                                                         |
| `nodes`           | node result[] | One entry per node, in submitted plan order. Never reordered by execution or resume.                                     |
| `truncation`      | object?       | Present only when result reduction occurred: `applied`, cap bytes, `finalBytes`, and the applied round names.            |

### Counts

`counts.nodes` has one key for every node status owned by #57 and sums to
`counts.total`. In a normal terminal result, `pending`, `ready`, and `running`
are zero; an interrupted graph may retain unstarted nodes as `pending` per
#57/#58.

```json
{
  "counts": {
    "total": 4,
    "nodes": {
      "pending": 0,
      "ready": 0,
      "running": 0,
      "completed": 2,
      "failed": 1,
      "blocked": 1,
      "cancelled": 0,
      "budgetExceeded": 0,
      "interrupted": 0
    },
    "apply": {
      "notApplicable": 2,
      "pending": 0,
      "running": 0,
      "applied": 1,
      "conflict": 1,
      "failed": 0,
      "skipped": 0
    }
  }
}
```

`counts.apply` sums to `counts.total`: non-implementer nodes count as
`notApplicable`, and implementer nodes count under their terminal apply status.
Node status and apply status are independent. In particular, an implementer
whose subagent completed but whose apply conflicted is counted under
`counts.nodes.completed` **and** `counts.apply.conflict`. This follows RFC
invariant I9 and #57: `completed` means the subagent finished, not that changes
landed. There is no `conflict` node status in v1.

### Node result

| Field            | Type                            | Notes                                                                                                                                        |
| ---------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | string                          | The node id, unchanged.                                                                                                                      |
| `type`           | subagent type                   | The submitted type.                                                                                                                          |
| `status`         | node status                     | Owned by #57.                                                                                                                                |
| `apply`          | apply result                    | Always present. Non-implementers report `notApplicable`. See below.                                                                          |
| `usage`          | Usage                           | The node's usage; zeros when the node never started.                                                                                         |
| `timings`        | object                          | `startedAt`, `finishedAt`, and `durationMs`; each is `null` when the node never started or never finished.                                   |
| `transcriptPath` | string or `null`                | Workspace-relative POSIX path to the node's Subagent transcript. `null` when no session or transcript exists. Never truncated.               |
| `envelope`       | bounded node envelope or `null` | The child envelope, projected to result caps. `null` when the node never ran or produced no envelope.                                        |
| `error`          | node error or `null`            | Why the node is not `completed`: stable code and bounded message. Apply failures live in `apply.error`, not here.                            |
| `blockedBy`      | string[]?                       | Present when `status` is `blocked`: the upstream node ids whose failure, cancellation, or apply outcome blocked this node.                   |
| `omitted`        | object?                         | Present when caps removed envelope detail: counts of omitted findings, files touched, and next steps, and whether the summary was shortened. |

Apply result:

| Field         | Type                 | Notes                                                                                                                         |
| ------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `status`      | apply status         | One of #57's apply statuses.                                                                                                  |
| `error`       | node error or `null` | Always present. Non-null for `conflict` or `failed`: stable apply/conflict code and bounded message; `null` otherwise.        |
| `conflictRef` | string or `null`     | Always present. Non-null only when a conflict artifact exists: an opaque pointer owned by #59/#58, never parsed by the model. |

Node error:

| Field     | Type    | Notes                                                                                                      |
| --------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `code`    | string  | Stable execution code from the table below.                                                                |
| `message` | string  | Human-readable, bounded to 1,000 Unicode code points.                                                      |
| `details` | object? | Code-specific facts such as the exhausted budget dimension or blocking upstream ids. Unknown keys ignored. |

Bounded node envelope: the existing Subagent envelope projected to protocol
fields. Its `status` values (`completed`, `budget_exceeded`, `cancelled`,
`error`) are unchanged from `task`.

| Field           | Type      | Notes                                                                                  |
| --------------- | --------- | -------------------------------------------------------------------------------------- |
| `status`        | string    | `completed`, `budget_exceeded`, `cancelled`, or `error`; owned by ADR-0011.            |
| `summary`       | string?   | Bounded to 2,000 code points.                                                          |
| `findings`      | string[]? | Up to 20 items, each up to 500 code points.                                            |
| `files_touched` | string[]? | Up to 50 items, each up to 300 code points.                                            |
| `next_steps`    | string[]? | Up to 10 items, each up to 500 code points.                                            |
| `error`         | string?   | Child error text, bounded to 1,000 code points.                                        |
| `omitted`       | `true`?   | Set only in the final minimal projection, when the envelope retained no result detail. |

The full envelope, when one exists, remains in the node's transcript and in
durable records as bounded by #58. The Graph result is intentionally a bounded
projection, not the storage format.

### Graph summary

`summary` is a plain string, capped at 4,000 Unicode code points, and
deterministic for the same plan and node outcomes. It contains:

- the plan id and terminal graph status;
- totals: nodes, completed, failed, blocked, cancelled, budget exceeded,
  interrupted;
- one line per node in plan order with the node id, type, node status, apply
  status when it is an implementer, and the stable error code when the node did
  not complete.

It contains no wall-clock timestamps, durations, or absolute paths, because
those belong to the structured `timings` fields and would make replay and
resume non-deterministic. Failure reasons in the summary are shortened before
node lines are dropped, and dropping is recorded in `truncation` and the summary
itself.

## Result size caps

The result must be usable evidence for the orchestrator and must never be
truncated into invalid JSON. Caps are applied by projecting the result object,
not by slicing a serialized string. The engine serializes once, after
projection; the returned content is therefore always valid JSON.

| Cap                    | Value           | Unit                      | Rationale                                                                                                                                                                                                                                                            |
| ---------------------- | --------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node result entry      | 8,192           | UTF-8 bytes, compact JSON | About 2,000 English tokens. One node entry is digestible in isolation, and eight entries are bounded before the graph cap applies. The transcript holds the full detail.                                                                                             |
| Whole Graph result     | 49,152 (48 KiB) | UTF-8 bytes, compact JSON | About 12,000 English tokens. It leaves context for the orchestrator's synthesis, stays below the agent loop's existing 100,000-character tool-result truncation so that generic truncation can never cut protocol JSON, and bounds even the worst eight-node result. |
| Graph summary          | 4,000           | Unicode code points       | About 1,000 English tokens. Enough for plan identity, counts, and one line per node, while remaining a minority of the whole result.                                                                                                                                 |
| Node error message     | 1,000           | Unicode code points       | Enough to explain a failure without letting free text dominate a node entry. The stable code is always preserved.                                                                                                                                                    |
| Envelope summary       | 2,000           | Unicode code points       | Paragraph-scale synthesis evidence.                                                                                                                                                                                                                                  |
| Envelope findings      | 20 items x 500  | count x code points       | Bounds the most useful evidence while allowing many concise findings.                                                                                                                                                                                                |
| Envelope files touched | 50 items x 300  | count x code points       | Bounds the dependency-handoff and audit surface.                                                                                                                                                                                                                     |
| Envelope next steps    | 10 items x 500  | count x code points       | Bounds recommendations, which are the least essential field.                                                                                                                                                                                                         |

The per-node cap and the whole-graph cap serve different purposes. The per-node
cap prevents one pathological node from consuming the whole result. The
whole-graph cap is binding when several nodes are large. Both are enforced, and
the whole-graph reduction runs over all nodes uniformly rather than favoring
early or late nodes.

### Reduction algorithm

Reduction is deterministic and ordered. Every step operates on the result
object and leaves valid JSON.

Per node, first:

1. Apply the envelope field caps. Oversized strings are cut at a code-point
   boundary, reserving room for a `…` marker, so the result never exceeds the
   field cap. Array items beyond the count cap are dropped from the end.
2. If the node entry still exceeds 8,192 bytes, drop `next_steps`, then
   `files_touched`, then `findings`, from the end, recording counts in
   `omitted`. Then shorten `summary` to 1,000, then 500, then 200 code points.
   Then replace the envelope with `{ "status": "<status>", "omitted": true }`.
   The node entry's identity, status, apply, usage, timings, transcript path,
   and error code are never dropped.

For the whole graph:

1. Measure the compact JSON of the complete result.
2. If it exceeds 49,152 bytes, apply rounds to **all** node envelopes
   uniformly, re-measuring between rounds:
   `drop_next_steps`, `drop_files_touched`, `drop_findings`,
   `shorten_summary`, `minimal_envelope`.
3. If the result still exceeds the cap, shorten the graph summary to 2,000 then
   1,000 code points, and reduce node error messages to their stable codes plus
   a short reason.
4. If the result still exceeds the cap, replace every node envelope with
   `{ "status": "<status>", "omitted": true }` and shorten the graph summary to
   1,000 code points. With at most eight nodes and bounded ids, statuses, apply
   objects, transcript paths, and counts, this projection is below the cap by
   construction.
5. Record `truncation: { applied: true, nodeEntryCapBytes, graphResultCapBytes,
   finalBytes, rounds: [...] }` with the rounds actually applied, in order.
   Record `omitted` on each affected node.

What is never removed by reduction:

- `protocolVersion`, `planId`, `status`, `counts`, `usage`, `timings`, and
  `summary` at the top level.
- One entry per node, in plan order, with `id`, `type`, `status`, `apply`,
  `usage`, `timings`, `transcriptPath`, and the `error.code` when present.
- Any `blockedBy` relation.

Removing these would make the graph uninspectable or ambiguous. The projected
result tells the orchestrator that detail was omitted, why (caps), and where to
find it (transcript and conflict pointers).

### Determinism

- Caps are numeric constants in protocol v1, not configuration that can vary
  per Run.
- Field truncation, array dropping, and reduction rounds have a fixed order.
- A node's position is always its submitted plan position, including after
  resume.
- The graph summary excludes volatile data.
- Replaying the same plan with the same node outcomes and usage-independent
  fields yields the same reduced structure, apart from ids, timestamps, and
  transcripts.

## Stable error codes

Codes are lowercase snake_case, stable for the lifetime of protocol v1. They are
scoped to `task_plan` results, so they do not need a global prefix. Codes are
never renamed or reused with a different meaning. Adding a code is an additive
v1 change. A consumer that sees an unknown code must treat the operation as
failed, preserve the `message` for display, and not infer success.

`message` text and `details` beyond the documented keys are not stable.
Consumers must ignore unknown `details` keys and unknown error entries.

Malformed JSON, missing required fields, wrong JSON types, and unknown fields
are rejected by the shared tool-argument layer before the engine runs. Those are
generic tool-argument errors, not `task_plan` protocol codes, and no Graph
result or rejection envelope is produced. The stable codes below start at the
engine boundary.

### Validation and preflight codes

| Code                              | Category   | Raised when                                                                                                                                        | Effect                                       |
| --------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `protocol_version_unsupported`    | validation | `protocolVersion` is an integer other than `1`.                                                                                                    | Rejection; no other validation is attempted. |
| `plan_empty`                      | validation | `nodes` is empty.                                                                                                                                  | Rejection.                                   |
| `node_limit_exceeded`             | validation | More than 8 nodes; `details.limit`, `details.actual`.                                                                                              | Rejection; all nodes are still validated.    |
| `node_id_invalid`                 | validation | A node id fails the kebab-case grammar or the 64-code-point cap.                                                                                   | Rejection.                                   |
| `duplicate_node_id`               | validation | A node id appears more than once; `details.firstIndex` identifies the first.                                                                       | Rejection.                                   |
| `unknown_node_type`               | validation | `type` is not a registered subagent type; `details.allowed` lists the v1 set.                                                                      | Rejection.                                   |
| `empty_prompt`                    | validation | `prompt` is empty or contains only whitespace.                                                                                                     | Rejection.                                   |
| `prompt_too_long`                 | validation | A node prompt exceeds 8,000 code points; `details.limit`, `details.actual`.                                                                        | Rejection.                                   |
| `plan_prompt_too_long`            | validation | The sum of prompts exceeds 32,000 code points; `details.limit`, `details.actual`.                                                                  | Rejection.                                   |
| `duplicate_dependency`            | validation | The same id appears twice in one `dependsOn`; `details.dependency`.                                                                                | Rejection.                                   |
| `self_dependency`                 | validation | A node lists its own id in `dependsOn`; `details.dependency`.                                                                                      | Rejection.                                   |
| `unknown_dependency`              | validation | `dependsOn` names an id not declared in the plan, including a malformed id; `details.dependency`.                                                  | Rejection.                                   |
| `dependency_cycle`                | validation | A strongly connected component of known dependencies has more than one node; `details.nodeIds` sorted.                                             | Rejection; one error per component.          |
| `plan_mode_implementer_forbidden` | preflight  | Permission mode is `plan` and any node has `type: "implementer"`.                                                                                  | Rejection before any node starts.            |
| `isolation_unavailable`           | preflight  | Implementers are present and isolation is not usable, including non-git workspaces without the explicit opt-in. Trigger and configuration are #59. | Rejection before any node starts.            |

Additional #59 preflight codes for baseline capture and worktree availability
may be added additively using the same rejection envelope.

### Control codes

| Code                          | Category | Raised when                                                                                | Effect                                              |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `graph_already_active`        | control  | A `task_plan` call arrives while the Run holds a graph lease; `details.activePlanId`.      | Rejection; no queue, no validation, no nodes start. |
| `delegation_unavailable`      | control  | `task_plan` has no active Run/delegation context, mirroring the existing `task` error.     | Rejection; `planId: null`.                          |
| `nested_delegation_forbidden` | control  | `task_plan` is invoked from a child Run. Defensive only; subagents are not given the tool. | Rejection; `planId: null`.                          |

### Execution codes

These appear in a node's `error.code`. The mapping from a code to a node status
is owned by #57; the table names the intended terminal status for clarity.

| Code                      | Intended node status | Meaning                                                                                                                                |
| ------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `subagent_error`          | `failed`             | The child Run ended in an error envelope or threw an unrecoverable error. The bounded message carries the child detail.                |
| `missing_subagent_result` | `failed`             | The child never called `submit_result`, including after the existing reminder.                                                         |
| `node_budget_exceeded`    | `budget_exceeded`    | A node token or time budget was exhausted; `details.dimension` is `tokens` or `time`. The bounded envelope carries the partial result. |
| `cancelled`               | `cancelled`          | The parent Run's signal cancelled the node.                                                                                            |
| `blocked_by_dependency`   | `blocked`            | An upstream node did not make this node runnable; `details.upstreamIds` and `blockedBy`.                                               |
| `worktree_error`          | `failed`             | #59: worktree provisioning or a per-node execution root failed.                                                                        |
| `interrupted`             | `interrupted`        | The process or graph was interrupted; #58 owns restart semantics.                                                                      |
| `internal_error`          | `failed`             | An unexpected engine failure that is not attributable to the child, provider, budget, or workspace.                                    |

### Apply and conflict codes

These appear in a node's `apply.error.code`. Apply status values and their
transitions are #57; conflict detection, drift, approval, and rollback details
are #59.

| Code                    | Typ. apply status     | Meaning                                                                                                                              |
| ----------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `apply_conflict`        | `conflict`            | The patch does not apply cleanly or a merge conflict was detected. The worktree, patch, and conflict reference are preserved by #59. |
| `baseline_drift`        | `conflict`            | The baseline changed between capture and apply; #59.                                                                                 |
| `apply_failed`          | `failed`              | Apply failed for an infrastructure reason such as an I/O or git error; #59.                                                          |
| `apply_approval_denied` | `failed` or `skipped` | Ask mode did not approve the apply; the resulting status is fixed by #57/#59.                                                        |
| `worktree_missing`      | `failed`              | The preserved worktree or patch needed for apply is unavailable; #59.                                                                |

## Compatibility with `task`

| Surface                    | v1 contract                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task` input               | Unchanged `{ type, prompt }` schema.                                                                                                                                   |
| `task` result              | Unchanged tagged Subagent envelope, transcript path, and non-completed error marking.                                                                                  |
| `task` behavior            | Unchanged budgets, concurrent read-only delegations, exclusive implementers, missing-result reminder, and cancellation.                                                |
| `task` in plan mode        | Unchanged: the call is allowed and an implementer's state-changing tools are denied by the inherited policy. `task_plan` instead rejects an implementer plan up front. |
| Subagent tool sets         | Unchanged. Neither `task` nor `task_plan` is available to subagents.                                                                                                   |
| Per-node envelopes         | Use the same status vocabulary and result fields as `task`, projected to the caps in this document.                                                                    |
| Sessions                   | Additive graph records. Sessions without them remain readable. Exact records and resume are #58.                                                                       |
| Configuration              | Additive. Graph budgets, isolation, and the non-git opt-in are configuration/policy, never plan fields. See #57/#59.                                                   |
| Events and TUI             | Additive graph events and views. Exact names, fields, and ordering are #57.                                                                                            |
| Existing result truncation | The 48 KiB Graph result cap stays below the agent loop's existing 100,000-character tool-result truncation, so protocol JSON is never sliced.                          |

No `task` call changes meaning, order, or result shape because `task_plan`
exists. A Run that never calls `task_plan` behaves as it does today.

## Examples

### Invalid plan with multiple errors

This shape-valid plan has nine nodes and several independent defects. The
engine reports all of them in one rejection.

```json
{
  "protocolVersion": 1,
  "nodes": [
    {
      "id": "fetch-spec",
      "type": "explore",
      "prompt": "Read the API spec.",
      "dependsOn": []
    },
    {
      "id": "fetch-spec",
      "type": "explore",
      "prompt": "Read the schema.",
      "dependsOn": []
    },
    {
      "id": "review",
      "type": "reviewer",
      "prompt": "Review the plan.",
      "dependsOn": ["review"]
    },
    {
      "id": "design",
      "type": "architect",
      "prompt": "Design the change.",
      "dependsOn": []
    },
    {
      "id": "write",
      "type": "implementer",
      "prompt": "   ",
      "dependsOn": ["missing-node"]
    },
    {
      "id": "alpha",
      "type": "planner",
      "prompt": "Plan alpha.",
      "dependsOn": ["beta"]
    },
    {
      "id": "beta",
      "type": "planner",
      "prompt": "Plan beta.",
      "dependsOn": ["alpha"]
    },
    {
      "id": "docs",
      "type": "explore",
      "prompt": "Find docs.",
      "dependsOn": []
    },
    {
      "id": "tests",
      "type": "explore",
      "prompt": "Find tests.",
      "dependsOn": []
    }
  ]
}
```

Rejection (in plan mode, this submission would also include
`plan_mode_implementer_forbidden` for `write`):

```json
{
  "protocolVersion": 1,
  "planId": "plan_01JC9X4T7M2Q8V3N6B1S5D0FGJ",
  "status": "rejected",
  "errors": [
    {
      "code": "node_limit_exceeded",
      "message": "A plan may contain at most 8 nodes; received 9.",
      "details": { "limit": 8, "actual": 9 }
    },
    {
      "code": "duplicate_node_id",
      "message": "Node id \"fetch-spec\" is declared more than once.",
      "nodeId": "fetch-spec",
      "path": "nodes[1].id",
      "details": { "firstIndex": 0 }
    },
    {
      "code": "self_dependency",
      "message": "Node \"review\" depends on itself.",
      "nodeId": "review",
      "path": "nodes[2].dependsOn[0]",
      "details": { "dependency": "review" }
    },
    {
      "code": "unknown_node_type",
      "message": "Unknown subagent type \"architect\".",
      "nodeId": "design",
      "path": "nodes[3].type",
      "details": {
        "allowed": ["explore", "reviewer", "planner", "implementer"]
      }
    },
    {
      "code": "empty_prompt",
      "message": "Node \"write\" has an empty prompt.",
      "nodeId": "write",
      "path": "nodes[4].prompt"
    },
    {
      "code": "unknown_dependency",
      "message": "Node \"write\" depends on \"missing-node\", which is not in this plan.",
      "nodeId": "write",
      "path": "nodes[4].dependsOn[0]",
      "details": { "dependency": "missing-node" }
    },
    {
      "code": "dependency_cycle",
      "message": "Nodes \"alpha\" and \"beta\" form a dependency cycle.",
      "nodeId": "alpha",
      "details": { "nodeIds": ["alpha", "beta"] }
    }
  ]
}
```

A prompt over 8,000 code points would add `prompt_too_long` in node order; the
example omits the long string for readability.

### Successful graph result

A two-node plan, `scan-auth` then `review-auth`, both read-only.

```json
{
  "protocolVersion": 1,
  "planId": "plan_01JC9X4T7M2Q8V3N6B1S5D0FGH",
  "status": "completed",
  "counts": {
    "total": 2,
    "nodes": {
      "pending": 0,
      "ready": 0,
      "running": 0,
      "completed": 2,
      "failed": 0,
      "blocked": 0,
      "cancelled": 0,
      "budgetExceeded": 0,
      "interrupted": 0
    },
    "apply": {
      "notApplicable": 2,
      "pending": 0,
      "running": 0,
      "applied": 0,
      "conflict": 0,
      "failed": 0,
      "skipped": 0
    }
  },
  "usage": {
    "inputTokens": 8420,
    "outputTokens": 1930,
    "totalTokens": 10350
  },
  "timings": {
    "startedAt": "2026-12-16T09:14:02.118Z",
    "finishedAt": "2026-12-16T09:15:11.402Z",
    "durationMs": 69284
  },
  "summary": "Graph plan_01JC9X4T7M2Q8V3N6B1S5D0FGH completed. 2 of 2 nodes completed. scan-auth (explore): completed. review-auth (reviewer): completed.",
  "nodes": [
    {
      "id": "scan-auth",
      "type": "explore",
      "status": "completed",
      "apply": {
        "status": "not_applicable",
        "error": null,
        "conflictRef": null
      },
      "usage": {
        "inputTokens": 5100,
        "outputTokens": 1100,
        "totalTokens": 6200
      },
      "timings": {
        "startedAt": "2026-12-16T09:14:02.118Z",
        "finishedAt": "2026-12-16T09:14:30.228Z",
        "durationMs": 28110
      },
      "transcriptPath": ".mini-agent/graphs/plan_01JC9X4T7M2Q8V3N6B1S5D0FGH/scan-auth.jsonl",
      "envelope": {
        "status": "completed",
        "summary": "Authentication is handled by the session middleware and two route guards.",
        "findings": [
          "src/auth/session.ts:42 validates the session cookie",
          "src/server.ts:88 installs the authentication middleware"
        ],
        "files_touched": ["src/auth/session.ts", "src/server.ts"],
        "next_steps": ["Inspect the token refresh path"]
      },
      "error": null
    },
    {
      "id": "review-auth",
      "type": "reviewer",
      "status": "completed",
      "apply": {
        "status": "not_applicable",
        "error": null,
        "conflictRef": null
      },
      "usage": {
        "inputTokens": 3320,
        "outputTokens": 830,
        "totalTokens": 4150
      },
      "timings": {
        "startedAt": "2026-12-16T09:14:30.240Z",
        "finishedAt": "2026-12-16T09:15:11.402Z",
        "durationMs": 41162
      },
      "transcriptPath": ".mini-agent/graphs/plan_01JC9X4T7M2Q8V3N6B1S5D0FGH/review-auth.jsonl",
      "envelope": {
        "status": "completed",
        "summary": "No authentication bypass was found; one missing cookie flag is recommended.",
        "findings": [
          "src/auth/session.ts:57 sets SameSite=Lax; consider Strict for the session cookie"
        ],
        "files_touched": [],
        "next_steps": ["Add a regression test for the cookie flag"]
      },
      "error": null
    }
  ]
}
```

Transcript paths are illustrative. The exact agent-state layout is private and
is fixed by #58/#59; the field is a workspace-relative POSIX pointer that
remains readable after any worktree cleanup.

### Partial graph result

Five nodes: an independent audit, an implementer whose apply conflicts, a
reviewer blocked by that conflict, a failed exploration, and an independent
documentation search. The graph is `partial`.

```json
{
  "protocolVersion": 1,
  "planId": "plan_01JC9X4T7M2Q8V3N6B1S5D0FGK",
  "status": "partial",
  "counts": {
    "total": 5,
    "nodes": {
      "pending": 0,
      "ready": 0,
      "running": 0,
      "completed": 3,
      "failed": 1,
      "blocked": 1,
      "cancelled": 0,
      "budgetExceeded": 0,
      "interrupted": 0
    },
    "apply": {
      "notApplicable": 4,
      "pending": 0,
      "running": 0,
      "applied": 0,
      "conflict": 1,
      "failed": 0,
      "skipped": 0
    }
  },
  "usage": {
    "inputTokens": 21150,
    "outputTokens": 4720,
    "totalTokens": 25870
  },
  "timings": {
    "startedAt": "2026-12-16T10:02:11.004Z",
    "finishedAt": "2026-12-16T10:06:40.719Z",
    "durationMs": 269715
  },
  "summary": "Graph plan_01JC9X4T7M2Q8V3N6B1S5D0FGK partial. 5 nodes: 3 completed, 1 failed, 1 blocked. audit (explore): completed. refactor (implementer): completed, apply conflict (apply_conflict). verify (reviewer): blocked (blocked_by_dependency). flaky (explore): failed (subagent_error). docs (explore): completed.",
  "nodes": [
    {
      "id": "audit",
      "type": "explore",
      "status": "completed",
      "apply": {
        "status": "not_applicable",
        "error": null,
        "conflictRef": null
      },
      "usage": {
        "inputTokens": 4200,
        "outputTokens": 900,
        "totalTokens": 5100
      },
      "timings": {
        "startedAt": "2026-12-16T10:02:11.004Z",
        "finishedAt": "2026-12-16T10:02:39.112Z",
        "durationMs": 28108
      },
      "transcriptPath": ".mini-agent/graphs/plan_01JC9X4T7M2Q8V3N6B1S5D0FGK/audit.jsonl",
      "envelope": {
        "status": "completed",
        "summary": "The session module owns authentication state.",
        "findings": ["src/auth/session.ts:42 validates the cookie"],
        "files_touched": ["src/auth/session.ts"]
      },
      "error": null
    },
    {
      "id": "refactor",
      "type": "implementer",
      "status": "completed",
      "apply": {
        "status": "conflict",
        "error": {
          "code": "apply_conflict",
          "message": "The patch does not apply cleanly to src/auth/session.ts."
        },
        "conflictRef": "conflict_01JC9X5A6N8P2R4T6V8W0Y2Z4B"
      },
      "usage": {
        "inputTokens": 9800,
        "outputTokens": 2100,
        "totalTokens": 11900
      },
      "timings": {
        "startedAt": "2026-12-16T10:02:39.120Z",
        "finishedAt": "2026-12-16T10:05:01.333Z",
        "durationMs": 142213
      },
      "transcriptPath": ".mini-agent/graphs/plan_01JC9X4T7M2Q8V3N6B1S5D0FGK/refactor.jsonl",
      "envelope": {
        "status": "completed",
        "summary": "Reworked session validation to reject unsigned cookies.",
        "findings": ["Changed src/auth/session.ts"],
        "files_touched": ["src/auth/session.ts"]
      },
      "error": null
    },
    {
      "id": "verify",
      "type": "reviewer",
      "status": "blocked",
      "apply": {
        "status": "not_applicable",
        "error": null,
        "conflictRef": null
      },
      "usage": { "inputTokens": 0, "outputTokens": 0, "totalTokens": 0 },
      "timings": {
        "startedAt": null,
        "finishedAt": null,
        "durationMs": null
      },
      "transcriptPath": null,
      "envelope": null,
      "error": {
        "code": "blocked_by_dependency",
        "message": "Blocked because refactor did not apply.",
        "details": { "upstreamIds": ["refactor"] }
      },
      "blockedBy": ["refactor"]
    },
    {
      "id": "flaky",
      "type": "explore",
      "status": "failed",
      "apply": {
        "status": "not_applicable",
        "error": null,
        "conflictRef": null
      },
      "usage": {
        "inputTokens": 1100,
        "outputTokens": 120,
        "totalTokens": 1220
      },
      "timings": {
        "startedAt": "2026-12-16T10:02:11.010Z",
        "finishedAt": "2026-12-16T10:02:20.551Z",
        "durationMs": 9541
      },
      "transcriptPath": ".mini-agent/graphs/plan_01JC9X4T7M2Q8V3N6B1S5D0FGK/flaky.jsonl",
      "envelope": null,
      "error": {
        "code": "subagent_error",
        "message": "Provider stream ended before the subagent produced a result."
      }
    },
    {
      "id": "docs",
      "type": "explore",
      "status": "completed",
      "apply": {
        "status": "not_applicable",
        "error": null,
        "conflictRef": null
      },
      "usage": {
        "inputTokens": 6050,
        "outputTokens": 1600,
        "totalTokens": 7650
      },
      "timings": {
        "startedAt": "2026-12-16T10:02:41.002Z",
        "finishedAt": "2026-12-16T10:06:40.719Z",
        "durationMs": 239717
      },
      "transcriptPath": ".mini-agent/graphs/plan_01JC9X4T7M2Q8V3N6B1S5D0FGK/docs.jsonl",
      "envelope": {
        "status": "completed",
        "summary": "Authentication is documented in the operator guide.",
        "findings": ["docs/operations/auth.md describes cookie rotation"],
        "files_touched": ["docs/operations/auth.md"]
      },
      "error": null
    }
  ]
}
```

The implementer is `completed` **and** its apply is `conflict`; its dependent is
`blocked`. Both facts are visible, and the graph is `partial`, not `failed`,
because useful independent work completed.

## Coordination with companion tickets

| Topic                                                                                                                                                               | Owner | This protocol fixes                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Graph, node, and apply state names, transitions, terminal rules, failure matrix, event names, event fields, ordering                                                | #57   | The result and rejection fields that carry those statuses; `completed` and apply are separate facts (RFC I9).                                |
| Durable record types, schema versioning, plan-rejected records, reconstruction, resume entry, interrupted semantics, transcript retention                           | #58   | Plan id and node id stability; the Graph result shape; the bounded projection is emit-time, while records may retain full envelopes per #58. |
| Baseline definition and capture, worktree lifecycle, per-node execution roots, patch/three-way apply, drift, conflict artifacts, approval, rollback, non-git opt-in | #59   | The `apply` result object; `conflictRef`; apply/conflict codes; `isolation_unavailable` trigger is #59.                                      |
| Threat model for plan injection, path escape, approval bypass, worktree escape                                                                                      | #60   | Prompts are data, not instructions to the engine; plans cannot supply budgets, ids, or permissions.                                          |
| Evaluation matrix and conformance scenarios                                                                                                                         | #61   | The validation cases, caps, rejection shape, result shape, and `task` compatibility that scenarios must cover.                               |
| ADR-0015 and glossary additions                                                                                                                                     | #62   | The protocol terms and the decisions this document records.                                                                                  |

The documented status vocabularies are used as named values, not redefined here.
In particular, "conflict" is an apply status in v1, not a node status; a
conflicted implementer remains `completed` at the node level, and its dependents
are `blocked`.

## Open questions

| Question                                                                          | Why it remains open                                                                                                                                                | Proposed resolution owner                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Does a graph and a concurrent `task` call share one implementer-exclusivity gate? | The RFC fixes one graph per Run and implementer exclusivity, but does not state how a graph's implementers interact with `task` implementers in the same Run.      | #57, with a compatibility test in #61.                                                   |
| Should a `failed` graph result be marked `isError: true`?                         | `task` marks non-completed envelopes as errors; the Graph result has different synthesis semantics. This document chooses `isError: false` for any accepted graph. | Confirm during the design gate; changing it later would be a v1 result-semantics change. |
| Is an `interrupted` Graph result ever returned by a live `task_plan` call?        | Interruption ends the Run, so the original tool call may not return; reconstruction is #58. The result shape supports the status either way.                       | #58.                                                                                     |
| How long do conflict artifacts and transcripts remain addressable?                | The protocol needs `transcriptPath` and `conflictRef` to stay valid; retention policy is not fixed.                                                                | #58/#61.                                                                                 |

### Resolved during Stage 0 integration

- A graph and a concurrent `task` call share the Run's delegation gate. An
  implementer graph node and a `task` implementer are mutually exclusive;
  read-only work shares the read-only cap. This is recorded as decision 11 in
  `delegation-state-machine.md`.
- An accepted graph result uses `isError: false` even when the graph is
  `failed`, `partial`, or `cancelled`. Only a rejection is a tool error. The
  graph result is an orchestration outcome the model is expected to inspect and
  act on, not a failed invocation.
