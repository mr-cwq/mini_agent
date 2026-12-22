import { inspect } from "node:util";
import {
  MAX_PROVIDER_EMBEDDING_INPUTS,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
  type ProviderEmbeddingRequest,
  ProviderError,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  resolveCapabilities,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { openAICompatibleAdapterDefinition } from "./adapters/openai-compatible.js";
import { createDefaultProviderRegistry } from "./adapters/registry.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./execution/index.js";
import { ProviderFactory } from "./provider-factory.js";

function configFor(
  profileOverrides: Record<string, unknown> = {},
  connectionExtra: Record<string, unknown> = {},
) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://api.example.com/v1",
          apiKeyEnv: "PRIMARY_KEY",
          ...connectionExtra,
        },
      },
      models: {
        embed: {
          connection: "primary",
          model: "embedding-model",
          ...profileOverrides,
        },
        main: { connection: "primary", model: "chat-model" },
      },
    },
    { env: {} },
  ).config;
}

function recordingObserver(): {
  observations: ProviderAttemptObservation[];
  observer: {
    onAttempt(observation: ProviderAttemptObservation): void;
  };
} {
  const observations: ProviderAttemptObservation[] = [];
  return {
    observations,
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
    },
  };
}

function createFactory(
  options: {
    fetchImpl?: typeof fetch;
    env?: Record<string, string>;
    profileOverrides?: Record<string, unknown>;
    connectionExtra?: Record<string, unknown>;
    observer?: { onAttempt(observation: ProviderAttemptObservation): void };
  } = {},
): {
  factory: ProviderFactory;
  observations: ProviderAttemptObservation[];
} {
  const recorded = recordingObserver();
  const observer = options.observer ?? recorded.observer;
  const runtime = new ProviderExecutionRuntime({ observer });
  const factory = new ProviderFactory({
    config: configFor(options.profileOverrides, options.connectionExtra),
    env: { PRIMARY_KEY: "sk-test-secret", ...(options.env ?? {}) },
    executionRuntime: runtime,
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  return { factory, observations: recorded.observations };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const baseEmbeddingRequest: ProviderEmbeddingRequest = {
  input: ["alpha", "beta"],
};

describe("ProviderFactory embeddings operations", () => {
  it("runs embeddings through the shared pipeline, maps requests, and normalizes vectors and usage", async () => {
    const urls: string[] = [];
    const requests: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      urls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      requests.push(init ?? {});
      return jsonResponse({
        object: "list",
        model: "embedding-model",
        data: [
          { object: "embedding", index: 1, embedding: [0.3, 0.4] },
          { object: "embedding", index: 0, embedding: [0.1, 0.2], extra: 1 },
        ],
        usage: { prompt_tokens: 5, total_tokens: 5, extra: true },
        unknown: "ignored",
      });
    };
    const { factory, observations } = createFactory({ fetchImpl });

    const result = await factory.embed("embed", {
      input: ["alpha", "beta"],
      dimensions: 2,
      user: "user-1",
    });

    expect(urls).toEqual(["https://api.example.com/v1/embeddings"]);
    expect(requests[0]?.method).toBe("POST");
    const headers = requests[0]?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test-secret");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.accept).toBe("application/json");
    expect(JSON.parse(String(requests[0]?.body))).toEqual({
      model: "embedding-model",
      input: ["alpha", "beta"],
      encoding_format: "float",
      dimensions: 2,
      user: "user-1",
    });
    expect(result).toEqual({
      model: "embedding-model",
      embeddings: [
        { index: 0, vector: [0.1, 0.2] },
        { index: 1, vector: [0.3, 0.4] },
      ],
      usage: {
        inputTokens: 5,
        outputTokens: 0,
        totalTokens: 5,
        source: "provider",
      },
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      operation: "embed",
      outcome: "success",
      decision: "completed",
    });
    expect(observations[0]?.stats).toBeUndefined();
  });

  it("preserves a string input and accepts an omitted usage object", async () => {
    let capturedBody: unknown;
    const { factory } = createFactory({
      fetchImpl: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body));
        return jsonResponse({
          data: [{ index: 0, embedding: [1, 2, 3] }],
        });
      },
    });

    const result = await factory.embed("embed", { input: "single" });
    expect(capturedBody).toEqual({
      model: "embedding-model",
      input: "single",
      encoding_format: "float",
    });
    expect(result).toEqual({
      model: "embedding-model",
      embeddings: [{ index: 0, vector: [1, 2, 3] }],
    });
  });

  it("retries retryable embedding failures through the shared operation engine", async () => {
    let calls = 0;
    const { factory, observations } = createFactory({
      connectionExtra: {
        limits: { rateLimit: null },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
      },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({ error: { message: "SECRET_RETRY_BODY" } }, 500);
        }
        return jsonResponse({
          data: [{ index: 0, embedding: [0.5] }],
        });
      },
    });

    const result = await factory.embed("embed", { input: "retry" });
    expect(result.embeddings).toEqual([{ index: 0, vector: [0.5] }]);
    expect(calls).toBe(2);
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations.map((entry) => entry.operation)).toEqual([
      "embed",
      "embed",
    ]);
  });

  it("cancels embeddings before dispatch on an aborted signal", async () => {
    let calls = 0;
    const { factory } = createFactory({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ data: [{ index: 0, embedding: [1] }] });
      },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);

    await expect(
      factory.embed("embed", {
        input: "cancelled",
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  it("fails closed with sanitized protocol errors for malformed embeddings responses", async () => {
    const marker = "SECRET_EMBEDDING_MARKER";
    const cases: Array<{
      name: string;
      request: ProviderEmbeddingRequest;
      payload: unknown;
    }> = [
      {
        name: "non-object response",
        request: baseEmbeddingRequest,
        payload: marker,
      },
      {
        name: "missing data",
        request: baseEmbeddingRequest,
        payload: { model: "m", object: "list" },
      },
      {
        name: "count mismatch",
        request: baseEmbeddingRequest,
        payload: { data: [{ index: 0, embedding: [0.1] }] },
      },
      {
        name: "base64 embedding",
        request: { input: "one" },
        payload: { data: [{ index: 0, embedding: marker }] },
      },
      {
        name: "non-finite vector value",
        request: { input: "one" },
        payload: { data: [{ index: 0, embedding: [0.1, "nan"] }] },
      },
      {
        name: "empty vector",
        request: { input: "one" },
        payload: { data: [{ index: 0, embedding: [] }] },
      },
      {
        name: "inconsistent lengths",
        request: baseEmbeddingRequest,
        payload: {
          data: [
            { index: 0, embedding: [0.1] },
            { index: 1, embedding: [0.1, 0.2] },
          ],
        },
      },
      {
        name: "dimensions mismatch",
        request: { input: "one", dimensions: 3 },
        payload: { data: [{ index: 0, embedding: [0.1, 0.2] }] },
      },
      {
        name: "index out of range",
        request: baseEmbeddingRequest,
        payload: {
          data: [
            { index: 0, embedding: [0.1] },
            { index: 2, embedding: [0.1] },
          ],
        },
      },
      {
        name: "duplicate index",
        request: baseEmbeddingRequest,
        payload: {
          data: [
            { index: 0, embedding: [0.1] },
            { index: 0, embedding: [0.1] },
          ],
        },
      },
      {
        name: "negative index",
        request: { input: "one" },
        payload: { data: [{ index: -1, embedding: [0.1] }] },
      },
      {
        name: "malformed usage",
        request: { input: "one" },
        payload: {
          data: [{ index: 0, embedding: [0.1] }],
          usage: { prompt_tokens: -1 },
        },
      },
      {
        name: "missing usage prompt tokens",
        request: { input: "one" },
        payload: {
          data: [{ index: 0, embedding: [0.1] }],
          usage: { total_tokens: 1 },
        },
      },
    ];

    for (const scenario of cases) {
      const { factory } = createFactory({
        fetchImpl: async () => jsonResponse(scenario.payload, 200),
      });
      let caught: unknown;
      try {
        await factory.embed("embed", scenario.request);
      } catch (error) {
        caught = error;
      }
      expect(caught, scenario.name).toBeInstanceOf(ProviderError);
      expect(caught, scenario.name).toMatchObject({
        category: "protocol",
        retryable: false,
        provider: "openai-compatible",
      });
      expect((caught as Error).message, scenario.name).not.toContain(marker);
      expect(inspect(caught), scenario.name).not.toContain(marker);
    }
  });

  it("sanitizes HTTP and credential failures for embeddings", async () => {
    const { factory } = createFactory({
      profileOverrides: {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { message: "HTTP_BODY_SECRET" } }),
          {
            status: 401,
            headers: { "x-request-id": "req_embed" },
          },
        ),
    });
    let caught: unknown;
    try {
      await factory.embed("embed", baseEmbeddingRequest);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      requestId: "req_embed",
    });
    expect((caught as Error).message).not.toContain("HTTP_BODY_SECRET");
    expect((caught as Error).message).not.toContain("sk-test-secret");
    expect(inspect(caught)).not.toContain("HTTP_BODY_SECRET");
    expect(inspect(caught)).not.toContain("sk-test-secret");
  });

  it("rejects invalid embedding requests and disabled capabilities before fetch or credentials", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({ data: [{ index: 0, embedding: [1] }] });
    };
    const { factory } = createFactory({
      fetchImpl,
      env: {},
      profileOverrides: {},
    });
    const invalid: Array<{ request: unknown; path: string }> = [
      { request: { input: "" }, path: "input" },
      { request: { input: [] }, path: "input" },
      {
        request: {
          input: Array.from(
            { length: MAX_PROVIDER_EMBEDDING_INPUTS + 1 },
            () => "x",
          ),
        },
        path: "input",
      },
      {
        request: {
          input: "x".repeat(MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES + 1),
        },
        path: "input",
      },
      { request: { input: "x", dimensions: 0 }, path: "dimensions" },
      { request: { input: "x", dimensions: 1.5 }, path: "dimensions" },
      { request: { input: "x", user: "" }, path: "user" },
      { request: { input: "x", user: "bad\nuser" }, path: "user" },
      {
        request: { input: "x", user: "u".repeat(257) },
        path: "user",
      },
      { request: { input: "x", extra: true }, path: "extra" },
    ];
    for (const scenario of invalid) {
      let caught: unknown;
      try {
        await factory.embed(
          "embed",
          scenario.request as ProviderEmbeddingRequest,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught, scenario.path).toBeInstanceOf(ProviderRequestError);
      expect(
        (caught as ProviderRequestError).issues.some(
          (issue) => issue.path === scenario.path,
        ),
        scenario.path,
      ).toBe(true);
    }
    expect(calls).toBe(0);

    const disabled = createFactory({
      fetchImpl,
      env: {},
      profileOverrides: { capabilityOverrides: { embeddings: false } },
    });
    let caught: unknown;
    try {
      await disabled.factory.embed("embed", baseEmbeddingRequest);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect((caught as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    );
    expect(calls).toBe(0);
  });

  it("rejects embeddings for adapters whose dialect capabilities disable them", async () => {
    const capabilities = resolveCapabilities({
      adapterDefaults: { streaming: true, embeddings: false },
    });
    const registry = createDefaultProviderRegistry();
    registry.register({
      ...openAICompatibleAdapterDefinition,
      id: "test.no-embeddings",
      resolveCapabilities: () => capabilities,
    } as never);
    const config = normalizeProviderConfig(
      {
        providers: {
          custom: {
            adapter: "test.no-embeddings",
            baseURL: "https://api.example.com/v1",
          },
        },
        models: { custom: { connection: "custom", model: "embedding-model" } },
      },
      { registry, env: {} },
    ).config;
    let calls = 0;
    const factory = new ProviderFactory({
      config,
      registry,
      env: { MINI_AGENT_API_KEY: "secret" },
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ data: [{ index: 0, embedding: [1] }] });
      },
    });
    let caught: unknown;
    try {
      await factory.embed("custom", baseEmbeddingRequest);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderRequestError);
    expect((caught as ProviderRequestError).issues).toContainEqual(
      expect.objectContaining({
        path: "embeddings",
        code: "unsupported_capability",
      }),
    );
    expect(calls).toBe(0);
  });
});

