# Delegation protocol v1: the `task_plan` tool

- Draft for the Stage 0 design gate. Owner: #56. Parent spec: #54. Date: 2026-12-16.
- Companions: #55 RFC, #57 states/events, #58 persistence/resume, #59 isolation/apply, #60 threat model, #61 evaluation, #62 ADR/glossary.

## Context

Read when implementing or consuming `task_plan`: this is the normative plan, validation, result, cap, and error-code contract. States/events are in [state machines](./delegation-state-machine.md); records/resume in [persistence](./delegation-persistence.md); worktree/apply in [isolation/apply](./delegation-isolation-apply.md); threats in the [threat model](./delegation-threat-model.md). Terms follow [GLOSSARY.md](../../GLOSSARY.md).

## Protocol versioning

- v1 is the only accepted version. `protocolVersion` is a required integer.
- Missing or non-integer version is a shared tool-argument shape error: no graph, no protocol result.
- A present integer other than `1` is rejected with only `protocol_version_unsupported`; no other validation runs. The requested value is reported in `errors[].details.requested`.
- Every result, including rejections, carries `protocolVersion: 1` (the result-shape version). Never silently upgrade or downgrade; future versions are rejected, not best-effort parsed.
- Within v1, evolution is additive: optional fields, error codes, status values, result fields. Anything that would make a v1 consumer misinterpret data needs a new version.

## Tool semantics

- **Availability:** orchestrator only. Subagent tool sets never include `task_plan`; nesting stays 1. A defensive child-Run call is `nested_delegation_forbidden`.
- **Read-only:** declared `readOnly: true`; allowed by policy in `plan`, `ask`, and `auto`. It writes only Agent state (records, transcripts, worktrees), never source; any source change comes from implementer tool calls under inherited policy. The tool enforces its own plan-mode rule.
- **Approval:** none for the tool call itself (like `task`); node tool calls and implementer apply are gated by the existing model. Apply approval is per node in `ask` through the parent approver with a dedicated `apply` preview and never uses approval rules; `auto` requires a complete parent safety checkpoint.
- **One active graph per Run:** acquire the lease after control checks and before validation; hold it until the terminal result; a rejected plan releases it. A second call is rejected immediately with `graph_already_active`, `isError: true`, `planId: null`, `details.activePlanId`; no queue, no partial admission, no node starts.
- **Atomic admission:** the lease is acquired atomically before async work; among a batch of calls exactly one is admitted, deterministically by model call order.
- **Plan mode:** if mode is `plan` and any node is `implementer`, reject the whole plan with `plan_mode_implementer_forbidden` before any node starts, even if other errors exist. Read-only-only plans are allowed. An implementer plan is never partially admitted.
- **No mutation/cancel via plan:** the accepted plan cannot be changed, extended, or cancelled through `task_plan`; adaptation is a new plan after a terminal status. Only the Run's `AbortSignal` cancels.
- **Budgets:** never model-supplied. Node budgets come from config; graph budgets from policy/config. Fields such as `budget`/`maxTokens` are unknown fields and fail the shape check.
- **Permissions:** every node runs under the parent Run's policy; the graph never widens permissions.
- **Re-submission:** after a terminal status, another plan is allowed and receives a new engine plan id even for identical JSON.
- **`task`:** unchanged schema, result, budgets, concurrency, and behavior. A graph shares the Run's delegation gate with `task`: implementers are mutually exclusive; read-only work shares the read-only cap (decision 11 in the state machine).

## Plan and node

The submitted plan has no identity; the engine mints a plan id and produces an immutable accepted plan with the same nodes in submitted order.

| Field             | Source | Rule                                                                                                                                                                                                               |
| ----------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `protocolVersion` | model  | exactly `1`.                                                                                                                                                                                                       |
| `planId`          | engine | minted before validation; a model-supplied `planId` is unknown. Format `^plan_[0-9A-HJKMNP-TV-Z]{26}$` (ULID), opaque, stable, never reused; rejection after validation carries it, control rejections use `null`. |
| `nodes`           | model  | 1–8 nodes; order preserved in results but not an execution order.                                                                                                                                                  |

