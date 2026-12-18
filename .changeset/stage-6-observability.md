---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Add Stage 6 delegation observability. `task_plan` dependent child prompts now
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
