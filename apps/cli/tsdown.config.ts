import { defineConfig } from "tsdown";

export default defineConfig({
  // Inline the internal workspace packages so the published CLI has no
  // runtime import of @mini-agent/*. The public dependencies stay external.
  deps: {
    alwaysBundle: [/^@mini-agent\//],
    // The inlined internal packages bring their own runtime dependencies
    // (zod, ignore, diff, fast-glob). They belong in the bundle too.
    onlyBundle: false,
  },
  copy: [
    {
      // Prompt markdown is read at runtime relative to dist/index.mjs.
      from: "../../packages/core/prompts/*.md",
      to: "prompts",
    },
  ],
});