| Plan identity property | Rule                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Generator              | the engine only; never the model, prompt text, or workspace content.                                                                 |
| Format                 | `plan_` + 26 Crockford base32 characters (ULID), `^plan_[0-9A-HJKMNP-TV-Z]{26}$`; opaque and stable to consumers.                    |
| Lifetime               | one id per submission that reaches validation; stable for audit, records, transcripts, and resume.                                   |
| Uniqueness             | never reused across submissions, retries, resume, or worktree activity.                                                              |
| Rejections             | validation/policy rejection carries the id so the plan-rejected record has identity; control rejections before admission use `null`. |
| Immutability           | after acceptance, node order, ids, types, prompts, and dependency lists never change.                                                |

| Node field  | Rule                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | kebab-case `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`, 1–64 code points, unique in the plan.                                                           |
| `type`      | registered type: `explore`, `reviewer`, `planner`, `implementer`; unknown values rejected, not coerced. Type semantics are ADR-0011.          |
| `prompt`    | at least one non-whitespace character, at most 8,000 code points; stored exactly as submitted; the cap counts the raw string.                 |
| `dependsOn` | 0–7 entries, each an exact id in the same plan; no duplicate, self-reference, or cycle. `[]` makes a root explicit; one-node plans are valid. |

A node may depend on several nodes of any type. The field set is closed, which prevents model-supplied ids, budgets, or concurrency. Node ids are plan-scoped; the same id in a later plan is a different node. The allowed type set is reported in `unknown_node_type.details.allowed`; adding a type later is additive.

## Limits

All limits are enforced before any node starts, measured on submitted values (no normalized rewrite).

| Limit           | v1 value          | Unit                                 |
| --------------- | ----------------- | ------------------------------------ |
| Nodes           | 1–8               | count                                |
| Node id         | 64                | code points                          |
| `dependsOn`     | 7                 | entries/node (8-node cap minus self) |
| Prompt/node     | 8,000             | code points                          |
| Total prompt    | 32,000            | code points across the plan          |
| Serialized plan | well below 64 KiB | UTF-8 (derived)                      |

The total-prompt cap bounds content while the node cap bounds shape; a plan may allocate its 32,000 unevenly. Code points (not bytes/UTF-16) avoid non-ASCII penalties and surrogate splitting.

## Validation

| Layer                        | Handles                                                                                                     | Result                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| JSON/argument shape          | malformed JSON, missing fields, wrong types, unknown fields, model `planId`                                 | generic tool-argument error; no graph, no protocol result |
| Version gate                 | present integer != 1                                                                                        | `rejected` + `protocol_version_unsupported`               |
| Engine validation            | duplicates, invalid ids/types, prompt emptiness/size/total, empty plan, node cap, dependency errors, cycles | `rejected` + every problem with stable codes              |
| Policy/environment preflight | implementers in plan mode, isolation unavailable, incomplete baseline                                       | `rejected`; isolation/baseline details are #59            |

