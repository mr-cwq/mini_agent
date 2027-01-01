# mini-agent

A production-minded, from-scratch multi-agent coding agent.

> **Status: v0.3.0 in development (Provider Gateway).** The latest release is
> 0.2.0 (Delegation Engine). Provider-neutral contracts, transport/resilience,
> configuration/credentials, the OpenAI-compatible, Anthropic Messages,
> OpenAI Responses, and Google Gemini adapters, model gateway routing/fallback,
> run budgets, attempt traces, custom adapter API, and embed/batch CLI are
> implemented; hardening and the 0.3.0 release remain in progress. See
> [docs/releases/0.2.0.md](docs/releases/0.2.0.md) for the last release and
> [docs/design/provider-gateway.md](docs/design/provider-gateway.md) /
> [docs/design/provider-stage-8.md](docs/design/provider-stage-8.md) for the
> provider platform contract.

## Why

Coding agents combine a tool loop, context management, permissions, and
orchestration. mini-agent builds those pieces in the open as a long-term,
maintainable TypeScript project, without an agent framework.

## Requirements

- Node.js >= 26
- `bash` on `PATH` (Git Bash on Windows)
- `pnpm` >= 12 only when building from source
- `ripgrep` (`rg`) is optional; `grep` falls back to a built-in scanner

## Install

Download the release tarball (`mini-agent-0.2.0.tgz`) from the GitHub Releases
page and install it with npm:

```bash
npm install --global ./mini-agent-0.2.0.tgz
mini-agent --version
```

The tarball bundles the internal packages. npm installs the public runtime
dependencies (`commander`, `ink`, `react`). No private registry is required.

## Quick start

Create `.mini-agent/config.json` in your project:

```json
{
  "providers": {
    "deepseek": {
      "adapter": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "dialect": "deepseek"
    }
  },
  "models": {
    "main": { "connection": "deepseek", "model": "deepseek-chat" },
    "cheap": { "connection": "deepseek", "model": "deepseek-chat" }
  },
  "roles": {
    "orchestrator": { "candidates": ["main"] },
    "subagent": { "candidates": ["cheap"] },
    "compact": { "candidates": ["cheap"] }
  },
  "permissions": "ask"
}
```

The canonical `providers`/`models`/`roles` shape replaces the legacy inline
`models.<name>.provider` shape, which still loads with a warning; convert an
existing config with `mini-agent provider migrate --scope project --write`.

Then run a headless prompt:

```bash
DEEPSEEK_API_KEY=... mini-agent -p "Explain the structure of this repository" --permission-mode plan
```

Without `-p`, mini-agent starts the interactive terminal UI when both stdin and
stdout are a TTY. See [docs/cli.md](docs/cli.md) for every command and flag.

## Providers

The provider gateway owns connections, credentials, shared transport/resilience
(timeouts, retries before semantic output, rate permits, circuit breaker),
capability negotiation, model discovery, provider operations, and the
run-scoped model gateway: role candidate chains with deterministic
capability/modality/context/budget/health filtering, pre-output fallback and
pinning, run budgets/cost accounting, bounded attempt traces, deterministic
session identity, and an explicit-registry custom adapter API.

| Adapter             | Protocol                                                                                                                                                                        | State       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `openai-compatible` | Chat Completions: `standard`, Azure, `deepseek`, and `openrouter` dialects                                                                                                      | Implemented |
| `anthropic`         | Messages: tools, thinking/signatures, structured output, multimodal, citations, explicit caching, token counting, models, batches                                               | Implemented |
| `openai-responses`  | Responses: streaming items, function tools, reasoning replay, structured output, multimodal, citations, auto caching, embeddings, token counting, models, batches               | Implemented |
| `google-gemini`     | Gemini Developer API: generateContent/stream, tools/history, thought signatures, structured output, multimodal, caching, citations, embeddings, token counting, models, batches | Implemented |

Capability checks fail before network I/O when an adapter or model profile does
not support a request. See
[docs/configuration.md](docs/configuration.md) for connection fields,
[docs/design/provider-conformance.md](docs/design/provider-conformance.md) for
the adapter capability matrix, and `docs/design/provider-stage-*.md` for wire
mappings and live-manual probes.

```bash
mini-agent provider list
mini-agent provider check profile:main
mini-agent provider models --live      # explicit live probe; skipped without credentials
mini-agent provider auth set deepseek  # hidden TTY/stdin credential entry (OS keychain)
mini-agent provider migrate --scope project --write
mini-agent provider embed --model main --input "hello"
mini-agent provider batch submit --model main --input ./batch-items.json
mini-agent provider batch status batch_123 --model main
mini-agent provider batch list --model main --limit 20
mini-agent provider batch cancel batch_123 --model main
mini-agent provider batch download batch_123 --model main --destination ./out
```

Role fallback (`off`/`before-pin`/`always`) and run budgets (`budget` plus
`MINI_AGENT_BUDGET_*` aliases) are configured in `.mini-agent/config.json`; see
[docs/configuration.md](docs/configuration.md) and
[docs/design/provider-stage-8.md](docs/design/provider-stage-8.md) for limits,
attempt-trace output, and safe batch download rules.

