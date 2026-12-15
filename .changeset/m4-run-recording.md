---
"mini-agent": minor
---

Give the CLI Run interface one session-recording owner. The TUI and headless
mode now record run boundaries, messages, usage, approvals, todos, checkpoints,
and compaction through the same interface, which exposes one best-effort flush
point instead of per-adapter recorder callbacks.
