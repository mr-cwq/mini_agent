import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_CAPABILITIES,
  ANTHROPIC_MODELS_MAX_ENTRIES,
  ANTHROPIC_MODELS_PAGE_LIMIT,
  ANTHROPIC_MODELS_PATH,
  createAnthropicRoutes,
} from "./anthropic.js";

describe("Anthropic model discovery foundation", () => {
  it("advertises implemented capabilities while leaving later slices off", () => {
    expect(ANTHROPIC_CAPABILITIES.modelListing).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.streaming).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.tools).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.toolChoice).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.parallelToolCalls).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.structuredOutput).toBe(true);
    expect(ANTHROPIC_CAPABILITIES.reasoning).toEqual({
      blocks: true,
      signatures: true,
      summaries: false,
    });
    expect(ANTHROPIC_CAPABILITIES.embeddings).toBe(false);
    expect(ANTHROPIC_CAPABILITIES.batch).toBe(false);
  });

  it("exposes bounded pagination constants", () => {
    expect(ANTHROPIC_MODELS_PATH).toBe("/v1/models");
    expect(ANTHROPIC_MODELS_PAGE_LIMIT).toBe(100);
    expect(ANTHROPIC_MODELS_MAX_ENTRIES).toBe(1_000);
  });

  it("builds the models route beneath the API root and optional prefix", () => {
    expect(createAnthropicRoutes("https://api.anthropic.com/").models()).toBe(
      "https://api.anthropic.com/v1/models",
    );
    expect(
      createAnthropicRoutes("https://proxy.example/anthropic/").models({
        limit: 100,
      }),
    ).toBe("https://proxy.example/anthropic/v1/models?limit=100");
    expect(
      createAnthropicRoutes("https://proxy.example/anthropic").models({
        limit: 100,
        afterId: "claude-opus-4-1",
      }),
    ).toBe(
      "https://proxy.example/anthropic/v1/models?limit=100&after_id=claude-opus-4-1",
    );
    expect(
      createAnthropicRoutes("https://api.anthropic.com").models({
        afterId: "model&x=1",
      }),
    ).toBe("https://api.anthropic.com/v1/models?after_id=model%26x%3D1");
  });
});
