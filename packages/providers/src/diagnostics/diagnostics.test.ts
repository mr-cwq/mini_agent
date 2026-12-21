import { ConfigError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { createDefaultProviderRegistry } from "../adapters/registry.js";
import { normalizeProviderConfig } from "../config/normalize.js";
import type { ProviderConfig } from "../config/schema.js";
import {
  listProviderDiagnostics,
  listProviderModels,
  ProviderDiagnosticTargetError,
  resolveProviderCheckTargets,
} from "./index.js";

function canonicalConfig(raw: Record<string, unknown> = {}): ProviderConfig {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://api.example.com/v1/",
          apiKeyEnv: "PRIMARY_KEY",
          headers: { "X-Custom": "header-secret" },
        },
        secondary: {
          adapter: "openai-compatible",
          baseURL: "http://127.0.0.1:8080/v1",
          apiKeyEnv: "SECONDARY_KEY",
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "gpt-main",
          capabilityOverrides: { tools: false, citations: true },
        },
        local: { connection: "secondary", model: "local-model" },
      },
      roles: {
        orchestrator: {
          candidates: ["main", "local"],
          require: ["streaming", "tools"],
        },
        utility: { candidates: ["local"] },
      },
      ...raw,
    },
    { env: {} },
  ).config;
}

describe("listProviderDiagnostics", () => {
  it("lists sorted connections, profiles with effective capabilities, and roles", () => {
    const report = listProviderDiagnostics(canonicalConfig());

    expect(report.connections).toEqual([
      {
        name: "primary",
        adapter: "openai-compatible",
        baseURL: "https://api.example.com/v1",
        apiKeyEnv: "PRIMARY_KEY",
      },
      {
        name: "secondary",
        adapter: "openai-compatible",
        baseURL: "http://127.0.0.1:8080/v1",
        apiKeyEnv: "SECONDARY_KEY",
      },
    ]);
    expect(report.connections).not.toHaveProperty("0.headers");
    expect(report.profiles).toEqual([
      {
        name: "local",
        connection: "secondary",
        model: "local-model",
        capabilities: expect.objectContaining({
          streaming: true,
          tools: true,
          modelListing: true,
        }),
      },
      {
        name: "main",
        connection: "primary",
        model: "gpt-main",
        capabilities: expect.objectContaining({
          streaming: true,
          tools: false,
          citations: false,
        }),
      },
    ]);
    expect(report.roles).toEqual([
      {
        name: "orchestrator",
        candidates: ["main", "local"],
        require: ["streaming", "tools"],
      },
      { name: "utility", candidates: ["local"], require: [] },
    ]);
    expect(JSON.stringify(report)).not.toContain("header-secret");
    expect(JSON.stringify(report)).not.toContain("X-Custom");
  });

  it("uses the supplied registry for effective profile capabilities", () => {
    const registry = createDefaultProviderRegistry();
    const report = listProviderDiagnostics(canonicalConfig(), registry);
    expect(
      report.profiles.find((profile) => profile.name === "main"),
    ).toMatchObject({ capabilities: { tools: false } });
  });

  it("sanitizes raw base URLs and redacts known secrets", () => {
    const config = canonicalConfig();
    const sourcePrimary = config.providers.primary;
    if (sourcePrimary === undefined) {
      throw new Error("Expected primary connection");
    }
    const unsafeConfig: ProviderConfig = {
      ...config,
      providers: {
        ...config.providers,
        primary: {
          ...sourcePrimary,
          baseURL: "https://user:pass@example.com/v1/plain-token?token=abc",
        },
      },
    };

    const report = listProviderDiagnostics(unsafeConfig, undefined, {
      knownSecrets: () => ["plain-token"],
    });

    const primarySummary = report.connections.find(
      (connection) => connection.name === "primary",
    );
    expect(primarySummary?.baseURL).toBe("https://example.com/v1/[REDACTED]");
    expect(JSON.stringify(report)).not.toContain("user:pass");
    expect(JSON.stringify(report)).not.toContain("token=abc");
    expect(JSON.stringify(report)).not.toContain("plain-token");
  });

  it("reports empty sections when no provider config is configured", () => {
    const report = listProviderDiagnostics({
      providers: {},
      models: {},
      roles: {},
    });
    expect(report).toEqual({ connections: [], profiles: [], roles: [] });
  });
});

