import { defineConfig } from "tsdown";

export default defineConfig({
  // Inline the internal workspace packages so the published CLI has no
  // runtime import of @mini-agent/*. The public dependencies stay external.
  noExternal: [/^@mini-agent\//],
  copy: [
    {
      // Prompt markdown is read at runtime relative to dist/index.mjs.
      from: "../../packages/core/prompts/*.md",
      to: "prompts",
    },
  ],
});