## What it does

- Streams a provider-neutral tool loop with retries, step limits, cancellation,
  capability negotiation, and sanitized errors.
- Reads, writes, edits, searches, and runs commands inside a workspace jail.
- Three permission modes: `plan` (read-only), `ask` (approve state changes), and
  `auto` (checkpoint first, then run).
- Takes a run-level checkpoint before the first state-changing call and can
  restore the workspace to it.
- Persists sessions as JSONL, resumes them, and compacts long contexts with a
  structured summary.
- Delegates bounded work to `explore`, `reviewer`, `planner`, and `implementer`
  subagents with budgets, transcripts, and concurrency limits.
- Runs delegation plans through `task_plan` with up to three concurrent read-only
  nodes, exclusive implementers, graph token/time budgets, cancellation, bounded
  graph results, durable records, and explicit `graph resume`.
- Isolates implementers in git worktrees with fresh baselines and archived
  transcripts, then lands changes in order through patch-validated apply with
  per-apply approval, safety checkpoints, conflict evidence, CR-03 recovery, and
  terminal-graph `graph rollback` audit records.
- Makes running graphs observable with bounded dependency digests, diagnostic
  Graph reports, a derived Transcript index artifact, unified graph lifecycle
  events and `graph_result` payloads, stream-json/text output, and a TUI graph
  panel with `/graph list|show|resume` commands.
- Provides explicit offline Graph GC (`mini-agent graph gc`) with dry-run
  inventory, lock-held archive/private-ref purge, optional managed-worktree
  removal, and rollback evidence fail-closed checks; includes failure-injection,
  crash/restart, performance, security, and cross-platform conformance evidence
  plus a live `live-graph` eval scenario.
- Routes models through a run-scoped gateway with ordered candidate chains,
  deterministic capability/modality/context/budget/health filtering, pre-output
  fallback and pinning, sanitized aggregate errors, run token/cost budgets, and
  bounded attempt traces surfaced in sessions and stream-json.
- Ships an Ink TUI with streaming output, a todo panel, approval dialogs, slash
  commands, the graph panel, and a status bar.

## Configuration

Configuration layers, from lowest to highest precedence:

1. `~/.config/mini-agent/config.json`
2. `<project>/.mini-agent/config.json`
3. `MINI_AGENT_*` environment variables
4. CLI flags

Secrets are resolved from the environment variable named by `apiKeyEnv` or the
OS keychain (`mini-agent provider auth set`), never from config files. See
[docs/configuration.md](docs/configuration.md) for the full reference.

## Supported platforms

| Platform | Tier        | Notes                                                      |
| -------- | ----------- | ---------------------------------------------------------- |
| Linux    | First-class | Tested on `ubuntu-latest` in CI.                           |
| Windows  | First-class | Tested on `windows-latest`; the shell tool needs Git Bash. |
| macOS    | Best-effort | Expected to work, but not covered by CI.                   |
| Other    | Unsupported | No guarantee; only Linux and Windows are tested.           |

Windows cannot create symlinks without privileges and does not expose Unix file
modes. Tests that require either are skipped on Windows; Linux mode and
relative symlink behavior runs on `ubuntu-latest`, while Windows path safety,
tree-metadata symlink rejection, and cleanup retry bounds run on
`windows-latest`. That is a documented capability boundary, not a claim that
the behavior is verified there.

## Known limitations

- MCP, hooks, `web_fetch`, and learned memory are not implemented. The
  Anthropic Messages adapter is implemented (`adapter: "anthropic"`; see
  [docs/design/provider-stage-5.md](docs/design/provider-stage-5.md));
  `openai-compatible` supports standard, Azure, DeepSeek, and OpenRouter
  dialects; the OpenAI Responses adapter is implemented
  (`adapter: "openai-responses"`; see
  [docs/design/provider-stage-6.md](docs/design/provider-stage-6.md)) with
  automatic prompt caching only (explicit cache breakpoints are unsupported);
  the Google Gemini adapter is implemented (`adapter: "google-gemini"`; see
  [docs/design/provider-stage-7.md](docs/design/provider-stage-7.md)) with
  `cachedContent` references, automatic caching only (explicit cache
  breakpoints unsupported), inline/file media only (URL/artifact media and
  `n > 1` unsupported), and `parallelToolCalls:false` rejected.
- Model gateway budgets apply only to run-scoped gateway streaming calls
  (`provider embed`/`provider batch` are unbudgeted). Attempt traces are bounded
  sanitized audit facts (no prompts/bodies/headers); text/TUI show anomalies
  only while stream-json emits full traces. Batch downloads require an explicit
  destination (new with real ancestors or empty real directory), write fixed
  `manifest.json`/`results.jsonl` exclusively without following symlinks, never
  overwrite, and treat downloaded result content as untrusted provider output;
  no new live eval scenarios are added (Stage 8 CI stays offline).
