---
"@mini-agent/core": minor
---

Complete the sequential Delegation engine's failure semantics: stable failure codes for missing results, provider/tool errors, and engine throws; structured node budget dimensions; blocked dependents that carry `blocked_by_dependency` with upstream ids; documented `completed`/`partial`/`failed` precedence; and cancellation that preserves completed work and cannot relabel a settled graph. Add seeded property tests over random DAGs for readiness, blocked propagation, finalization, and determinism.