import {
  ConfigError,
  createEmptyCapabilityDescriptor,
  ProviderError,
  type ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  createDefaultProviderRegistry,
  resolveProviderAuthStrategy,
} from "../adapters/index.js";
import type { ProviderAdapterDefinition } from "../adapters/types.js";
import { createProviderCredentialService } from "../credentials/service.js";
import {
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  ProviderExecutionRuntime,
} from "../execution/index.js";
import { FakeProvider } from "../fake.js";
import { FakeProviderKeychainBackend } from "../testing/index.js";
import { normalizeProviderConfig } from "./normalize.js";
import {
  resolveCompactionProfile,
  resolveModelProfile,
  resolveRoleMinimumContextWindow,
  resolveSubagentProfile,
} from "./resolve.js";
import {
  DEFAULT_ROLE_FALLBACK,
  MAX_ROLE_CANDIDATES,
  resolveRoleFallbackPolicy,
} from "./schema.js";

function errorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("Expected ConfigError");
}

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "m",
    messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
    tools: [],
    ...overrides,
  };
}

const fakeAdapter: ProviderAdapterDefinition<Record<string, never>> = {
  id: "fake.test",
  defaultCredentialEnv: "FAKE_TEST_KEY",
  defaultCapabilities: (() => {
    const caps = createEmptyCapabilityDescriptor();
    caps.streaming = true;
    caps.tools = true;
    caps.inputModalities.text = true;
    return caps;
  })(),
  validateFields(raw, context) {
    const issues = Object.keys(raw).map((key) => ({
      path: `${context.path}.${key}`,
      message: `Unknown field "${key}".`,
    }));
    return issues.length > 0 ? { ok: false, issues } : { ok: true, value: {} };
  },
  resolveAuth(auth) {
    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("bearer strategy missing");
    }
    return auth === undefined ||
      (typeof auth === "object" &&
        auth !== null &&
        (auth as { strategy?: string }).strategy === "bearer")
      ? { ok: true, value: bearer }
      : {
          ok: false,
          issues: [
            { path: "auth.strategy", message: "Only bearer is supported." },
          ],
        };
  },
  createProvider(_input) {
    return new FakeProvider([], {
      name: "fake.test",
      capabilities: fakeAdapter.defaultCapabilities,
    });
  },
};

const metadataAdapter: ProviderAdapterDefinition<Record<string, never>> = {
  id: "metadata.test",
  defaultCredentialEnv: "META_KEY",
  defaultCapabilities: fakeAdapter.defaultCapabilities,
  validateFields(raw, context) {
    const issues = Object.keys(raw).map((key) => ({
      path: `${context.path}.${key}`,
      message: `Unknown field "${key}".`,
    }));
    return issues.length > 0 ? { ok: false, issues } : { ok: true, value: {} };
  },
  resolveAuth() {
    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("bearer strategy missing");
    }
    return { ok: true, value: bearer };
  },
  createProvider() {
    return new FakeProvider([], {
      name: "metadata.test",
      capabilities: metadataAdapter.defaultCapabilities,
    });
  },
  getModelMetadata(model) {
    return model === "special"
      ? {
          contextWindow: 4_096,
          capabilities: { tools: false, citations: true },
        }
      : undefined;
  },
};

function registryWithMetadata() {
  const registry = createDefaultProviderRegistry();
  registry.register(metadataAdapter as ProviderAdapterDefinition<object>);
  return registry;
}

function registryWithFake() {
  const registry = createDefaultProviderRegistry();
  registry.register(fakeAdapter as ProviderAdapterDefinition<object>);
  return registry;
}

