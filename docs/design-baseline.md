# mini-agent Design Baseline

Status: agreed 2026-12-14, extended for M5 on 2026-12-16. This document
captures the decisions that the implementation must follow. Changes to
architecture or protocol require an ADR. M5 implementation is tracked in issue
#40 and its sub-issues.

## 1. Positioning

- Production-grade, long-term maintained multi-agent coding agent.
- CLI first; optional web/IDE surfaces later.
- From-scratch agent loop and orchestration (no LangGraph/CrewAI/AutoGen).
- Private repository (owner decision 2026-12-16), MIT license, English
  documentation. Nothing is published to a public registry.
- Every milestone must be CI-green, demoable, documented, and shipped with a changeset.
- Documentation set: README, `docs/architecture.md`, `docs/configuration.md`,
  `docs/cli.md`, and `CONTRIBUTING.md`. ADRs and `GLOSSARY.md` remain the
  sources for decisions and vocabulary.

## 2. Stack and repository shape

- Node `>=26` (LTS), TypeScript strict, ESM, pnpm 12.
- Monorepo:

```
apps/cli                 -> package name: mini-agent
packages/core            -> @mini-agent/core: loop, context, permissions, tool registry, subagents, prompts
packages/providers       -> @mini-agent/providers: LLMProvider + adapters/provider gateway (v0.3.0 extends; ADR-0023) + fake provider
packages/tools           -> @mini-agent/tools: built-in tools
```

- TypeScript project typecheck, tsdown builds, vitest tests, Biome lint/format,
  zod validation, Changesets releases.
- Supported platforms: Windows and Linux are first-class and tested in CI.
  macOS is best-effort and untested. Windows cannot exercise symlink- and
  Unix-mode-dependent guarantees; those tests are skipped there, and the
  boundary is documented rather than hidden.
- Distribution: one self-contained CLI tarball. Internal workspace packages are
  inlined at build time and moved out of the published runtime dependencies;
  `commander`, `ink`, and `react` remain ordinary runtime dependencies.
- Trunk-based development: protected `main` (currently `master`), short-lived
  `feat/*` branches, pull requests, squash merges, conventional commits.
- Architecture/protocol changes require an ADR in `docs/adr/`; domain terms live
  in `GLOSSARY.md`.

## 3. Protocol

- v1 wire format: OpenAI Chat Completions with streaming and `tool_calls`.
  v0.3.0 extends this into a provider gateway with additional adapters and
  capabilities; see [ADR-0023](adr/0023-provider-gateway-boundary.md).
- `baseURL`, API key env var, model, and extra headers are configurable.
- Development endpoint: DeepSeek via its OpenAI-compatible API.
- Internal model is provider-independent: `Message { role, parts }` where parts
  are text, tool call, or tool result (v0.3.0 adds reasoning, multimodal,
  citations, and opaque metadata via ADR-0023).
- Normalized event stream: `text_delta`, `tool_call_*`, `tool_result`, `usage`,
  `approval_requested`, `approval_resolved`, `todo_updated`,
  `checkpoint_created`, `error`, `compaction`, `subagent_event`, `done`
  (v0.3.0 adds reasoning/provider events via ADR-0023).
- `LLMProvider.stream(request): AsyncIterable<ProviderEvent>` is the only model entry point.
- Termination: no tool calls, `max_steps` (default 50), user cancellation,
  budget exhaustion, unrecoverable provider error.
- Retries: 429/5xx/timeouts with exponential backoff and jitter honoring
  `Retry-After` (v0.3.0 moves retry ownership to the provider execution pipeline;
  see ADR-0023); tool failures become `is_error` tool results rather than loop
  crashes.
- Prompts live as versioned `.md` files under `packages/core/prompts/`, never as
  scattered string literals.

## 4. Tools

- Interface: a Tool has exactly one execution shape. A state-changing tool
  declares `prepare(args, ctx)` and returns an approval preview plus an
  executor bound to that prepared state; a read-only or control tool declares
  `execute(args, ctx)`. A tool cannot declare both.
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

- The orchestrator spawns subagents through the `task` tool. Its input is
  `{ type, prompt }`; relevant paths go in the prompt, and budgets come from
  configuration rather than the model.
- Subagents get a fresh context and a filtered tool set. The orchestrator and
  every delegated child Run take one Run execution context for provider and
  model selection, budgets, permissions, approvals, checkpoint, compaction,
  and limits; per-run values (signal, tools, session, system prompt, callbacks,
  and approval attribution) sit beside it.
- Built-in types: `explore`, `reviewer`, `planner` (read-only), `implementer` (writable).
- `explore`, `reviewer`, and `planner` get `read_file`, `list_dir`, `glob`,
  `grep`, and `repo_map`. `implementer` gets the read-only tools plus
  `write_file`, `edit_file`, and `shell`. No subagent gets `todo_write` or
  `task`; the orchestrator owns the todo list and delegation.
