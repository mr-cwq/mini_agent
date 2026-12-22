import {
  ConfigError,
  createEmptyCapabilityDescriptor,
  ProviderError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterRegistry,
} from "../adapters/registry.js";
import { resolveProviderAuthStrategy } from "../adapters/security.js";
import type { ProviderAdapterDefinition } from "../adapters/types.js";
import { normalizeProviderConfig } from "../config/normalize.js";
import type {
  ModelProfile,
  ModelRole,
  ProviderConfig,
} from "../config/schema.js";
import { createProviderCredentialService } from "../credentials/service.js";
import { ProviderKeychainError } from "../credentials/types.js";
import {
  type ProviderAttemptObservation,
  type ProviderCircuitChange,
  ProviderExecutionRuntime,
} from "../execution/runtime.js";
import { FakeProvider } from "../fake.js";
import { FakeProviderKeychainBackend } from "../testing/credentials.js";
import { ManualProviderClock } from "../testing/manual-clock.js";
import {
  type MockProviderServer,
  startMockProviderServer,
} from "../testing/mock-server.js";
import {
  checkProviderDiagnosticsLive,
  discoverProviderModels,
  providerCheckFailureKind,
} from "./index.js";

const servers: MockProviderServer[] = [];

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0] = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function modelListResponse(ids: readonly string[]): {
  status: number;
  json: unknown;
} {
  return {
    status: 200,
    json: { object: "list", data: ids.map((id) => ({ id })) },
  };
}

function providerEntry(
  baseURL: string,
  apiKeyEnv: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    adapter: "openai-compatible",
    baseURL: `${baseURL}/v1`,
    apiKeyEnv,
    ...extra,
  };
}

function configFromRaw(
  providers: Record<string, Record<string, unknown>>,
  models: Record<string, ModelProfile> = {},
  roles: Record<string, ModelRole> = {},
  registry?: ProviderAdapterRegistry,
): ProviderConfig {
  return normalizeProviderConfig(
    { providers, models, roles },
    { env: {}, ...(registry !== undefined ? { registry } : {}) },
  ).config;
}

function observerRecorder(): {
  observations: ProviderAttemptObservation[];
  circuits: ProviderCircuitChange[];
  observer: {
    onAttempt(observation: ProviderAttemptObservation): void;
    onCircuitChange(change: ProviderCircuitChange): void;
  };
} {
  const observations: ProviderAttemptObservation[] = [];
  const circuits: ProviderCircuitChange[] = [];
  return {
    observations,
    circuits,
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
      onCircuitChange(change) {
        circuits.push(change);
      },
    },
  };
}

function customRegistry(
  overrides: Partial<ProviderAdapterDefinition<Record<string, never>>> = {},
): ProviderAdapterRegistry {
  const registry = createDefaultProviderRegistry();
  const bearer = resolveProviderAuthStrategy("bearer");
  if (bearer === undefined) {
    throw new Error("Expected bearer auth strategy.");
  }
  const definition: ProviderAdapterDefinition<Record<string, never>> = {
    id: "custom.test",
    defaultCredentialEnv: "CUSTOM_KEY",
    defaultCapabilities: createEmptyCapabilityDescriptor(),
    validateFields() {
      return { ok: true, value: {} };
    },
    resolveAuth() {
      return { ok: true, value: bearer };
    },
    createProvider() {
      return new FakeProvider([], { name: "custom.test" });
    },
    ...overrides,
  };
  registry.register(definition);
  return registry;
}

