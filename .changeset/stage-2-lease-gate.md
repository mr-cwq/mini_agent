---
"@mini-agent/core": minor
"@mini-agent/tools": minor
---

Hold the shared delegation gate by lease. `DelegationScheduler` and
`DelegationRuntime` expose `acquire(kind, signal)` with an idempotent
`release()`, while `run` keeps its existing capacity, FIFO, exclusivity, and
abort behavior. A delegation execution can accept a pre-acquired lease for its
kind so it runs under that capacity instead of entering the scheduler queue
again; the lease is released on success, error, and abort. `task` and the
sequential Graph path are unchanged when no lease is passed.
