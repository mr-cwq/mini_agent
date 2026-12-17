import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@mini-agent/core": fileURLToPath(
        new URL("./packages/core/src/index.ts", import.meta.url),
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
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [
      "apps/**/*.test.ts",
      "apps/**/*.test.tsx",
      "evals/**/*.test.ts",
      "packages/**/*.test.ts",
    ],
  },
});
