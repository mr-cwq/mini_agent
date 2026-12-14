# mini-agent Design Baseline

Status: agreed 2026-12-14. This document captures the decisions that the
implementation must follow. Changes to architecture or protocol require an ADR.

## 1. Positioning

- Production-grade, long-term maintained multi-agent coding agent.
- CLI first; optional web/IDE surfaces later.
- From-scratch agent loop and orchestration (no LangGraph/CrewAI/AutoGen).
- Public repository, MIT license, English documentation.
- Every milestone must be CI-green, demoable, documented, and shipped with a changeset.

## 2. Stack and repository shape

- Node `>=26` (LTS), TypeScript strict, ESM, pnpm 12.
- Monorepo:

```
apps/cli                 -> package name: mini-agent
packages/core            -> @mini-agent/core: loop, context, permissions, tool registry, subagents, prompts
packages/providers       -> @mini-agent/providers: LLMProvider + OpenAI-compatible implementation + fake provider
packages/tools           -> @mini-agent/tools: built-in tools
```

- TypeScript project typecheck, tsdown builds, vitest tests, Biome lint/format,
  zod validation, Changesets releases.
- Trunk-based development: protected `main` (currently `master`), short-lived
  `feat/*` branches, pull requests, squash merges, conventional commits.
- Architecture/protocol changes require an ADR in `docs/adr/`; domain terms live
  in `GLOSSARY.md`.

## 3. Protocol

- Only wire format for v1: OpenAI Chat Completions with streaming and `tool_calls`.
- `baseURL`, API key env var, model, and extra headers are configurable.
- Development endpoint: DeepSeek via its OpenAI-compatible API.
- Internal model is provider-independent: `Message { role, parts }` where parts
  are text, tool call, or tool result.
- Normalized event stream: `text_delta`, `tool_call_*`, `tool_result`, `usage`,
  `approval_requested`, `approval_resolved`, `todo_updated`,
  `checkpoint_created`, `error`, `compaction`, `subagent_event`, `done`.
- `LLMProvider.stream(request): AsyncIterable<ProviderEvent>` is the only model entry point.
- Termination: no tool calls, `max_steps` (default 50), user cancellation,
  budget exhaustion, unrecoverable provider error.
- Retries: 429/5xx/timeouts retried with exponential backoff and jitter,
  honoring `Retry-After`, at most 3 attempts; tool failures become `is_error`
  tool results rather than loop crashes.
- Prompts live as versioned `.md` files under `packages/core/prompts/`, never as
  scattered string literals.

## 4. Tools

- Interface: `Tool { name, description, inputSchema(zod), readOnly, execute(args, ctx) }`.
- v1 tools: `read_file`, `write_file`, `edit_file`, `list_dir`/`glob`, `grep`
  (ripgrep when available, built-in fallback), `shell`, `todo_write`, `task`.
- Deferred: `web_fetch`/`web_search`, `apply_patch`, LSP diagnostics, interactive commands.
- Read-only tool calls in one assistant message run concurrently (max 4);
  write and shell calls run serially.
- Oversized output is truncated; shell output is retained on disk up to 10 MB
  per stream, pruned after 7 days or 100 MB total, after redacting known secret
  values. The model receives head, tail, and the paths.
- On Windows, `shell` uses Git Bash; working directory is jailed, timeouts and
  output caps apply, and no TTY is provided.

## 5. Permissions and safety

- Modes: `plan` (read-only), `ask` (writes/commands require approval), `auto`
  (automatic, checkpoint first).
- Approval scopes: once, session, workspace-persistent, deny. Rules match an
  exact workspace path (shared by file tools), an exact command, or one tool,
  and persist locally in `.mini-agent/permissions.json`.
- Non-interactive runs must specify the mode explicitly; default is `plan`.
- All paths are realpath-normalized; paths escaping the workspace (including
  symlink escapes) are rejected.
- Child processes get a filtered environment; known secrets are redacted from output.
- One run-level file-snapshot checkpoint before the first state-changing call
  under `.mini-agent/checkpoints/`; it honors the root `.gitignore` and excludes
  secret-like files and oversized files. `auto` fails closed if a complete
  snapshot cannot be taken. Restore returns the whole workspace to the
  checkpoint and takes a safety checkpoint first, so the user's git history is
  never rewritten.
