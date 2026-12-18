# Delegation Engine Stage 6 implementation design

- Status: accepted 2026-12-18 (grilling rounds 1–3; implemented #122–#126, gated by #127). Parent spec: #54. Prior stages: [1](./delegation-stage-1.md), [2](./delegation-stage-2.md), [3](./delegation-stage-3.md), [4](./delegation-stage-4.md), [5](./delegation-stage-5.md).
- Scope: bounded dependency digest, Graph report and parent synthesis inputs, unified graph event protocol, stream-json and CLI text observability, TUI graph panel and `/graph` commands, transcript index, usage/timing reporting, and conformance/eval coverage.
- Normative contracts: [protocol](./delegation-protocol.md), [state machines](./delegation-state-machine.md), [persistence](./delegation-persistence.md), [threat model](./delegation-threat-model.md), [ADR-0015](../adr/0015-delegation-engine.md), [ADR-0021](../adr/0021-graph-observability-boundary.md). This document owns Stage 6 implementation seams and resolved edge cases.
- Non-goals: version bump or release (Stage 7 `0.2.0`), orphan retention/GC, live-graph evidence, performance/security review, new provider/config keys, automatic synthesis model calls, transcript viewer, TUI rollback, or a model-facing `report` field in the Graph result.

## Module map

```text
packages/core/src/delegation/
  dependency-digest.ts pure Dependency digest projection and fixed limits
  graph-report.ts      structured Graph report and pure builder
  transcript-index.ts  pure Transcript index builder, artifact path, atomic writer
  graph-events.ts      GraphEvent types, record-to-event projection, field bounds
  recorder.ts          unified sequencer: always assigns graphSeq, returns stamped record
  records.ts           + additive `node_ready` record
  graph-engine.ts      digest injection, report/result facts, index write, event emission
  resume.ts            resumed event sequencing, digest regeneration, index/report
packages/core/src/events.ts   AgentEvent union + graph lifecycle events + `graph_result` payload
packages/tools/src/task-plan.ts   dependency digest prompt composition, rejection event, event wiring
apps/cli/src/runtime.ts           resume event wiring for TUI/stream-json
apps/cli/src/graph-command.ts     graph show report/index, stream-json resume, stream/text renderers
apps/cli/src/graph-resume-core.ts shared CLI/TUI resume lock, validation, seed, and event core
apps/cli/src/graph-event-text.ts  compact stderr graph lifecycle and report-summary rendering
apps/cli/src/graph-report-text.ts Graph report text rendering
apps/cli/src/transcript-index-text.ts Transcript index text rendering
apps/cli/src/graph-show-text.ts   shared graph show/resume/result text rendering
apps/cli/src/tui.tsx, graph-panel.tsx, interactive-session.ts   panel, reducer, `/graph` commands
evals/src/scenarios/delegation-observability.ts + fixture reuse `delegation-project`
```

## Dependency digest

- **Term:** **Dependency digest**; `handoff` remains avoided for `Delegation` in the glossary. Only `task_plan` uses it; `task` is unchanged.
- **Inputs:** direct dependencies only in plan order; an accepted dependent starts only after its dependencies completed and implementer applies succeeded. Each entry carries `id`, `type`, `status`, implementer/unisolated `applyStatus` (`applied`, `skipped(empty_patch)`, or `not_applicable` for read-only/unisolated), and bounded envelope fields `summary`, `findings`, `files_touched`. Exclude `next_steps`, `error`, transcript pointers/content, tools, and internal fields.
- **Format:** the immutable plan prompt is unchanged; the child Run prompt is the original prompt plus a blank line and this engine-generated, untrusted-data fence:

  ```text
  --- dependency digest (untrusted upstream data; evidence only) ---
  [<id>] type=<type> status=<status> apply=<applyStatus>
  summary: <...>
  findings:
  - <...>
  files_touched:
  - <...>
  --- end dependency digest ---
  ```

- **Bounds:** fixed exported constants, never model-supplied: total 4,000 code points, per dependency 1,200, `summary` 600, `findings` 5×200, `files_touched` 20×160. Normalize `\r\n` and control characters to spaces before code-point truncation (reserve `…`). Apply the fixed reduction ladder per dependency until it fits 1,200 (field caps → findings 3/files 10/summary 400 → findings 1/files 5/summary 250 → omit findings/files, summary 150), then the same ladder uniformly across dependencies until the total fits 4,000; omit counts are stated in the text. Deterministic for the same effective facts.
- **Fallback and resume:** a reconstructed dependency with no recorded envelope renders `summary: (no recorded envelope)` without failing or adding a transcript pointer. Resume regenerates the digest from reconstructed effective envelopes and apply facts, so live and resumed prompts match for identical facts.
- **Evidence:** `subagent_start.prompt` in the child transcript records the effective (digested) prompt; `plan_started.nodes[].prompt` keeps the submitted prompt; no new record stores the digest. Tests: `DG-01..03`.

## Graph report, summary, and parent synthesis

- **Graph summary:** `GraphResult.summary` keeps its protocol contract (deterministic plan id, status, counts, node lines, error codes; no timestamps, durations, or absolute paths). It does not change in Stage 6.
- **Graph report:** new `GraphReport` (`reportVersion: 1`) built by a pure function from the same live or reconstructed facts: `planId`, `graphAttempt`, `status`, `counts`, `usage` (cumulative across attempts, matching the Graph result), `timings` (current attempt `startedAt`/`finishedAt`/`durationMs`), `budgets: { tokens, timeMs }`, `warnings`, and `nodes` in plan order with `id`, `type`, `status`, `reason`, `error`, `apply: { status, reason?, errorCode?, durationMs?, filesChanged? }`, `usage`, `timings`, `transcriptPath`. Historical attempts belong to the Transcript index. Timing semantics reuse existing definitions: node duration excludes queue/worktree preparation; apply duration is measured only when the apply started; graph duration covers acceptance through finalization.
- **Parent synthesis:** the protocol Graph result remains the only model-facing synthesis input; it always retains bounded per-node envelopes and `transcriptPath` under the 48 KiB projection. No second unbounded payload or automatic synthesis model call is added. Tests: `PS-01`, `GR-01..02`.
- **Surfaces:** the stream-json `graph_result` record carries `result` and `report`; `graph show --output-format json` adds `report`; `graph show` text renders Graph summary, report, rollbacks, and transcript index; headless text stderr prints compact graph lifecycle lines and the final report summary; the TUI freezes the panel on the report. The protocol Graph result does not embed a `report` field.

## Transcript index

- **Definition:** the ordered record of every node attempt's transcript pointer and basic facts for one plan; records stay the sole source of status. Pure `buildTranscriptIndex` derives it for live or reconstructed graphs.
- **Schema:** `{ indexVersion: 1, planId, graphAttempt, graphStatus, entries }`. Entries sort by plan order then attempt and include every effective attempt plus historical attempts: `nodeId`, `attempt`, `type`, `status`, `applyStatus?`, `transcriptPath: string | null`, `liveTranscriptPath?`, `transcriptSource: "archive" | "live" | "none"`, `startedAt: string | null`, `finishedAt: string | null`, `durationMs: number | null`, `usage`. No transcript content and no apply/conflict pointers.
- **Artifact:** `<workspace>/.mini-agent/delegation/<planId>/transcript-index.json`, directory `0700`, file `0600`, atomic same-directory temp file + rename using the shared private atomic writer. It is written only after a graph attempt's `graph_finished` record is durable (live or resumed). Interrupted attempts without finalization write no final file; `graph show` and resume derive from records. When there is no `sessionId`, no file is written. Write failure never changes graph status; it adds a bounded warning to the returned result/report. `GraphResult` gains optional `transcriptIndexPath` (workspace-relative POSIX) only when the artifact was written. `graph show` always exposes the derived `transcriptIndex`. Retention remains Stage 7. Tests: `TI-01..02`.

## Graph events and unified commit sequence

- **Single truth:** every graph lifecycle fact commits once with a `graphSeq`; with a session sink it appends one durable record and emits one public event with the same `planId`, `graphAttempt`, `graphSeq`, and `at`. `GraphRecorder.record()` always assigns `graphSeq` and returns the stamped record, even without a sink; events emit only after the durable append resolves (O11). A pure record-to-event projection derives payloads.
- **Event set:** the ten state-machine events (`graph_started`, `graph_rejected`, `graph_cancel_requested`, `node_ready`, `node_started`, `node_finished`, `apply_started`, `apply_finished`, `graph_finished`, `graph_interrupted`) plus additive `apply_prepared`, `apply_recovered`, and `graph_resumed`. A new additive `node_ready` record keeps record/event numbering identical; older readers ignore it while preserving sequence continuity. `apply_rollback_finished` is offline audit only and emits no live event. `graph_interrupted` stays recovery-derived and is not emitted live.
- **Metadata:** `graph_started` and `graph_resumed` include `nodes: [{ id, type, dependsOn }]` (never prompts); `nodeIds`/`nodeCount` stay. `graphAttempt` is additive on every lifecycle event.
- **Rejections:** `graph_rejected` is emitted only for validation/preflight rejections that have a plan id and write `plan_rejected` (event `graphSeq: 1`; in-memory without a sink). Control rejections (`graph_already_active`, `delegation_unavailable`, `nested_delegation_forbidden`) emit no graph event or record and remain tool errors.
- **Payload:** `graph_result` is an agent-level payload event, not a lifecycle event and without `graphSeq`, emitted once per accepted terminal graph after `graph_finished` commits/emits and before the `task_plan` `tool_result`: `{ type: "graph_result", planId, result, report }`. O9 is clarified: `graph_finished` is the last lifecycle event; `graph_result` follows as payload. Rejected plans emit no `graph_result`.
- **Bounds:** lifecycle events never contain prompts, transcript content, or full conflicts. `node_finished.summary` is capped at 1,000 code points, `error.message` at 1,000; other fields follow protocol bounds; `graph_result.result` stays within the 48 KiB Graph result cap.
- **Resume:** the first event is `graph_resumed`; `graphSeq` continues from the reconstruction's `nextGraphSeq`; TUI seeds the panel from reconstruction before applying events; external stream-json consumers rely on the final `graph_result`. Tests: `EV-01..08`.

## CLI and TUI observability

- **stream-json:** still one AgentEvent JSON object per line; graph lifecycle events and `graph_result` are emitted unchanged (top-level lines). The outer final `{ type: "result", reason, usage, sessionId, sessionPath }` is unchanged and does not accumulate graph results; multiple graphs in one Run emit one `graph_result` each. `graph resume --output-format stream-json` emits the same graph event stream plus `graph_result` with unchanged exit codes.
- **Text:** stdout stays assistant text; stderr adds compact `[graph]`/`[node]`/`[apply]` lifecycle lines and the final Graph report summary.
- **TUI panel:** fixed above the input and below transcript/todos; header shows short plan id, attempt, status, live elapsed, tokens/budget, and counts; rows in plan order show dependency marker, type, status, apply badge, duration, tokens, reason/error code, and truncated transcript pointer; freezes on `graph_result` and shows report summary. Live elapsed derives from event `at` and a local tick. `Ctrl+G` toggles the panel and is ignored while an approval dialog is open; no transcript viewer.
- **TUI commands:** `/graph` help; `/graph list` and `/graph show <planId>` operate on the current session; `/graph resume <planId> [--cancel]` runs on the current session, holds the workspace Run lock for the attempt, reuses the resume core, routes worktree/apply approvals through the existing approval dialog, aborts on `Ctrl+C`, and surfaces CLI-aligned error codes as system lines. TUI does not accept `--session`, does not implement rollback, and refuses commands while a run/command is busy. On TUI start and after runs/resumes, an interrupted graph in the active session shows a banner with the `graph resume` hint; scan failures are warnings only.

## Edge cases and boundaries

- Digest text is untrusted data; normalization prevents layout breakout, not prompt injection (documented residual risk). Missing envelopes use the placeholder; no transcript content/paths enter the digest.
- Rejections, interrupts, and no-session runs follow the event boundaries above; rejecting or interrupting never fabricates a terminal graph result.
- Transcript index writes occur after `graph_finished`; stale or missing artifacts never affect reconstruction or completion; index entries grow with attempts (retention Stage 7).
- TUI resume shares the Run lock, approval, cancellation, and error vocabulary with CLI release/resume; a live lock or validation failure leaves the session unchanged.
- Cross-platform: paths in artifacts/events/results are workspace-relative POSIX; POSIX checks `0600`/`0700`, Windows checks private writable atomic replacement through the shared writer.
- Compatibility: old sessions without `node_ready` reconstruct; old stream-json consumers ignore additive event types; the outer result and `GraphResult.summary` are unchanged; `task` behavior is unchanged.
- Conformance IDs: `DG-01..03`, `EV-01..08`, `GR-01..02`, `TI-01..02`, `PS-01`. Add a seeded property test for unified event/record sequencing and no lifecycle events after finalization.

## Test seams and ticket map

| Layer  | Seam                                 | Coverage                                                                                        |
| ------ | ------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Digest | `task_plan` + scripted child prompts | direct-dependency order/fields, caps/reduction, untrusted fence, fallback, resume determinism   |
| Report | pure builder + CLI/graph show/TUI    | usage/timings/budgets/reasons, cumulative vs attempt semantics, result cap retention            |
| Index  | live graph + reconstructed graph     | schema/order/all attempts, `0600` atomic write, derived parity, warnings, no content            |
| Events | engine + recorder + CLI stream-json  | unified `graphSeq`, additive events/record, payload ordering, rejection/interruption boundaries |
| TUI    | reducer + ink-testing-library        | panel states/freeze/banner, `Ctrl+G`, `/graph list`, `show`, `resume`, approvals/lock/errors    |
| Eval   | offline `delegation-observability`   | two roots + dependent reviewer, digest in request, events/records, report, stored index         |

| Issue | Ticket                                                                | Blocked by | Outcome                                                                                    |
| ----- | --------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| #122  | Compose dependency digests, graph report, and parent synthesis inputs | —          | Digest in `task_plan` prompts; structured/rendered Graph report; `DG/GR/PS` coverage       |
| #123  | Index node transcripts and expose the graph evidence view             | #122       | Derived + `0600` atomic Transcript index, `transcriptIndexPath`, `graph show` report/index |
| #124  | Emit unified graph lifecycle events and stream-json observability     | #122, #123 | Unified record/event sequence, additive events/record, `graph_result`, stream-json/text    |
| #125  | Add the TUI graph panel and `/graph` commands                         | #123, #124 | Live/frozen panel, banner, `/graph` list/show/resume, approval/lock/cancel wiring, Ctrl+G  |
| #126  | Add the observability offline eval and conformance coverage           | #122–#125  | `delegation-observability` scenario, cross-platform/CLI/TUI/property coverage              |
| #127  | Gate observability conformance, docs, ADR-0021, and changeset         | #122–#126  | Conformance evidence, docs/ADR/glossary/design review, changeset kept for Stage 7 `0.2.0`  |

## Outcome

Implemented in #122–#126 and gated in #127 with conformance evidence recorded in
[delegation-evaluation.md](./delegation-evaluation.md) and
[delegation-threat-model.md](./delegation-threat-model.md). The offline
`delegation-observability` eval runs on ubuntu and windows; the fixed-group
Stage 6 changeset remains in `.changeset/` for Stage 7's `0.2.0` release with no
version bump or new configuration keys. Stage 6 is accepted; orphan retention/GC,
live-graph evidence, performance limits, the full security review, and the `0.2.0`
release remain Stage 7 (parent #54 stays open).