describe("normalizeProviderConfig canonical", () => {
  it("normalizes canonical connections, models, and roles with full policy defaults", () => {
    const registry = createDefaultProviderRegistry();
    const result = normalizeProviderConfig(
      {
        providers: {
          primary: {
            adapter: "openai-compatible",
            baseURL: "https://api.example.com/v1/",
            apiKeyEnv: "PRIMARY_KEY",
            headers: { "X-Custom": "yes" },
            auth: { strategy: "bearer" },
            timeouts: { headersTimeoutMs: 100 },
            retry: { maxAttempts: 4 },
            limits: { maxConcurrent: 2, rateLimit: null },
            circuitBreaker: { failureThreshold: 3 },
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
            pricing: {
              inputPerMillion: 1,
              outputPerMillion: 2,
              currency: "USD",
            },
            capabilityOverrides: { tools: true, citations: true },
          },
        },
        roles: {
          orchestrator: {
            candidates: ["main"],
            require: ["streaming", "tools"],
          },
        },
      },
      { registry, env: {} },
    );

    expect(result.warnings).toEqual([]);
    const connection = result.config.providers.primary;
    expect(connection).toMatchObject({
      adapter: "openai-compatible",
      baseURL: "https://api.example.com/v1",
      apiKeyEnv: "PRIMARY_KEY",
      headers: { "X-Custom": "yes" },
      auth: { strategy: "bearer" },
      timeouts: {
        headersTimeoutMs: 100,
        idleTimeoutMs: DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts.idleTimeoutMs,
        totalTimeoutMs:
          DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts.totalTimeoutMs,
      },
      retry: {
        maxAttempts: 4,
        baseDelayMs: DEFAULT_PROVIDER_EXECUTION_POLICY.retry.baseDelayMs,
        maxDelayMs: DEFAULT_PROVIDER_EXECUTION_POLICY.retry.maxDelayMs,
        maxRetryAfterMs:
          DEFAULT_PROVIDER_EXECUTION_POLICY.retry.maxRetryAfterMs,
      },
      limits: {
        maxConcurrent: 2,
        maxQueued: DEFAULT_PROVIDER_EXECUTION_POLICY.limits.maxQueued,
        rateLimit: null,
      },
      circuitBreaker: {
        failureThreshold: 3,
        cooldownMs: DEFAULT_PROVIDER_EXECUTION_POLICY.circuitBreaker.cooldownMs,
        halfOpenMaxProbes:
          DEFAULT_PROVIDER_EXECUTION_POLICY.circuitBreaker.halfOpenMaxProbes,
      },
      fields: {},
    });
    expect(result.config.models.main).toEqual({
      connection: "primary",
      model: "model-1",
      contextWindow: 64_000,
      temperature: 0.2,
      maxOutputTokens: 1_000,
      generation: { topP: 0.9, reasoning: { effort: "high" } },
      pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: "USD" },
      capabilityOverrides: { tools: true, citations: true },
    });
    expect(result.config.roles.orchestrator).toEqual({
      candidates: ["main"],
      require: ["streaming", "tools"],
    });
  });

  it("accepts fallback policies, defaults before-pin semantically, and keeps omitted fallback absent", () => {
    expect(DEFAULT_ROLE_FALLBACK).toBe("before-pin");
    expect(MAX_ROLE_CANDIDATES).toBe(16);
    expect(resolveRoleFallbackPolicy({})).toBe("before-pin");
    expect(resolveRoleFallbackPolicy({ fallback: "off" })).toBe("off");
    expect(resolveRoleFallbackPolicy({ fallback: "always" })).toBe("always");
    const registry = createDefaultProviderRegistry();
    const result = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
          },
        },
        models: { main: { connection: "main", model: "m" } },
        roles: {
          omitted: { candidates: ["main"] },
          off: { candidates: ["main"], fallback: "off" },
          beforePin: { candidates: ["main"], fallback: "before-pin" },
          always: { candidates: ["main"], fallback: "always" },
        },
      },
      { registry, env: {} },
    );

    expect(result.config.roles.omitted).toEqual({ candidates: ["main"] });
    expect(result.config.roles.omitted).not.toHaveProperty("fallback");
    expect(result.config.roles.off?.fallback).toBe("off");
    expect(result.config.roles.beforePin?.fallback).toBe("before-pin");
    expect(result.config.roles.always?.fallback).toBe("always");
  });

  it("accepts sixteen candidates and rejects more than the configured maximum", () => {
    const registry = createDefaultProviderRegistry();
    const candidates = Array.from(
      { length: MAX_ROLE_CANDIDATES },
      (_, index) => `m${index}`,
    );
    const allCandidates = [...candidates, "m16"];
    const models = Object.fromEntries(
      allCandidates.map((name) => [name, { connection: "main", model: name }]),
    );
    const base = {
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
        },
      },
    };

    expect(
      normalizeProviderConfig(
        {
          ...base,
          models,
          roles: { orchestrator: { candidates } },
        },
        { registry, env: {} },
      ).config.roles.orchestrator?.candidates,
    ).toHaveLength(MAX_ROLE_CANDIDATES);

    const tooManyMessage = errorMessage(() =>
      normalizeProviderConfig(
        {
          ...base,
          models,
          roles: {
            orchestrator: { candidates: allCandidates },
          },
        },
        { registry, env: {} },
      ),
    );
    expect(tooManyMessage).toContain("roles.orchestrator.candidates");
    expect(tooManyMessage).toContain(String(MAX_ROLE_CANDIDATES));
  });

  it("uses adapter defaults for credential env and auth", () => {
    const registry = createDefaultProviderRegistry();
    const result = normalizeProviderConfig(
      {
        providers: {
          local: {
            adapter: "openai-compatible",
            baseURL: "http://127.0.0.1:11434/v1",
          },
        },
        models: {
          main: { connection: "local", model: "llama" },
        },
      },
      { registry, env: {} },
    );
    const connection = result.config.providers.local;
    expect(connection?.apiKeyEnv).toBe("MINI_AGENT_API_KEY");
    expect(connection?.baseURL).toBe("http://127.0.0.1:11434/v1");
    expect(connection).not.toHaveProperty("auth");
    expect(connection?.headers).toEqual({});
  });
});