describe("ProviderFactory token counting operations", () => {
  const tokenRequest: ProviderTokenCountRequest = {
    model: "chat-model",
    system: "abcd",
    messages: [
      {
        role: "user",
        parts: [
          { type: "text", text: "hello" },
          {
            type: "image",
            source: {
              type: "inline",
              base64: "AAAA".repeat(100),
              mediaType: "image/png",
              bytes: 300,
            },
          },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            arguments: '{"x":1}',
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "done",
            isError: false,
            attachments: [
              {
                type: "image",
                source: {
                  type: "url",
                  url: "https://example.com/image.png",
                },
              },
            ],
          },
        ],
      },
    ],
    tools: [
      {
        name: "echo",
        description: "say",
        parameters: { type: "object" },
        readOnly: true,
      },
    ],
  };

  it("counts system, messages, tools, and fixed media estimates deterministically offline", async () => {
    let calls = 0;
    const { factory, observations } = createFactory({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({});
      },
      env: {},
    });

    const first = await factory.countTokens("main", tokenRequest);
    const second = await factory.countTokens("main", tokenRequest);

    expect(first).toEqual({ inputTokens: 3_212, source: "estimated" });
    expect(second).toEqual(first);
    expect("outputTokens" in first).toBe(false);
    expect(calls).toBe(0);
    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      operation: "count_tokens",
      outcome: "success",
      decision: "completed",
    });
    expect(observations[0]?.stats).toBeUndefined();
  });

  it("ignores media payload sizes and provider metadata in the estimate", async () => {
    const { factory } = createFactory({ env: {} });
    const smallerPayload: ProviderTokenCountRequest = {
      ...tokenRequest,
      messages: tokenRequest.messages.map((message) =>
        message.parts.some((part) => part.type === "image")
          ? {
              ...message,
              parts: message.parts.map((part) =>
                part.type === "image"
                  ? {
                      ...part,
                      source: {
                        type: "inline" as const,
                        base64: "",
                        mediaType: "image/png",
                        bytes: 0,
                      },
                    }
                  : part,
              ),
            }
          : message,
      ),
    };
    const a = await factory.countTokens("main", tokenRequest);
    const b = await factory.countTokens("main", smallerPayload);
    expect(a).toEqual(b);
  });

  it("rejects token counting when the profile capability is disabled", async () => {
    const { factory } = createFactory({
      env: {},
      profileOverrides: {
        capabilityOverrides: {
          tokenCounting: { estimated: false, provider: false },
        },
      },
    });
    await expect(
      factory.countTokens("embed", tokenRequest),
    ).rejects.toMatchObject({
      category: "unsupported_capability",
      retryable: false,
    });
  });
});
