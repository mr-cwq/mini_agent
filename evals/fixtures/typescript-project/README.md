# TypeScript project fixture

A tiny workspace used by the edit-and-shell verification scenario. The scripted
edit updates `src/greeting.ts`, and `check.mjs` verifies the final content with
Node without contacting the network or installing packages.