describe("normalizeProviderConfig validation errors", () => {
  const registry = createDefaultProviderRegistry();

  function expectPath(
    raw: unknown,
    path: string,
    options: {
      env?: Record<string, string | undefined>;
      registry?: ReturnType<typeof createDefaultProviderRegistry>;
    } = {},
  ): void {
    const message = errorMessage(() =>
      normalizeProviderConfig(raw, { registry, env: {}, ...options }),
    );
    expect(message).toContain(path);
  }

  it("rejects unknown root keys", () => {
    const message = errorMessage(() =>
      normalizeProviderConfig({ bogus: true }, { registry, env: {} }),
    );
    expect(message).toContain("bogus");
  });

  it("rejects unknown adapters with known ids", () => {
    const message = errorMessage(() =>
      normalizeProviderConfig(
        {
          providers: {
            main: { adapter: "missing", baseURL: "https://example.com/v1" },
          },
        },
        { registry, env: {} },
      ),
    );
    expect(message).toContain("providers.main.adapter");
    expect(message).toContain("openai-compatible");
  });

  it("reports unknown keys, invalid names, and adapter fields with paths", () => {
    expectPath(
      {
        providers: {
          "Bad Name": {
            adapter: "openai-compatible",
            baseURL: "https://example.com",
          },
        },
      },
      "providers.Bad Name",
    );
    expectPath(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com",
            deployment: "x",
          },
        },
      },
      "providers.main.deployment",
    );
    expectPath(
      { models: { "Bad Name": { connection: "main", model: "m" } } },
      "models.Bad Name",
    );
    expectPath(
      { models: { main: { connection: "main", model: "m", extra: true } } },
      "models.main.extra",
    );
    expectPath(
      { roles: { "Bad Name": { candidates: ["main"] } } },
      "roles.Bad Name",
    );
    expectPath(
      { roles: { orchestrator: { candidates: ["main"], extra: true } } },
      "roles.orchestrator.extra",
    );
  });

  it("reports URL, auth, header, and policy errors with paths", () => {
    const base = {
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
        },
      },
    };
    expectPath(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "http://example.com/v1",
          },
        },
      },
      "providers.main.baseURL",
    );
    expectPath(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://user@example.com/v1",
          },
        },
      },
      "providers.main.baseURL",
    );
    expectPath(
      {
        providers: {
          main: { ...base.providers.main, auth: { strategy: "x-api-key" } },
        },
      },
      "providers.main.auth.strategy",
    );
    expectPath(
      {
        providers: {
          main: {
            ...base.providers.main,
            headers: { Authorization: "Bearer x" },
          },
        },
      },
      "providers.main.headers.Authorization",
    );
    expectPath(
      {
        providers: {
          main: {
            ...base.providers.main,
            headers: { "X-Test": "bad\r\nvalue" },
          },
        },
      },
      "providers.main.headers.X-Test",
    );
    expectPath(
      {
        providers: { main: { ...base.providers.main, timeouts: { bogus: 1 } } },
      },
      "providers.main.timeouts.bogus",
    );
    expectPath(
      {
        providers: {
          main: { ...base.providers.main, retry: { maxAttempts: 0 } },
        },
      },
      "providers.main.retry.maxAttempts",
    );
    expectPath(
      {
        providers: {
          main: { ...base.providers.main, limits: { maxConcurrent: -1 } },
        },
      },
      "providers.main.limits.maxConcurrent",
    );
    expectPath(
      {
        providers: { main: { ...base.providers.main, apiKeyEnv: "bad-name" } },
      },
      "providers.main.apiKeyEnv",
    );
  });

  it("reports model, role, and reference errors with paths", () => {
    const providers = {
      main: {
        adapter: "openai-compatible",
        baseURL: "https://example.com/v1",
      },
    };
    expectPath(
      {
        providers,
        models: {
          main: {
            connection: "main",
            model: "m",
            pricing: {
              inputPerMillion: -1,
              outputPerMillion: 1,
              currency: "USD",
            },
          },
        },
      },
      "models.main.pricing.inputPerMillion",
    );
    expectPath(
      {
        providers,
        models: {
          main: {
            connection: "main",
            model: "m",
            capabilityOverrides: { bogus: true },
          },
        },
      },
      "models.main.capabilityOverrides.bogus",
    );
    expectPath(
      { providers, models: { main: { connection: "missing", model: "m" } } },
      "models.main.connection",
    );
    expectPath(
      { providers, models: {}, roles: { orchestrator: { candidates: [] } } },
      "roles.orchestrator.candidates",
    );
    expectPath(
      {
        providers,
        models: { main: { connection: "main", model: "m" } },
        roles: { orchestrator: { candidates: ["main", "main"] } },
      },
      "roles.orchestrator.candidates.1",
    );
    expectPath(
      {
        providers,
        models: { main: { connection: "main", model: "m" } },
        roles: { orchestrator: { candidates: ["main"], require: ["bogus"] } },
      },
      "roles.orchestrator.require.0",
    );
    expectPath(
      {
        providers,
        models: { main: { connection: "main", model: "m" } },
        roles: {
          orchestrator: { candidates: ["main"], require: ["tools", "tools"] },
        },
      },
      "roles.orchestrator.require.1",
    );
    expectPath(
      {
        providers,
        models: { main: { connection: "main", model: "m" } },
        roles: { orchestrator: { candidates: ["missing"] } },
      },
      "roles.orchestrator.candidates.0",
    );
    expectPath(
      {
        providers,
        models: { main: { connection: "main", model: "m" } },
        roles: {
          orchestrator: { candidates: ["main"], fallback: "sometimes" },
        },
      },
      "roles.orchestrator.fallback",
    );
    expectPath(
      {
        providers,
        models: { main: { connection: "main", model: "m" } },
        roles: {
          orchestrator: {
            candidates: ["main"],
            fallback: "off",
            extra: true,
          },
        },
      },
      "roles.orchestrator.extra",
    );
  });
});

