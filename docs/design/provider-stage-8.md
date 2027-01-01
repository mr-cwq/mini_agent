# Provider Gateway Stage 8: Model Gateway, Traces, Budgets, and Extended CLI

- Status: implemented 2026-12-26 (Stage 8 tickets #263–#275; gate #156).
  Program spec: #147. Parent contracts: [provider-gateway.md](./provider-gateway.md),
  [provider-conformance.md](./provider-conformance.md),
  [provider-stage-plan.md](./provider-stage-plan.md), Stage 1 additive notes:
  [provider-stage-1.md](./provider-stage-1.md). Decisions:
  [ADR-0030](../adr/0030-model-gateway-routing-budget-attempt-traces-and-safe-batch-download.md).
- Scope: run-scoped model gateway (`GatewayRun`) with candidate chains,
  deterministic filtering/fallback/pinning, attempt traces, run budgets/cost
  accounting, deterministic baseline identity/resume validation, the public
  custom-adapter API, and `provider embed` / full `provider batch` CLI including
  safe result downloads.

## 1. Confirmed decisions

- **GatewayRun boundary:** one `GatewayRun` per top-level Run: one-shot prompt,
  each interactive prompt, a standalone `/compact`, and each graph resume
  attempt. It owns per-role pins, one budget ledger, and a trace sink shared by
  orchestrator, compaction, subagents, and graph nodes. New top-level Runs reset
  pins and budgets.
- **Role chains and explicit selection:** roles have 1–16 ordered candidate
  profiles, optional `require`, and `fallback: "off" | "before-pin" | "always"`
  (default `before-pin`). `--model` / `/model` select an explicit profile with
  no cross-candidate fallback and no pin, while still using gateway request
  preparation and candidate profile defaults. Configured compact/subagent roles
  keep their legacy resolution precedence.
- **Deterministic filtering order:** capability → modality → context window →
  budget → breaker health. Configuration order is the only ordering (no random
  or price sorting). Context fit uses estimated input tokens (system, messages,
  media fixed estimates, tool definitions) plus output reserve
  `request.maxOutputTokens ?? profile.maxOutputTokens ?? 0`.
- **Fallback/error eligibility:** fallback-eligible final categories are
  `rate_limit`, `network`, `timeout`, `server`, `overloaded`, `context_length`,
  `unsupported_capability`, and `quota` (gateway-only fallback; `quota` is
  never retried on the same candidate). `credential`, `authentication`,
  `invalid_request`, `content_filter`, `protocol`, and `cancelled` are
  terminal. Switching/retrying is allowed only before the first semantic event
  (text, reasoning, citations, tool call); local cancellation always propagates
  unchanged; post-output failures are terminal.
- **Pins:** pins are per role within a `GatewayRun`, set at a candidate's first
  semantic event or successful completion. A filtered-out pin is skipped and
  the next eligible candidate may become the new pin even under `before-pin`. A
  pin attempted and failing pre-output fails the call under `before-pin`;
  `always` tries the remaining eligible candidates and re-pins on success.
  Concurrent calls use pin-version compare-and-swap so stale in-flight calls
  cannot overwrite a newer pin.
- **Request shaping:** the gateway rewrites `request.model` per candidate,
  applies candidate profile defaults (`temperature`, `maxOutputTokens`,
  `generation`) only when the request omits them, and projects message metadata
  for the candidate adapter/model. The execution context model remains the
  baseline identity only. Gateway-backed CLI runs do not pre-bake profile
  defaults into execution/compaction options.
- **Compaction context:** role-backed runs use the smallest effective
  `contextWindow` among static orchestrator-role candidates satisfying
  `require`; explicit profile selection uses that profile's own window.
  Subagents and graph nodes share the Run's compaction context.
- **Baseline identity:** sessions and runs persist the deterministic
  configuration-time baseline identity (role `require` + candidate order, or
  explicit profile), ignoring request-derived filters, context, budget, and
  breaker health. Actual attempted/pinned/fallback candidates live in attempt
  traces. Resume recomputes the current baseline and validates connection,
  adapter, model, and capability fingerprint with existing mismatch/`--force`
  and legacy-session rules; graph resume uses the same path.
- **Fail closed:** request-shape preflight remains `ProviderRequestError` before
  routing; zero-eligible and exhausted calls return one sanitized non-retryable
  aggregate `ProviderError`; trace/session delivery is bounded and best-effort
  without changing call outcomes.

## 2. Module map

```text
packages/core/src/
  provider.ts                 optional prepareRequest hook + request helpers
  provider-analysis.ts        required capabilities/modalities, input token estimate
  attempt-trace.ts            trace schemas, normalization, bounds, serialization
  provider-operations.ts      batch list cursor/result refs, embed/batch contracts
  config.ts                   app budget config and env aliases
  events.ts / session.ts      provider_attempt_trace event + additive record
  session-reader.ts           tolerant trace-record decoding
packages/providers/src/
  config/resolve.ts           role baseline, minimum static compaction window
  execution/attempt-engine.ts per-call attempt observation hook
  execution/provider.ts       ResilientProvider.streamObserved
  gateway/model-gateway.ts    ModelGateway, GatewayRun, routing/fallback/pins/traces
  gateway/candidates.ts       deterministic candidate filters/order
  gateway/budget.ts           RunBudgetLedger, projections, cost accounting
  gateway/errors.ts           fallback matrix + sanitized aggregate errors
  gateway/request.ts          candidate request defaults/projected messages
  adapters/types.ts           defineProviderAdapter public helper
  adapters/registry.ts        capability/definition validation + reserved ids
apps/cli/src/
  runtime.ts                  per-Run scopes, baseline identity, trace sink
  interactive-session.ts      /model explicit selection, standalone /compact scope
  graph-resume-core.ts        per-attempt scope, identity validation, trace sink
  provider-embed.ts           provider embed CLI
  provider-batch.ts           provider batch submit/status/list/cancel/download
  provider-cli-files.ts       bounded reads + exclusive symlink-safe downloads
  provider-attempt-trace-text.ts  text/TUI trace anomaly formatting
  render.ts / tui.tsx         stream-json full, text/TUI anomaly-only, json quiet
evals/src/
  gateway.ts                  scripted custom adapter + explicit registry harness
  scenarios/gateway-routing-fallback.ts  routing/fallback/trace eval
  scenarios/gateway-budget-trace.ts      budget/session/stream-json eval
```

## 3. Routing, filtering, fallback, and pins

- `ModelGateway({factory|config,registry,executionRuntime,credentialResolver})`
  reuses one `ProviderFactory` (config resolution, credentials, registry, shared
  execution pipeline). `createRun({onTrace?, budget?})` returns a `GatewayRun`
  with cached `role(name)` and `profile(name)` providers.
- `RoleGatewayProvider.prepareCall` analyses the request once, filters ordered
  candidates, selects a pinned-first eligible order, and builds the first
  candidate request. `ProfileGatewayProvider` uses the same request shaping for
  one explicit profile with no fallback/pin.
- `executeGatewayCall` runs one candidate at a time. It settles the candidate's
  budget reservation before advancing, invokes the shared resilient stream
  with a per-call attempt observer, buffers non-semantic events before the
  first semantic event, pins the candidate at its first semantic event or
  successful completion, and marks a failed candidate's last attempt `fallback`
  when another candidate is tried.
- **Aggregate errors:** zero eligible candidates map filters by priority
  `unsupported_capability > context_length > quota > overloaded` and list
  bounded per-candidate reasons. Exhausted attempts use the last attempted
  candidate's category/status/retryAfterMs/requestId/identity, force
  `retryable:false`, and bound the summary (no prompts, bodies, headers, or
  secrets). Adapter preflight `unsupported_capability` is fallback-eligible;
  other non-capability preflight failures are terminal.

## 4. Budget ledger and accounting

- One `RunBudgetLedger` per `GatewayRun`; runtime passes the validated top-level
  `budget` config (and env aliases) into `createRun`. Budgets apply only to
  gateway streaming calls (role and explicit profile), not standalone
  `provider embed` / `provider batch` operations.
- Projection = estimated input tokens including tools + output reserve. Cost
  projection uses candidate pricing only when pricing exists; a cost budget
  requires pricing and matching currency, otherwise that candidate is excluded
  as `budget`. Token budgets work without pricing.
- Execution reserves atomically synchronously before credential resolution or
  provider I/O; concurrent calls cannot both overspend. A reservation loser is
  recorded as `budget`-filtered and skipped deterministically. All candidates
  excluded by budget fail pre-network with non-retryable `quota`.
- Every candidate attempt settles to the sum of reported transport-attempt
  usage (including failed-attempt reported usage); no reported usage releases
  the reservation and charges zero (no synthetic estimate). Actual usage may
  overshoot the limit for the in-flight success; later calls fail closed.
  Reported usage with `totalTokens: 0` charges `inputTokens + outputTokens`.
- `AgentRunResult.usage`, session `usage` records, and compaction token tracking
  remain successful-response-only. Failed-attempt usage affects only the ledger
  and attempt traces. Trace attempts carry reported usage and cost (only with
  pricing), and top-level `costs` groups bounded per-currency totals.

## 5. Attempt traces, persistence, and display

- `ProviderAttemptTrace` (core schema `z.infer`): `callId`, optional `role`,
  `operation:"stream"`, `outcome: success|error|aborted`, `durationMs`, aggregate
  `usage`, `costs[]`, `attempts[]`, `filtered[]`, `attemptCount`,
  `filteredCount?`, `truncated`. Attempt entries include profile, connection,
  adapter, model, transport attempt, outcome, optional category/status/
  retryable, `decision` (`completed|retry|fallback|fail|fail_fast|breaker_open|
  queue_full|aborted`), optional waitMs/requestId/usage/cost, and latencyMs.
  Filtered entries include profile, reason (`capability|modality|context_window|
  budget|health`), and optional bounded missing capabilities.
- Bounds: at most 32 attempts (first 16 + last 16), 32 filtered entries, 16 cost
  groups, 16 KiB serialized trace, requestId ≤128 chars, other strings ≤256
  chars. Server/body/header/raw-error text is not representable; sink failures
  and session write failures never alter call outcomes.
- One trace is emitted per logical call for success (including early consumer
  stop as `aborted`), filtered-only failure, exhausted failure, and local abort;
  request-shape preflight failures emit no trace. Runtime binds a per-Run sink
  that appends additive `provider_attempt_trace` session records (best-effort,
  tracked in run flush) and emits `AgentEvent.provider_attempt_trace` for
  orchestrator, compaction, `/compact`, subagents, and graph nodes. Session
  reader ignores trace records for resume/messages/usage; session format stays
  version 2.
- Renderers: `stream-json` emits the full normalized trace event for every
  logical call; text prints a compact stderr diagnostic only for multiple
  attempts, failure, or filtered candidates (normal single-attempt success is
  quiet); TUI shows one compact system line only on fallback/failure/filtered;
  `json` output stays answer-only.

## 6. Custom adapter public API

- `defineProviderAdapter<TFields>()` preserves `ProviderAdapterDefinition` as
  the single adapter shape. Registry registration validates the adapter id,
  optional SPI members, credential env, reserved headers, and capability
  descriptor (`invalid_adapter_capabilities`), and rejects built-in/duplicate
  ids. No global mutable registration or JS config loading is introduced.
- Explicit registry injection is supported by `ProviderFactory`, diagnostics,
  provider CLI context, and `RuntimeOptions.registry` (`loadRuntime`). Built-in
  defaults apply when omitted. Public contract harness tests cover custom
  adapter streaming, diagnostics, and factory operations.

## 7. Config and CLI usage

- Role config: `roles.<role>: { candidates: string[1..16], require?: string[],
  fallback?: "off"|"before-pin"|"always" }`. Top-level app config:
  `budget?: { maxTokens?: positive int, maxCostMicros?: non-negative int,
  currency?: string }`; at least one limit is required and cost requires
  currency. Env aliases: `MINI_AGENT_BUDGET_MAX_TOKENS`,
  `MINI_AGENT_BUDGET_MAX_COST_MICROS`, `MINI_AGENT_BUDGET_CURRENCY`.
- `--model <profile>` and `/model <profile>` select explicit profile providers
  with no role fallback/pin; role launches use orchestrator/compact/subagent
  roles. Gateway-backed runs apply selected-candidate profile defaults and
  compaction minimum static context window as above.
- `provider embed --model <profile> [--input <text> ... | --input-file
  <path|->] [--dimensions <n>] [--user <text>]`: explicit profile only; repeat
  `--input` or one file/stdin; bounded 4 MiB read + core embedding preflight;
  shared operation pipeline; text lines `[index] dim=<n> [v0, v1, ...]` plus a
  summary, or `{schemaVersion, ok, data}` JSON. Local/validation/credential/
  unsupported failures exit 2; provider/network failures exit 3.
- `provider batch submit --model <profile> --input <path|->` accepts strict JSON
  `{ "items": [...] }` (≤16 MiB read, no per-item model/signal), submits without
  polling; `status <batchId>`, `list [--limit 1..100] [--cursor <token> |
  --after <id>]` (cursor/after mutually exclusive), `cancel <batchId>` all
  require an explicit profile and use the existing provider JSON envelope,
  redacted text output, and exit codes.
- `provider batch download <batchId> --model <profile> --destination <dir>
  [--result-kind file|batch --result-id <id>]`: default result ref is
  `{kind:"file",id:outputFileId}` when present, else `{kind:"batch",id:batchId}`;
  override options must be paired; provider-supplied URLs are never fetched.
  Destination may be missing (real parent required) or an existing empty real
  directory; symlinks anywhere in the destination/ancestor chain, non-directories,
  and non-empty destinations fail closed. Files are fixed names `results.jsonl`
  (normalized results JSONL, ≤16 MiB) and `manifest.json` (`schemaVersion`,
  `profile`, `adapter`, `resultRef`, `resultCounts: { success, error }`,
  `bytes`, `files: { manifest, results }`), created exclusively
  without following symlinks (POSIX `O_NOFOLLOW`/`wx`), mode `0600` where
  supported, never overwritten; failure removes only files/directory created by
  this invocation. Result file content is untrusted provider output (not
  post-redacted); CLI errors/diagnostics remain redacted.
- Manual probes (never required for CI; use a configured provider/profile and
  shell-exported credential, never paste keys into commands or logs; redact
  output before sharing):

```bash
# Embeddings (repeatable inline inputs, file, or stdin)
mini-agent provider embed --model main --input "first" --input "second"
mini-agent provider embed --model main --input-file ./prompt.txt --dimensions 256 --output-format json

# Batch lifecycle
mini-agent provider batch submit --model main --input ./batch-items.json --output-format json
mini-agent provider batch status batch_123 --model main
mini-agent provider batch list --model main --limit 20
mini-agent provider batch cancel batch_123 --model main
mini-agent provider batch download batch_123 --model main --destination ./out
# explicit error-file override
mini-agent provider batch download batch_123 --model main --destination ./out \
  --result-kind file --result-id file_error_123
```

`batch-items.json` shape: `{ "items": [{ "customId": "item-1", "request": {
"messages": [...], "tools": [] } }] }`. Offline commands make no network
calls; live probes remain explicit/manual. CI uses only offline scenarios.

## 8. Test matrix

| Area            | Coverage                                                                                                                                                                                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway routing | `packages/providers/src/gateway/gateway-routing.test.ts`, `gateway-fallback.test.ts`, `gateway-concurrency.test.ts`, `candidates.test.ts`: filters, orders, fallback matrix, pins/CAS, request shaping/metadata projection, aggregate errors                                                   |
| Trace contracts | `packages/core/src/attempt-trace.test.ts`, `gateway/gateway-trace.test.ts`, `execution/provider-observation.test.ts`, CLI render/TUI tests: normalization/bounds/costs, one trace per call, fallback/abort/filtered cases, request ids, display rules                                          |
| Budget ledger   | `packages/providers/src/gateway/budget.test.ts`, `gateway-budget.test.ts`: projections, atomic reservation/concurrency, settlement, failed usage, pricing/currency, overshoot, quota, costs                                                                                                    |
| Identity/resume | `apps/cli/src/gateway-identity.test.ts`, `graph-resume.test.ts`: baseline identity, health/budget transients, candidate/profile/capability/adapter mismatches, `--force`, legacy sessions, graph resume                                                                                        |
| Runtime/CLI     | `apps/cli/src/gateway-runtime.test.ts`, `gateway-budget-runtime.test.ts`, `provider-embed.test.ts`, `provider-batch*.test.ts`, `provider-cli.test.ts`, `runtime.test.ts`: per-Run scopes, explicit `/model`, compaction, subagents, graph traces, embed/batch output/exits, safe download/PT10 |
| Custom adapters | `packages/providers/src/custom-adapter.test.ts`, `adapters/registry.test.ts`: public API end-to-end, capability validation, reserved/duplicate ids, explicit registry injection                                                                                                                |
| Offline evals   | `evals/src/scenarios/gateway-routing-fallback.ts`, `gateway-budget-trace.ts` via `pnpm eval`: routing/filtering/fallback/stickiness/errors/traces and budget/trace/session/stream-json end-to-end                                                                                              |
| Gates           | Full suite, typecheck, Biome, build, crash suite, offline eval, pack check, packed smoke, CI (Ubuntu + Windows)                                                                                                                                                                                |

## 9. Verification (2027-01-01)

On the final Stage 8 tree (Node 26.15.0 / pnpm 12.29.0): `pnpm test` **211 files
/ 2982 passed / 26 skipped**; `pnpm typecheck` passed (5 projects); `pnpm lint`
(698 files) passed; `pnpm build` passed; `pnpm eval` **21 passed, 0 failed**
(including `gateway-routing-fallback` and `gateway-budget-trace`);
`pnpm test:crash` **2 passed**; `pnpm pack:check` passed; `pnpm smoke:packed`
passed (clean-prefix install, version/help, mock headless run + session check).
CI runs the same offline gates on Ubuntu and Windows; no live provider call or
credential is required, and no secrets are committed.