- Only read-only subagents may run in parallel; writable subagents are serialized.
- Maximum nesting depth 1, concurrency 3.
- Each subagent has a token and time budget, default 100k tokens and 10 minutes,
  configurable. Exhaustion stops the subagent and returns partial results with
  `status: budget_exceeded`.
- Delegation results are tagged `completed`, `budget_exceeded`, `cancelled`, or
  `error`; non-completed envelopes are tool errors with the partial payload.
- A subagent failure returns a structured error result to the orchestrator; the
  orchestrator decides how to continue.
- Subagents inherit the run's permission mode and approval rules; approvals are
  attributed to the subagent.
- A subagent finishes by calling `submit_result` with
  `{ summary, findings[], files_touched?, next_steps? }`, validated against a
  schema. If it ends without calling it, it gets one reminder, then returns a
  structured error.
- Cancellation propagates through AbortSignal. Each delegation writes its own
  JSONL under `.mini-agent/subagents/<session-id>/<tool-call-id>.jsonl`; the
  parent session records only the `task` call and result.

## 7. Context and persistence

- One session may contain multiple runs that share one message history; each new
  prompt continues the prior messages. `runAgent` accepts initial messages so the
  TUI and `--resume` share the same path.
- Token accounting from provider usage with an estimation fallback.
- Automatic compaction at 80% of the model's context window (configurable;
  default 128k when a profile does not specify one), using the `compact` role to
  produce a structured summary (goal, settled decisions, relevant files, pending
  work, errors). Keep the system prompt, the summary, and the last 6 messages;
  never split a tool call from its result.
- A failed summary aborts the run rather than truncating context silently.
- Compaction records a `compaction` event carrying the summary, the covered
  message count, and the kept messages. `--resume` reconstructs the compacted
  context from that event instead of summarizing again; the original messages
  remain in the JSONL.
- A run returns its final system prompt with its messages so the TUI can carry a
  compaction summary into later runs.
- Sessions persist as JSONL under `.mini-agent/sessions/`. One file has one
  `session_start`, then a `run_start`/`run_end` pair per run. `--resume
  <session-id|path>` loads prior messages, validates the workspace and model
  profile, and refuses on mismatch unless `--force`.
- One Session reader decodes JSONL for resume, listing, and id resolution;
  each candidate file is scanned once, and `SessionStore` only appends.
- Checkpoint snapshots and the repo map share one workspace walker for ignore,
  symlink, cap, and abort policy. Symlinked entries are skipped.
- `AGENTS.md` and `CLAUDE.md` load at startup.
- The repo map is a read-only `repo_map` tool, not automatic prompt injection.
  It scans lazily, caches to `.mini-agent/repo-map.json`, returns a file tree
  plus top-level exported TS/JS symbols (regex-based approximation), respects
  `.gitignore`, excludes `node_modules`, `dist`, and `.mini-agent`, and caps
  output at 2–4k tokens. The system prompt only mentions that the tool exists.
- Retrieval is glob + grep + repo map. No vector store in v1; learned memory later.

## 8. CLI and configuration

- Ink TUI plus `-p/--print` headless mode and `--output-format text|json|stream-json`.
- The CLI Run interface owns Run recording and exposes one flush point. The TUI
  and headless mode pass only view inputs: signal, approver, system, initial
  messages, and an event listener.
- Slash commands: `/help /model /permissions /compact /resume`. They run only
  while idle; unknown commands show help. `/model` and `/permissions` affect
  later runs (roles stay fixed), `/compact` compacts the current conversation,
  and `/resume` replaces it with a loaded session.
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
- M3 test seams: `runAgent` remains the primary integration seam; `Compaction`,
  `SessionStore`, and `RepoMap` get module seams; slash commands and approval
  dialogs are tested through TUI components.
- M4 test seams: `runAgent` verifies prepared tool calls; the CLI Run interface
  verifies recording and flush; `SessionStore.load` and listing verify the
  Session reader; the workspace walker and the checkpoint/repo map outcomes
  verify traversal. The interactive Session and Delegation interfaces become
  seams when those slices land.
- M5 test seams: most eval scenarios run through `runAgent` or the CLI Run
  interface; configuration and session-format scenarios may exercise
  `loadConfig` and the Session reader directly. The packed-artifact smoke
  installs the release artifact and runs a headless `-p` run against a local
  mock OpenAI-compatible server.
- Eval suite: a private `evals/` workspace package owns fixture repositories,
  scripted providers, semantic assertions, selected golden expectations, and
  `pnpm eval --update`. The offline suite covers 12 cross-module scenarios and
  gates CI. The live suite covers 5 scenarios against DeepSeek, requires
  credentials, runs manually, and is not a CI gate.