describe("normalizeProviderConfig legacy normalization", () => {
  it("normalizes inline profiles, string roles, and env aliases with structured warnings", () => {
    const registry = createDefaultProviderRegistry();
    const result = normalizeProviderConfig(
      {
        models: {
          main: {
            baseURL: "https://example.com/v1/",
            model: "legacy-model",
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
      },
      { registry, env: {} },
    );

    expect(result.config.providers.main).toMatchObject({
      adapter: "openai-compatible",
      baseURL: "https://example.com/v1",
      apiKeyEnv: "MINI_AGENT_API_KEY",
      headers: { "X-Trace": "1" },
      fields: {},
      timeouts: DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts,
      retry: DEFAULT_PROVIDER_EXECUTION_POLICY.retry,
      limits: DEFAULT_PROVIDER_EXECUTION_POLICY.limits,
      circuitBreaker: DEFAULT_PROVIDER_EXECUTION_POLICY.circuitBreaker,
    });
    expect(result.config.providers.main).not.toHaveProperty("auth");
    expect(result.config.models.main).toEqual({
      connection: "main",
      model: "legacy-model",
      contextWindow: 32_000,
      temperature: 0.3,
      maxOutputTokens: 512,
      pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: "USD" },
    });
    expect(result.config.roles.orchestrator).toEqual({ candidates: ["main"] });
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      "legacy_profile_normalized",
      "legacy_role_normalized",
    ]);
    expect(result.warnings[0]).toMatchObject({ path: "models.main" });
    expect(result.warnings[1]).toMatchObject({ path: "roles.orchestrator" });
  });

  it("applies MINI_AGENT_* env aliases to models.main", () => {
    const registry = createDefaultProviderRegistry();
    const result = normalizeProviderConfig(
      {},
      {
        registry,
        env: {
          MINI_AGENT_BASE_URL: "https://env.example/v1",
          MINI_AGENT_MODEL: "env-model",
          MINI_AGENT_API_KEY_ENV: "ENV_KEY",
        },
      },
    );
    expect(result.config.providers.main).toMatchObject({
      baseURL: "https://env.example/v1",
      apiKeyEnv: "ENV_KEY",
    });
    expect(result.config.models.main).toMatchObject({
      connection: "main",
      model: "env-model",
    });
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      "legacy_env_normalized",
      "legacy_env_normalized",
      "legacy_env_normalized",
      "legacy_profile_normalized",
    ]);
  });

  it("fails closed for legacy conflicts and invalid legacy fields", () => {
    const registry = createDefaultProviderRegistry();
    expectPathLike(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com",
          },
        },
        models: { main: { baseURL: "https://example.com", model: "m" } },
      },
      "providers.main",
    );
    expectPathLike(
      {
        models: {
          main: {
            connection: "main",
            baseURL: "https://example.com/v1",
            model: "m",
          },
        },
      },
      "models.main.baseURL",
    );
    expectPathLike(
      {
        models: {
          main: {
            provider: "anthropic",
            baseURL: "https://example.com/v1",
            model: "m",
          },
        },
      },
      "models.main.provider",
    );
    expectPathLike({ models: { main: { model: "m" } } }, "models.main.baseURL");
    expectPathLike(
      {
        models: {
          main: { baseURL: "https://example.com/v1", model: "m", timeouts: {} },
        },
      },
      "models.main.timeouts",
    );
    expectPathLike(
      {
        models: {
          main: {
            baseURL: "https://example.com/v1",
            model: "m",
            headers: { Authorization: "Bearer x" },
          },
        },
      },
      "models.main.headers.Authorization",
    );
    expectPathLike(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com",
          },
        },
        models: { main: { connection: "main", model: "m" } },
      },
      "models.main",
      { MINI_AGENT_MODEL: "env-model" },
    );

    function expectPathLike(
      raw: unknown,
      path: string,
      env: Record<string, string | undefined> = {},
    ): void {
      const message = errorMessage(() =>
        normalizeProviderConfig(raw, { registry, env }),
      );
      expect(message).toContain(path);
    }
  });
});

