# Provider Gateway

- Status: accepted 2026-12-19 (Stage 0 design gate). Program: v0.3.0.
- Normative companions: [stage plan](./provider-stage-plan.md),
  [threat model](./provider-threat-model.md),
  [conformance](./provider-conformance.md), [ADR-0023](../adr/0023-provider-gateway-boundary.md).
- Scope: the complete v0.3.0 provider module. Every capability listed here ships
  in 0.3.0; adapters declare capabilities and fail closed before network I/O
  when a requested capability is unsupported.

## 1. Module boundary

`@mini-agent/providers` owns adapter contracts, the adapter registry,
connection/model/role configuration normalization, credential resolution,
transport and resilience execution, protocol adapters, model discovery,
embeddings, batch jobs, routing/fallback, diagnostics, and provider attempt
observability.

`@mini-agent/core` keeps provider-neutral domain contracts (`Message`,
`ContentPart`, `ProviderRequest`, `ProviderEvent`, `Usage`, `ProviderError`,
capability types) and consumes the same `LLMProvider.stream(request)` entry
point as before. The core loop, compaction, subagents, and graph nodes do not
own transport retries or provider-specific logic.

Dependency direction stays `apps/cli -> providers/tools -> core`. Provider
contracts live in `core` only where multiple workspace packages consume them;
`providers` implements them.

## 2. Domain model and configuration

### 2.1 Configuration

```json
{
  "providers": {
    "deepseek": {
      "adapter": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "headers": {},
      "auth": {},
      "timeouts": {},
      "retry": {},
      "limits": {},
      "circuitBreaker": {}
    }
  },
  "models": {
    "main": {
      "connection": "deepseek",
      "model": "deepseek-chat",
      "contextWindow": 128000,
      "generation": {},
      "pricing": {},
      "capabilityOverrides": {}
    }
  },
  "roles": {
    "orchestrator": { "candidates": ["main"] },
    "subagent": { "candidates": ["main"] },
    "compact": { "candidates": ["main"] }
  }
}
```

- `providers` defines a **provider connection**: adapter identity, endpoint,
  credential reference, non-auth headers, adapter options, and execution
  policy. Common fields validate centrally; adapter-specific fields validate
  against the adapter's declared schema.
- `models` defines a **model profile**: one connection reference, model id,
  context window, generation defaults, pricing, and optional capability
  overrides. It never embeds secrets.
- `roles` maps `orchestrator`, `subagent`, and `compact` to an ordered
  candidate list with optional requirement/default constraints. Shorthand
  string values normalize to one candidate.
- Legacy input (`models.<name>.provider: "openai-compatible"` with inline
  `baseURL`/`apiKeyEnv`/`headers`, role strings, and
  `MINI_AGENT_BASE_URL`/`MINI_AGENT_MODEL`/`MINI_AGENT_API_KEY_ENV`) loads
  through one normalization pass into the new model and reports a migration
  warning. Conflicting legacy and canonical definitions for one name fail
  closed. A migration command writes the canonical shape; it never reads or
  writes credential values.
