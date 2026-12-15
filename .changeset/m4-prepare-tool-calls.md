---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Prepare state-changing tool calls once. The `Tool` interface now has exactly one
execution shape per tool: `write_file`, `edit_file`, and `shell` declare
`prepare` and return an approval preview bound to an executor for the same
prepared state; read-only and control tools keep `execute`. Approval previews
still truncate for display, but the applied change is always the full prepared
change. `edit_file` now refuses to overwrite a file that changed after
preparation, and preparation failures surface as tool errors before approval or
a checkpoint.