describe("resolveModelProfile and capabilities", () => {
  const registry = registryWithFake();

  function configWithProfiles() {
    return normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "KEY",
          },
          rich: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v2",
            apiKeyEnv: "KEY",
          },
        },
        models: {
          main: {
            connection: "main",
            model: "main-model",
            capabilityOverrides: { tools: false },
            contextWindow: 32_000,
          },
          rich: { connection: "rich", model: "rich-model" },
        },
        roles: {
          orchestrator: { candidates: ["main", "rich"], require: ["tools"] },
          compact: { candidates: ["main"] },
          subagent: { candidates: ["rich"] },
        },
      },
      { registry, env: {} },
    ).config;
  }

  it("filters role candidates by required effective capabilities", () => {
    const config = configWithProfiles();
    const resolved = resolveModelProfile(config, registry);
    expect(resolved.profileName).toBe("rich");
    expect(resolved.connectionName).toBe("rich");
    expect(resolved.profile.model).toBe("rich-model");
    expect(resolved.capabilities.tools).toBe(true);
    expect(resolved.contextWindow).toBe(128_000);
  });

  it("keeps baseline role resolution deterministic on require and order for every fallback policy", () => {
    for (const fallback of ["off", "before-pin", "always"] as const) {
      const config = normalizeProviderConfig(
        {
          providers: {
            main: {
              adapter: "openai-compatible",
              baseURL: "https://example.com/v1",
              apiKeyEnv: "KEY",
            },
            rich: {
              adapter: "openai-compatible",
              baseURL: "https://example.com/v2",
              apiKeyEnv: "KEY",
            },
          },
          models: {
            main: {
              connection: "main",
              model: "main-model",
              capabilityOverrides: { tools: false },
            },
            rich: { connection: "rich", model: "rich-model" },
          },
          roles: {
            orchestrator: {
              candidates: ["main", "rich"],
              require: ["tools"],
              fallback,
            },
          },
        },
        { registry, env: {} },
      ).config;

      expect(resolveModelProfile(config, registry).profileName).toBe("rich");
    }

    const ordered = normalizeProviderConfig(
      {
        providers: {
          rich: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v2",
            apiKeyEnv: "KEY",
          },
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "KEY",
          },
        },
        models: {
          main: { connection: "main", model: "main-model" },
          rich: { connection: "rich", model: "rich-model" },
        },
        roles: {
          orchestrator: {
            candidates: ["rich", "main"],
            require: ["streaming"],
            fallback: "always",
          },
        },
      },
      { registry, env: {} },
    ).config;
    expect(resolveModelProfile(ordered, registry).profileName).toBe("rich");
  });

  it("applies profile overrides as narrow-only and explicit profile bypasses role require", () => {
    const config = configWithProfiles();
    const explicit = resolveModelProfile(config, registry, "main");
    expect(explicit.profileName).toBe("main");
    expect(explicit.capabilities.tools).toBe(false);
    expect(explicit.capabilities.streaming).toBe(true);
    expect(explicit.contextWindow).toBe(32_000);

    const narrow = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "KEY",
            dialect: "deepseek",
          },
        },
        models: {
          main: {
            connection: "main",
            model: "m",
            capabilityOverrides: { batch: true },
          },
        },
      },
      { registry, env: {} },
    ).config;
    const resolved = resolveModelProfile(narrow, registry, "main");
    expect(resolved.capabilities.batch).toBe(false);
  });

  it("fails explicitly when no role candidate satisfies require", () => {
    const config = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "KEY",
          },
        },
        models: {
          main: {
            connection: "main",
            model: "m",
            capabilityOverrides: { tools: false },
          },
        },
        roles: {
          orchestrator: { candidates: ["main"], require: ["tools"] },
        },
      },
      { registry, env: {} },
    ).config;
    const message = errorMessage(() => resolveModelProfile(config, registry));
    expect(message).toContain("orchestrator");
    expect(message).toContain("tools");
  });

  it("layers effective capabilities and context window from adapter, model metadata, and profile", () => {
    const metadataRegistry = registryWithMetadata();
    const config = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "metadata.test",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "META_KEY",
          },
        },
        models: {
          main: {
            connection: "main",
            model: "special",
            capabilityOverrides: { tools: true },
          },
          overridden: {
            connection: "main",
            model: "special",
            contextWindow: 8_192,
          },
        },
      },
      { registry: metadataRegistry, env: {} },
    ).config;
    const main = resolveModelProfile(config, metadataRegistry, "main");
    expect(main.capabilities.tools).toBe(false);
    expect(main.capabilities.citations).toBe(true);
    expect(main.contextWindow).toBe(4_096);
    expect(
      resolveModelProfile(config, metadataRegistry, "overridden").contextWindow,
    ).toBe(8_192);
  });

  it("returns the minimum effective context window among static candidates satisfying require", () => {
    const config = normalizeProviderConfig(
      {
        providers: {
          primary: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "KEY",
          },
        },
        models: {
          narrow: {
            connection: "primary",
            model: "narrow-model",
            contextWindow: 8_192,
          },
          ineligible: {
            connection: "primary",
            model: "ineligible-model",
            contextWindow: 1_024,
            capabilityOverrides: { tools: false },
          },
          wide: {
            connection: "primary",
            model: "wide-model",
            contextWindow: 16_384,
          },
        },
        roles: {
          orchestrator: {
            candidates: ["narrow", "ineligible", "wide"],
            require: ["tools"],
          },
        },
      },
      { registry, env: {} },
    ).config;

    expect(
      resolveRoleMinimumContextWindow(config, registry, "orchestrator"),
    ).toBe(8_192);
  });

  it("uses model metadata context windows and fails closed when no candidate satisfies require", () => {
    const metadataRegistry = registryWithMetadata();
    const config = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "metadata.test",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "META_KEY",
          },
        },
        models: {
          special: { connection: "main", model: "special" },
          wide: {
            connection: "main",
            model: "other",
            contextWindow: 12_000,
            capabilityOverrides: { tools: true },
          },
        },
        roles: {
          orchestrator: {
            candidates: ["special", "wide"],
            require: ["streaming"],
          },
          blocked: { candidates: ["special"], require: ["tools"] },
        },
      },
      { registry: metadataRegistry, env: {} },
    ).config;

    // `special` carries no explicit window and uses its model metadata (4_096);
    // the smallest eligible candidate wins.
    expect(
      resolveRoleMinimumContextWindow(config, metadataRegistry, "orchestrator"),
    ).toBe(4_096);
    expect(() =>
      resolveRoleMinimumContextWindow(config, metadataRegistry, "blocked"),
    ).toThrow(/blocked/);
  });

  it("resolves compact and subagent roles with fallback to selected orchestrator", () => {
    const config = configWithProfiles();
    expect(resolveCompactionProfile(config, registry).profileName).toBe("main");
    expect(resolveSubagentProfile(config, registry).profileName).toBe("rich");

    const noRoles = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "KEY",
          },
        },
        models: { main: { connection: "main", model: "m" } },
      },
      { registry, env: {} },
    ).config;
    expect(
      resolveCompactionProfile(noRoles, registry, "main").profileName,
    ).toBe("main");
    expect(resolveSubagentProfile(noRoles, registry, "main").profileName).toBe(
      "main",
    );
  });
});

