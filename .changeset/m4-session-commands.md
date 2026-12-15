---
"mini-agent": minor
---

Move `/resume` and `/compact` into the interactive Session. The Session now
owns all five slash commands: `/resume` lists recent Sessions, loads one by id
or path, replaces the context and system prompt, rebinds the recorder, and
refuses workspace, model, or profile mismatches; `/compact` compacts the
context, records
the compaction event, updates the summary and kept messages, and reports empty
or failed cases. The App only forwards input and approvals and renders the
Session snapshot, so the transitional deferred-command and state-mutator seam is
gone.