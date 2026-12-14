# mini-agent

A production-grade, from-scratch multi-agent coding agent.

> **Status: experimental (M1).** The API and command-line surface are unstable.
> Do not use this in unattended production workflows yet.

## Why

Coding agents are one of the most interesting applications of LLMs: they combine a
tool loop, context management, permissions, and orchestration. mini-agent builds
those pieces in the open as a long-term, maintainable project.

## Architecture

```
apps/cli                 mini-agent, the user-facing binary
packages/core            agent loop, context, permissions, tool registry, subagents
packages/providers       LLM provider interface, OpenAI-compatible adapter, fake provider
packages/tools           built-in filesystem and search tools
```

Design decisions are recorded in [`docs/adr/`](docs/adr/) and summarized in
[`docs/design-baseline.md`](docs/design-baseline.md). Terminology is defined in
[`GLOSSARY.md`](GLOSSARY.md).

## Requirements

- Node.js >= 26
- pnpm >= 12
- ripgrep (`rg`) on `PATH` is used by the `grep` tool when available; otherwise a
  built-in scanner is used
- Windows: Git Bash on `PATH` (required by the shell tool in M2)

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## Quick start (M1)

Create `.mini-agent/config.json` in your project:

```json
{
  "models": {
    "main": {
      "provider": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "model": "deepseek-chat",
      "apiKeyEnv": "DEEPSEEK_API_KEY"
    }
  },
  "roles": {
    "orchestrator": "main"
  },
  "permissions": "plan"
}
```

Then run:

```bash
DEEPSEEK_API_KEY=... mini-agent -p "Explain the structure of this repository" --permission-mode plan
```

Use `--permission-mode ask` to approve state-changing calls interactively. Runs
without a TTY have no approver, so state-changing calls are denied. `auto` mode
creates a run-level checkpoint before the first state-changing call and refuses
to continue if that checkpoint is incomplete.

Configuration layers, from lowest to highest precedence:

1. `~/.config/mini-agent/config.json`
2. `<project>/.mini-agent/config.json`
3. Environment variables (`MINI_AGENT_*`)
4. CLI flags

Secrets are read from the environment variable named by `apiKeyEnv`, never from
config files.

Model profiles may also include optional `pricing` fields
(`inputPerMillion`, `outputPerMillion`, `currency`) to show cost in the TUI
status bar.

## Interactive TUI

Run `mini-agent` with no `-p` in a terminal to start the Ink TUI:

- streaming transcript, one-line tool summaries, and a todo panel
- approval dialog with the diff or command, defaulting to deny
- status bar with profile, permission mode, tokens, optional cost, and session id
- `Ctrl+C` cancels the current run and keeps the session; `Ctrl+D` exits

## CLI

```
mini-agent -p <prompt> [options]

  --permission-mode <mode>   plan | ask | auto (default: plan)
  --model <profile>          model profile name (default: orchestrator role)
  --output-format <format>   text | json | stream-json
  --session-dir <dir>        session transcript directory
  --no-session               disable session persistence
  --max-steps <n>            maximum agent steps
```

M2 is complete: `write_file`, `edit_file`, `shell`, `todo_write`, approvals,
run checkpoints, and the interactive TUI are available. M3 adds subagents,
context compaction, `--resume`, and slash commands.

### Restoring a checkpoint

Checkpoint ids appear in `[checkpoint] ...` output and in the session transcript.

```bash
mini-agent restore <checkpoint-id> --dry-run
mini-agent restore <checkpoint-id>
```

Restore takes a safety checkpoint first, refuses while a run is active, and
restores the workspace to the run's starting files. Gitignored, secret-like, and
oversized files are not restored; headless restore requires `--force`.

## Roadmap

| Milestone | Scope                                                             |
| --------- | ----------------------------------------------------------------- |
| M1        | Read-only loop: providers, read tools, headless CLI, sessions, CI |
| M2        | Write tools, permission approval UI, checkpoints, basic TUI       |
| M3        | Subagents, context compaction, `--resume`, slash commands         |
| M4        | Evaluation suite, 0.1 release, docs, cross-platform hardening     |

## License

MIT