- Catastrophic-command deny list is defense in depth, not a sandbox claim.

## 6. Multi-agent model

- The orchestrator spawns subagents through the `task` tool.
- Subagents get a fresh context and a filtered tool set.
- Built-in types: `explore`, `reviewer`, `planner` (read-only), `implementer` (writable).
- Only read-only subagents may run in parallel; writable subagents are serialized.
- Maximum nesting depth 1, concurrency 3, per-subagent token/time budget.
- Result contract: `{ summary, findings[], files_touched?, next_steps? }`;
  budget exhaustion returns partial results with `status: budget_exceeded`.
- Cancellation propagates through AbortSignal; transcripts are persisted.

## 7. Context and persistence

- Token accounting from provider usage with an estimation fallback.
- Automatic compaction at 80% of the budget, using a cheap model to produce a
  structured summary.
- Sessions persist as JSONL under `.mini-agent/sessions/`; `--resume` replays them.
- `AGENTS.md` and `CLAUDE.md` load at startup.
- Retrieval is glob + grep + repo map. No vector store in v1; learned memory later.

## 8. CLI and configuration

- Ink TUI plus `-p/--print` headless mode and `--output-format text|json|stream-json`.
- Slash commands: `/help /model /permissions /compact /resume`.
- Approval dialogs default to deny; `Esc` denies and `Ctrl+C` denies during
  approval or cancels the run during streaming.
- Ctrl+C aborts the current tool but keeps the session.
- Configuration layers: global `~/.config/mini-agent/config.json` < project
  `.mini-agent/config.json` < `MINI_AGENT_*` environment variables < CLI flags.
- Model profiles and role mapping (`orchestrator`, `subagent`, `compact`) point
  at `main` or `cheap` profiles. A reviewer is a subagent type, not a model role.
- Secrets come from environment variables or the OS keychain, never config files.

## 9. Testing and CI

- vitest; pure-logic unit tests for core; scripted fake provider for integration
  tests; fixture repositories with golden JSONL transcripts; `-p` CLI smoke tests.
- CI runs on `ubuntu-latest` and `windows-latest`, Node 26, typecheck + Biome +
  test + build + pack.
- CI never accesses the real network; live smoke tests are env-gated.
- Coverage gates apply only to core critical modules.

## 10. Milestones

| Milestone                  | Scope                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| M1 Read-only loop          | Scaffold, core loop, OpenAI-compatible + fake providers, read-only tools, `-p`, streaming, session persistence, config, CI |
| M2 Writes and safety       | Write tools, permission modes + approval UI, checkpoints/restore, basic TUI, `todo_write`                                  |
| M3 Multi-agent and context | `task` and four subagent types, compaction, `--resume`, repo map, slash commands, subagent transcripts                     |
| M4 Productionization       | Fixture eval suite, 0.1 packaging/release, README/CONTRIBUTING/architecture docs, cross-platform hardening                 |

M1 Definition of Done:

1. `pnpm build`, `pnpm test`, `pnpm typecheck` green on Windows and Linux CI.
2. `mini-agent -p "..." --permission-mode plan` on a fixture repo uses only
   read-only tools, streams, exits 0, and writes a session file.
3. Fake-provider integration tests cover multi-turn tool pairing, tool error
   feedback, 429 retries, `max_steps`, and stream cancellation.
4. In `plan` mode every write attempt is rejected with a clear tool result
   (covered by a test).
5. Configuration validation errors are readable; `--help` and `--version` work.

## 11. Release

- Publish `mini-agent@0.0.1` immediately after M1 (README marked experimental)
  to reserve the package name, then release `0.x` through Changesets.

## 12. Deferred to v1.1 / v2

MCP client (stdio then HTTP/SSE), hooks, `web_fetch`, Anthropic/Responses
adapters, learned memory, skills/plugins, worktree isolation, web UI/IDE,
OpenTelemetry tracing, vector retrieval, larger evaluation suites.
