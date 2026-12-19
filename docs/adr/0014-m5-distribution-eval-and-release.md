# ADR-0014: Self-contained distribution, eval gating, and the 0.1 release

- Status: accepted; extended by [ADR-0023](0023-provider-gateway-boundary.md) for the v0.3.0 Provider Gateway and deferred adapters
- Date: 2026-12-16
- Implementation: M5 productionization (eval suite, CLI packaging, release
  workflow, documentation, cross-platform hardening).

## Context

Through M4, mini-agent is a private four-package pnpm monorepo with no
distribution path. Every package is version `0.0.0`; the changesets in
`.changeset/` have never been consumed; `pnpm pack:check` only proves that
tarballs can be produced. Those tarballs cannot be installed on their own
because they depend on internal packages through `workspace:*`, which resolves
to a nonexistent registry package outside the monorepo.

Testing is also inward-looking. Unit and integration tests cover modules, but
nothing guards cross-module behavior as a product: plan mode refusing writes,
approvals, checkpoint restore, retries, cancellation, compaction and resume,
delegation limits, and session tolerance are each tested in isolation. There is
no artifact-level proof that the binary a user installs works.

M5 must make 0.1 installable, verifiable, documented, and releasable without
adding product features or publishing to a registry. This ADR records the
choices that are expensive to reverse and that a future reader would otherwise
question.

## Decision

### One self-contained CLI artifact

- Distribution is a single tarball produced from `apps/cli`. The internal
  workspace packages are inlined at build time, and prompt files are copied
  into the CLI package so the existing prompt loader keeps working from the
  installed location.
- Internal packages move out of the published runtime dependency list because
  they are no longer resolved at install time. `commander`, `ink`, and `react`
  stay ordinary dependencies and are installed by npm.
- The four packages remain separate source modules. They are not independently
  distributed units; only the CLI is.
- The artifact is verified the way a user consumes it: install the tarball in a
  clean directory on Windows and Linux, run `--version` and `--help`, then run
  a headless `-p` prompt against a local mock OpenAI-compatible server. The
  mock server keeps the model path real without network access or credentials.

### Two eval layers with different trust

- An `evals/` private workspace package owns fixture repositories, scripted
  providers, semantic assertions, selected golden expectations, and the
  `pnpm eval` entry point.
- The offline suite covers 12 cross-module scenarios. It is deterministic, runs
  in CI on Linux as its own job, must finish within two minutes, never retries,
  and treats any flake as a bug.
- The live suite covers 5 scenarios against DeepSeek. It requires credentials,
  runs manually (`pnpm eval:live`), must finish within fifteen minutes, and is
  not a CI gate. Results are evidence for the release checklist, not a score.
- Assertions are semantic: tool-call sequences, file contents, permission
  outcomes, session records, and delegation envelopes. Golden expectations are
  limited to stable structures and strip timestamps, absolute paths, and
  session ids. Byte-for-byte transcript comparison is rejected because it
  couples the suite to formatting and platform path separators.

### Tag-triggered release, no registry

- All four packages form one Changesets `fixed` group. A version PR produces
  `0.1.0` and generated CHANGELOGs; release notes are committed in
  `docs/releases/0.1.0.md`.
- A maintainer pushes `v0.1.0` manually. A tag-triggered workflow checks that
  the tag matches the package version, verifies, builds, packs, writes
  `SHA256SUMS`, and creates a normal GitHub Release with the tarball, checksums,
  and notes.
- Nothing is published to npm or any other registry. Installation is from the
  downloaded tarball.

### Explicit platform tiers

- Windows and Linux are first-class and tested in CI.
- macOS is best-effort and untested; no macOS runner is added.
- Nine tests remain skipped on Windows because they require symlink creation or
  Unix file modes. The capability boundary is documented, and three
  Windows-runnable equivalents cover path case comparison, CRLF session files,
  and a missing Git Bash.

## Alternatives considered

- **Four tarballs plus an install script.** Preserves package boundaries but
  makes the user reason about version alignment and installation order.
- **A private registry.** Adds authentication to installation and a service to
  maintain without improving what 0.1 is meant to prove.
- **Publishing publicly.** Excluded by the owner decision of 2026-12-14.
- **Golden JSONL as the primary assertion.** Catches every output change, but
  fails on timestamps, ids, and Windows path separators, so it would be
  disabled or regenerated constantly.
- **Live evals in CI.** Would put credentials and nondeterminism behind the
  release gate. The offline suite is the gate; live runs are release evidence.
- **Adding macOS CI.** The private-repository runner cost is high, and the
  packed-artifact smoke already covers the real installation path on two
  operating systems.
- **Coverage thresholds in 0.1.** The critical-module boundary is undefined and
  thresholds invite tests written for the number. Coverage stays informational.

## Consequences

- Users install one file with no private-registry setup; the trade-off is a
  larger tarball and a build step that must keep inlining complete.
- The published CLI manifest has no internal dependencies, so a missing inline
  shows up as a runtime import error in the packed-artifact smoke rather than
  at build time. That smoke is mandatory.
- Eval failures are actionable by scenario. Adding a scenario means adding a
  fixture and assertions, not touching product code.
- The eval suite deliberately duplicates some unit-test coverage at a higher
  level. That duplication is the point: it guards behavior across modules.
- The Windows symlink and mode gaps stay visible instead of being papered over
  with unstable tests.
- Release steps are explicit and reviewable: version PR, notes file, manual
  tag, CI-produced artifact.