- `headers` may add non-auth headers. Adapter-controlled auth headers
  (`authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, adapter protocol
  version headers) are reserved and rejected in user headers; CR/LF and
  control characters are rejected.
- `auth` is adapter-normalized. Built-ins declare defaults (Bearer,
  `x-api-key`, Azure `api-key`/`api-version`, Gemini `x-goog-api-key`) and may
  accept bounded non-secret variants such as `apiVersion` or `deployment`.
- Limits: all numeric policy fields are bounded positive integers; percentages
  and ratios are bounded; unknown keys in any object fail validation. Defaults
  are explicit and documented in `docs/configuration.md` in Stage 3/10.

### 2.2 Domain terms

| Term | Meaning |
| --- | --- |
| Provider connection | Named endpoint + adapter + credential reference + execution policy. |
| Model profile | Named model selection bound to one connection. |
| Model role | Orchestrator, subagent, or compact; selects an ordered candidate list. |
| Capability descriptor | Normalized support facts and limits declared by adapter/model/profile. |
| Adapter registry | Built-in and programmatically registered adapter factories keyed by adapter id. |
| Credential resolution | Environment variable first, OS keychain second, fail closed. |
| Routing chain | Ordered candidates after capability/context/modality/cost/budget filtering. |
| Attempt | One request execution against one candidate, including retries. |
| Attempt trace | Bounded audit facts for every attempt and routing decision. |
| Model gateway | Policy layer that resolves roles, filters candidates, routes, falls back, and records traces. |

## 3. Contracts

### 3.1 Capability descriptor

Every adapter/model exposes a normalized capability descriptor:
`streaming`, `tools`, `toolChoice` modes, `parallelToolCalls`,
`structuredOutput` (`json_schema`), `reasoning` (reasoning blocks, opaque
signatures, summaries), input modalities (`text`, `image`, `document`,
`audio`), `citations`, `promptCaching` (`auto`, `explicitBreakpoints`),
`embeddings` (modalities), `batch`, `modelListing`, `tokenCounting`
(`provider` or `estimated`), and usage detail fields (cache read/write,
reasoning tokens).

Precedence: adapter descriptor defaults < model metadata from discovery or
static model catalog < explicit profile `capabilityOverrides`. An override can
only narrow or confirm a capability with a recorded source; it cannot claim a
capability the adapter does not implement. Unknown capabilities are false.
Runtime checks required capabilities before any network request; missing
capability fails with `unsupported_capability` naming the missing fact.

### 3.2 Request

`ProviderRequest` extends the existing fields with:
- `model`, `system`, `messages`, `tools`, `temperature`, `maxOutputTokens`,
  `signal`;
- `toolChoice` (`auto`, `none`, `required`, `{ name }`), `parallelToolCalls`;
- `generation`: `topP`, `topK`, `stop`, `seed`, and `reasoning` effort/budget;
- `responseFormat`: text, JSON object, or JSON Schema (`name`, `schema`,
  `strict`);
- `cache`: automatic, off, or explicit with breakpoint markers on system,
  messages, or tools;
- `providerOptions`: adapter-validated, non-portable options keyed by adapter
  id; foreign keys are ignored and invalid keys fail preflight.

Requests are single-choice; adapters reject `n > 1`. Each request has a
logical deadline and cancellation signal.

### 3.3 Messages, content, and opaque provider state

`ContentPart` gains additive variants:
- `reasoning`: text/summary plus opaque provider metadata and signature;
- `image`, `document`, `audio`: inline base64 bytes, provider file id, or URL
  source with media type and bounded size. Adapters pass URLs/file ids through
  to the provider; they never fetch them locally. Local files are read by the
  caller under existing workspace boundaries.
- `citations` on text parts: normalized source/title/offset metadata.
- `tool_result` keeps string `content` and gains optional attachments for
  multimodal tool output.
- `providerMetadata` may appear on messages/parts for opaque round-trip state
  (reasoning items, Anthropic thinking signatures, Gemini thought signatures,
  item ids). It is JSON, size-capped, schema-validated, keyed by adapter id,
  and never executed. Adapters send only metadata belonging to their adapter;
  when routing switches providers, foreign reasoning/metadata is omitted while
  portable text/tool content is preserved.

Sessions and subagent transcripts persist these parts and metadata
additively. Old sessions load unchanged and reconstruct without new fields.
Unknown future part/record types are skipped with a warning where the reader
can safely do so; readers never guess. Compaction treats reasoning and opaque
metadata as non-portable unless the compact profile uses the same adapter and
model, and preserves tool-call/result pairing.

### 3.4 Events, finish reasons, usage

Normalized `ProviderEvent`:
- `text_delta` (`text`, optional citations);
- `reasoning_delta` (`text` or summary delta) and terminal `reasoning_end`
  carrying opaque metadata; reasoning is not emitted as normal assistant text;
- existing `tool_call_delta` / `tool_call_end` with stable index/id ordering;
- `usage`: `inputTokens`, `outputTokens`, `totalTokens` plus optional
  `cacheReadInputTokens`, `cacheWriteInputTokens`, `reasoningTokens`, and
  provider-reported raw details;
- `done`: normalized finish reason (`stop`, `tool_calls`, `length`,
  `content_filter`, `cancelled`, `incomplete`, `error`) plus bounded
  `rawFinishReason` and optional provider metadata.

Adapters normalize malformed/truncated streams rather than silently guessing:
missing terminal signal maps to `incomplete` or a protocol error per adapter
contract; duplicate/unknown tool indices follow one documented policy.

Usage is normalized into `Usage`; cost is computed only from profile pricing
and recorded alongside actual usage. Token estimation is used only when the
provider reports no usage, and the source (`provider`/`estimated`) is recorded.
Failed attempts count any provider-reported usage toward budgets and cost.

### 3.5 Errors and redaction

`ProviderError` gains a stable `category` plus `retryable`, `status`,
`retryAfterMs`, `provider`, `connection`, `model`, `requestId` (when reported),
and attempt metadata. Categories: `credential`, `authentication`,
`rate_limit`, `quota`, `invalid_request`, `context_length`,
`content_filter`, `unsupported_capability`, `network`, `timeout`, `server`,
`overloaded`, `protocol`, `batch`, `cancelled` (`AbortError` remains the
cancellation signal). Configuration errors remain `ConfigError`.

Error messages and details are sanitized at the provider boundary: no API
keys, auth header values, request bodies, raw provider response bodies, or
signed URLs. URLs omit userinfo and query strings. Details are bounded
(2,000 characters) and redact known secret values and common credential
patterns. Request/response bodies are never logged or persisted by default.
Raw `requestId` is bounded printable text.

## 4. Resilience execution

All callers (loop, compaction, subagents, embeddings, batch, diagnostics live
probe) use one execution pipeline:
1. Resolve request requirements and capabilities.
2. Resolve credentials; fail closed before network I/O.
3. Acquire per-connection concurrency/rate-limit permit with cancellation.
4. Check circuit breaker; reject fast if open.
5. Execute an attempt with headers timeout, stream idle timeout, and logical
   total timeout; pass cancellation through fetch and stream reads.
6. On failure before any semantic event, retry retryable categories with
   `Retry-After` or exponential backoff + jitter, bounded by max attempts,
   delay cap, and remaining total timeout. Protocol/auth/content/invalid
   request/quota/unsupported errors are not retried. If `Retry-After` exceeds
   the configured maximum wait, fail with `rate_limit` instead of retrying
   early.
7. Once any semantic event (text, reasoning, tool call) has been yielded,
   never retry or switch candidate; surface the error.
8. Record attempt facts and update breaker/health state.

Cancellation aborts queued permits, active fetch, stream reads, backoff
sleeps, batch polling, and fallback selection. `AbortError` is propagated, not
wrapped as a retryable error.

Per-connection policy defaults are bounded and documented. Circuit breaker
state is process-local per connection: closed -> open after threshold
consecutive retryable failures -> half-open after cooldown with limited
probes -> closed on success or open on failure. A `provider check --live`
probe may bypass breaker fast-fail explicitly and never changes routing policy
silently.

## 5. Model gateway routing and fallback

- A role resolves to its ordered candidate profiles. Explicit `--model` or
  `/model` selects one profile; it does not inherit role fallback unless the
  selected profile is also configured as a role chain.
- Before a request, candidates are filtered by required capabilities, input
  modalities, context-window fit (known window and token estimate/count), cost
  or remaining budget constraints, and breaker state. Deterministic config
  order breaks ties; no random routing.
- The first eligible candidate executes. On a pre-output retryable failure or
  provider `context_length`/capability rejection, the gateway may try the next
  eligible candidate. Exhausting candidates returns one sanitized aggregate
  error carrying the attempt trace; it does not leak provider bodies.
- After a candidate produces a successful semantic response, it is pinned for
  the rest of that Run so multi-step tool loops, prompt caching, and opaque
  provider state stay coherent. If its next call fails before any semantic
  event, configured fallback may switch candidates for that call; foreign
  provider metadata is stripped as in section 3.3. A failure after semantic
  output is terminal for the call/run; there is no silent switch.
- Each new Run resolves again (unless resumed state requires the recorded
  profile/model). Session resume validates recorded profile, provider, and
  model; mismatch fails unless `--force`, consistent with existing resume
  semantics. Attempt traces are additive session facts, bounded, and tolerant
  of old sessions.
- Attempt trace records candidate profile, connection, adapter, model, outcome
  category/status, retry/fallback decision, wait, bounded request id, latency,
  and usage/cost when reported. Traces are surfaced by diagnostics/stream
  output where bounded and never include prompts, response bodies, or headers.

## 6. Credentials, security, and diagnostics

- Resolution per connection: explicit environment variable named by
  `apiKeyEnv` (or adapter default when omitted), then OS keychain account for
  the connection name, then fail with `credential` error. Precedence is
  deterministic and reported by `provider auth status`/`provider check`
  without revealing values.
- Keychain backends: Windows Credential Manager, macOS Keychain, Linux Secret
  Service through an OS-native or optional backend. No plaintext file cache
  or config fallback. Missing/locked backend reports a clear credential error
  and never silently degrades.
- `mini-agent provider auth set <connection>` reads the secret from a hidden
  TTY prompt or stdin only (never argv), writes the keychain account, and
  clears memory where practical; `delete` is idempotent; `status` lists source
  availability only.
- Base URLs require HTTPS except explicit loopback HTTP for local endpoints;
  userinfo in URLs is rejected; redirects are refused by default so auth
  headers are never forwarded cross-origin. Non-auth custom headers follow the
  reserved-header and control-character rules.
- Live diagnostics (`--live`) are explicit manual network calls, never run in
  CI, use bounded minimal requests, and sanitize all output. Offline
  diagnostics validate schema, credential availability, capabilities, and
  configuration without network.

See [provider-threat-model.md](./provider-threat-model.md) for threats and
required mitigations.

## 7. Adapters

Built-in adapter ids: `openai-compatible` (Chat Completions, including Azure
and local compatible variants), `anthropic` (Messages API),
`openai-responses`, and `google-gemini` (generateContent /
streamGenerateContent). Programmatic custom adapters register through
`@mini-agent/providers`; config never loads arbitrary JavaScript modules.
Every adapter implements the full normalized contract and capability
descriptor; unsupported upstream capabilities are declared false and rejected
preflight, not hidden.

Cross-adapter capability notes (normative):
- Reasoning signatures/items and opaque metadata round-trip only within the
  originating adapter; switching adapters omits foreign metadata.
- Embeddings and batch are exposed by adapters whose upstream API provides
  them; unsupported combinations fail preflight with `unsupported_capability`.
- Token counting reports provider-exact counts when available; otherwise the
  descriptor marks `estimated` and uses the documented estimator with that
  label.
- Structured outputs use normalized JSON Schema; adapter-specific strictness
  differences are either mapped or reported as unsupported for that schema.

## 8. CLI and public API

Every capability has a typed public API in `@mini-agent/providers` and a
scriptable CLI surface:
- `mini-agent provider list [--output-format text|json]`
- `mini-agent provider check [profile|connection] [--live] [--capability ...]`
- `mini-agent provider models [connection] [--live]`
- `mini-agent provider auth set|delete|status <connection>`
- `mini-agent provider embed --model <profile> ...`
- `mini-agent provider batch submit|status|list|cancel|download ...`

Batch download writes only to an explicit destination directory with safe
generated names, no symlink following, bounded total bytes, and no overwrite
of existing files. All CLI outputs are redacted and use stable exit codes
(success, validation/credential failure, live/network failure).

## 9. Stage handoff

Stage 0 freezes this contract, the stage plan, threat model, conformance
matrix, ADR-0023, and glossary terms. Stage 1 implements the neutral contracts
and persistence; Stage 2 the transport/resilience pipeline; Stage 3 config,
registry, credentials, and diagnostics; Stages 4–7 the four adapters; Stage 8
the gateway and full CLI; Stage 9 hardening; Stage 10 docs, live evidence, and
the 0.3.0 release. See [provider-stage-plan.md](./provider-stage-plan.md).