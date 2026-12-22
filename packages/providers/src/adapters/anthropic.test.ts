import { ConfigError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "../config/normalize.js";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_DEFAULT_CREDENTIAL_ENV,
  anthropicAdapterDefinition,
} from "./anthropic.js";
import { resolveProviderAuthStrategy } from "./security.js";

describe("anthropicAdapterDefinition", () => {
  it("exposes identity, defaults, and foundation capabilities", () => {
    expect(anthropicAdapterDefinition.id).toBe(ANTHROPIC_ADAPTER_ID);
    expect(anthropicAdapterDefinition.id).toBe("anthropic");
    expect(anthropicAdapterDefinition.defaultCredentialEnv).toBe(
      ANTHROPIC_DEFAULT_CREDENTIAL_ENV,
    );
    expect(anthropicAdapterDefinition.defaultCredentialEnv).toBe(
      "ANTHROPIC_API_KEY",
    );
    expect(anthropicAdapterDefinition.defaultCapabilities).toMatchObject({
      streaming: true,
      tools: false,
      toolChoice: false,
      parallelToolCalls: false,
      structuredOutput: false,
      reasoning: { blocks: false, signatures: false, summaries: false },
      inputModalities: {
        text: true,
        image: false,
        document: false,
        audio: false,
      },
      citations: false,
      promptCaching: { auto: false, explicitBreakpoints: false },
      embeddings: false,
      batch: false,
      modelListing: false,
      tokenCounting: { provider: false, estimated: false },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
    });
    expect(anthropicAdapterDefinition.reservedHeaders).toEqual(
      expect.arrayContaining(["anthropic-version", "anthropic-beta"]),
    );
  });

  it("validates and resolves bounded apiVersion fields", () => {
    const context = { connectionName: "primary", path: "providers.primary" };
    expect(anthropicAdapterDefinition.validateFields({}, context)).toEqual({
      ok: true,
      value: {},
    });
    expect(
      anthropicAdapterDefinition.validateFields(
        { apiVersion: "2023-06-01" },
        context,
      ),
    ).toEqual({ ok: true, value: { apiVersion: "2023-06-01" } });

    const unknown = anthropicAdapterDefinition.validateFields(
      { beta: "foo", region: "us" },
      context,
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.issues.map((issue) => issue.path)).toEqual([
        "providers.primary.beta",
        "providers.primary.region",
      ]);
      expect(unknown.issues[0]?.message).toContain("anthropic");
    }

    for (const apiVersion of [
      "",
      "bad value",
      "x".repeat(129),
      "2024-01-01\r\nx",
      42,
      null,
    ]) {
      const invalid = anthropicAdapterDefinition.validateFields(
        { apiVersion },
        context,
      );
      expect(invalid.ok, JSON.stringify(apiVersion)).toBe(false);
      if (!invalid.ok) {
        expect(invalid.issues[0]?.path).toBe("providers.primary.apiVersion");
      }
    }
  });

  it("defaults auth to x-api-key and allows explicit bearer only", () => {
    const context = { connectionName: "primary", path: "providers.primary" };
    const omitted = anthropicAdapterDefinition.resolveAuth(undefined, context);
    expect(omitted.ok && omitted.value.id).toBe("x-api-key");

    const explicitKey = anthropicAdapterDefinition.resolveAuth(
      { strategy: "x-api-key" },
      context,
    );
    expect(explicitKey.ok && explicitKey.value.id).toBe("x-api-key");

    const bearer = anthropicAdapterDefinition.resolveAuth(
      { strategy: "bearer" },
      context,
    );
    expect(bearer.ok && bearer.value.id).toBe("bearer");

    for (const [raw, expectedPath] of [
      [{ strategy: "api-key" }, "providers.primary.auth.strategy"],
      [{ strategy: "x-goog-api-key" }, "providers.primary.auth.strategy"],
      [{ strategy: "x-api-key", extra: true }, "providers.primary.auth.extra"],
      [{}, "providers.primary.auth.strategy"],
      [null, "providers.primary.auth"],
      ["x-api-key", "providers.primary.auth"],
    ] as const) {
      const result = anthropicAdapterDefinition.resolveAuth(raw, context);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues[0]?.path).toBe(expectedPath);
      }
    }
  });

  it("normalizes canonical anthropic connections with defaults and overrides", () => {
    const normalized = normalizeProviderConfig({
      providers: {
        primary: {
          adapter: "anthropic",
          baseURL: "https://api.anthropic.com/",
        },
        custom: {
          adapter: "anthropic",
          baseURL: "https://proxy.example/anthropic/",
          apiVersion: "2023-06-01",
          auth: { strategy: "bearer" },
          headers: { "x-trace": "yes" },
        },
      },
      models: {
        main: { connection: "primary", model: "claude-test" },
      },
    });
    expect(normalized.config.providers.primary).toMatchObject({
      adapter: "anthropic",
      baseURL: "https://api.anthropic.com",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      headers: {},
      fields: {},
    });
    expect(normalized.config.providers.custom).toMatchObject({
      baseURL: "https://proxy.example/anthropic",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      auth: { strategy: "bearer" },
      headers: { "x-trace": "yes" },
      fields: { apiVersion: "2023-06-01" },
    });
  });

  it("rejects invalid anthropic connection fields, auth, and reserved headers", () => {
    const invalidInputs: Array<[string, Record<string, unknown>, string]> = [
      [
        "unknown field",
        { unknownField: true },
        "providers.primary.unknownField",
      ],
      [
        "bad apiVersion",
        { apiVersion: "not valid" },
        "providers.primary.apiVersion",
      ],
      [
        "unsupported auth",
        { auth: { strategy: "api-key" } },
        "providers.primary.auth.strategy",
      ],
      [
        "reserved anthropic-version",
        { headers: { "anthropic-version": "2023-06-01" } },
        "providers.primary.headers.anthropic-version",
      ],
      [
        "reserved anthropic-beta",
        { headers: { "Anthropic-Beta": "foo" } },
        "providers.primary.headers.Anthropic-Beta",
      ],
      ["missing baseURL", { baseURL: undefined }, "providers.primary.baseURL"],
      [
        "query in baseURL",
        { baseURL: "https://api.anthropic.com?key=secret" },
        "providers.primary.baseURL",
      ],
    ];

    for (const [name, overrides, expectedPath] of invalidInputs) {
      const connection: Record<string, unknown> = {
        adapter: "anthropic",
        baseURL: "https://api.anthropic.com",
        ...overrides,
      };
      if (overrides.baseURL === undefined) {
        delete connection.baseURL;
      }
      let caught: unknown;
      try {
        normalizeProviderConfig({
          providers: { primary: connection },
          models: { main: { connection: "primary", model: "claude-test" } },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).message, name).toContain(expectedPath);
      expect((caught as ConfigError).message, name).not.toContain("secret");
    }
  });

  it("constructs providers from adapter resolution and validates credentials", () => {
    const auth = resolveProviderAuthStrategy("x-api-key");
    if (auth === undefined) {
      throw new Error("x-api-key strategy missing");
    }
    const provider = anthropicAdapterDefinition.createProvider({
      connectionName: "primary",
      baseURL: "https://api.anthropic.com",
      fields: {},
      headers: { "x-custom": "yes" },
      auth,
      credential: "real-secret",
    });
    expect(provider.name).toBe("anthropic");
    expect(provider.capabilities?.streaming).toBe(true);
    expect(provider.capabilities?.tools).toBe(false);

    for (const credential of [
      "",
      "   ",
      "bad\r\nvalue",
      "k".repeat(16 * 1024 + 1),
    ]) {
      let caught: unknown;
      try {
        anthropicAdapterDefinition.createProvider({
          connectionName: "primary",
          baseURL: "https://api.anthropic.com",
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
      if (caught instanceof ConfigError) {
        expect(caught.message).toContain("credential");
        if (credential.length > 0 && !credential.includes("\r")) {
          expect(caught.message).not.toContain(credential);
        }
      }
    }

    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("bearer strategy missing");
    }
    let caught: unknown;
    try {
      anthropicAdapterDefinition.createProvider({
        connectionName: "primary",
        baseURL: "https://api.anthropic.com",
        fields: {},
        headers: { "anthropic-version": "2023-06-01" },
        auth: bearer,
        credential: "real-secret",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).message).toContain("anthropic-version");
  });
});
