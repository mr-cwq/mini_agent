import { ConfigError, createEmptyCapabilityDescriptor } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  createDefaultProviderRegistry,
  resolveProviderAuthStrategy,
} from "../adapters/index.js";
import type {
  ProviderAdapterDefinition,
  ProviderAdapterIssue,
} from "../adapters/types.js";
import { FakeProvider } from "../fake.js";
import { migrateProviderConfig } from "./migrate.js";

function errorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("Expected ConfigError");
}

describe("migrateProviderConfig", () => {
  it("canonicalizes legacy inline profiles and string roles without materializing defaults", () => {
    const result = migrateProviderConfig({
      models: {
        main: {
          baseURL: "https://example.com/v1/",
          model: "legacy-model",
          apiKeyEnv: "LEGACY_KEY",
          headers: { "X-Trace": "1" },
          contextWindow: 32_000,
          temperature: 0.3,
          maxOutputTokens: 512,
          pricing: {
            inputPerMillion: 1,
            outputPerMillion: 2,
            currency: "USD",
          },
        },
      },
      roles: { orchestrator: "main" },
    });

    expect(result.warnings.map((warning) => warning.code)).toEqual([
      "legacy_profile_normalized",
      "legacy_role_normalized",
    ]);
    expect(result.sections).toEqual({
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          apiKeyEnv: "LEGACY_KEY",
          headers: { "X-Trace": "1" },
        },
      },
      models: {
        main: {
          connection: "main",
          model: "legacy-model",
          contextWindow: 32_000,
          temperature: 0.3,
          maxOutputTokens: 512,
          pricing: {
            inputPerMillion: 1,
            outputPerMillion: 2,
            currency: "USD",
          },
        },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
  });

  it("preserves canonical explicit fields and omits materialized defaults", () => {
    const result = migrateProviderConfig(
      {
        providers: {
          primary: {
            adapter: "openai-compatible",
            baseURL: "https://Example.COM:443/v1///",
            apiKeyEnv: "PRIMARY_KEY",
            headers: { "X-Custom": "yes" },
            auth: { strategy: "bearer" },
            timeouts: { headersTimeoutMs: 100 },
            retry: { maxAttempts: 4 },
            limits: { maxConcurrent: 2, rateLimit: null },
            circuitBreaker: { failureThreshold: 3 },
          },
          minimal: {
            adapter: "openai-compatible",
            baseURL: "https://minimal.example/v1",
          },
        },
        models: {
          main: {
            connection: "primary",
            model: "model-1",
            contextWindow: 64_000,
            temperature: 0.2,
            maxOutputTokens: 1_000,
            generation: { topP: 0.9, reasoning: { effort: "high" } },
            capabilityOverrides: { tools: false },
          },
        },
        roles: {
          orchestrator: {
            candidates: ["main"],
            require: ["streaming", "tools"],
          },
        },
      },
      { registry: createDefaultProviderRegistry() },
    );

    expect(result.warnings).toEqual([]);
    expect(result.sections).toEqual({
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          apiKeyEnv: "PRIMARY_KEY",
          headers: { "X-Custom": "yes" },
          auth: { strategy: "bearer" },
          timeouts: { headersTimeoutMs: 100 },
          retry: { maxAttempts: 4 },
          limits: { maxConcurrent: 2, rateLimit: null },
          circuitBreaker: { failureThreshold: 3 },
        },
        minimal: {
          adapter: "openai-compatible",
          baseURL: "https://minimal.example/v1",
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "model-1",
          contextWindow: 64_000,
          temperature: 0.2,
          maxOutputTokens: 1_000,
          generation: { topP: 0.9, reasoning: { effort: "high" } },
          capabilityOverrides: { tools: false },
        },
      },
      roles: {
        orchestrator: {
          candidates: ["main"],
          require: ["streaming", "tools"],
        },
      },
    });
  });

  it("omits absent sections and preserves explicitly empty sections", () => {
    expect(migrateProviderConfig({}).sections).toEqual({});
    expect(
      migrateProviderConfig({
        providers: {},
        roles: {},
      }).sections,
    ).toEqual({ providers: {}, roles: {} });
    const canonical = migrateProviderConfig({
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          headers: {},
          timeouts: {},
          limits: {},
        },
      },
    });
    expect(canonical.sections).toEqual({
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          headers: {},
          timeouts: {},
          limits: {},
        },
      },
    });
    expect(migrateProviderConfig(canonical.sections).sections).toEqual(
      canonical.sections,
    );
  });

  it("preserves explicit role fallback policies and round-trips them", () => {
    const raw = {
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
        },
      },
      models: {
        main: { connection: "main", model: "m" },
        backup: { connection: "main", model: "m2" },
      },
      roles: {
        orchestrator: {
          candidates: ["main", "backup"],
          require: ["streaming"],
          fallback: "always",
        },
        compact: { candidates: ["main"], fallback: "off" },
        subagent: { candidates: ["backup"], fallback: "before-pin" },
      },
    };

    const first = migrateProviderConfig(raw);
    expect(first.warnings).toEqual([]);
    expect(first.sections.roles).toEqual(raw.roles);
    const second = migrateProviderConfig(first.sections);
    expect(second.sections).toEqual(first.sections);
    expect(second.warnings).toEqual([]);
  });

  it("keeps legacy string roles normalized without materializing fallback", () => {
    const result = migrateProviderConfig({
      models: {
        main: {
          baseURL: "https://example.com/v1",
          model: "m",
        },
      },
      roles: { orchestrator: "main" },
    });

    expect(result.sections.roles).toEqual({
      orchestrator: { candidates: ["main"] },
    });
  });

  it("rejects roles with more than sixteen candidates", () => {
    const candidates = Array.from({ length: 17 }, (_, index) => `m${index}`);
    const models = Object.fromEntries(
      candidates.map((name) => [name, { connection: "main", model: name }]),
    );
    const message = errorMessage(() =>
      migrateProviderConfig({
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
          },
        },
        models,
        roles: { orchestrator: { candidates } },
      }),
    );
    expect(message).toContain("roles.orchestrator.candidates");
  });

  it("is idempotent and produces no legacy warnings on canonical input", () => {
    const first = migrateProviderConfig({
      models: {
        main: {
          baseURL: "https://example.com/v1/",
          model: "legacy-model",
          contextWindow: 32_000,
        },
      },
      roles: { orchestrator: "main" },
    });
    const second = migrateProviderConfig(first.sections);

    expect(second.sections).toEqual(first.sections);
    expect(second.warnings).toEqual([]);
  });

  it("preserves adapter-specific fields and auth configuration", () => {
    const regionAdapter: ProviderAdapterDefinition<{ region?: string }> = {
      id: "acme.regional",
      defaultCredentialEnv: "ACME_KEY",
      defaultCapabilities: createEmptyCapabilityDescriptor(),
      validateFields(raw, context) {
        const issues: ProviderAdapterIssue[] = [];
        const fields: { region?: string } = {};
        for (const [key, value] of Object.entries(raw)) {
          if (key !== "region") {
            issues.push({
              path: `${context.path}.${key}`,
              message: `Unknown field "${key}".`,
            });
            continue;
          }
          if (typeof value !== "string") {
            issues.push({
              path: `${context.path}.${key}`,
              message: "Region must be a string.",
            });
            continue;
          }
          fields.region = value;
        }
        return issues.length > 0
          ? { ok: false, issues }
          : { ok: true, value: fields };
      },
      resolveAuth() {
        const strategy = resolveProviderAuthStrategy("bearer");
        if (strategy === undefined) {
          throw new Error("bearer strategy missing");
        }
        return { ok: true, value: strategy };
      },
      createProvider() {
        return new FakeProvider([]);
      },
    };
    const registry = createDefaultProviderRegistry();
    registry.register(regionAdapter as ProviderAdapterDefinition<object>);

    const result = migrateProviderConfig(
      {
        providers: {
          regional: {
            adapter: "acme.regional",
            baseURL: "https://acme.example/v1",
            apiKeyEnv: "ACME_KEY",
            auth: { strategy: "bearer" },
            region: "eu-west",
          },
        },
        models: { main: { connection: "regional", model: "m" } },
      },
      { registry },
    );

    expect(result.sections.providers?.regional).toEqual({
      adapter: "acme.regional",
      baseURL: "https://acme.example/v1",
      apiKeyEnv: "ACME_KEY",
      auth: { strategy: "bearer" },
      region: "eu-west",
    });
  });

  it("fails closed on conflicts, invalid fields, and legacy providers without echoing values", () => {
    expect(
      errorMessage(() =>
        migrateProviderConfig({
          providers: {
            main: {
              adapter: "openai-compatible",
              baseURL: "https://example.com",
            },
          },
          models: { main: { baseURL: "https://example.com", model: "m" } },
        }),
      ),
    ).toContain("providers.main");

    expect(
      errorMessage(() =>
        migrateProviderConfig({
          models: {
            main: {
              provider: "anthropic",
              baseURL: "https://example.com/v1",
              model: "m",
            },
          },
        }),
      ),
    ).toContain("models.main.provider");

    const secret = "sk-test-secret-value-123456";
    const message = errorMessage(() =>
      migrateProviderConfig({
        models: { main: { baseURL: "https://example.com/v1", model: "m" } },
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com",
            apiKey: secret,
          },
        },
      }),
    );
    expect(message).toContain("providers.main.apiKey");
    expect(message).not.toContain(secret);

    expect(errorMessage(() => migrateProviderConfig([]))).toContain("(root)");
  });
});