function customConfig(
  registry: ProviderAdapterRegistry,
  models: Record<string, ModelProfile> = {},
  roles: Record<string, ModelRole> = {},
): ProviderConfig {
  return configFromRaw(
    {
      primary: {
        adapter: "custom.test",
        baseURL: "https://custom.example/v1",
        apiKeyEnv: "CUSTOM_KEY",
      },
    },
    models,
    roles,
    registry,
  );
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject.");
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition.");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

describe("discoverProviderModels", () => {
  it("lists discovered models for all connections sequentially in config order and normalizes results", async () => {
    const primary = await startServer({
      responses: [
        {
          status: 200,
          json: {
            data: [
              {
                id: "model-b",
                displayName: "Model B",
                contextWindow: 64_000,
                object: "model",
                extra: { ignored: true },
              },
              { id: "model-a", object: "model" },
            ],
          },
        },
      ],
    });
    const secondary = await startServer({
      responses: [
        {
          status: 200,
          json: { data: [{ id: "secondary-z" }, { id: "secondary-a" }] },
        },
      ],
    });
    const config = configFromRaw({
      primary: providerEntry(primary.url, "PRIMARY_KEY"),
      secondary: providerEntry(secondary.url, "SECONDARY_KEY"),
    });
    const original = structuredClone(config);
    const env = {
      PRIMARY_KEY: "primary-secret",
      SECONDARY_KEY: "secondary-secret",
    };
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "env credentials must not touch keychain",
      ),
    });
    const credentials = createProviderCredentialService({
      env,
      keychainBackend: backend,
    });
    const { observations, circuits, observer } = observerRecorder();
    const runtime = new ProviderExecutionRuntime({ observer });
    const events: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      events.push(`start:${url}`);
      try {
        return await globalThis.fetch(input, init);
      } finally {
        events.push(`end:${url}`);
      }
    };

    const report = await discoverProviderModels({
      config,
      credentials,
      runtime,
      fetchImpl,
    });

    expect(report).toEqual({
      connection: null,
      connections: [
        {
          connection: "primary",
          adapter: "openai-compatible",
          models: [
            { id: "model-a" },
            {
              id: "model-b",
              displayName: "Model B",
              contextWindow: 64_000,
            },
          ],
        },
        {
          connection: "secondary",
          adapter: "openai-compatible",
          models: [{ id: "secondary-a" }, { id: "secondary-z" }],
        },
      ],
    });
    expect(events).toEqual([
      `start:${primary.url}/v1/models`,
      `end:${primary.url}/v1/models`,
      `start:${secondary.url}/v1/models`,
      `end:${secondary.url}/v1/models`,
    ]);
    expect(primary.requests[0]?.method).toBe("GET");
    expect(primary.requests[0]?.path).toBe("/v1/models");
    expect(primary.requests[0]?.header("authorization")).toBe(
      "Bearer primary-secret",
    );
    expect(secondary.requests[0]?.header("authorization")).toBe(
      "Bearer secondary-secret",
    );
    expect(observations).toEqual([
      expect.objectContaining({
        connection: "primary",
        adapter: "openai-compatible",
        attempt: 1,
        outcome: "success",
        decision: "completed",
        operation: "models",
      }),
      expect.objectContaining({
        connection: "secondary",
        adapter: "openai-compatible",
        attempt: 1,
        outcome: "success",
        decision: "completed",
        operation: "models",
      }),
    ]);
    expect(observations.every((entry) => entry.stats === undefined)).toBe(true);
    expect(
      observations.every((entry) => entry.breakerState === undefined),
    ).toBe(true);
    expect(circuits).toEqual([]);
    expect(backend.calls).toEqual([]);
    expect(config).toEqual(original);
  });

  it("filters to one connection and rejects malformed or unknown filters before I/O", async () => {
    const primary = await startServer({
      responses: [modelListResponse(["primary-model"])],
    });
    const secondary = await startServer({
      responses: [modelListResponse(["secondary-model"])],
    });
    const config = configFromRaw({
      primary: providerEntry(primary.url, "PRIMARY_KEY"),
      secondary: providerEntry(secondary.url, "SECONDARY_KEY"),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "p", SECONDARY_KEY: "s" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const report = await discoverProviderModels({
      config,
      credentials,
      connection: "secondary",
    });
    expect(report).toEqual({
      connection: "secondary",
      connections: [
        {
          connection: "secondary",
          adapter: "openai-compatible",
          models: [{ id: "secondary-model" }],
        },
      ],
    });
    expect(primary.requests).toEqual([]);
    expect(secondary.requests).toHaveLength(1);

    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("must not fetch");
    };
    const malformed = await rejected(
      discoverProviderModels({
        config,
        credentials,
        connection: "../escape",
        fetchImpl,
      }),
    );
    expect(malformed).toMatchObject({ code: "malformed_target" });
    const unknown = await rejected(
      discoverProviderModels({
        config,
        credentials,
        connection: "missing",
        fetchImpl,
      }),
    );
    expect(unknown).toMatchObject({ code: "target_not_found" });
    expect(fetchCalls).toBe(0);
  });

  it("retries rate limits with Retry-After through the shared operation engine", async () => {
    const server = await startServer({
      responses: [
        {
          status: 429,
          headers: { "retry-after": "0" },
          body: "RATE_LIMIT_BODY_SECRET",
        },
        modelListResponse(["ok-model"]),
      ],
    });
    const config = configFromRaw({
      primary: providerEntry(server.url, "PRIMARY_KEY", {
        limits: { rateLimit: null },
        retry: {
          maxAttempts: 2,
          baseDelayMs: 1,
          maxDelayMs: 5,
          maxRetryAfterMs: 1_000,
        },
      }),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const { observations, observer } = observerRecorder();
    const runtime = new ProviderExecutionRuntime({ observer });

    const report = await discoverProviderModels({
      config,
      credentials,
      runtime,
    });

    expect(report.connections[0]?.models).toEqual([{ id: "ok-model" }]);
    expect(server.requests).toHaveLength(2);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations[0]).toMatchObject({
      attempt: 1,
      category: "rate_limit",
      status: 429,
      waitMs: 0,
    });
    expect(observations[1]).toMatchObject({
      attempt: 2,
      decision: "completed",
    });
    expect(
      observations.every((entry) => entry.breakerState === undefined),
    ).toBe(true);
  });

  it("maps authentication, server, and network failures to sanitized ProviderErrors", async () => {
    const authServer = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_auth" },
          body: "AUTH_BODY_SECRET primary-secret",
        },
      ],
    });
    const authConfig = configFromRaw({
      primary: providerEntry(authServer.url, "PRIMARY_KEY"),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const { observations, observer } = observerRecorder();
    const authError = await rejected(
      discoverProviderModels({
        config: authConfig,
        credentials,
        runtime: new ProviderExecutionRuntime({ observer }),
      }),
    );
    expect(authError).toBeInstanceOf(ProviderError);
    expect(authError).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "openai-compatible",
      connection: "primary",
      attempt: 1,
    });
    expect((authError as Error).message).not.toContain("AUTH_BODY_SECRET");
    expect((authError as Error).message).not.toContain("primary-secret");
    expect(authServer.requests).toHaveLength(1);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "authentication",
    });

    const serverErrorServer = await startServer({
      responses: [
        {
          status: 500,
          body: "SERVER_BODY_SECRET",
        },
      ],
    });
    const serverError = await rejected(
      discoverProviderModels({
        config: configFromRaw({
          primary: providerEntry(serverErrorServer.url, "PRIMARY_KEY", {
            retry: { maxAttempts: 1, baseDelayMs: 0 },
          }),
        }),
        credentials,
      }),
    );
    expect(serverError).toBeInstanceOf(ProviderError);
    expect(serverError).toMatchObject({
      category: "server",
      status: 500,
      attempt: 1,
    });
    expect((serverError as Error).message).not.toContain("SERVER_BODY_SECRET");

    const closedServer = await startServer();
    const closedUrl = closedServer.url;
    await closedServer.close();
    const networkError = await rejected(
      discoverProviderModels({
        config: configFromRaw({
          primary: providerEntry(closedUrl, "PRIMARY_KEY", {
            retry: { maxAttempts: 1, baseDelayMs: 0 },
          }),
        }),
        credentials,
      }),
    );
    expect(networkError).toBeInstanceOf(ProviderError);
    expect(networkError).toMatchObject({ category: "network", attempt: 1 });
    expect((networkError as Error).message).not.toContain("primary-secret");
  });

  it("applies connection headers and total timeouts from connection policy", async () => {
    const server = await startServer({
      responses: [{ delayMs: 200, ...modelListResponse(["late-model"]) }],
    });
    const config = configFromRaw({
      primary: providerEntry(server.url, "PRIMARY_KEY", {
        headers: { "X-Trace": "live-trace" },
        retry: { maxAttempts: 1, baseDelayMs: 0 },
        timeouts: {
          headersTimeoutMs: 1_000,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 25,
        },
      }),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const { observations, observer } = observerRecorder();

    const error = await rejected(
      discoverProviderModels({
        config,
        credentials,
        runtime: new ProviderExecutionRuntime({ observer }),
      }),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "timeout",
      retryable: true,
      attempt: 1,
    });
    expect((error as Error).message).toMatch(/total timeout/i);
    expect(server.requests[0]?.header("x-trace")).toBe("live-trace");
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "timeout",
      timeoutKind: "total",
    });
  });

  it("honors caller cancellation without retrying", async () => {
    const server = await startServer({
      responses: [{ delayMs: 1_000, ...modelListResponse(["never"]) }],
    });
    const config = configFromRaw({
      primary: providerEntry(server.url, "PRIMARY_KEY", {
        retry: { maxAttempts: 3, baseDelayMs: 1 },
      }),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const controller = new AbortController();
    const pending = discoverProviderModels({
      config,
      credentials,
      signal: controller.signal,
    });
    await waitFor(() => server.requests.length === 1);
    controller.abort(new Error("live discovery cancelled"));

    const error = await rejected(pending);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("live discovery cancelled");
    expect(server.requests).toHaveLength(1);
  });

  it("bypasses circuit breaker reads and writes while keeping observations", async () => {
    const clock = new ManualProviderClock();
    const { observations, circuits, observer } = observerRecorder();
    const runtime = new ProviderExecutionRuntime({ ports: clock, observer });
    const gate = runtime.beginCircuitAttempt("primary", {
      failureThreshold: 1,
      cooldownMs: 10_000,
      halfOpenMaxProbes: 1,
    });
    if (!gate.allowed) {
      throw new Error("Expected closed breaker.");
    }
    gate.lease.complete("retryable_failure");
    expect(runtime.circuitState("primary")).toBe("open");
    const circuitChangesBefore = circuits.length;
    observations.length = 0;

    const server = await startServer({
      responses: [modelListResponse(["ready-model"])],
    });
    const config = configFromRaw({
      primary: providerEntry(server.url, "PRIMARY_KEY", {
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 10_000,
          halfOpenMaxProbes: 1,
        },
      }),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const report = await discoverProviderModels({
      config,
      credentials,
      runtime,
    });

    expect(report.connections[0]?.models).toEqual([{ id: "ready-model" }]);
    expect(server.requests).toHaveLength(1);
    expect(runtime.circuitState("primary")).toBe("open");
    expect(circuits).toHaveLength(circuitChangesBefore);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      outcome: "success",
      decision: "completed",
    });
    expect(observations[0]?.breakerState).toBeUndefined();
  });

  it("applies connection concurrency permits through the shared runtime", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const server = await startServer({
      handler: async (_request, context) => {
        if (context.index === 0) {
          await firstStarted;
          return modelListResponse(["first-model"]);
        }
        return modelListResponse(["second-model"]);
      },
    });
    const config = configFromRaw({
      primary: providerEntry(server.url, "PRIMARY_KEY", {
        limits: { maxConcurrent: 1, maxQueued: 4, rateLimit: null },
      }),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const runtime = new ProviderExecutionRuntime();
    const first = discoverProviderModels({ config, credentials, runtime });
    await waitFor(() => server.requests.length === 1);
    const second = discoverProviderModels({ config, credentials, runtime });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(server.requests).toHaveLength(1);
    releaseFirst?.();

    const [firstReport, secondReport] = await Promise.all([first, second]);
    expect(firstReport.connections[0]?.models).toEqual([{ id: "first-model" }]);
    expect(secondReport.connections[0]?.models).toEqual([
      { id: "second-model" },
    ]);
    expect(server.requests).toHaveLength(2);
  });

  it("fails closed on malformed adapter discovery results", async () => {
    const registry = customRegistry({
      listModels: async () => [{ id: "dup" }, { id: "dup" }],
    });
    const config = customConfig(registry);
    const credentials = createProviderCredentialService({
      env: { CUSTOM_KEY: "custom-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const error = await rejected(
      discoverProviderModels({ config, credentials, registry }),
    );
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "custom.test",
      connection: "primary",
    });
    expect((error as Error).message).toMatch(/duplicate/i);
  });

  it("attempts every configured connection and prefers local failures for exit 2", async () => {
    const primary = await startServer({
      responses: [
        { status: 500, body: "PRIMARY_ERROR_SECRET" },
        { status: 500, body: "PRIMARY_ERROR_SECRET" },
      ],
    });
    const secondary = await startServer({
      responses: [modelListResponse(["secondary-model"])],
    });
    const providerExtra = { retry: { maxAttempts: 1, baseDelayMs: 0 } };
    const liveConfig = configFromRaw({
      primary: providerEntry(primary.url, "PRIMARY_KEY", providerExtra),
      secondary: providerEntry(secondary.url, "SECONDARY_KEY", providerExtra),
    });
    const bothCredentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret", SECONDARY_KEY: "secondary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const liveError = await rejected(
      discoverProviderModels({
        config: liveConfig,
        credentials: bothCredentials,
      }),
    );

    expect(liveError).toBeInstanceOf(ProviderError);
    expect(liveError).toMatchObject({
      category: "server",
      connection: "primary",
    });
    expect(primary.requests).toHaveLength(1);
    expect(secondary.requests).toHaveLength(1);

    primary.clearRequests();
    secondary.clearRequests();
    const localConfig = configFromRaw({
      primary: providerEntry(primary.url, "PRIMARY_KEY", providerExtra),
      secondary: providerEntry(secondary.url, "SECONDARY_KEY", providerExtra),
    });
    const missingSecondary = createProviderCredentialService({
      env: { PRIMARY_KEY: "primary-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const localError = await rejected(
      discoverProviderModels({
        config: localConfig,
        credentials: missingSecondary,
      }),
    );

    expect(localError).toBeInstanceOf(ProviderError);
    expect(localError).toMatchObject({
      category: "credential",
      connection: "secondary",
    });
    expect(primary.requests).toHaveLength(1);
    expect(secondary.requests).toEqual([]);
  });

  it("classifies adapter ConfigError failures inside live operations as local", async () => {
    const registry = customRegistry({
      probe: async () => {
        throw new ConfigError("custom probe configuration invalid");
      },
      listModels: async () => {
        throw new ConfigError("custom listing configuration invalid");
      },
    });
    const config = customConfig(registry);
    const credentials = createProviderCredentialService({
      env: { CUSTOM_KEY: "custom-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const checkReport = await checkProviderDiagnosticsLive({
      config,
      credentials,
      registry,
      target: "connection:primary",
    });
    expect(checkReport.status).toBe("fail");
    expect(providerCheckFailureKind(checkReport)).toBe("local");
    expect(
      checkReport.targets[0]?.checks.find((check) => check.id === "live:probe"),
    ).toEqual({
      id: "live:probe",
      status: "fail",
      detail: "custom probe configuration invalid",
      failureKind: "local",
    });

    const listingError = await rejected(
      discoverProviderModels({ config, credentials, registry }),
    );
    expect(listingError).toBeInstanceOf(ConfigError);
    expect((listingError as Error).message).toBe(
      "custom listing configuration invalid",
    );
  });

  it("rejects adapters without model listing as unsupported", async () => {
    const registry = customRegistry();
    const config = customConfig(registry);
    const credentials = createProviderCredentialService({
      env: { CUSTOM_KEY: "custom-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const error = await rejected(
      discoverProviderModels({ config, credentials, registry }),
    );
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "unsupported_capability",
      retryable: false,
      connection: "primary",
    });
  });
});

describe("checkProviderDiagnosticsLive", () => {
  function checkConfig(
    primaryUrl: string,
    options: {
      capabilityOverrides?: Record<string, boolean>;
      providerExtra?: Record<string, unknown>;
      roles?: Record<string, ModelRole>;
    } = {},
  ): ProviderConfig {
    return configFromRaw(
      {
        primary: providerEntry(
          primaryUrl,
          "PRIMARY_KEY",
          options.providerExtra,
        ),
      },
      {
        main: {
          connection: "primary",
          model: "main-model",
          ...(options.capabilityOverrides !== undefined
            ? { capabilityOverrides: options.capabilityOverrides }
            : {}),
        },
      },
      options.roles ?? { orchestrator: { candidates: ["main"] } },
    );
  }

  it("appends bounded adapter probe checks and reports credential source only", async () => {
    const server = await startServer({
      responses: [modelListResponse(["a", "b"])],
    });
    const config = checkConfig(server.url);
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "env hit must not touch keychain",
      ),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "probe-secret-value" },
      keychainBackend: backend,
    });
    const { observations, observer } = observerRecorder();
    const runtime = new ProviderExecutionRuntime({ observer });

    const report = await checkProviderDiagnosticsLive({
      config,
      credentials,
      runtime,
      target: "main",
      knownSecrets: () => ["probe-secret-value"],
    });

    expect(report.status).toBe("pass");
    expect(providerCheckFailureKind(report)).toBeUndefined();
    expect(report.targets[0]?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "config", status: "pass" }),
        expect.objectContaining({
          id: "credential",
          status: "pass",
          credential: { source: "env", envVar: "PRIMARY_KEY" },
        }),
        {
          id: "live:models",
          status: "pass",
          detail: "Model listing reachable (2 models).",
        },
      ]),
    );
    expect(JSON.stringify(report)).not.toContain("probe-secret-value");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(backend.calls).toEqual([]);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      connection: "primary",
      adapter: "openai-compatible",
      outcome: "success",
      decision: "completed",
      operation: "probe",
    });
    expect(observations[0]?.breakerState).toBeUndefined();
  });

  it("probes connections sequentially in config order when no target is supplied", async () => {
    const primary = await startServer({
      responses: [modelListResponse(["p"])],
    });
    const secondary = await startServer({
      responses: [modelListResponse(["s"])],
    });
    const config = configFromRaw({
      secondary: providerEntry(secondary.url, "SECONDARY_KEY"),
      primary: providerEntry(primary.url, "PRIMARY_KEY"),
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "p", SECONDARY_KEY: "s" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const events: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      events.push(`start:${url}`);
      try {
        return await globalThis.fetch(input, init);
      } finally {
        events.push(`end:${url}`);
      }
    };

    const report = await checkProviderDiagnosticsLive({
      config,
      credentials,
      fetchImpl,
    });

    expect(report.status).toBe("pass");
    expect(events).toEqual([
      `start:${secondary.url}/v1/models`,
      `end:${secondary.url}/v1/models`,
      `start:${primary.url}/v1/models`,
      `end:${primary.url}/v1/models`,
    ]);
    expect(
      report.targets.map((target) => `${target.kind}:${target.name}`),
    ).toEqual(["connection:primary", "connection:secondary"]);
  });

  it("probes each connection target once when no target is supplied", async () => {
    const primary = await startServer({
      responses: [modelListResponse(["p"])],
    });
    const secondary = await startServer({
      responses: [modelListResponse(["s"])],
    });
    const config = configFromRaw(
      {
        primary: providerEntry(primary.url, "PRIMARY_KEY"),
        secondary: providerEntry(secondary.url, "SECONDARY_KEY"),
      },
      {
        main: { connection: "primary", model: "main" },
        backup: { connection: "secondary", model: "backup" },
      },
    );
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "p", SECONDARY_KEY: "s" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const report = await checkProviderDiagnosticsLive({ config, credentials });

    expect(report.status).toBe("pass");
    expect(primary.requests).toHaveLength(1);
    expect(secondary.requests).toHaveLength(1);
    const connectionChecks = report.targets
      .filter((target) => target.kind === "connection")
      .map((target) => [
        target.name,
        target.checks.filter((check) => check.id.startsWith("live:")),
      ]);
    expect(connectionChecks).toEqual([
      [
        "primary",
        [
          {
            id: "live:models",
            status: "pass",
            detail: "Model listing reachable (1 model).",
          },
        ],
      ],
      [
        "secondary",
        [
          {
            id: "live:models",
            status: "pass",
            detail: "Model listing reachable (1 model).",
          },
        ],
      ],
    ]);
    expect(
      report.targets
        .filter((target) => target.kind === "profile")
        .flatMap((target) =>
          target.checks.filter((check) => check.id.startsWith("live:")),
        ),
    ).toEqual([]);
  });

  it("maps upstream probe failures to redacted live check results", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_probe_auth" },
          body: "PROBE_BODY_SECRET probe-secret-value",
        },
      ],
    });
    const config = checkConfig(server.url);
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "probe-secret-value" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const { observations, observer } = observerRecorder();

    const report = await checkProviderDiagnosticsLive({
      config,
      credentials,
      target: "connection:primary",
      runtime: new ProviderExecutionRuntime({ observer }),
      knownSecrets: () => ["probe-secret-value"],
    });

    expect(report.status).toBe("fail");
    expect(providerCheckFailureKind(report)).toBe("live");
    const liveCheck = report.targets[0]?.checks.find(
      (check) => check.id === "live:probe",
    );
    expect(liveCheck).toMatchObject({
      id: "live:probe",
      status: "fail",
      failureKind: "live",
    });
    expect(liveCheck?.detail).toContain("401");
    expect(liveCheck?.detail).not.toContain("PROBE_BODY_SECRET");
    expect(liveCheck?.detail).not.toContain("probe-secret-value");
    expect(JSON.stringify(report)).not.toContain("PROBE_BODY_SECRET");
    expect(JSON.stringify(report)).not.toContain("probe-secret-value");
    expect(server.requests).toHaveLength(1);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      decision: "fail",
      category: "authentication",
    });
  });

  it("retries live probes according to connection policy and records observations", async () => {
    const server = await startServer({
      responses: [
        { status: 429, headers: { "retry-after": "0" }, body: "RATE_SECRET" },
        modelListResponse(["ok"]),
      ],
    });
    const config = checkConfig(server.url, {
      providerExtra: {
        limits: { rateLimit: null },
        retry: {
          maxAttempts: 2,
          baseDelayMs: 1,
          maxDelayMs: 5,
          maxRetryAfterMs: 1_000,
        },
      },
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "probe-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const { observations, observer } = observerRecorder();

    const report = await checkProviderDiagnosticsLive({
      config,
      credentials,
      runtime: new ProviderExecutionRuntime({ observer }),
      target: "connection:primary",
    });

    expect(report.status).toBe("pass");
    expect(server.requests).toHaveLength(2);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations[0]).toMatchObject({
      attempt: 1,
      category: "rate_limit",
      waitMs: 0,
      operation: "probe",
    });
    expect(observations.every((entry) => entry.stats === undefined)).toBe(true);
    expect(
      report.targets[0]?.checks.find((check) => check.id === "live:models"),
    ).toMatchObject({ status: "pass" });
  });

  it("skips live probes on local failures and keeps local exit-2 precedence", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("must not fetch");
    };
    const config = checkConfig("http://127.0.0.1:1");
    const credentials = createProviderCredentialService({
      env: {},
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const missingCredential = await checkProviderDiagnosticsLive({
      config,
      credentials,
      target: "connection:primary",
      fetchImpl,
    });
    expect(missingCredential.status).toBe("fail");
    expect(providerCheckFailureKind(missingCredential)).toBe("local");
    expect(
      missingCredential.targets[0]?.checks.find(
        (check) => check.id === "live:probe",
      ),
    ).toEqual({
      id: "live:probe",
      status: "skip",
      detail:
        "Skipped because local configuration or credential checks failed.",
    });
    expect(fetchCalls).toBe(0);

    const server = await startServer({
      responses: [{ status: 500, body: "SERVER_SECRET" }],
    });
    const precedenceConfig = checkConfig(server.url, {
      capabilityOverrides: { tools: false },
      providerExtra: { retry: { maxAttempts: 1, baseDelayMs: 0 } },
      roles: {},
    });
    const envCredentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "probe-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const precedence = await checkProviderDiagnosticsLive({
      config: precedenceConfig,
      credentials: envCredentials,
      target: "main",
      capabilities: ["tools"],
    });

    expect(precedence.status).toBe("fail");
    expect(providerCheckFailureKind(precedence)).toBe("local");
    expect(
      precedence.targets[0]?.checks.find(
        (check) => check.id === "capability:tools",
      ),
    ).toMatchObject({ status: "fail" });
    expect(
      precedence.targets[0]?.checks.find((check) => check.id === "live:probe"),
    ).toMatchObject({ status: "fail", failureKind: "live" });
    expect(server.requests).toHaveLength(1);
  });

  it("maps probe timeout, network failure, and malformed reports to live failures", async () => {
    const slow = await startServer({
      responses: [{ delayMs: 200, ...modelListResponse(["late"]) }],
    });
    const timeoutConfig = checkConfig(slow.url, {
      providerExtra: {
        retry: { maxAttempts: 1, baseDelayMs: 0 },
        timeouts: {
          headersTimeoutMs: 25,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 1_000,
        },
      },
      roles: {},
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "probe-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const timeoutReport = await checkProviderDiagnosticsLive({
      config: timeoutConfig,
      credentials,
      target: "connection:primary",
    });
    expect(providerCheckFailureKind(timeoutReport)).toBe("live");
    expect(
      timeoutReport.targets[0]?.checks.find(
        (check) => check.id === "live:probe",
      )?.detail,
    ).toMatch(/timed out|timeout/i);

    const malformedRegistry = customRegistry({
      probe: async () => ({
        checks: [
          { id: "ok", status: "pass" },
          { id: "ok", status: "pass" },
        ],
      }),
    });
    const malformedConfig = customConfig(malformedRegistry);
    const customCredentials = createProviderCredentialService({
      env: { CUSTOM_KEY: "custom-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const malformedReport = await checkProviderDiagnosticsLive({
      config: malformedConfig,
      credentials: customCredentials,
      registry: malformedRegistry,
      target: "connection:primary",
    });
    expect(providerCheckFailureKind(malformedReport)).toBe("live");
    expect(
      malformedReport.targets[0]?.checks.find(
        (check) => check.id === "live:probe",
      ),
    ).toMatchObject({
      status: "fail",
      failureKind: "live",
      detail: expect.stringMatching(/invalid report/i),
    });
  });

  it("skips probes for adapters without probe support and maps adapter check failures", async () => {
    const noProbeRegistry = customRegistry();
    const noProbeConfig = customConfig(noProbeRegistry);
    const credentials = createProviderCredentialService({
      env: { CUSTOM_KEY: "custom-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const skipped = await checkProviderDiagnosticsLive({
      config: noProbeConfig,
      credentials,
      registry: noProbeRegistry,
      target: "connection:primary",
    });
    expect(skipped.status).toBe("pass");
    expect(providerCheckFailureKind(skipped)).toBeUndefined();
    expect(
      skipped.targets[0]?.checks.find((check) => check.id === "live:probe"),
    ).toEqual({
      id: "live:probe",
      status: "skip",
      detail: 'Adapter "custom.test" does not implement a live probe.',
    });

    const failingRegistry = customRegistry({
      probe: async () => ({
        checks: [
          { id: "reachable", status: "pass", detail: "Reachable" },
          {
            id: "auth",
            status: "fail",
            detail: "Auth rejected opaque-secret-token",
          },
        ],
      }),
    });
    const failingConfig = customConfig(failingRegistry);
    const report = await checkProviderDiagnosticsLive({
      config: failingConfig,
      credentials,
      registry: failingRegistry,
      target: "connection:primary",
      knownSecrets: () => ["opaque-secret-token"],
    });
    expect(report.status).toBe("fail");
    expect(providerCheckFailureKind(report)).toBe("live");
    expect(
      report.targets[0]?.checks
        .filter((check) => check.id.startsWith("live:"))
        .map((check) => check),
    ).toEqual([
      {
        id: "live:reachable",
        status: "pass",
        detail: "Reachable",
      },
      {
        id: "live:auth",
        status: "fail",
        detail: "Auth rejected [REDACTED]",
        failureKind: "live",
      },
    ]);
  });

  it("honors cancellation during a live probe", async () => {
    const server = await startServer({
      responses: [{ delayMs: 1_000, ...modelListResponse(["never"]) }],
    });
    const config = checkConfig(server.url, { roles: {} });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "probe-secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const controller = new AbortController();
    const pending = checkProviderDiagnosticsLive({
      config,
      credentials,
      target: "connection:primary",
      signal: controller.signal,
    });
    await waitFor(() => server.requests.length === 1);
    controller.abort(new Error("probe cancelled"));

    const error = await rejected(pending);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("probe cancelled");
    expect(server.requests).toHaveLength(1);
  });
});

