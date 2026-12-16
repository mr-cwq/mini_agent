# Live eval fixture

A tiny Node.js project used only by the manual live eval scenarios.

- `src/greeting.mjs` exports a greeting string.
- `src/calculator.mjs` exports arithmetic helpers.
- `src/constants.mjs` holds unrelated configuration.
- `test.mjs` is the test command (`node test.mjs`).

The live suite must never edit this fixture in place; every scenario works on a
temporary copy.