- Delegation apply has no automatic conflict resolution, and rollback is an
  explicit terminal-graph audit action; Graph GC is explicit dry-run/apply
  (`graph gc`), never automatic, preserves preserved worktrees unless
  `--include-worktrees` is passed, and leaves unrecorded orphans untouched as
  warnings. Purged plans keep session records but their archive/ref pointers may
  be gone, and rollback then fails closed with `rollback_evidence_missing`.
  Dependency digests are untrusted data, not an injection-proof boundary, and
  secret redaction remains heuristic.
- The TUI graph panel and `/graph list`/`show` are read-only projections of the
  active session; `/graph resume <planId> [--cancel]` runs on the active session
  with the shared Run lock, validation, approval, and cancellation semantics.
  There is no transcript viewer, TUI rollback, TUI GC command, or TUI `--session`
  selector.
- The workspace jail is path enforcement, not an OS sandbox. The catastrophic
  command deny list is defense in depth, not a sandbox claim.
- `plan` mode is the default for non-interactive runs. Runs without a TTY have
  no approver, so state-changing calls are denied.
- Windows symlink creation still requires privileges; worktree isolation rejects
  tracked symlinks from git tree metadata there. macOS is best-effort and not
  CI-covered.

Troubleshooting:

- `bash was not found`: install Git Bash and make sure `bash` is on `PATH`, or
  set `BASH` to the executable.
- `grep` is slow: install ripgrep and put `rg` on `PATH`.
- Interactive mode refuses to start: use `-p` when stdin or stdout is not a TTY.
- A run was blocked in `plan` mode: pass `--permission-mode ask` or `auto`.

## Documentation

- [docs/cli.md](docs/cli.md) — commands, flags, output formats, slash commands
- [docs/configuration.md](docs/configuration.md) — configuration and environment
- [docs/architecture.md](docs/architecture.md) — modules, run lifecycle, extension points
- [docs/design/provider-gateway.md](docs/design/provider-gateway.md) — provider gateway contract and stages
- [docs/design/provider-stage-8.md](docs/design/provider-stage-8.md) — model gateway routing/fallback, budgets, traces, custom adapters, and embed/batch CLI
- [docs/design/provider-conformance.md](docs/design/provider-conformance.md) — adapter capability matrix and test layers
- [docs/design-baseline.md](docs/design-baseline.md) — agreed design decisions
- [docs/adr/](docs/adr/) — architecture decision records
- [GLOSSARY.md](GLOSSARY.md) — domain vocabulary
- [CONTRIBUTING.md](CONTRIBUTING.md) — development, eval, and release process

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm lint
pnpm build
pnpm test:crash    # built-CLI crash/restart suite; run after build
pnpm eval          # deterministic offline eval suite
pnpm eval:live     # manual live scenarios; never part of CI
```

The eval suite is described in [CONTRIBUTING.md](CONTRIBUTING.md).

### Live evals

The live suite is manual. It never runs in CI, is not part of `pnpm test`, and
is never selected by `pnpm eval`; only `pnpm eval:live` runs it. It expects an
OpenAI-compatible chat-completions endpoint with tool calling; the defaults
target DeepSeek.

| Variable                 | Default                    | Purpose                                     |
| ------------------------ | -------------------------- | ------------------------------------------- |
| `MINI_AGENT_API_KEY_ENV` | `MINI_AGENT_API_KEY`       | Name of the variable holding the credential |
| `MINI_AGENT_BASE_URL`    | `https://api.deepseek.com` | OpenAI-compatible base URL                  |
| `MINI_AGENT_MODEL`       | `deepseek-chat`            | Model id sent to the provider               |

```bash
export MINI_AGENT_API_KEY=...   # or point MINI_AGENT_API_KEY_ENV elsewhere
pnpm eval:live
pnpm eval:live --scenario live-graph   # EVAL-02 fixed-plan graph
```

Without the credential, `pnpm eval:live` prints which environment variable is
missing and exits 0 without making a network call. Live results print to the
terminal; no key or provider response body is written to the repository.

## Roadmap

| Milestone | Scope                                                                                                                 | State       |
| --------- | --------------------------------------------------------------------------------------------------------------------- | ----------- |
| M1        | Read-only loop, providers, read tools, headless CLI, sessions, CI                                                     | Done        |
| M2        | Write tools, approvals, checkpoints, basic TUI                                                                        | Done        |
| M3        | Subagents, compaction, `--resume`, repo map, slash commands                                                           | Done        |
| M4        | Prepared tools, one Run recorder, one Session reader, one workspace walker                                            | Done        |
| M5        | Eval suite, self-contained packaging, docs, cross-platform hardening, 0.1                                             | Done        |
| v0.2.0    | Delegation Engine: protocol, scheduler, durability, isolation, apply, observability, hardening                        | Done        |
| v0.3.0    | Provider Gateway: contracts, transport/resilience, config/credentials, adapters, routing/fallback, hardening, release | In progress |

## License

MIT