describe("listProviderModels", () => {
  it("lists configured profiles sorted by name and filters by connection", () => {
    const config = canonicalConfig();

    expect(listProviderModels(config)).toEqual([
      { name: "local", connection: "secondary", model: "local-model" },
      { name: "main", connection: "primary", model: "gpt-main" },
    ]);
    expect(listProviderModels(config, { connection: "primary" })).toEqual([
      { name: "main", connection: "primary", model: "gpt-main" },
    ]);
    expect(listProviderModels(config, { connection: "secondary" })).toEqual([
      { name: "local", connection: "secondary", model: "local-model" },
    ]);
  });

  it("rejects malformed and unknown connection filters", () => {
    const config = canonicalConfig();

    for (const connection of ["../escape", "bad name", "primary:extra"]) {
      expect(() => listProviderModels(config, { connection })).toThrow(
        ConfigError,
      );
    }
    expect(() => listProviderModels(config, { connection: "missing" })).toThrow(
      /Unknown provider connection "missing"/,
    );
  });
});

function targetErrorCode(target: string | undefined): string | undefined {
  try {
    resolveProviderCheckTargets(canonicalConfig(), target);
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderDiagnosticTargetError);
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ProviderDiagnosticTargetError).code;
  }
  return undefined;
}

describe("resolveProviderCheckTargets", () => {
  it("returns every connection then every profile in ascending name order", () => {
    expect(resolveProviderCheckTargets(canonicalConfig())).toEqual([
      { kind: "connection", name: "primary" },
      { kind: "connection", name: "secondary" },
      { kind: "profile", name: "local" },
      { kind: "profile", name: "main" },
    ]);
    expect(
      resolveProviderCheckTargets({ providers: {}, models: {}, roles: {} }),
    ).toEqual([]);
  });

  it("resolves bare names profile-first and falls back to connections", () => {
    const config = canonicalConfig();
    const primaryConnection = config.providers.primary;
    if (primaryConnection === undefined) {
      throw new Error("Expected primary connection");
    }
    const ambiguous: ProviderConfig = {
      ...config,
      providers: {
        ...config.providers,
        main: {
          ...primaryConnection,
          baseURL: "https://main.example.com/v1",
        },
      },
    };

    expect(resolveProviderCheckTargets(config, "main")).toEqual([
      { kind: "profile", name: "main" },
    ]);
    expect(resolveProviderCheckTargets(config, "primary")).toEqual([
      { kind: "connection", name: "primary" },
    ]);
    expect(resolveProviderCheckTargets(ambiguous, "main")).toEqual([
      { kind: "profile", name: "main" },
    ]);
    expect(resolveProviderCheckTargets(ambiguous, "connection:main")).toEqual([
      { kind: "connection", name: "main" },
    ]);
    expect(resolveProviderCheckTargets(ambiguous, "profile:main")).toEqual([
      { kind: "profile", name: "main" },
    ]);
  });

  it("rejects malformed and unknown targets with typed error codes", () => {
    for (const malformed of [
      "",
      "bad name",
      "../escape",
      "profile:",
      ":main",
      "cluster:main",
      "profile:main:extra",
      "connection:bad/name",
    ]) {
      expect(targetErrorCode(malformed), malformed).toBe("malformed_target");
    }

    expect(targetErrorCode("profile:missing")).toBe("target_not_found");
    expect(targetErrorCode("connection:missing")).toBe("target_not_found");
    expect(targetErrorCode("missing")).toBe("target_not_found");
  });
});
