import { ConfigError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "../config/normalize.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV,
  openAIResponsesAdapterDefinition,
} from "./openai-responses.js";
import { resolveProviderAuthStrategy } from "./security.js";

describe("openAIResponsesAdapterDefinition", () => {
  it("exposes identity, defaults, reserved headers, and implemented capabilities", () => {
    expect(openAIResponsesAdapterDefinition.id).toBe(
      OPENAI_RESPONSES_ADAPTER_ID,
    );
    expect(openAIResponsesAdapterDefinition.id).toBe("openai-responses");
    expect(openAIResponsesAdapterDefinition.defaultCredentialEnv).toBe(
      OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV,
    );
    expect(openAIResponsesAdapterDefinition.defaultCredentialEnv).toBe(
      "OPENAI_API_KEY",
    );
    expect(openAIResponsesAdapterDefinition.reservedHeaders).toEqual(
      expect.arrayContaining(["openai-beta"]),
    );
    expect(openAIResponsesAdapterDefinition.defaultCapabilities).toMatchObject({
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
      structuredOutput: true,
      reasoning: { blocks: false, signatures: false, summaries: false },
      inputModalities: {
        text: true,
        image: false,
        document: false,
        audio: false,
      },
      citations: true,
      promptCaching: { auto: true, explicitBreakpoints: false },
      embeddings: false,
      batch: false,
      modelListing: true,
      tokenCounting: { provider: false, estimated: false },
      usageDetails: {
        cacheRead: true,
        cacheWrite: false,
        reasoningTokens: true,
      },
    });
  });

  it("accepts no adapter-specific fields and rejects unknown ones", () => {
    const context = { connectionName: "primary", path: "providers.primary" };
    expect(
      openAIResponsesAdapterDefinition.validateFields({}, context),
    ).toEqual({ ok: true, value: {} });

    const unknown = openAIResponsesAdapterDefinition.validateFields(
      { variant: "azure", region: "us" },
      context,
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.issues.map((issue) => issue.path)).toEqual([
        "providers.primary.variant",
        "providers.primary.region",
      ]);
      expect(unknown.issues[0]?.message).toContain("openai-responses");
    }
  });

  it("defaults auth to bearer and rejects other strategies", () => {
    const context = { connectionName: "primary", path: "providers.primary" };
    const omitted = openAIResponsesAdapterDefinition.resolveAuth(
      undefined,
      context,
    );
    expect(omitted.ok && omitted.value.id).toBe("bearer");

    const bearer = openAIResponsesAdapterDefinition.resolveAuth(
      { strategy: "bearer" },
      context,
    );
    expect(bearer.ok && bearer.value.id).toBe("bearer");

    for (const [raw, expectedPath] of [
      [{ strategy: "x-api-key" }, "providers.primary.auth.strategy"],
      [{ strategy: "api-key" }, "providers.primary.auth.strategy"],
      [{ strategy: "x-goog-api-key" }, "providers.primary.auth.strategy"],
      [{ strategy: "bearer", extra: true }, "providers.primary.auth.extra"],
      [{}, "providers.primary.auth.strategy"],
      [null, "providers.primary.auth"],
      ["bearer", "providers.primary.auth"],
    ] as const) {
      const result = openAIResponsesAdapterDefinition.resolveAuth(raw, context);
      expect(result.ok, JSON.stringify(raw)).toBe(false);
      if (!result.ok) {
        expect(result.issues[0]?.path).toBe(expectedPath);
      }
    }
  });

  it("normalizes canonical openai-responses connections with defaults and headers", () => {
    const normalized = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "openai-responses",
          baseURL: "https://api.openai.com/v1/",
        },
        custom: {
          adapter: "openai-responses",
          baseURL: "https://proxy.example/openai/v1/",
          auth: { strategy: "bearer" },
          headers: {
            "OpenAI-Organization": "org_123",
            "OpenAI-Project": "project_456",
          },
        },
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
    });
    expect(normalized.config.providers.primary).toMatchObject({
      adapter: "openai-responses",
      baseURL: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      headers: {},
      fields: {},
    });
    expect(normalized.config.providers.custom).toMatchObject({
      adapter: "openai-responses",
      baseURL: "https://proxy.example/openai/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      auth: { strategy: "bearer" },
      fields: {},
    });
    expect(
      normalized.config.providers.custom?.headers["OpenAI-Organization"] ??
        normalized.config.providers.custom?.headers["openai-organization"],
    ).toBe("org_123");
  });

  it("rejects invalid openai-responses connection fields, auth, and reserved headers", () => {
    const invalidInputs: Array<[string, Record<string, unknown>, string]> = [
      ["unknown field", { variant: "azure" }, "providers.primary.variant"],
      [
        "unsupported auth",
        { auth: { strategy: "x-api-key" } },
        "providers.primary.auth.strategy",
      ],
      [
        "reserved authorization header",
        { headers: { Authorization: "Bearer secret" } },
        "providers.primary.headers.Authorization",
      ],
      [
        "reserved openai-beta header",
        { headers: { "OpenAI-Beta": "responses=v1" } },
        "providers.primary.headers.OpenAI-Beta",
      ],
      ["missing baseURL", { baseURL: undefined }, "providers.primary.baseURL"],
      [
        "query in baseURL",
        { baseURL: "https://api.openai.com/v1?key=secret" },
        "providers.primary.baseURL",
      ],
    ];

    for (const [name, overrides, expectedPath] of invalidInputs) {
      const connection: Record<string, unknown> = {
        adapter: "openai-responses",
        baseURL: "https://api.openai.com/v1",
        ...overrides,
      };
      if (overrides.baseURL === undefined) {
        delete connection.baseURL;
      }
      let caught: unknown;
      try {
        normalizeProviderConfig({
          providers: { primary: connection },
          models: { main: { connection: "primary", model: "gpt-test" } },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).message, name).toContain(expectedPath);
      expect((caught as ConfigError).message, name).not.toContain("secret");
    }
  });

  it("constructs providers from adapter resolution and validates credentials and headers", () => {
    const auth = resolveProviderAuthStrategy("bearer");
    if (auth === undefined) {
      throw new Error("bearer strategy missing");
    }
    const provider = openAIResponsesAdapterDefinition.createProvider({
      connectionName: "primary",
      baseURL: "https://api.openai.com/v1",
      fields: {},
      headers: { "OpenAI-Project": "project_1" },
      auth,
      credential: "real-secret",
    });
    expect(provider.name).toBe("openai-responses");
    expect(provider.capabilities?.streaming).toBe(true);
    expect(provider.capabilities?.tools).toBe(true);
    expect(provider.capabilities?.toolChoice).toBe(true);
    expect(provider.capabilities?.parallelToolCalls).toBe(true);

    for (const credential of [
      "",
      "   ",
      "bad\r\nvalue",
      "k".repeat(16 * 1024 + 1),
    ]) {
      let caught: unknown;
      try {
        openAIResponsesAdapterDefinition.createProvider({
          connectionName: "primary",
          baseURL: "https://api.openai.com/v1",
          fields: {},
          headers: {},
          auth,
          credential,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(credential.slice(0, 10))).toBeInstanceOf(
        ConfigError,
      );
    }

    let reserved: unknown;
    try {
      openAIResponsesAdapterDefinition.createProvider({
        connectionName: "primary",
        baseURL: "https://api.openai.com/v1",
        fields: {},
        headers: { "openai-beta": "responses=v1" },
        auth,
        credential: "real-secret",
      });
    } catch (error) {
      reserved = error;
    }
    expect(reserved).toBeInstanceOf(ConfigError);
    expect((reserved as ConfigError).message).toContain("openai-beta");

    const xApiKey = resolveProviderAuthStrategy("x-api-key");
    if (xApiKey === undefined) {
      throw new Error("x-api-key strategy missing");
    }
    let unsupported: unknown;
    try {
      openAIResponsesAdapterDefinition.createProvider({
        connectionName: "primary",
        baseURL: "https://api.openai.com/v1",
        fields: {},
        headers: {},
        auth: xApiKey,
        credential: "real-secret",
      });
    } catch (error) {
      unsupported = error;
    }
    expect(unsupported).toBeInstanceOf(ConfigError);
    expect((unsupported as ConfigError).message).toContain("bearer");
  });
});
