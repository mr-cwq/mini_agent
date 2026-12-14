# Contributing

## Prerequisites

- Node.js >= 26
- pnpm >= 12
- ripgrep (`rg`) is optional; the `grep` tool falls back to a built-in scanner
- Git Bash on Windows

## Setup

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## Repository layout

- `apps/cli` — the `mini-agent` binary
- `packages/core` — agent loop, context, permissions, tool registry, subagents
- `packages/providers` — model provider interface and adapters
- `packages/tools` — built-in tools

## Rules

- Every architecture or protocol change needs an ADR in `docs/adr/`.
- Domain terminology goes into `GLOSSARY.md`.
- Keep the agent loop provider-independent; wire formats belong in `providers`.
- Tool I/O must stay inside the workspace. Reject path escapes with a clear error.
- No real network access in tests; use the fake provider and fixture repositories.
- New behavior needs a test. Bug fixes need a regression test.
- A pull request is done only when typecheck, lint, tests, and build pass on
  Windows and Linux.

## Commits and pull requests

- Conventional commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`.
- Short-lived `feat/*` branches, squash merge into `master`.
- Include a changeset (`pnpm changeset`) when a publishable package changes.
- Describe the user-visible outcome and how you verified it.

## Releases

Maintainers run `pnpm version-packages` and `pnpm release` through Changesets.
