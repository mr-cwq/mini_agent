# ADR-0031: Provider gateway hardening boundaries and fail-closed contracts

- Status: accepted
- Date: 2027-01-01
- Stage 9: #157; parent #147. Builds on
  [ADR-0023](0023-provider-gateway-boundary.md),
  [ADR-0024](0024-provider-contract-and-persistence.md),
  [ADR-0025](0025-provider-execution-pipeline.md), and
  [ADR-0030](0030-model-gateway-routing-budget-attempt-traces-and-safe-batch-download.md).
  Verification plan: [provider-stage-9.md](../design/provider-stage-9.md).

## Context

Stages 1–8 delivered contracts, transport, adapters, gateway routing, budgets,
traces, and CLI surfaces, but audit found hardening gaps: opaque metadata could
replay across distinct connections sharing adapter/model; duplicate tool-call
ids were accepted; URL media passed unchecked to provider-side fetches; public
transport allowed following redirects; retries, queue waits, and fallback
candidates multiplied past bounded timeouts; several parser, pending-buffer,
batch, and CLI reads were unbounded; trace/discovery redaction lacked runtime
known secrets; and cross-platform keychain edge cases were unverified. Stage 9
must close these without adding user-facing commands or configurable security
limits.

## Decision

- **Connection-scoped opaque metadata:** new provider metadata entries bind
  `adapter + model + connection`; selection/sending requires exact match.
  Legacy entries without `connection` remain readable but never replay. Session
  format version stays 2.
- **Fail-closed provider inputs:** media `url` sources are `https:` only with
  userinfo/control/fragment/private-literal rejection and are never synthesized
  by runtime/CLI from model or tool output; duplicate non-empty tool-call ids in
  one response are non-retryable `protocol`; shared transport redirects are
  fixed manual and the public `"follow"` mode is removed; header/credential
  validation rejects Unicode control/line separators.
- **Fixed bounds with narrowing-only overrides:** parser, body, adapter output,
  gateway pending-buffer, batch, trace, CLI file, and mock-server capture bounds
  are fixed production constants. Programmatic transport overrides may only
  tighten, never exceed production maxima. Each bound fails closed and has
  cap-1/cap tests.
- **Call-wide bounds:** one logical provider call is capped at 64 transport
  attempts across retries and fallback and a 30-minute wall-clock deadline
  including queue wait, backoff, and all candidate attempts. Deadline exhaustion
  maps to non-retryable `timeout`; attempt exhaustion maps to non-retryable
  `overloaded`. Existing per-attempt timeouts are unchanged; no new config field
  is added.
- **Identity-checked batch downloads:** destination realpath and directory
  identity are revalidated around every create/write/cleanup; mismatches fail
  closed without deleting unowned paths. Existing destination contract stays;
  same-user rename TOCTOU is documented residual.
- **Verification as architecture:** PT1–PT15 evidence matrix plus `[PTn]` test
  markers and a guard test; zero-dependency high-precision secret scan plus
  runtime canaries with no path allowlist; deterministic shared fault and
  capability-driven conformance matrices in `@mini-agent/providers/testing`;
  performance/memory suites in normal tests with structural counters and
  `MINI_AGENT_PERF_REPORT`; keychain-free CI with injected platform/runner
  matrices and opt-in manual real-keychain probe; three offline hardening evals.
- **Additive operator visibility:** `provider list` exposes resolved effective
  execution policy per connection (no secrets); internal bounds stay out of CLI
  contracts.

## Alternatives considered

- **Keep connection-agnostic metadata:** rejected; two connections with the same
  adapter/model could exchange opaque signatures/reasoning. Accepting legacy
  entries via single-connection inference was rejected as ambiguous.
- **Synthesize replacement tool-call ids:** rejected; hides protocol violations
  and breaks provider-side correlation/signatures.
- **Configurable security bounds / call deadline config:** rejected; limits that
  can be raised weaken PT6/PT11 defenses. Fixed constants with narrowing-only
  test overrides keep behavior predictable.
- **Block all URL media or add allowlist config:** blocking removes a documented
  provider capability; config allowlist adds a policy surface Stage 9 forbids.
  Syntactic validation plus runtime non-synthesis is the bounded compromise.
- **Native `openat`/directory-handle layer:** rejected for cross-platform Node
  complexity; identity revalidation detects swaps while preserving the CLI
  contract, with residual documented.
- **Real OS keychain tests in CI or path allowlists for secret scan:** rejected
  to preserve keychain-free CI and strict fixture scanning.

## Consequences

- Old sessions still load, but opaque metadata without connection does not
  replay on new calls; safe degradation must be documented.
- Some malformed/oversized provider outputs and duplicate ids now fail closed
  where earlier they might have succeeded; offline evals and fixtures are
  updated accordingly.
- Failure paths now have explicit `timeout`/`overloaded` aggregate behavior and
  consistent trace decisions; timeout/fault tests use manual clocks.
- `provider list` JSON/text gains an additive field; no new commands/config.
- Stage 10 can build release/live evidence on a smaller, verified residual
  surface; live behavior remains manual and nondeterministic.