Shape is all-or-nothing; semantic checks stay in the engine so all errors can be reported together. **All-at-once guarantee** for a shape-valid plan: every node (including beyond the cap) and every dependency/cycle is checked; the pure plan-mode preflight joins the same list; no node, transcript, worktree, or execution record is produced (only a plan-rejected record may be written, #58); the lease is released before returning. Environment preflight runs only after semantic and pure-policy checks pass; its codes are #59.

**Deterministic error order:** (1) `protocol_version_unsupported` alone; (2) plan-level `plan_empty`, `node_limit_exceeded`, `plan_prompt_too_long`; (3) node-local in node order, then `id`, `type`, `prompt`; (4) dependency errors in node order (`duplicate_dependency`, `self_dependency`, `unknown_dependency`); (5) one `dependency_cycle` per SCC ordered by smallest member id; (6) `plan_mode_implementer_forbidden`. Consumers use `code`, not position, and tolerate new codes/details.

Boundary rules: duplicate id reports later occurrences with `details.firstIndex`; self-dependency is not also a cycle; duplicate `dependsOn` is not deduplicated; malformed/absent dependency is `unknown_dependency`; an over-cap node list is still fully validated; whitespace-only prompt is `empty_prompt`; exactly-at-cap is allowed; plan-mode implementer is rejected even if otherwise valid; a second `task_plan` while active is `graph_already_active` and is not validated.

**Rejection envelope:** `isError: true`, JSON `{ protocolVersion: 1, planId: string|null, status: "rejected", errors: [...] }`; `errors` is non-empty. Each error: `code` (stable contract), `message` (<=1,000 code points, not stable), optional `path`, optional `nodeId`, optional `details` (unknown keys ignored). `status: "rejected"` is tool-level, not a graph status. **Rejection cap:** the tool-facing envelope is at most 49,152 UTF-8 bytes; messages are shortened first and errors are dropped from the end, with `errorsOmitted` counting the dropped suffix. Validation still computes every error, and the `plan_rejected` record carries the full list.

## Graph result

An accepted plan returns a Graph result. **`isError` is `false` for every accepted graph, including `partial`, `failed`, `cancelled`, and recorded `interrupted`**; only a rejection is a tool error. This intentionally differs from `task`, whose non-`completed` envelope is an error; `task` is unchanged. A live call returns terminal `completed`, `partial`, `failed`, or `cancelled`; `interrupted` comes from interruption/reconstruction (#58); `running` appears only in live events/records.

- **Top level:** `protocolVersion`, `planId`, `status`, `counts` (`total`, `nodes`, `apply`), `usage` (`inputTokens`, `outputTokens`, `totalTokens`; resume accounting #58), `timings` (`startedAt`/`finishedAt` ISO-8601 UTC, non-negative `durationMs`), `summary`, `nodes` (one per node in submitted order, never reordered), optional `truncation` (`applied`, `capBytes`, `finalBytes`, `rounds`), optional `warnings` (bounded strings; additive), optional `transcriptIndexPath` (Stage 6 additive; workspace-relative POSIX path present only when the Transcript index artifact was written).
- **Counts:** `counts.nodes` has one key per node status and sums to `total`; normally `pending`/`ready`/`running` are zero. A live interrupted result may report never-started nodes as `pending`; reconstruction reports them as `interrupted` with no start record per #58. `counts.apply` has one key per apply status and also sums to `total`: non-implementers are `not_applicable`; implementers count under their terminal apply status. Node and apply are independent: a completed implementer with `conflict` counts under both `nodes.completed` and `apply.conflict`. There is no `conflict` node status in v1 (I9).

### Node result

| Node entry field | Notes                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `id`, `type`     | the submitted node id and type, unchanged.                                                   |
| `status`         | node status owned by #57.                                                                    |
| `apply`          | always present; non-implementers report `not_applicable`.                                    |
| `usage`          | node usage; zeros when the node never started.                                               |
| `timings`        | `startedAt`, `finishedAt`, `durationMs`; each null when not started/finished.                |
| `transcriptPath` | workspace-relative POSIX path or `null`; never truncated.                                    |
| `envelope`       | bounded projection or `null` when the node never ran/produced none.                          |
| `error`          | node failure only; apply errors live in `apply.error`.                                       |
| `blockedBy`      | optional; upstream ids when `status` is `blocked`.                                           |
| `omitted`        | optional; counts of dropped findings/files/next steps and whether the summary was shortened. |

| Apply entry field | Notes                                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`          | one of #57's apply statuses.                                                                                                                                                                                |
| `reason`          | optional additive stable cause (for example `empty_patch`, `approval_denied`, `baseline_drift`, `patch_too_large`, `apply_race`).                                                                           |
| `error`           | always present; non-null for `conflict`/`failed` and `skipped(approval_denied)`, with a stable apply/conflict code and bounded message; `null` for `applied`, `not_applicable`, and `skipped(empty_patch)`. |
| `conflictRef`     | always present; opaque #59/#58 pointer, never parsed by the model, non-null only when a conflict artifact exists.                                                                                           |

Node error: `code` (stable execution code), `message` (<=1,000), optional `details` (e.g. exhausted budget dimension, blocking ids; unknown keys ignored).

| Bounded envelope field | Projection                                                         |
| ---------------------- | ------------------------------------------------------------------ |
| `status`               | `completed`, `budget_exceeded`, `cancelled`, or `error`; ADR-0011. |
| `summary`              | <=2,000 code points.                                               |
| `findings`             | <=20 items, each <=500.                                            |
| `files_touched`        | <=50 items, each <=300.                                            |
| `next_steps`           | <=10 items, each <=500.                                            |
| `error`                | <=1,000 code points.                                               |
| `omitted`              | `true` only in the final minimal projection.                       |

The full envelope remains in the transcript and in bounded durable records (#58).

**Summary:** plain string <=4,000 code points, deterministic for the same plan/outcomes. Contains plan id, terminal status, totals (nodes, completed, failed, blocked, cancelled, budget exceeded, interrupted), and one line per node in plan order with id, type, node status, apply status for implementers, and stable error code. No wall-clock timestamps, durations, or absolute paths. Reasons are shortened before node lines are dropped; dropping is recorded in `truncation` and the summary. Stage 6 leaves this contract unchanged; diagnostic usage, timings, budgets, reasons, and apply facts live in the separate Graph report, never in `summary` or a model-facing `report` field.

## Stage 6 observability contracts (ADR-0021)

- **Dependency digest:** a `task_plan` dependent child Run receives the immutable plan prompt plus a blank line and an engine-generated untrusted-data fence containing only its direct dependencies in plan order: bounded `summary`, `findings`, `files_touched`, and type/status/apply facts. `next_steps`, errors, transcript pointers/content, tools, and internal fields are excluded. Fixed constants and deterministic reduction bound each dependency at 1,200 and the total at 4,000 code points; the submitted prompt and `plan_started.nodes[].prompt` remain unchanged, and `task` is unchanged. The fence is a data-boundary label, not injection-proof.
- **Graph report:** a diagnostic view derived by a pure builder from live or reconstructed facts (`planId`, `graphAttempt`, `status`, `counts`, cumulative `usage`, attempt `timings`, `budgets`, `warnings`, and plan-order nodes with usage/timings/apply/reason/error/transcript fields). It is never embedded in the Graph result; the `graph_result` event carries `{planId, result, report}` to observers. `graph show --output-format json` adds `report`.
- **Transcript index:** an ordered projection of every effective and historical node attempt with transcript pointer/source, status, apply status, timings, and usage; no transcript content or apply/conflict pointers. Durable records remain authoritative; the index is exposed by `graph show` and written atomically as a private per-plan artifact only after durable `graph_finished`. Write failures add a bounded warning and leave graph status unchanged; `transcriptIndexPath` is omitted unless the artifact was written.
- **Graph events and `graph_result`:** lifecycle events mirror committed records with the same `planId`, `graphAttempt`, `graphSeq`, and `at`; `node_ready` is an additive record/event, `apply_prepared`/`apply_recovered`/`graph_resumed` are additive events, `apply_rollback_finished` is record-only, and `graph_interrupted` is recovery-derived. `graph_result` is a no-`graphSeq` payload emitted once per accepted terminal graph after `graph_finished` and before the `task_plan` tool result; rejections/interruptions emit no `graph_result`, and control rejections emit no event or record. Events are prompt-free apart from bounded summary/error fields; stream-json emits them unchanged while the outer Run `result` stays unchanged.

## Result caps and reduction

| Cap                                              | Value                            | Unit                             |
| ------------------------------------------------ | -------------------------------- | -------------------------------- |
| Node result entry                                | 8,192                            | UTF-8 bytes of compact JSON      |
| Whole Graph result                               | 49,152 (48 KiB)                  | UTF-8 bytes of compact JSON      |
| Graph summary                                    | 4,000                            | code points                      |
| Node error message                               | 1,000                            | code points                      |
| Envelope summary / findings / files / next steps | 2,000 / 20x500 / 50x300 / 10x500 | code points, items x code points |

Caps are constants for v1, applied by projecting the object, never by slicing serialized text; serialization happens once after projection, so the result is always valid JSON. The node cap stops one pathological node; the graph cap binds when several are large.

- **Per node:** apply field caps (cut strings at code-point boundaries reserving a `…`, drop array items from the end). If still >8,192: drop `next_steps`, then `files_touched`, then `findings`, recording counts in `omitted`; shorten `summary` to 1,000, 500, then 200; finally replace the envelope with `{status, omitted: true}`.
- **Whole graph:** if >49,152, apply rounds uniformly to all envelopes, re-measuring between each: `drop_next_steps`, `drop_files_touched`, `drop_findings`, `shorten_summary`, `minimal_envelope`. Then shorten the graph summary to 2,000 then 1,000 and reduce node errors to code + short reason. Then make every envelope minimal and shorten the summary to 1,000; this is below the cap by construction (at most 8 nodes). Record `truncation` and per-node `omitted`.
- **Never removed:** top-level `protocolVersion`, `planId`, `status`, `counts`, `usage`, `timings`, `summary`; one node entry per plan order with `id`, `type`, `status`, `apply`, `usage`, `timings`, `transcriptPath`, and `error.code`; any `blockedBy`. Omission tells the orchestrator detail was dropped and where to find it (transcript/conflict pointer).
- **Determinism:** fixed cap constants and reduction order; node position is always the submitted plan position, including after resume; the summary excludes volatile data; identical outcomes yield the same reduced structure apart from ids, timestamps, and transcripts.

## Stable error codes

Lowercase snake_case, stable for v1, scoped to `task_plan`; never renamed or reused. New codes are additive. Unknown codes must be treated as failure: preserve `message` for display and do not infer success. Message text and undocumented `details` are not stable. Shape/argument errors are generic and produce no protocol envelope.

| Category                   | Codes and triggers                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Validation                 | `plan_empty`; `node_limit_exceeded` (`details.limit`,`actual`); `node_id_invalid`; `duplicate_node_id` (`firstIndex`); `unknown_node_type` (`allowed`); `empty_prompt`; `prompt_too_long`; `plan_prompt_too_long`; `duplicate_dependency`; `self_dependency`; `unknown_dependency`; `dependency_cycle` (`nodeIds` sorted, one per SCC).                                                                                                                           |
| Preflight                  | `protocol_version_unsupported` (alone); `plan_mode_implementer_forbidden`; `isolation_unavailable` (non-git without opt-in; trigger/config #59). Additional baseline/worktree preflight codes are additive (#59).                                                                                                                                                                                                                                                 |
| Control                    | `graph_already_active` (`activePlanId`; no queue/validation/nodes); `delegation_unavailable` (no Run/delegation context, `planId: null`); `nested_delegation_forbidden` (`planId: null`).                                                                                                                                                                                                                                                                         |
| Execution (`error.code`)   | `subagent_error`->failed; `missing_subagent_result`->failed; `node_budget_exceeded`->budget_exceeded (`details.dimension` tokens/time); `graph_budget_exceeded`->budget_exceeded for a node the graph could not fund (`details.dimension` tokens/time); `cancelled`->cancelled; `blocked_by_dependency`->blocked (`details.upstreamIds`, `blockedBy`); `worktree_error`->failed; `interrupted`->interrupted; `internal_error`->failed.                            |
| Apply (`apply.error.code`) | `baseline_drift`->conflict (drift only); `apply_conflict`->conflict (merge conflict, patch rejection, patch size cap, unsupported path/file type/mode/symlink/excluded change, safety checkpoint incomplete, materialization failure, apply race, apply interrupted); `apply_failed`->failed (I/O, git unavailable, engine exception); `worktree_missing`->failed; `apply_approval_denied`->skipped (`approval_denied`). Specific causes are in bounded `reason`. |

## Compatibility with `task`

`task` input `{type, prompt}`, result envelope, transcript path, non-completed error marking, budgets, read-only concurrency, implementer exclusivity, missing-result reminder, and cancellation are unchanged. `task` in plan mode is still allowed with an implementer's state-changing tools denied; `task_plan` instead rejects implementer plans up front. Subagent tool sets are unchanged (neither tool). Per-node envelopes use `task`'s status vocabulary, projected to the caps above. Sessions gain additive graph records; old sessions stay readable. Configuration stays additive; graph budgets, isolation, and the non-git opt-in are config/policy, never plan fields. Events/TUI are additive. The 48 KiB graph cap stays below the agent loop's existing 100,000-character tool-result truncation, so protocol JSON is never sliced.

## Open and resolved

Open: whether a live call ever returns `interrupted` (interruption ends the Run, so the original call may not return; shape supports it). Resolved: retention/GC is an explicit offline CLI operator action with no protocol or record changes; `graph gc` never rewrites session records and rollback evidence absence fails closed ([ADR-0022](../adr/0022-graph-retention-and-hardening-boundary.md)); graph and concurrent `task` share the Run's delegation gate; accepted graphs always use `isError: false`; apply previews, reason/error mapping, and safety-checkpoint gates are Stage 5 ([ADR-0020](../adr/0020-apply-and-rollback-boundary.md)); Stage 6 observability additions are additive v1 fields/events with a deterministic unchanged `summary` and optional `transcriptIndexPath` ([ADR-0021](../adr/0021-graph-observability-boundary.md)).
