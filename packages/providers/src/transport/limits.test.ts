import { ConfigError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { ProviderHttpTransport } from "./http.js";
import { DEFAULT_PROVIDER_TRANSPORT_LIMITS } from "./limits.js";

describe("provider transport limits", () => {
  it("exposes the production defaults", () => {
    expect(DEFAULT_PROVIDER_TRANSPORT_LIMITS).toEqual({
      maxLineBytes: 1_048_576,
      maxEventBytes: 4_194_304,
      maxJsonBodyBytes: 16_777_216,
      maxErrorBodyBytes: 65_536,
    });
    expect(Object.isFrozen(DEFAULT_PROVIDER_TRANSPORT_LIMITS)).toBe(true);
  });

  it("merges partial overrides onto defaults", () => {
    const transport = new ProviderHttpTransport({
      limits: { maxLineBytes: 32, maxEventBytes: 64 },
    });
    expect(transport.limits).toEqual({
      maxLineBytes: 32,
      maxEventBytes: 64,
      maxJsonBodyBytes: 16_777_216,
      maxErrorBodyBytes: 65_536,
    });
  });

  it("rejects malformed limit overrides with ConfigError", () => {
    for (const limits of [
      { maxLineBytes: 0 },
      { maxEventBytes: -1 },
      { maxJsonBodyBytes: 1.5 },
      { maxErrorBodyBytes: Number.NaN },
    ]) {
      expect(() => new ProviderHttpTransport({ limits })).toThrow(ConfigError);
    }
  });
});
