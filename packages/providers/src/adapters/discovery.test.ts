import { describe, expect, it } from "vitest";
import {
  normalizeProviderDiscoveredModels,
  ProviderDiscoveryError,
} from "./discovery.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODELS,
} from "./types.js";

describe("normalizeProviderDiscoveredModels", () => {
  it("validates, maps known fields, ignores unknown fields, and sorts by id", () => {
    const input = [
      {
        id: "model-b",
        displayName: "Model B",
        contextWindow: 128_000,
        object: "model",
        extra: { ignored: true },
      },
      { id: "model-a", object: "model" },
    ];

    expect(normalizeProviderDiscoveredModels(input)).toEqual([
      { id: "model-a" },
      {
        id: "model-b",
        displayName: "Model B",
        contextWindow: 128_000,
      },
    ]);
    expect(input[0]).toHaveProperty("object", "model");
    expect(input[0]).toHaveProperty("extra");
  });

  it("accepts exactly the maximum number of models and id/display lengths", () => {
    const models = Array.from(
      { length: MAX_PROVIDER_DISCOVERED_MODELS },
      (_, index) => ({
        id: String(index).padStart(4, "0"),
        displayName: "d".repeat(
          MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
        ),
        contextWindow: 1,
      }),
    );
    const normalized = normalizeProviderDiscoveredModels(models);
    expect(normalized).toHaveLength(MAX_PROVIDER_DISCOVERED_MODELS);
    expect(normalized[0]?.id).toBe("0000");

    const maxId = "i".repeat(MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH);
    expect(normalizeProviderDiscoveredModels([{ id: maxId }])).toEqual([
      { id: maxId },
    ]);
  });

  it("fails closed on non-arrays, malformed entries, and oversized lists", () => {
    const cases: unknown[] = [
      null,
      {},
      "models",
      [null],
      [{}],
      [{ id: 42 }],
      [{ id: "   " }],
      [{ id: "bad\nid" }],
      [{ id: "bad\u0085id" }],
      [{ id: "bad\u2028id" }],
      [{ id: "zero\u200bwidth" }],
      [{ id: "x".repeat(MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH + 1) }],
      [{ id: "dup" }, { id: "dup" }],
      Array.from(
        { length: MAX_PROVIDER_DISCOVERED_MODELS + 1 },
        (_, index) => ({
          id: `m-${index}`,
        }),
      ),
    ];

    for (const value of cases) {
      expect(() => normalizeProviderDiscoveredModels(value)).toThrow(
        ProviderDiscoveryError,
      );
    }
  });

  it("fails closed on invalid optional displayName and contextWindow", () => {
    const cases: unknown[] = [
      [{ id: "m", displayName: 1 }],
      [{ id: "m", displayName: "bad\u0000name" }],
      [{ id: "m", displayName: "bad\u0085name" }],
      [
        {
          id: "m",
          displayName: "x".repeat(
            MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH + 1,
          ),
        },
      ],
      [{ id: "m", contextWindow: 0 }],
      [{ id: "m", contextWindow: -1 }],
      [{ id: "m", contextWindow: 1.5 }],
      [{ id: "m", contextWindow: "128000" }],
      [{ id: "m", contextWindow: Number.MAX_SAFE_INTEGER + 1 }],
    ];

    for (const value of cases) {
      expect(() => normalizeProviderDiscoveredModels(value)).toThrow(
        ProviderDiscoveryError,
      );
    }
  });
});
