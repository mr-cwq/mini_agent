import {
  type CapabilityDescriptor,
  ConfigError,
  createEmptyCapabilityDescriptor,
} from "@mini-agent/core";
import {
  checkProviderDiagnostics,
  checkProviderDiagnosticsLive,
  createDefaultProviderRegistry,
  createProviderCredentialService,
  defineProviderAdapter,
  discoverProviderModels,
  FakeProvider,
  type FakeTurn,
  listProviderDiagnostics,
  normalizeProviderConfig,
  type ProviderAdapterRegistry,
  type ProviderAdapterResolution,
  ProviderFactory,
  ProviderRegistryError,
  resolveProviderAuthStrategy,
} from "@mini-agent/providers";
import {
  FakeProviderKeychainBackend,
  runContractScenario,
} from "@mini-agent/providers/testing";
import { describe, expect, it } from "vitest";

interface AcmeFields {
  readonly endpointTag: string;
}

function acmeCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.inputModalities.text = true;
  capabilities.embeddings = true;
  capabilities.modelListing = true;
  capabilities.tokenCounting.provider = true;
  return capabilities;
}

function createAcmeAdapter(
  options: {
    readonly id?: string;
    readonly defaultCapabilities?: CapabilityDescriptor;
    readonly turns?: readonly FakeTurn[];
  } = {},
) {
  const capabilities = options.defaultCapabilities ?? acmeCapabilities();
  const createdInputs: ProviderAdapterResolution<AcmeFields>[] = [];
  const innerProviders: FakeProvider[] = [];
  const definition = defineProviderAdapter<AcmeFields>({
    id: options.id ?? "acme.custom",
    defaultCredentialEnv: "ACME_API_KEY",
    defaultCapabilities: capabilities,
    reservedHeaders: ["x-acme-version"],
    validateFields(raw, context) {
      const issues = [];
      for (const key of Object.keys(raw)) {
        if (key !== "endpointTag") {
          issues.push({
            path: `${context.path}.${key}`,
            message: `Unknown field "${key}".`,
          });
        }
      }
      const tag = raw.endpointTag;
      if (typeof tag !== "string" || tag === "") {
        issues.push({
          path: `${context.path}.endpointTag`,
          message: "endpointTag must be a non-empty string.",
        });
      }
      if (issues.length > 0) {
        return { ok: false, issues };
      }
      return { ok: true, value: { endpointTag: tag as string } };
    },
    resolveAuth(auth, context) {
      if (auth !== undefined) {
        return {
          ok: false,
          issues: [
            {
              path: `${context.path}.auth`,
              message: "Acme adapter accepts omitted auth only.",
            },
          ],
        };
      }
      const bearer = resolveProviderAuthStrategy("bearer");
      if (bearer === undefined) {
        throw new Error("Bearer auth strategy is unavailable.");
      }
      return { ok: true, value: bearer };
    },
    createProvider(input) {
      createdInputs.push(input);
      const provider = new FakeProvider(
        [
          ...(options.turns ?? [
            {
              text: "hello from acme",
              usage: {
                inputTokens: 3,
                outputTokens: 2,
                totalTokens: 5,
                source: "provider",
              },
              finishReason: "stop",
            },
          ]),
        ],
        {
          name: "acme.custom",
          capabilities: input.capabilities ?? capabilities,
        },
      );
      innerProviders.push(provider);
      return provider;
    },
    getModelMetadata(model) {
      return model === "acme-1"
        ? { displayName: "Acme One", contextWindow: 16_000 }
        : undefined;
    },
    async listModels(context) {
      return [{ id: `acme-${context.fields.endpointTag}` }];
    },
    async probe(context) {
      return {
        checks: [
          {
            id: "endpoint",
            status: "pass",
            detail: `Reached ${context.baseURL}`,
          },
        ],
      };
    },
    async embed(context, request) {
      const inputs = Array.isArray(request.input)
        ? request.input
        : [request.input];
      return {
        embeddings: inputs.map((_, index) => ({
          index,
          vector: [1, 2, 3],
        })),
        model: context.model,
      };
    },
    countTokens(context, request) {
      return {
        inputTokens: request.messages.length,
        source: context.execution === "provider" ? "provider" : "estimated",
      };
    },
  });
  return { definition, createdInputs, innerProviders };
}

