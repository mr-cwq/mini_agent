import {
  ConfigError,
  createEmptyCapabilityDescriptor,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { openAICompatibleAdapterDefinition } from "./adapters/openai-compatible.js";
import { createDefaultProviderRegistry } from "./adapters/registry.js";
import { migrateProviderConfig } from "./config/migrate.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import { resolveProviderProfile } from "./config/resolve.js";
import {
  createOpenAICompatibleDialectRegistry,
  getDefaultOpenAICompatibleDialectRegistry,
  OPENAI_COMPATIBLE_CAPABILITIES,
  type OpenAICompatibleDialectDefinition,
  OpenAICompatibleProvider,
  resolveOpenAICompatibleConfig,
  validateOpenAICompatibleFields,
} from "./openai-compatible.js";

const validationContext = {
  connectionName: "primary",
  path: "providers.primary",
};

function providerConfig(
  providers: Record<string, Record<string, unknown>>,
  modelOverrides: Record<string, unknown> = {},
): Parameters<typeof resolveProviderProfile>[0] {
  const registry = createDefaultProviderRegistry();
  return normalizeProviderConfig(
    {
      providers,
      models: {
        main: { connection: "primary", model: "model-1", ...modelOverrides },
      },
    },
    { env: {}, registry },
  ).config;
}

describe("openai-compatible connection fields and dialects", () => {
  it("validates variant, dialect, and apiVersion strictly with default omission", () => {
    expect(validateOpenAICompatibleFields({}, validationContext)).toEqual({
      ok: true,
      value: {},
    });
    expect(
      validateOpenAICompatibleFields(
        { variant: "openai", dialect: "standard" },
        validationContext,
      ),
    ).toEqual({
      ok: true,
      value: { variant: "openai", dialect: "standard" },
    });
    expect(
      validateOpenAICompatibleFields(
        { variant: "azure", apiVersion: "2024-10-21" },
        validationContext,
      ),
    ).toEqual({
      ok: true,
      value: { variant: "azure", apiVersion: "2024-10-21" },
    });

    const cases: Array<{ raw: Record<string, unknown>; path: string }> = [
      { raw: { variant: "other" }, path: "providers.primary.variant" },
      { raw: { dialect: "unknown" }, path: "providers.primary.dialect" },
      { raw: { dialect: "Bad_Dialect" }, path: "providers.primary.dialect" },
      { raw: { variant: "azure" }, path: "providers.primary.apiVersion" },
      {
        raw: { variant: "azure", apiVersion: "bad value" },
        path: "providers.primary.apiVersion",
      },
      {
        raw: { apiVersion: "2024-10-21" },
        path: "providers.primary.apiVersion",
      },
      {
        raw: { variant: "openai", apiVersion: "2024-10-21" },
        path: "providers.primary.apiVersion",
      },
      { raw: { region: "east" }, path: "providers.primary.region" },
    ];
    for (const scenario of cases) {
      const result = validateOpenAICompatibleFields(
        scenario.raw,
        validationContext,
      );
      expect(result.ok, scenario.path).toBe(false);
      if (!result.ok) {
        expect(
          result.issues.some((issue) => issue.path === scenario.path),
          scenario.path,
        ).toBe(true);
      }
    }
  });

  it("resolves legacy configs as openai standard and keeps field-aware capabilities narrowable", () => {
    const config = providerConfig(
      {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://api.example.com/v1",
        },
      },
      {
        capabilityOverrides: {
          tools: false,
          structuredOutput: true,
          usageDetails: { cacheRead: false },
        },
      },
    );
    const providerConnection = config.providers.primary;
    expect(providerConnection?.fields).toEqual({});
    const resolved = resolveProviderProfile(
      config,
      "main",
      createDefaultProviderRegistry(),
    );
    expect(resolved.capabilities).toMatchObject({
      streaming: true,
      tools: false,
      toolChoice: true,
      parallelToolCalls: true,
      structuredOutput: true,
      citations: true,
      batch: true,
      modelListing: true,
      promptCaching: { auto: true, explicitBreakpoints: true },
      tokenCounting: { provider: false, estimated: true },
      usageDetails: {
        cacheRead: false,
        cacheWrite: true,
        reasoningTokens: true,
      },
      inputModalities: {
        text: true,
        image: true,
        document: true,
        audio: true,
      },
    });
  });

  it("accepts azure field configuration and constructs a provider with standard capabilities", () => {
    const config = providerConfig({
      primary: {
        adapter: "openai-compatible",
        baseURL: "https://resource.example.com",
        variant: "azure",
        apiVersion: "2024-10-21",
      },
    });
    expect(config.providers.primary?.fields).toEqual({
      variant: "azure",
      apiVersion: "2024-10-21",
    });
    const resolved = resolveProviderProfile(
      config,
      "main",
      createDefaultProviderRegistry(),
    );
    expect(resolved.capabilities.streaming).toBe(true);
    expect(resolved.capabilities.embeddings).toBe(true);
    expect(resolved.capabilities.batch).toBe(true);
    const provider = openAICompatibleAdapterDefinition.createProvider({
      connectionName: "primary",
      baseURL: "https://resource.example.com",
      fields: config.providers.primary?.fields as Record<string, never>,
      headers: {},
      auth: {
        id: "api-key",
        headerName: "api-key",
        reservedHeaders: ["api-key"],
        createHeaders: () => ({ "api-key": "x" }),
      },
      credential: "secret",
    });
    expect(provider.capabilities?.streaming).toBe(true);
    expect(provider.capabilities?.batch).toBe(true);
  });

  it("preserves explicit variant, dialect, and apiVersion in migration and omits defaults", () => {
    const result = migrateProviderConfig({
      providers: {
        legacy: {
          adapter: "openai-compatible",
          baseURL: "https://legacy.example/v1",
        },
        explicit: {
          adapter: "openai-compatible",
          baseURL: "https://explicit.example/v1",
          variant: "openai",
          dialect: "standard",
        },
        azure: {
          adapter: "openai-compatible",
          baseURL: "https://azure.example",
          variant: "azure",
          apiVersion: "2024-10-21",
        },
      },
      models: {
        legacy: { connection: "legacy", model: "m" },
        explicit: { connection: "explicit", model: "m" },
        azure: { connection: "azure", model: "m" },
      },
    });
    expect(result.sections.providers).toEqual({
      legacy: {
        adapter: "openai-compatible",
        baseURL: "https://legacy.example/v1",
      },
      explicit: {
        adapter: "openai-compatible",
        baseURL: "https://explicit.example/v1",
        variant: "openai",
        dialect: "standard",
      },
      azure: {
        adapter: "openai-compatible",
        baseURL: "https://azure.example",
        variant: "azure",
        apiVersion: "2024-10-21",
      },
    });
  });

  it("supports an extensible dialect registry with distinct capability and request defaults", async () => {
    const registry = getDefaultOpenAICompatibleDialectRegistry();
    expect(registry.ids()).toEqual(["deepseek", "openrouter", "standard"]);
    expect(registry.require("standard")).toBe(registry.require("standard"));
    expect(() => registry.register(registry.require("standard"))).toThrow(
      ConfigError,
    );

    const customCapabilities = createEmptyCapabilityDescriptor();
    customCapabilities.streaming = true;
    customCapabilities.tools = true;
    customCapabilities.inputModalities.text = true;
    const customDialect: OpenAICompatibleDialectDefinition = {
      id: "test-dialect",
      createCapabilities: () => customCapabilities,
      defaultStreamUsage: false,
      defaultMaxTokensField: "max_tokens",
    };
    const customRegistry = createOpenAICompatibleDialectRegistry([
      customDialect,
    ]);
    const requests: RequestInit[] = [];
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      dialect: "test-dialect",
      dialectRegistry: customRegistry,
      fetchImpl: async (_input, init) => {
        requests.push(init ?? {});
        const encoder = new TextEncoder();
        const body = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(body));
              controller.close();
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(provider.capabilities).toBe(customCapabilities);
    expect(provider.capabilities).not.toBe(OPENAI_COMPATIBLE_CAPABILITIES);

    const events: ProviderEvent[] = [];
    const request: ProviderRequest = {
      model: "test-model",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
      maxOutputTokens: 12,
    };
    for await (const event of provider.stream(request)) {
      events.push(event);
    }
    const body = JSON.parse(String(requests[0]?.body)) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty("stream_options");
    expect(body.max_tokens).toBe(12);
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(events.at(-1)).toMatchObject({ type: "done", finishReason: "stop" });
  });

  it("rejects invalid direct config combinations", () => {
    expect(() => resolveOpenAICompatibleConfig({ variant: "azure" })).toThrow(
      /apiVersion/i,
    );
    expect(() =>
      resolveOpenAICompatibleConfig({
        variant: "azure",
        apiVersion: "bad value",
      }),
    ).toThrow(/apiVersion/i);
    expect(() =>
      resolveOpenAICompatibleConfig({ apiVersion: "2024-10-21" }),
    ).toThrow(/azure/i);
    expect(() => resolveOpenAICompatibleConfig({ dialect: "missing" })).toThrow(
      /dialect/i,
    );
  });
});
