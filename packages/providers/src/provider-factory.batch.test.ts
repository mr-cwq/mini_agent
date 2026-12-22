import {
  createEmptyCapabilityDescriptor,
  type ProviderBatchResultRef,
  ProviderRequestError,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterDefinition,
  resolveProviderAuthStrategy,
} from "./adapters/index.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import { FakeProvider } from "./fake.js";
import { ProviderFactory } from "./provider-factory.js";

describe("ProviderFactory batch result references", () => {
  it("passes provider-neutral file and batch references through to adapters", async () => {
    const received: ProviderBatchResultRef[] = [];
    const capabilities = createEmptyCapabilityDescriptor();
    capabilities.batch = true;
    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("Expected bearer auth strategy.");
    }
    const adapter: ProviderAdapterDefinition<Record<string, never>> = {
      id: "custom.batch",
      defaultCredentialEnv: "CUSTOM_KEY",
      defaultCapabilities: capabilities,
      validateFields(raw, context) {
        const issues = Object.keys(raw).map((key) => ({
          path: `${context.path}.${key}`,
          message: `Unknown field "${key}".`,
        }));
        return issues.length > 0
          ? { ok: false, issues }
          : { ok: true, value: {} };
      },
      resolveAuth() {
        return { ok: true, value: bearer };
      },
      createProvider() {
        return new FakeProvider([], {
          name: "custom.batch",
          capabilities,
        });
      },
      async downloadBatchResults(_context, resultRef) {
        received.push(resultRef);
        return {
          results: [
            {
              customId: "req-1",
              status: "succeeded" as const,
              response: {
                text: "ok",
                toolCalls: [],
                finishReason: "stop" as const,
              },
            },
          ],
        };
      },
    };
    const registry = createDefaultProviderRegistry();
    registry.register(adapter as ProviderAdapterDefinition<object>);
    const config = normalizeProviderConfig(
      {
        providers: {
          primary: {
            adapter: "custom.batch",
            baseURL: "https://custom.example/v1",
            apiKeyEnv: "CUSTOM_KEY",
          },
        },
        models: { main: { connection: "primary", model: "m" } },
      },
      { env: {}, registry },
    ).config;
    const factory = new ProviderFactory({
      config,
      registry,
      env: { CUSTOM_KEY: "custom-secret" },
    });

    for (const ref of [
      { kind: "file", id: "file-1" },
      { kind: "batch", id: "msgbatch_1" },
    ] satisfies ProviderBatchResultRef[]) {
      const results = await factory.downloadBatchResults("main", ref);
      expect(results.results).toHaveLength(1);
    }
    expect(received).toEqual([
      { kind: "file", id: "file-1" },
      { kind: "batch", id: "msgbatch_1" },
    ]);

    await expect(
      factory.downloadBatchResults("main", { kind: "batch", id: "../escape" }),
    ).rejects.toBeInstanceOf(ProviderRequestError);
    expect(received).toHaveLength(2);
  });
});
