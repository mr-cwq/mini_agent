import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@mini-agent/core": fileURLToPath(
        new URL("./packages/core/src/index.ts", import.meta.url),
      ),
      // Subpath alias must precede the root alias because Vite matches string
      // aliases by prefix.
      "@mini-agent/providers/testing": fileURLToPath(
        new URL("./packages/providers/src/testing/index.ts", import.meta.url),
      ),
      "@mini-agent/providers": fileURLToPath(
        new URL("./packages/providers/src/index.ts", import.meta.url),
      ),
      "@mini-agent/tools": fileURLToPath(
        new URL("./packages/tools/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    // Real-git worktree/baseline fixtures are slow under parallel Windows runs.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Bound contention from real-git and transcript-heavy suites on high-core hosts.
    maxWorkers: Math.min(8, Math.max(2, availableParallelism() - 1)),
    include: [
      "apps/**/*.test.ts",
      "apps/**/*.test.tsx",
      "evals/**/*.test.ts",
      "packages/**/*.test.ts",
    ],
    // Crash tests need the built CLI and run through `pnpm test:crash`.
    exclude: [...configDefaults.exclude, "apps/**/crash.*.test.ts"],
  },
});
