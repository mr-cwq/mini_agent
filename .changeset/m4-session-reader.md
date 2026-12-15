---
"@mini-agent/core": minor
---

Read sessions through one internal reader: recent-session listing, id
resolution, and resume now share a single JSONL scan per file, with consistent
malformed and legacy record warnings.