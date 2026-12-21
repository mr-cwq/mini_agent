---
"@mini-agent/providers": minor
"mini-agent": minor
---

Add explicit live provider diagnostics through the shared non-streaming
operation engine. `provider check --live` probes selected connections and
reports redacted pass/fail/skip check results with local failures taking exit
code 2 precedence over live failures exiting 3; `provider models --live`
discovers bounded normalized models from configured connections in config
order or a single connection. Live operations resolve credentials, apply
connection policy permits/timeouts/retry/observations and cancellation, and
bypass circuit-breaker reads and updates; offline diagnostics remain
network-free.