- Offline eval is deterministic: it does not retry, and any flake is a bug. The
  offline suite must finish within 2 minutes; a live run within 15 minutes.
- CI topology: the `verify` matrix stays on `ubuntu-latest` and
  `windows-latest` (Node 26, typecheck + Biome + test + build + pack); a
  separate `eval` job runs the offline suite on `ubuntu-latest`; a
  packed-artifact smoke installs and runs the tarball on both operating
  systems; a tag-triggered `release` workflow publishes the GitHub Release.
- CI never accesses a real model provider; live evals are env-gated. Registry
  access for dependency installation is allowed.
- Coverage is reported for information only in 0.1. No coverage threshold
  gates CI; thresholds are revisited in v1.1.

## 10. Milestones

| Milestone                  | Scope                                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1 Read-only loop          | Scaffold, core loop, OpenAI-compatible + fake providers, read-only tools, `-p`, streaming, session persistence, config, CI                                |
| M2 Writes and safety       | Write tools, permission modes + approval UI, checkpoints/restore, basic TUI, `todo_write`                                                                 |
| M3 Multi-agent and context | `task` and four subagent types, compaction, `--resume`, repo map, slash commands, subagent transcripts                                                    |
| M4 Architecture hardening  | Prepared tool calls, one CLI Run recording interface, one Session reader, one workspace walker, interactive Session, Delegation runner                    |
| M5 Productionization       | Offline and live eval suites, self-contained CLI tarball and packed-artifact smoke, five-document set, Windows/Linux support matrix, 0.1.0 GitHub Release |

M1 Definition of Done:

1. `pnpm build`, `pnpm test`, `pnpm typecheck` green on Windows and Linux CI.
2. `mini-agent -p "..." --permission-mode plan` on a fixture repo uses only
   read-only tools, streams, exits 0, and writes a session file.
3. Fake-provider integration tests cover multi-turn tool pairing, tool error
   feedback, 429 retries, `max_steps`, and stream cancellation.
4. In `plan` mode every write attempt is rejected with a clear tool result
   (covered by a test).
5. Configuration validation errors are readable; `--help` and `--version` work.

M5 Definition of Done:

1. `master` passes verification on `ubuntu-latest` and `windows-latest`.
2. The offline eval suite passes as its own CI job.
3. The release tarball installs on both operating systems, `--version` and
   `--help` work, and a headless `-p` run against the local mock provider
   completes with exit code 0.
4. README, `docs/architecture.md`, `docs/configuration.md`, `docs/cli.md`, and
   `CONTRIBUTING.md` are complete; README carries no stale milestone status.
5. The support matrix and the Windows capability boundary are documented.
6. All four packages are versioned `0.1.0` and their CHANGELOGs are generated.
7. Tag `v0.1.0` exists and its GitHub Release carries the tarball,
   `SHA256SUMS`, and release notes from `docs/releases/0.1.0.md`.
8. No M5 issue remains open; the M5 parent issue is closed.
9. The live eval suite has been run manually at least once before release. If
   it cannot run, the release notes say so.

## 11. Release

- Not published publicly (owner decision 2026-12-14); no npm publish and no
  registry of any kind.
- All four packages form one Changesets `fixed` group and share one version.
  Existing changesets are `minor`, so `0.0.0` bumps to `0.1.0` in one version
  PR (`chore: release 0.1.0`), together with generated CHANGELOGs.
- The only release artifact is one self-contained CLI tarball. Internal
  workspace packages are inlined at build time, prompts ship as files in the
  CLI package, and internal dependencies leave the published runtime
  dependency list.
- Release notes live in `docs/releases/0.1.0.md` so they are reviewable in the
  repository. The first line states that 0.1 is experimental.
- A maintainer pushes tag `v0.1.0` manually after the version PR merges. A
  tag-triggered workflow verifies the tag matches the package version, runs the
  full verification, builds and packs the artifact, writes `SHA256SUMS`, and
  creates a normal GitHub Release with the tarball, checksums, and notes.
- Installation is documented from the downloaded artifact:
  `npm i -g ./mini-agent-0.1.0.tgz`.

## 12. Deferred to v1.1 / v2

MCP client (stdio then HTTP/SSE), hooks, `web_fetch`, learned memory,
skills/plugins, worktree isolation, web UI/IDE, OpenTelemetry tracing, vector
retrieval, larger evaluation suites, macOS CI, coverage thresholds,
SBOM/provenance/signing, registry publishing, and model-quality scoring in
live evals. The Anthropic and OpenAI Responses adapters deferred here are now
scheduled for v0.3.0 by [ADR-0023](adr/0023-provider-gateway-boundary.md),
together with the full provider gateway program.
