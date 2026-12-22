import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { openAICompatibleAdapterDefinition } from "./adapters/openai-compatible.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import { discoverProviderModels } from "./diagnostics/index.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { ProviderFactory } from "./provider-factory.js";
import {
  type MockProviderServer,
  type MockResponseScript,
  startMockProviderServer,
} from "./testing/mock-server.js";

const servers: MockProviderServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0] = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

const SECRET = "sk-azure-secret-value";
const API_VERSION = "2024-10-21";
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

function azureConfig(
  baseURL: string,
  options: {
    readonly model?: string;
    readonly connection?: Record<string, unknown>;
  } = {},
) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL,
          apiKeyEnv: "AZURE_KEY",
          variant: "azure",
          apiVersion: API_VERSION,
          ...(options.connection ?? {}),
        },
      },
      models: {
        main: { connection: "primary", model: options.model ?? "chat-deploy" },
      },
    },
    { env: {} },
  ).config;
}

function sseOk(content = "ok"): MockResponseScript {
  return {
    sse: {
      events: [
        {
          data: {
            choices: [{ delta: { content }, finish_reason: "stop" }],
          },
        },
      ],
      done: true,
    },
  };
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "chat-deploy",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

async function collect(
  provider: OpenAICompatibleProvider,
  request: ProviderRequest,
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of provider.stream(request)) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

function jobPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "batch_1",
    object: "batch",
    status: "validating",
    input_file_id: "file-input-1",
    created_at: 1_700_000_000,
    request_counts: { total: 1, completed: 0, failed: 0 },
    errors: null,
    ...overrides,
  };
}

