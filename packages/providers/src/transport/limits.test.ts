import { ConfigError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { ProviderHttpTransport } from "./http.js";
import { DEFAULT_PROVIDER_TRANSPORT_LIMITS } from "./limits.js";

describe("provider transport limits", () => {
  it("exposes the production defaults", () => {
    expect(DEFAULT_PROVIDER_TRANSPORT_LIMITS).toEqual({
      maxLineBytes: 1_048_576,
      maxEventBytes: 4_194_304,
      maxEvents: 100_000,
      maxStreamBytes: 67_108_864,
      maxJsonBodyBytes: 16_777_216,
      maxErrorBodyBytes: 65_536,
    });
    expect(Object.isFrozen(DEFAULT_PROVIDER_TRANSPORT_LIMITS)).toBe(true);
  });

  it("merges partial overrides onto defaults", () => {
    const transport = new ProviderHttpTransport({
      limits: { maxLineBytes: 32, maxEventBytes: 64, maxEvents: 3 },
    });
    expect(transport.limits).toEqual({
      maxLineBytes: 32,
      maxEventBytes: 64,
      maxEvents: 3,
      maxStreamBytes: 67_108_864,
      maxJsonBodyBytes: 16_777_216,
      maxErrorBodyBytes: 65_536,
    });
  });

  it("rejects malformed limit overrides with ConfigError", () => {
    for (const limits of [
      { maxLineBytes: 0 },
      { maxEventBytes: -1 },
      { maxEvents: 0 },
      { maxStreamBytes: -1 },
      { maxJsonBodyBytes: 1.5 },
      { maxErrorBodyBytes: Number.NaN },
    ]) {
      expect(() => new ProviderHttpTransport({ limits })).toThrow(ConfigError);
    }
  });

  it("rejects overrides above production maxima and allows tightening", () => {
    for (const limits of [
      { maxLineBytes: 1_048_577 },
      { maxEventBytes: 4_194_305 },
      { maxEvents: 100_001 },
      { maxStreamBytes: 67_108_865 },
      { maxJsonBodyBytes: 16_777_217 },
      { maxErrorBodyBytes: 65_537 },
    ]) {
      expect(() => new ProviderHttpTransport({ limits })).toThrow(ConfigError);
    }
    const tightened = new ProviderHttpTransport({
      limits: {
        maxLineBytes: 1_048_576,
        maxEventBytes: 4_194_304,
        maxEvents: 100_000,
        maxStreamBytes: 67_108_864,
        maxJsonBodyBytes: 16_777_216,
        maxErrorBodyBytes: 65_536,
      },
    });
    expect(tightened.limits).toEqual(DEFAULT_PROVIDER_TRANSPORT_LIMITS);
  });

  it("enforces manual-only redirects and rejects runtime follow overrides", () => {
    const transport = new ProviderHttpTransport();
    expect(transport.redirect).toBe("manual");
    expect(
      () =>
        new ProviderHttpTransport({
          redirect: "follow" as unknown as "manual",
        }),
    ).toThrow(ConfigError);
  });
});
