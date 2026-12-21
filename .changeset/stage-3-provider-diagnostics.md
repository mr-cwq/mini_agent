---
"@mini-agent/providers": minor
"mini-agent": minor
---

Add typed offline provider diagnostics and the `provider list`, `provider check`,
and `provider models` commands. Diagnostics report normalized connections with
sanitized base URLs, effective profile capabilities, roles, per-check
pass/fail/skip results, role requirement resolution, and credential source only
(env or keychain) without network access or keychain reads during listing.