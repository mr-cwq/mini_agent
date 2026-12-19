# Contributing

## Prerequisites

- Node.js >= 26
- pnpm >= 12
- `bash` on `PATH` (Git Bash on Windows)
- ripgrep (`rg`) is optional; the `grep` tool falls back to a built-in scanner

## Setup and verification

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:crash
pnpm eval
pnpm pack:check
pnpm smoke:packed
```

`pnpm smoke:packed` builds, packs, installs the tarball into a clean temporary
prefix, and runs it against a local mock OpenAI-compatible server. It needs
registry access for the public runtime dependencies and makes no model request.

- `pnpm test` runs unit and integration tests with the fake provider.
- `pnpm test:crash` runs the built-CLI crash/restart suite against a local mock
  provider; run `pnpm build` first. CI runs it after Build, and release
  verification includes it.
- `pnpm eval` builds the product and runs the deterministic offline eval suite.
- `pnpm eval:live` runs the live scenarios against a real OpenAI-compatible
  provider. It is manual and never part of CI or `pnpm test`. Without the
  credential named by `MINI_AGENT_API_KEY_ENV` (default `MINI_AGENT_API_KEY`)
  it prints that variable and exits 0. See the Live evals section of the
  [README](README.md#live-evals) for the environment variables.

A pull request is done only when lint, typecheck, tests, build, crash/restart
tests, and the offline eval pass on Windows and Linux.

## Repository layout

- `apps/cli` — the `mini-agent` binary, TUI, runtime assembly, and Run recording
- `packages/core` — agent loop, execution context, permissions, sessions,
  compaction, checkpoints, delegation, subagents
- `packages/providers` — provider interface, OpenAI-compatible adapter, fake
  provider
- `packages/tools` — built-in tools and the workspace jail
- `evals` — private fixture eval suite; not part of the product build

Architecture and extension points are described in
[docs/architecture.md](docs/architecture.md).

## Rules

- Every architecture or protocol change needs an ADR in `docs/adr/`.
- Domain terminology goes into [GLOSSARY.md](GLOSSARY.md).
- Keep the agent loop provider-independent; wire formats belong in `providers`.
- Tool I/O must stay inside the workspace. Reject path escapes with a clear
  error.
- No real network access in tests; use `FakeProvider`, a local mock server, and
  fixture repositories.
- New behavior needs a test. Bug fixes need a regression test.
- Test public behavior, not private structure. Prefer the seams recorded in the
  design baseline and ADRs.

## The eval suite

The offline suite is the cross-module behavior gate. A scenario is a fixture
repository plus a scripted provider and a set of assertions.

- Fixtures live under `evals/fixtures/<name>/` and are copied to a temporary
  workspace for each run.
- Scenarios live under `evals/src/scenarios/` and are registered in
  `evals/src/scenarios/index.ts`.
- Most scenarios drive `runAgent` or the CLI Run interface; configuration and
  session-format scenarios exercise `loadConfig` and the Session reader
  directly. The installed binary path is exercised by installing the packed
  artifact and running it against a local mock provider.
- Assertions are semantic: event order, tool-call sequences, file contents,
  permission outcomes, session records, and delegation envelopes.
- Golden expectations cover stable structures only. Timestamps, ids, and the
  workspace path are stripped before comparison. Refresh an intentional change
  with `pnpm eval --update`.
- The offline suite is deterministic and does not retry. A flake is a bug.
- Live scenarios are marked `live: true`, require provider credentials, and run
  only through `pnpm eval:live`. They assert hard outcomes (file contents,
  shell results, delegation status, completed reason), not model quality, and
  they leave the repository clean by mutating only their temporary fixture
  copy.

Run one scenario by name:

```bash
pnpm eval --scenario harness-smoke
```

## Commits and pull requests

- Conventional commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`,
  `chore:`.
- Short-lived `feat/*` branches, squash merge into `master`.
- Include a changeset (`pnpm changeset`) when a publishable package changes.
- Describe the user-visible outcome and how you verified it.
- Link the issue or spec the pull request implements.

## Supported platforms

| Platform | Tier        | Guarantee                                                   |
| -------- | ----------- | ----------------------------------------------------------- |
| Linux    | First-class | Full CI on `ubuntu-latest`.                                 |
| Windows  | First-class | Full CI on `windows-latest`; the shell tool needs Git Bash. |
| macOS    | Best-effort | Expected to work; not covered by CI.                        |
| Other    | Unsupported | No guarantee; only Linux and Windows are tested.            |

Windows cannot create symlinks without privileges and has no Unix file-mode
semantics. Tests that depend on either stay skipped on Windows. Each skip
carries a comment pointing at this boundary. Do not “fix” them by weakening the
assertion; add a platform-independent equivalent instead.

Path comparisons are case-insensitive on Windows and exact elsewhere. Session
JSONL accepts both LF and CRLF endings.

## Release process

Releases are private: there is no npm or registry publish. Internal packages
form one Changesets `fixed` group, so all four versions move together.

1. Merge every ticket for the milestone.
2. Run `pnpm changeset` for anything still missing, then
   `pnpm version-packages` on a `chore: release <version>` branch.
3. Write user-facing notes at `docs/releases/<version>.md`, including known
   limitations and whether the live eval ran.
4. Merge the version PR after CI passes.
5. A maintainer pushes the version tag (`v<version>`) manually.
6. The tag-triggered release workflow verifies that the tag matches
   `package.json`, runs verification, packs the CLI, writes `SHA256SUMS`, and
   creates the GitHub Release with the tarball, checksums, and notes.

The workflow publishes no registry package. If a release fails, fix the cause
and move the tag; do not publish from a maintainer machine.