function acmeConfig(registry: ProviderAdapterRegistry) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "acme.custom",
          baseURL: "https://acme.example/v1/",
          apiKeyEnv: "ACME_API_KEY",
          endpointTag: "alpha",
          headers: { "X-Trace": "trace-1" },
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "acme-1",
          capabilityOverrides: { tools: false },
        },
        worker: { connection: "primary", model: "acme-2" },
      },
      roles: {
        orchestrator: {
          candidates: ["main"],
          require: ["streaming", "embeddings"],
        },
        compact: { candidates: ["main"] },
        subagent: { candidates: ["worker"] },
      },
    },
    { env: {}, registry },
  ).config;
}

function acmeCredentials() {
  return createProviderCredentialService({
    env: { ACME_API_KEY: "acme-secret" },
    keychainBackend: new FakeProviderKeychainBackend(),
  });
}

describe("public custom adapter API", () => {
  it("registers a custom adapter and runs it through factory, diagnostics, and the contract harness", async () => {
    const registry = createDefaultProviderRegistry();
    const adapter = createAcmeAdapter();
    registry.register(adapter.definition);
    expect(registry.require("acme.custom").id).toBe("acme.custom");
    expect(registry.has("openai-compatible")).toBe(true);

    const config = acmeConfig(registry);
    const credentials = acmeCredentials();
    const factory = new ProviderFactory({
      config,
      registry,
      credentialResolver: credentials,
    });

    const provider = await factory.createProvider("main");
    expect(provider.name).toBe("acme.custom");
    expect(provider.connection).toBe("primary");
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      tools: false,
      embeddings: true,
      inputModalities: { text: true },
    });
    expect(adapter.createdInputs).toHaveLength(1);
    expect(adapter.createdInputs[0]).toMatchObject({
      connectionName: "primary",
      baseURL: "https://acme.example/v1",
      fields: { endpointTag: "alpha" },
      headers: { "X-Trace": "trace-1" },
      credential: "acme-secret",
      auth: { id: "bearer" },
      capabilities: {
        streaming: true,
        tools: false,
        embeddings: true,
      },
    });

    const scenario = await runContractScenario({
      name: "custom adapter through ProviderFactory",
      provider,
      request: {
        model: "acme-1",
        messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
        tools: [],
      },
      expected: {
        eventTypes: ["text_delta", "usage", "done"],
        text: "hello from acme",
        usage: {
          inputTokens: 3,
          outputTokens: 2,
          totalTokens: 5,
          source: "provider",
          exact: true,
        },
        finishReason: "stop",
        error: null,
      },
    });
    expect(scenario.result.text).toBe("hello from acme");
    expect(adapter.innerProviders[0]?.requests).toHaveLength(1);
    expect(adapter.innerProviders[0]?.requests[0]?.model).toBe("acme-1");

    const embedding = await factory.embed("main", {
      input: ["one", "two"],
      dimensions: 3,
    });
    expect(embedding).toEqual({
      embeddings: [
        { index: 0, vector: [1, 2, 3] },
        { index: 1, vector: [1, 2, 3] },
      ],
      model: "acme-1",
    });

    const tokenCount = await factory.countTokens("main", {
      model: "acme-1",
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
      tools: [],
    });
    expect(tokenCount).toEqual({ inputTokens: 1, source: "provider" });

    const list = listProviderDiagnostics(config, registry);
    expect(list.connections).toEqual([
      {
        name: "primary",
        adapter: "acme.custom",
        baseURL: "https://acme.example/v1",
        apiKeyEnv: "ACME_API_KEY",
      },
    ]);
    expect(list.profiles).toEqual([
      {
        name: "main",
        connection: "primary",
        model: "acme-1",
        capabilities: expect.objectContaining({
          streaming: true,
          tools: false,
          embeddings: true,
        }),
      },
      {
        name: "worker",
        connection: "primary",
        model: "acme-2",
        capabilities: expect.objectContaining({
          streaming: true,
          tools: true,
          embeddings: true,
        }),
      },
    ]);

    const offlineCheck = await checkProviderDiagnostics({
      config,
      credentials,
      registry,
      target: "profile:main",
      capabilities: ["streaming", "embeddings"],
    });
    expect(offlineCheck.status).toBe("pass");
    expect(
      offlineCheck.targets[0]?.checks
        .filter((check) => check.id.startsWith("capability:"))
        .map((check) => [check.id, check.status]),
    ).toEqual([
      ["capability:streaming", "pass"],
      ["capability:embeddings", "pass"],
    ]);

    const liveCheck = await checkProviderDiagnosticsLive({
      config,
      credentials,
      registry,
      target: "connection:primary",
    });
    expect(liveCheck.status).toBe("pass");
    expect(liveCheck.targets[0]?.checks).toContainEqual({
      id: "live:endpoint",
      status: "pass",
      detail: "Reached https://acme.example/v1",
    });

    await expect(
      discoverProviderModels({ config, credentials, registry }),
    ).resolves.toEqual({
      connection: null,
      connections: [
        {
          connection: "primary",
          adapter: "acme.custom",
          models: [{ id: "acme-alpha" }],
        },
      ],
    });
  });

  it("rejects invalid capability descriptors and reserved ids through the public API", () => {
    const registry = createDefaultProviderRegistry();
    const invalidCapabilities = {
      ...acmeCapabilities(),
      streaming: "yes",
    } as unknown as CapabilityDescriptor;
    const invalid = createAcmeAdapter({
      id: "acme.invalid",
      defaultCapabilities: invalidCapabilities,
    });

    let capabilityError: unknown;
    try {
      registry.register(invalid.definition);
    } catch (error) {
      capabilityError = error;
    }
    expect(capabilityError).toBeInstanceOf(ConfigError);
    expect(capabilityError).toBeInstanceOf(ProviderRegistryError);
    expect(capabilityError).toMatchObject({
      code: "invalid_adapter_capabilities",
      adapterId: "acme.invalid",
    });
    expect((capabilityError as Error).message).toMatch(/streaming/);
    expect(registry.has("acme.invalid")).toBe(false);

    for (const builtIn of [
      "openai-compatible",
      "anthropic",
      "openai-responses",
      "google-gemini",
    ] as const) {
      const reserved = createAcmeAdapter({ id: builtIn });
      let reservedError: unknown;
      try {
        registry.register(reserved.definition);
      } catch (error) {
        reservedError = error;
      }
      expect(reservedError).toBeInstanceOf(ProviderRegistryError);
      expect(reservedError).toMatchObject({
        code: "reserved_adapter_id",
        adapterId: builtIn,
      });
      expect(registry.require(builtIn).id).toBe(builtIn);
    }
  });

  it("stamps connection metadata emitted by a custom adapter at the execution boundary", async () => {
    const registry = createDefaultProviderRegistry();
    const adapter = createAcmeAdapter({
      turns: [
        {
          reasoning: {
            deltas: ["think"],
            providerMetadata: [
              {
                adapter: "acme.custom",
                model: "acme-1",
                data: { opaque: true },
              },
            ],
          },
          text: "ok",
          finishReason: "stop",
        },
      ],
    });
    registry.register(adapter.definition);
    const factory = new ProviderFactory({
      config: acmeConfig(registry),
      registry,
      credentialResolver: acmeCredentials(),
    });
    const provider = await factory.createProvider("main");
    const events = [];
    for await (const event of provider.stream({
      model: "acme-1",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
    })) {
      events.push(event);
    }
    const reasoningEnd = events.find((event) => event.type === "reasoning_end");
    expect(
      reasoningEnd?.type === "reasoning_end"
        ? reasoningEnd.providerMetadata
        : undefined,
    ).toEqual([
      {
        adapter: "acme.custom",
        model: "acme-1",
        connection: "primary",
        data: { opaque: true },
      },
    ]);
  });
});
