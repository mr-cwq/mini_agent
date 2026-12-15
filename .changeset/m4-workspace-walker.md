---
"@mini-agent/core": minor
"@mini-agent/tools": minor
---

Add one workspace walker that owns fixed and `.gitignore` matching, sorted
traversal, symlink containment, entry/file/byte caps, and abort checks.
Checkpoint snapshots and the repo map now consume it as visitors, so workspace
policy cannot drift between them.
