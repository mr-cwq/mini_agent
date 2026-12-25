import {
  ConfigError,
  createEmptyCapabilityDescriptor,
  type LLMProvider,
  type ProviderEvent,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  BUILT_IN_PROVIDER_ADAPTER_IDS,
  createDefaultProviderRegistry,
  createProviderRegistry,
  ProviderRegistryError,
} from "./registry.js";
import {
  mergeProviderRequestHeaders,
  validateProviderBaseURL,
  validateProviderHeaders,
} from "./security.js";
import type {
  ProviderAdapterDefinition,
  ProviderAdapterDiagnosticContext,
  ProviderAdapterValidationContext,
} from "./types.js";

interface FakeFields {
  readonly endpointTag?: string;
}

interface FakeProvider extends LLMProvider {
  readonly captured: {
    readonly connectionName: string;
    readonly baseURL: string;
    readonly endpointTag?: string;
    readonly headers: Readonly<Record<string, string>>;
  };
}

const fakeCapabilities = createEmptyCapabilityDescriptor();
fakeCapabilities.streaming = true;

function createFakeAdapter(): ProviderAdapterDefinition<FakeFields> {
  return {
    id: "custom.fake",
    defaultCredentialEnv: "FAKE_API_KEY",
    defaultCapabilities: fakeCapabilities,
    reservedHeaders: ["x-fake-version"],
    validateFields(raw, context: ProviderAdapterValidationContext) {
      const allowed = new Set(["endpointTag"]);
      const issues = [];
      for (const key of Object.keys(raw)) {
        if (!allowed.has(key)) {
          issues.push({
            path: `${context.path}.${key}`,
            message: `Unknown field for adapter "${this.id}".`,
          });
        }
      }
      const tag = raw.endpointTag;
      if (tag !== undefined && typeof tag !== "string") {
        issues.push({
          path: `${context.path}.endpointTag`,
          message: "endpointTag must be a non-empty string.",
        });
      } else if (tag === "") {
        issues.push({
          path: `${context.path}.endpointTag`,
          message: "endpointTag must be a non-empty string.",
        });
      }
      if (issues.length > 0) {
        return { ok: false, issues };
      }
      const fields: FakeFields =
        typeof tag === "string" ? { endpointTag: tag } : {};
      return { ok: true, value: fields };
    },
    resolveAuth(auth, context) {
      if (auth === undefined) {
        const strategy = {
          id: "x-api-key" as const,
          headerName: "x-api-key",
          reservedHeaders: ["x-api-key"],
          createHeaders: (credential: string) => ({ "x-api-key": credential }),
        };
        return { ok: true, value: strategy };
      }
      return {
        ok: false,
        issues: [
          {
            path: `${context.path}.auth`,
            message: "Fake adapter accepts omitted auth only.",
          },
        ],
      };
    },
    validateEndpoint(baseURL) {
      return { ok: true, value: baseURL.normalized };
    },
    createProvider(input): LLMProvider & FakeProvider {
      const captured = {
        connectionName: input.connectionName,
        baseURL: input.baseURL,
        ...(input.fields.endpointTag !== undefined
          ? { endpointTag: input.fields.endpointTag }
          : {}),
        headers: mergeProviderRequestHeaders(
          input.headers,
          input.auth.createHeaders(input.credential),
        ),
      };
      return {
        name: input.auth.id === "x-api-key" ? "custom.fake" : "custom.unknown",
        capabilities: fakeCapabilities,
        captured,
        async *stream(): AsyncIterable<ProviderEvent> {
          yield { type: "done", finishReason: "stop" };
        },
      };
    },
    getModelMetadata(model) {
      return model === "fake-1" ? { displayName: "Fake One" } : undefined;
    },
    async listModels(context) {
      return [{ id: `model-${context.connectionName}` }];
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
  };
}

function diagnosticContext(
  overrides: Partial<ProviderAdapterDiagnosticContext<FakeFields>> = {},
): ProviderAdapterDiagnosticContext<FakeFields> {
  return {
    connectionName: "primary",
    baseURL: "https://fake.example/v1",
    fields: { endpointTag: "tag-1" },
    headers: { "x-custom": "yes" },
    auth: createFakeAdapter().resolveAuth(undefined, {
      connectionName: "primary",
      path: "providers.primary",
    }).ok
      ? {
          id: "x-api-key",
          headerName: "x-api-key",
          reservedHeaders: ["x-api-key"],
          createHeaders: (credential: string) => ({ "x-api-key": credential }),
        }
      : {
          id: "bearer",
          headerName: "authorization",
          reservedHeaders: ["authorization"],
          createHeaders: (credential: string) => ({
            authorization: `Bearer ${credential}`,
          }),
        },
    credential: "secret-token",
    attempt: {
      attempt: 1,
      signal: new AbortController().signal,
      reportResponseStart() {},
      reportActivity() {},
    },
    ...overrides,
  };
}

describe("provider adapter registry", () => {
  it("builds an explicit default registry with built-in adapters registered", () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.ids()).toEqual([
      "anthropic",
      "google-gemini",
      "openai-compatible",
      "openai-responses",
    ]);
    expect(registry.has("google-gemini")).toBe(true);
    const googleGemini = registry.require("google-gemini");
    expect(googleGemini.id).toBe("google-gemini");
    expect(googleGemini.defaultCredentialEnv).toBe("GEMINI_API_KEY");
    expect(googleGemini.defaultCapabilities.streaming).toBe(true);
    expect(registry.has("anthropic")).toBe(true);
    const anthropic = registry.require("anthropic");
    expect(anthropic.id).toBe("anthropic");
    expect(anthropic.defaultCredentialEnv).toBe("ANTHROPIC_API_KEY");
    expect(anthropic.defaultCapabilities.streaming).toBe(true);
    expect(registry.has("openai-compatible")).toBe(true);
    const adapter = registry.require("openai-compatible");
    expect(adapter.id).toBe("openai-compatible");
    expect(adapter.defaultCredentialEnv).toBe("MINI_AGENT_API_KEY");
    expect(adapter.defaultCapabilities.modelListing).toBe(true);
  });

  it("rejects duplicate registration, built-in overrides, and invalid ids", () => {
    const registry = createProviderRegistry();
    const adapter = createFakeAdapter();
    registry.register(adapter);
    expect(registry.ids()).toEqual(["custom.fake"]);

    expect(() => registry.register(adapter)).toThrow(ProviderRegistryError);
    try {
      registry.register(adapter);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ProviderRegistryError).code).toBe("duplicate_adapter");
      expect((error as ProviderRegistryError).adapterId).toBe("custom.fake");
    }

    for (const builtIn of BUILT_IN_PROVIDER_ADAPTER_IDS) {
      expect(() => registry.register({ ...adapter, id: builtIn })).toThrow(
        ProviderRegistryError,
      );
      try {
        registry.register({ ...adapter, id: builtIn });
      } catch (error) {
        expect((error as ProviderRegistryError).code).toBe(
          "reserved_adapter_id",
        );
      }
    }

    for (const id of ["", "OpenAI", "a b", "-x", "x_", "a..b", "1abc"]) {
      expect(() => registry.register({ ...adapter, id })).toThrow(
        ProviderRegistryError,
      );
      try {
        registry.register({ ...adapter, id });
      } catch (error) {
        expect((error as ProviderRegistryError).code).toBe(
          "invalid_adapter_id",
        );
      }
    }

    registry.register({ ...adapter, id: "acme.custom-adapter2" });
    expect(registry.ids()).toEqual(["acme.custom-adapter2", "custom.fake"]);
  });

  it("validates capability descriptors and malformed definitions at registration", () => {
    const registry = createProviderRegistry();
    const adapter = createFakeAdapter();
    const invalidCapabilities = {
      ...fakeCapabilities,
      streaming: "yes",
    };
    const invalidAdapter = {
      ...adapter,
      defaultCapabilities: invalidCapabilities,
    } as unknown as ProviderAdapterDefinition<FakeFields>;

    for (const error of capture(() => registry.register(invalidAdapter))) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(error).toBeInstanceOf(ProviderRegistryError);
      expect((error as ProviderRegistryError).code).toBe(
        "invalid_adapter_capabilities",
      );
      expect((error as ProviderRegistryError).adapterId).toBe("custom.fake");
      expect((error as ProviderRegistryError).message).toMatch(/streaming/);
    }
    expect(registry.has("custom.fake")).toBe(false);

    for (const malformed of [
      null,
      undefined,
      42,
      [],
      { ...adapter, validateFields: undefined },
      { ...adapter, resolveAuth: "nope" },
      { ...adapter, createProvider: undefined },
      { ...adapter, defaultCapabilities: undefined },
      { ...adapter, defaultCredentialEnv: 42 },
      { ...adapter, reservedHeaders: "x-fake-version" },
      { ...adapter, reservedHeaders: ["x-fake-version", ""] },
      { ...adapter, listModels: "nope" },
      { ...adapter, countTokens: 7 },
    ]) {
      const errors = capture(() =>
        registry.register(
          malformed as unknown as ProviderAdapterDefinition<object>,
        ),
      );
      expect(errors, String(malformed)).toHaveLength(1);
      const error = errors[0];
      expect(error, String(malformed)).toBeInstanceOf(ProviderRegistryError);
      expect((error as ProviderRegistryError).code, String(malformed)).toBe(
        "invalid_adapter_definition",
      );
    }
    for (const malformedId of [{}, { id: 42 }, { ...adapter, id: "" }]) {
      const errors = capture(() =>
        registry.register(
          malformedId as unknown as ProviderAdapterDefinition<object>,
        ),
      );
      expect(errors, String(malformedId)).toHaveLength(1);
      expect(
        (errors[0] as ProviderRegistryError).code,
        String(malformedId),
      ).toBe("invalid_adapter_id");
    }
    expect(registry.ids()).toEqual([]);
  });

  it("reports unknown adapters with registered ids and keeps registries independent", () => {
    const first = createProviderRegistry();
    const second = createProviderRegistry();
    const adapter = createFakeAdapter();
    first.register(adapter);
    expect(second.has("custom.fake")).toBe(false);

    for (const error of capture(() =>
      first.require("missing", { path: "providers.main.adapter" }),
    )) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ProviderRegistryError).code).toBe("unknown_adapter");
      expect((error as ProviderRegistryError).adapterId).toBe("missing");
      expect((error as ProviderRegistryError).message).toContain("custom.fake");
      expect((error as ProviderRegistryError).message).toContain(
        "providers.main.adapter",
      );
    }
    for (const error of capture(() => second.require("missing"))) {
      expect((error as ProviderRegistryError).message).toContain("(none)");
    }
    expect(second.get("custom.fake")).toBeUndefined();
    expect(first.list().map((definition) => definition.id)).toEqual([
      "custom.fake",
    ]);
  });

  it("supports a custom adapter end to end through the SPI", async () => {
    const registry = createProviderRegistry();
    const definition = createFakeAdapter();
    registry.register(definition);
    const adapter = registry.require(definition.id);

    const validFields = adapter.validateFields(
      { endpointTag: "alpha" },
      { connectionName: "primary", path: "providers.primary" },
    );
    expect(validFields).toEqual({ ok: true, value: { endpointTag: "alpha" } });
    const invalidFields = adapter.validateFields(
      { endpointTag: "", unknown: true },
      { connectionName: "primary", path: "providers.primary" },
    );
    expect(invalidFields.ok).toBe(false);
    if (!invalidFields.ok) {
      expect(invalidFields.issues.map((issue) => issue.path)).toEqual([
        "providers.primary.unknown",
        "providers.primary.endpointTag",
      ]);
    }

    const auth = adapter.resolveAuth(undefined, {
      connectionName: "primary",
      path: "providers.primary",
    });
    expect(auth.ok && auth.value.id).toBe("x-api-key");
    const badAuth = adapter.resolveAuth(
      { strategy: "bearer" },
      { connectionName: "primary", path: "providers.primary" },
    );
    expect(badAuth.ok).toBe(false);

    const headers = validateProviderHeaders(
      { "x-custom": "value" },
      {
        path: "providers.primary.headers",
        reservedHeaders: adapter.reservedHeaders,
      },
    );
    expect(headers).toEqual({ ok: true, value: { "x-custom": "value" } });
    const reserved = validateProviderHeaders(
      { "x-fake-version": "1" },
      {
        path: "providers.primary.headers",
        reservedHeaders: adapter.reservedHeaders,
      },
    );
    expect(reserved.ok).toBe(false);

    const baseURL = validateProviderBaseURL("https://fake.example/v1/");
    expect(baseURL.ok).toBe(true);
    if (!baseURL.ok || !auth.ok || !validFields.ok || !headers.ok) {
      return;
    }
    const endpoint = adapter.validateEndpoint?.(baseURL.value, {
      connectionName: "primary",
      path: "providers.primary",
    });
    expect(endpoint).toEqual({
      ok: true,
      value: "https://fake.example/v1",
    });

    const provider = adapter.createProvider({
      connectionName: "primary",
      baseURL: "https://fake.example/v1",
      fields: validFields.value,
      headers: headers.value,
      auth: auth.value,
      credential: "fake-secret",
    }) as FakeProvider;
    expect(provider.name).toBe("custom.fake");
    expect(provider.captured).toEqual({
      connectionName: "primary",
      baseURL: "https://fake.example/v1",
      endpointTag: "alpha",
      headers: { "x-custom": "value", "x-api-key": "fake-secret" },
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.stream({
      model: "fake-1",
      messages: [],
      tools: [],
    })) {
      events.push(event);
    }
    expect(events).toEqual([{ type: "done", finishReason: "stop" }]);

    expect(adapter.getModelMetadata?.("fake-1")).toEqual({
      displayName: "Fake One",
    });
    expect(adapter.getModelMetadata?.("other")).toBeUndefined();
    await expect(adapter.listModels?.(diagnosticContext())).resolves.toEqual([
      { id: "model-primary" },
    ]);
    await expect(adapter.probe?.(diagnosticContext())).resolves.toEqual({
      checks: [
        {
          id: "endpoint",
          status: "pass",
          detail: "Reached https://fake.example/v1",
        },
      ],
    });
  });
});

function capture(run: () => unknown): unknown[] {
  try {
    run();
  } catch (error) {
    return [error];
  }
  throw new Error("Expected function to throw.");
}