describe("providerCheckFailureKind", () => {
  function emptyReport(
    status: "pass" | "fail",
    failureKind?: "local" | "live",
  ) {
    return {
      status,
      targets: [
        {
          kind: "connection" as const,
          name: "primary",
          status,
          checks: [
            {
              id: "live:probe",
              status: status === "fail" ? ("fail" as const) : ("pass" as const),
              detail: "detail",
              ...(failureKind !== undefined ? { failureKind } : {}),
            },
          ],
        },
      ],
      roles: [],
    };
  }

  it("distinguishes pass, local failures, live failures, and local precedence", () => {
    expect(providerCheckFailureKind(emptyReport("pass"))).toBeUndefined();
    expect(providerCheckFailureKind(emptyReport("fail"))).toBe("local");
    expect(providerCheckFailureKind(emptyReport("fail", "local"))).toBe(
      "local",
    );
    expect(providerCheckFailureKind(emptyReport("fail", "live"))).toBe("live");

    const mixed = {
      status: "fail" as const,
      targets: [
        {
          kind: "connection" as const,
          name: "primary",
          status: "fail" as const,
          checks: [
            {
              id: "live:probe",
              status: "fail" as const,
              detail: "live failed",
              failureKind: "live" as const,
            },
          ],
        },
        {
          kind: "profile" as const,
          name: "main",
          status: "fail" as const,
          checks: [
            {
              id: "config",
              status: "fail" as const,
              detail: "bad config",
            },
          ],
        },
      ],
      roles: [],
    };
    expect(providerCheckFailureKind(mixed)).toBe("local");
  });
});