describe("ProviderFactory", () => {
  it("caches connection adapters per connection and shares one execution runtime", async () => {
    const registry = registryWithFake();
    const config = normalizeProviderConfig(
      {
        providers: {
          shared: {
            adapter: "fake.test",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "FAKE_KEY",
          },
        },
        models: {
          main: { connection: "shared", model: "model-a" },
          worker: { connection: "shared", model: "model-b" },
        },
      },
      { registry, env: {} },
    ).config;
    const { ProviderFactory } = await import("../provider-factory.js");
    const factory = new ProviderFactory({
      config,
      registry,
      env: { FAKE_KEY: "secret" },
      executionRuntime: new ProviderExecutionRuntime(),
    });
    const main = await factory.createProvider("main");
    const worker = await factory.createProvider("worker");
    const mainAgain = await factory.createProvider("main");

    expect(mainAgain).toBe(main);
    expect(worker).not.toBe(main);
    expect(main.connection).toBe("shared");
    expect(worker.connection).toBe("shared");
    expect(main.runtime).toBe(factory.executionRuntime);
    expect(worker.runtime).toBe(factory.executionRuntime);
    expect(main.policy).toEqual(DEFAULT_PROVIDER_EXECUTION_POLICY);
    expect(main.capabilities).toMatchObject({ streaming: true, tools: true });
  });

  it("enforces effective capability narrowing before delegating to the adapter", async () => {
    const registry = registryWithFake();
    const config = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "fake.test",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "FAKE_KEY",
          },
        },
        models: {
          main: {
            connection: "main",
            model: "m",
            capabilityOverrides: { tools: false },
          },
        },
      },
      { registry, env: {} },
    ).config;
    const { ProviderFactory } = await import("../provider-factory.js");
    const factory = new ProviderFactory({
      config,
      registry,
      env: { FAKE_KEY: "secret" },
    });
    const provider = await factory.createProvider("main");
    expect(provider.capabilities?.tools).toBe(false);
    const iterator = provider
      .stream(
        request({
          tools: [
            {
              name: "echo",
              description: "echo",
              parameters: { type: "object", properties: {} },
              readOnly: true,
            },
          ],
        }),
      )
      [Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow();
  });

  it("resolves credentials through the service and fails without echoing values", async () => {
    const registry = registryWithFake();
    const config = normalizeProviderConfig(
      {
        providers: {
          main: {
            adapter: "fake.test",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "FAKE_KEY",
          },
        },
        models: { main: { connection: "main", model: "m" } },
      },
      { registry, env: {} },
    ).config;
    const { ProviderFactory } = await import("../provider-factory.js");
    const missing = new ProviderFactory({
      config,
      registry,
      credentialResolver: createProviderCredentialService({
        env: {},
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
    });
    await expect(missing.createProvider("main")).rejects.toThrow(/FAKE_KEY/);

    const invalid = new ProviderFactory({
      config,
      registry,
      credentialResolver: createProviderCredentialService({
        env: { FAKE_KEY: "bad\r\nvalue" },
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
    });
    const error = await invalid
      .createProvider("main")
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).category).toBe("credential");
    expect((error as Error).message).toContain("FAKE_KEY");
    expect((error as Error).message).not.toContain("bad\r\nvalue");
  });
});
