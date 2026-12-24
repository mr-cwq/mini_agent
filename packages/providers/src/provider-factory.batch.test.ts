import {
  createEmptyCapabilityDescriptor,
  MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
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

describe("ProviderFactory batch list cursor", () => {
  async function createListFactory() {
    const received: ProviderBatchListRequest[] = [];
    const capabilities = createEmptyCapabilityDescriptor();
    capabilities.batch = true;
    const bearer = resolveProviderAuthStrategy("bearer");
    if (bearer === undefined) {
      throw new Error("Expected bearer auth strategy.");
    }
    const response: ProviderBatchListResponse = {
      jobs: [],
      hasMore: true,
      firstId: "batch_1",
      lastId: "batch_1",
      nextCursor: "opaque:next/cursor+value",
    };
    const adapter: ProviderAdapterDefinition<Record<string, never>> = {
      id: "custom.batch.list",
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
          name: "custom.batch.list",
          capabilities,
        });
      },
      async listBatches(_context, request) {
        received.push(request);
        return response;
      },
    };
    const registry = createDefaultProviderRegistry();
    registry.register(adapter as ProviderAdapterDefinition<object>);
    const config = normalizeProviderConfig(
      {
        providers: {
          primary: {
            adapter: "custom.batch.list",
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
    return { factory, received, response };
  }

  it("passes a validated cursor through unchanged and preserves after paging", async () => {
    const { factory, received, response } = await createListFactory();
    const cursor = "opaque/cursor:value+with=chars and spaces";
    const first = await factory.listBatches("main", { limit: 7, cursor });
    expect(received[0]).toEqual({ limit: 7, cursor });
    expect(first).toEqual(response);

    const second = await factory.listBatches("main", { after: "batch_1" });
    expect(received[1]).toEqual({ after: "batch_1" });
    expect(second).toEqual(response);
    expect(received[1]).not.toHaveProperty("cursor");

    const maxCursor = "x".repeat(MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH);
    await factory.listBatches("main", { cursor: maxCursor });
    expect(received[2]).toEqual({ cursor: maxCursor });
    expect(received).toHaveLength(3);
  });

  it("rejects invalid cursors and conflicts before adapter I/O", async () => {
    const { factory, received } = await createListFactory();
    const cases: Array<{
      readonly request: unknown;
      readonly path: string;
    }> = [
      { request: { cursor: 42 }, path: "cursor" },
      { request: { cursor: null }, path: "cursor" },
      { request: { cursor: "" }, path: "cursor" },
      {
        request: {
          cursor: "x".repeat(MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH + 1),
        },
        path: "cursor",
      },
      { request: { cursor: "bad\ncursor" }, path: "cursor" },
      { request: { cursor: "bad\u0000cursor" }, path: "cursor" },
      { request: { cursor: "bad\u007fcursor" }, path: "cursor" },
      {
        request: { after: "batch_1", cursor: "cursor_1" },
        path: "cursor",
      },
      { request: { after: "../escape" }, path: "after" },
      { request: { limit: 101 }, path: "limit" },
    ];
    for (const scenario of cases) {
      const label = JSON.stringify(scenario.request);
      const error = await factory
        .listBatches("main", scenario.request as ProviderBatchListRequest)
        .catch((caught: unknown) => caught);
      expect(error, label).toBeInstanceOf(ProviderRequestError);
      expect(
        (error as ProviderRequestError).issues.some(
          (issue) => issue.path === scenario.path,
        ),
        label,
      ).toBe(true);
    }
    expect(received).toHaveLength(0);
  });
});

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
