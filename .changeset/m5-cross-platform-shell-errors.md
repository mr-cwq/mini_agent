---
"@mini-agent/tools": patch
"mini-agent": patch
---

Report a missing bash executable with actionable guidance, honor the `BASH`
environment variable on every platform, and cover Windows path-case, CRLF
session, and missing-shell behavior with tests.