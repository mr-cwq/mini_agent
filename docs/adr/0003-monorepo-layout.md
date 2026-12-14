# ADR-0003: Monorepo layout and toolchain

- Status: accepted
- Date: 2026-12-14

## Context

The project is intended to be maintained long-term and eventually published. The
core loop, providers, tools, and CLI have different dependency needs and release
cadences.

## Decision

Use a pnpm workspace with four packages:

```
apps/cli                 -> mini-agent (user-facing binary)
packages/core            -> @mini-agent/core
packages/providers       -> @mini-agent/providers
packages/tools           -> @mini-agent/tools
```

Toolchain: TypeScript strict, ESM, tsdown builds, vitest tests, Biome lint/format,
zod validation, Changesets releases. Do not create a `shared` package until a
second real consumer needs it.

## Consequences

- Clear seams between the loop, transport, tools, and UX.
- More configuration than a single package, but releases and testing stay isolated.
- The CLI package name `mini-agent` is reserved on npm early.