describe("Azure OpenAI variant", () => {
  it("encodes deployment names safely and rejects non-root resource paths through public seams", async () => {
    const server = await startServer({ responses: [sseOk()] });
    const factory = new ProviderFactory({
      config: azureConfig(server.url, { model: "deploy name/1" }),
      env: { AZURE_KEY: SECRET },
    });
    const provider = await factory.createProvider("main");
    for await (const _event of provider.stream(
      baseRequest({ model: "deploy name/1" }),
    )) {
      // Consume the stream.
    }
    expect(server.requests[0]?.path).toBe(
      "/openai/deployments/deploy%20name%2F1/chat/completions",
    );
    expect(server.requests[0]?.query).toBe(`api-version=${API_VERSION}`);

    for (const baseURL of [
      "https://resource.example.com/v1",
      "https://resource.example.com/openai/deployments",
    ]) {
      expect(
        () =>
          new OpenAICompatibleProvider({
            baseURL,
            apiKey: SECRET,
            variant: "azure",
            apiVersion: API_VERSION,
          }),
      ).toThrow(/resource root/i);
    }
  });

  it("validates Azure fields, resource-root base URLs, and deployment names before I/O", async () => {
    const server = await startServer({
      defaultResponse: sseOk(),
    });
    expect(() =>
      normalizeProviderConfig(
        {
          providers: {
            primary: {
              adapter: "openai-compatible",
              baseURL: "https://resource.example.com/v1",
              apiKeyEnv: "AZURE_KEY",
              variant: "azure",
              apiVersion: API_VERSION,
            },
          },
          models: { main: { connection: "primary", model: "chat-deploy" } },
        },
        { env: {} },
      ),
    ).toThrow(/providers\.primary\.baseURL/);

    expect(() =>
      normalizeProviderConfig(
        {
          providers: {
            primary: {
              adapter: "openai-compatible",
              baseURL: "https://resource.example.com",
              apiKeyEnv: "AZURE_KEY",
              variant: "azure",
              apiVersion: API_VERSION,
              dialect: "deepseek",
            },
          },
          models: { main: { connection: "primary", model: "chat-deploy" } },
        },
        { env: {} },
      ),
    ).toThrow(/providers\.primary\.dialect/);

    expect(() =>
      normalizeProviderConfig(
        {
          providers: {
            primary: {
              adapter: "openai-compatible",
              baseURL: "https://resource.example.com",
              apiKeyEnv: "AZURE_KEY",
              variant: "azure",
              apiVersion: API_VERSION,
              deployment: "override",
            },
          },
          models: { main: { connection: "primary", model: "chat-deploy" } },
        },
        { env: {} },
      ),
    ).toThrow(/providers\.primary\.deployment/);

    expect(() =>
      normalizeProviderConfig(
        {
          providers: {
            primary: {
              adapter: "openai-compatible",
              baseURL: "https://resource.example.com",
              apiKeyEnv: "AZURE_KEY",
              variant: "azure",
              apiVersion: API_VERSION,
              auth: { strategy: "x-api-key" },
            },
          },
          models: { main: { connection: "primary", model: "chat-deploy" } },
        },
        { env: {} },
      ),
    ).toThrow(/providers\.primary\.auth\.strategy/);

    expect(() =>
      normalizeProviderConfig(
        {
          providers: {
            primary: {
              adapter: "openai-compatible",
              baseURL: "https://resource.example.com",
              apiKeyEnv: "AZURE_KEY",
              variant: "azure",
              apiVersion: API_VERSION,
              headers: { "api-key": "conflict" },
            },
          },
          models: { main: { connection: "primary", model: "chat-deploy" } },
        },
        { env: {} },
      ),
    ).toThrow(/providers\.primary\.headers/);

    const provider = new OpenAICompatibleProvider({
      baseURL: server.url,
      apiKey: SECRET,
      variant: "azure",
      apiVersion: API_VERSION,
    });
    for (const model of [".", "..", "bad\nname"]) {
      const result = await collect(provider, baseRequest({ model }));
      expect(result.error).toBeInstanceOf(ProviderRequestError);
      expect(
        (result.error as ProviderRequestError).issues.some(
          (issue) => issue.path === "model" && issue.code === "invalid_request",
        ),
      ).toBe(true);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("defaults Azure auth to api-key and allows explicit bearer while keeping openai variant unchanged", () => {
    const validation = {
      connectionName: "primary",
      path: "providers.primary",
    };
    const azureDefault = openAICompatibleAdapterDefinition.resolveAuth(
      undefined,
      { ...validation, fields: { variant: "azure" } },
    );
    expect(azureDefault.ok && azureDefault.value.id).toBe("api-key");
    const azureBearer = openAICompatibleAdapterDefinition.resolveAuth(
      { strategy: "bearer" },
      { ...validation, fields: { variant: "azure" } },
    );
    expect(azureBearer.ok && azureBearer.value.id).toBe("bearer");
    const azureRejected = openAICompatibleAdapterDefinition.resolveAuth(
      { strategy: "x-api-key" },
      { ...validation, fields: { variant: "azure" } },
    );
    expect(azureRejected.ok).toBe(false);

    const openaiDefault = openAICompatibleAdapterDefinition.resolveAuth(
      undefined,
      validation,
    );
    expect(openaiDefault.ok && openaiDefault.value.id).toBe("bearer");
    const openaiRejected = openAICompatibleAdapterDefinition.resolveAuth(
      { strategy: "api-key" },
      { ...validation, fields: { variant: "openai" } },
    );
    expect(openaiRejected.ok).toBe(false);
  });

  it("routes structured, cached, and multimodal chat through Azure with api-key auth", async () => {
    const server = await startServer({
      responses: [sseOk("azure answer")],
    });
    const factory = new ProviderFactory({
      config: azureConfig(server.url, {
        connection: { headers: { "X-Custom": "yes" } },
      }),
      env: { AZURE_KEY: SECRET },
    });
    const provider = await factory.createProvider("main");
    const events: ProviderEvent[] = [];
    for await (const event of provider.stream(
      baseRequest({
        model: "chat-deploy",
        system: "System",
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "describe" },
              {
                type: "image",
                source: {
                  type: "inline",
                  mediaType: "image/png",
                  base64: PNG_BASE64,
                  bytes: PNG_BASE64.length,
                },
              },
            ],
          },
        ],
        responseFormat: "json_object",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "system", ttlMs: 1_800_000 }],
        },
      }),
    )) {
      events.push(event);
    }
    expect(events).toContainEqual({ type: "text_delta", text: "azure answer" });
    const captured = server.requests[0];
    expect(captured?.method).toBe("POST");
    expect(captured?.path).toBe(
      "/openai/deployments/chat-deploy/chat/completions",
    );
    expect(captured?.query).toBe(`api-version=${API_VERSION}`);
    expect(captured?.header("api-key")).toBe(SECRET);
    expect(captured?.header("authorization")).toBeUndefined();
    expect(captured?.header("x-custom")).toBe("yes");
    const body = captured?.json<Record<string, unknown>>() ?? {};
    expect(body).toMatchObject({
      model: "chat-deploy",
      stream: true,
      response_format: { type: "json_object" },
      prompt_cache_options: { mode: "explicit" },
    });
    expect(body.messages).toEqual([
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "System",
            prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${PNG_BASE64}` },
          },
        ],
      },
    ]);
  });

  it("supports explicit bearer auth on Azure chat and embeddings requests", async () => {
    const server = await startServer({
      responses: [
        sseOk(),
        {
          json: {
            data: [{ index: 0, embedding: [0.1, 0.2] }],
          },
        },
      ],
    });
    const factory = new ProviderFactory({
      config: azureConfig(server.url, {
        connection: { auth: { strategy: "bearer" } },
      }),
      env: { AZURE_KEY: SECRET },
    });
    const provider = await factory.createProvider("main");
    for await (const _event of provider.stream(baseRequest())) {
      // Consume the stream.
    }
    const captured = server.requests[0];
    expect(captured?.header("authorization")).toBe(`Bearer ${SECRET}`);
    expect(captured?.header("api-key")).toBeUndefined();
    expect(captured?.path).toBe(
      "/openai/deployments/chat-deploy/chat/completions",
    );
    expect(captured?.query).toBe(`api-version=${API_VERSION}`);

    await factory.embed("main", { input: "hello" });
    const embeddingRequest = server.requests[1];
    expect(embeddingRequest?.header("authorization")).toBe(`Bearer ${SECRET}`);
    expect(embeddingRequest?.header("api-key")).toBeUndefined();
    expect(embeddingRequest?.path).toBe(
      "/openai/deployments/chat-deploy/embeddings",
    );
    expect(embeddingRequest?.query).toBe(`api-version=${API_VERSION}`);
  });

  it("sanitizes secrets, response bodies, and query strings from Azure errors", async () => {
    const server = await startServer({
      responses: [
        {
          status: 500,
          json: { error: { message: "AZURE_SECRET_BODY_MARKER" } },
        },
        { fault: "reset" },
      ],
    });
    const provider = new OpenAICompatibleProvider({
      baseURL: server.url,
      apiKey: SECRET,
      variant: "azure",
      apiVersion: API_VERSION,
    });
    const statusFailure = await collect(provider, baseRequest());
    expect(statusFailure.error).toBeInstanceOf(ProviderError);
    const statusMessage = (statusFailure.error as ProviderError).message;
    expect(statusMessage).not.toContain(SECRET);
    expect(statusMessage).not.toContain("AZURE_SECRET_BODY_MARKER");
    expect(statusMessage).not.toContain(API_VERSION);
    expect(statusMessage).not.toContain("api-version");

    const networkFailure = await collect(provider, baseRequest());
    expect(networkFailure.error).toBeInstanceOf(ProviderError);
    const networkError = networkFailure.error as ProviderError;
    const serialized = JSON.stringify({
      message: networkError.message,
      detail: networkError.detail,
      cause:
        networkError.cause instanceof Error
          ? networkError.cause.message
          : networkError.cause,
    });
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(API_VERSION);
    expect(serialized).not.toContain("api-version");
    expect(serialized).toContain(
      "/openai/deployments/chat-deploy/chat/completions",
    );
  });

  it("routes embeddings and model listing through Azure classic endpoints", async () => {
    const server = await startServer({
      responses: [
        {
          json: {
            data: [{ index: 0, embedding: [0.1, 0.2] }],
            usage: { prompt_tokens: 2, total_tokens: 2 },
          },
        },
        { json: { data: [{ id: "model-1" }] } },
      ],
    });
    const factory = new ProviderFactory({
      config: azureConfig(server.url, { model: "embed deploy" }),
      env: { AZURE_KEY: SECRET },
    });
    const embedded = await factory.embed("main", { input: "hello" });
    expect(embedded.embeddings).toEqual([{ index: 0, vector: [0.1, 0.2] }]);
    expect(server.requests[0]?.path).toBe(
      "/openai/deployments/embed%20deploy/embeddings",
    );
    expect(server.requests[0]?.query).toBe(`api-version=${API_VERSION}`);
    expect(server.requests[0]?.header("api-key")).toBe(SECRET);

    const modelConfig = azureConfig(server.url);
    const report = await discoverProviderModels({
      config: modelConfig,
      credentials: {
        resolve: async () => SECRET,
      },
    });
    expect(report.connections[0]?.models).toEqual([{ id: "model-1" }]);
    expect(server.requests[1]?.method).toBe("GET");
    expect(server.requests[1]?.path).toBe("/openai/models");
    expect(server.requests[1]?.query).toBe(`api-version=${API_VERSION}`);
    expect(server.requests[1]?.header("api-key")).toBe(SECRET);
  });

  it("routes batch files and jobs through Azure classic routes", async () => {
    const resultLine = JSON.stringify({
      id: "r1",
      custom_id: "req-1",
      response: {
        status_code: 200,
        body: {
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "done" },
              finish_reason: "stop",
            },
          ],
        },
      },
      error: null,
    });
    const server = await startServer({
      responses: [
        { json: { id: "file-input-1", object: "file", purpose: "batch" } },
        { json: jobPayload() },
        {
          json: jobPayload({
            status: "completed",
            output_file_id: "file-output-1",
          }),
        },
        {
          json: {
            object: "list",
            data: [
              jobPayload({
                status: "completed",
                output_file_id: "file-output-1",
              }),
            ],
            first_id: "batch_1",
            last_id: "batch_1",
            has_more: false,
          },
        },
        { json: jobPayload({ status: "cancelling" }) },
        {
          headers: { "content-type": "application/jsonl" },
          body: resultLine,
        },
      ],
    });
    const factory = new ProviderFactory({
      config: azureConfig(server.url),
      env: { AZURE_KEY: SECRET },
    });
    const request = {
      items: [
        {
          customId: "req-1",
          request: {
            messages: [
              {
                role: "user" as const,
                parts: [{ type: "text" as const, text: "hi" }],
              },
            ],
            tools: [],
            responseFormat: "json_object" as const,
          },
        },
      ],
    };
    const submitted = await factory.submitBatch("main", request);
    expect(submitted).toMatchObject({
      id: "batch_1",
      status: "validating",
      inputFileId: "file-input-1",
    });
    expect(server.requests[0]?.method).toBe("POST");
    expect(server.requests[0]?.path).toBe("/openai/files");
    expect(server.requests[0]?.query).toBe(`api-version=${API_VERSION}`);
    expect(server.requests[0]?.header("api-key")).toBe(SECRET);
    expect(server.requests[0]?.body).toContain('"url":"/v1/chat/completions"');
    expect(server.requests[0]?.body).toContain('"model":"chat-deploy"');
    expect(server.requests[0]?.body).toContain(
      '"response_format":{"type":"json_object"}',
    );
    expect(server.requests[0]?.body).not.toContain('"stream":true');
    expect(server.requests[1]?.method).toBe("POST");
    expect(server.requests[1]?.path).toBe("/openai/batches");
    expect(server.requests[1]?.query).toBe(`api-version=${API_VERSION}`);
    expect(server.requests[1]?.json()).toEqual({
      input_file_id: "file-input-1",
      endpoint: "/v1/chat/completions",
      completion_window: "24h",
    });

    expect(await factory.getBatch("main", "batch_1")).toMatchObject({
      status: "completed",
      outputFileId: "file-output-1",
    });
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/openai/batches/batch_1");
    expect(server.requests[2]?.query).toBe(`api-version=${API_VERSION}`);

    const listed = await factory.listBatches("main", {
      limit: 2,
      after: "batch_1",
    });
    expect(server.requests[3]?.path).toBe("/openai/batches");
    expect(server.requests[3]?.query).toBe(
      `api-version=${API_VERSION}&limit=2&after=batch_1`,
    );
    expect(listed.jobs).toHaveLength(1);

    expect(await factory.cancelBatch("main", "batch_1")).toMatchObject({
      status: "cancelling",
    });
    expect(server.requests[4]?.path).toBe("/openai/batches/batch_1/cancel");
    expect(server.requests[4]?.query).toBe(`api-version=${API_VERSION}`);

    const results = await factory.downloadBatchResults("main", {
      kind: "file",
      id: "file-output-1",
    });
    expect(server.requests[5]?.path).toBe(
      "/openai/files/file-output-1/content",
    );
    expect(server.requests[5]?.query).toBe(`api-version=${API_VERSION}`);
    expect(results.results).toEqual([
      {
        customId: "req-1",
        status: "succeeded",
        response: {
          text: "done",
          toolCalls: [],
          finishReason: "stop",
          rawFinishReason: "stop",
        },
      },
    ]);
  });
});
