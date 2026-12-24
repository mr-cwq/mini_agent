import { ConfigError, ProviderError } from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenAIResponsesFields } from "../openai-responses.js";
import {
  type MockProviderServer,
  type MockResponseScript,
  startMockProviderServer,
} from "../testing/mock-server.js";
import { openAIResponsesAdapterDefinition } from "./openai-responses.js";
import { resolveProviderAuthStrategy } from "./security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderAdapterDiagnosticContext,
  type ProviderAuthStrategyId,
} from "./types.js";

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

function authStrategy(id: ProviderAuthStrategyId = "bearer") {
  const strategy = resolveProviderAuthStrategy(id);
  if (strategy === undefined) {
    throw new Error(`Missing auth strategy ${id}`);
  }
  return strategy;
}

function createDiagnosticContext(
  overrides: Partial<
    ProviderAdapterDiagnosticContext<OpenAIResponsesFields>
  > = {},
): ProviderAdapterDiagnosticContext<OpenAIResponsesFields> {
  const controller = new AbortController();
  const attempt = {
    attempt: 1,
    signal: controller.signal,
    reportResponseStart() {},
    reportActivity() {},
  };
  return {
    connectionName: "primary",
    baseURL: "https://api.openai.com/v1",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "sk-secret-123",
    attempt,
    ...overrides,
  };
}

function contexts(): {
  attempt: ProviderAdapterDiagnosticContext<OpenAIResponsesFields>["attempt"];
  counts: { responseStarts: number; activity: number };
} {
  const counts = { responseStarts: 0, activity: 0 };
  const signal = new AbortController().signal;
  return {
    counts,
    attempt: {
      attempt: 1,
      signal,
      reportResponseStart() {
        counts.responseStarts += 1;
      },
      reportActivity() {
        counts.activity += 1;
      },
    },
  };
}

function captureError(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => {
      throw new Error("Expected operation to fail.");
    },
    (error: unknown) => error,
  );
}

function listResponse(
  data: readonly unknown[],
  extra: Record<string, unknown> = {},
): MockResponseScript {
  return {
    status: 200,
    json: { object: "list", data, ...extra },
  };
}

describe("openAIResponsesAdapterDefinition model discovery", () => {
  it("lists models and probes through the shared transport with bearer, accept, and connection headers", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_models_1" },
          json: {
            object: "list",
            data: [
              {
                id: "gpt-b",
                object: "model",
                created: 1_700_000_000,
                owned_by: "example",
                unknown_field: { ignored: true },
              },
              { id: "gpt-a", extra_additive: true },
            ],
            unknown_root: "ignored",
          },
        },
        listResponse([{ id: "gpt-a" }, { id: "gpt-b" }]),
        listResponse([{ id: "gpt-a" }]),
        listResponse([]),
      ],
    });
    const attempt = contexts();
    const base = createDiagnosticContext({
      baseURL: `${server.url}/proxy/v1/`,
      headers: { "X-Custom": "yes" },
      attempt: attempt.attempt,
    });

    const models = await openAIResponsesAdapterDefinition.listModels?.(base);
    expect(models).toEqual([{ id: "gpt-a" }, { id: "gpt-b" }]);
    expect(attempt.counts.responseStarts).toBe(1);
    expect(attempt.counts.activity).toBeGreaterThanOrEqual(1);

    const first = server.requests[0];
    expect(first?.method).toBe("GET");
    expect(first?.path).toBe("/proxy/v1/models");
    expect(first?.query).toBe("");
    expect(first?.header("authorization")).toBe("Bearer sk-secret-123");
    expect(first?.header("x-api-key")).toBeUndefined();
    expect(first?.header("accept")).toBe("application/json");
    expect(first?.header("x-custom")).toBe("yes");

    await expect(
      openAIResponsesAdapterDefinition.probe?.(base),
    ).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (2 models).",
        },
      ],
    });
    expect(server.requests[1]?.path).toBe("/proxy/v1/models");

    await expect(
      openAIResponsesAdapterDefinition.probe?.(base),
    ).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (1 model).",
        },
      ],
    });
    expect(server.requests[2]?.path).toBe("/proxy/v1/models");
    expect(server.requests[2]?.header("authorization")).toBe(
      "Bearer sk-secret-123",
    );

    await expect(
      openAIResponsesAdapterDefinition.probe?.(base),
    ).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (0 models).",
        },
      ],
    });
    expect(server.requests[3]?.path).toBe("/proxy/v1/models");
  });

  it("sorts models by id and ignores unknown additive entry metadata", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            object: "list",
            data: [
              {
                id: "gpt-z",
                object: "model",
                created: 1_700_000_000,
                owned_by: "example",
                displayName: "Ignored",
                display_name: "Ignored",
                contextWindow: -1,
                unknown: { ignored: true },
              },
              { id: "gpt-m", extra_additive: "ignored" },
              { id: "gpt-a" },
            ],
            extra_root_field: 42,
          },
        },
      ],
    });

    await expect(
      openAIResponsesAdapterDefinition.listModels?.(
        createDiagnosticContext({ baseURL: `${server.url}/v1` }),
      ),
    ).resolves.toEqual([{ id: "gpt-a" }, { id: "gpt-m" }, { id: "gpt-z" }]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/models");
  });

  it("accepts exactly the 1000 entry cap and rejects more entries", async () => {
    const numberedModels = (start: number, count: number): unknown[] =>
      Array.from({ length: count }, (_, index) => ({
        id: `model-${String(start + index).padStart(4, "0")}`,
        object: "model",
      }));

    const exact = await startServer({
      responses: [
        listResponse(numberedModels(0, MAX_PROVIDER_DISCOVERED_MODELS)),
      ],
    });
    const models = await openAIResponsesAdapterDefinition.listModels?.(
      createDiagnosticContext({ baseURL: `${exact.url}/v1` }),
    );
    expect(models).toHaveLength(MAX_PROVIDER_DISCOVERED_MODELS);
    expect(models?.[0]?.id).toBe("model-0000");
    expect(models?.[models.length - 1]?.id).toBe("model-0999");
    expect(exact.requests).toHaveLength(1);

    const overflow = await startServer({
      responses: [
        listResponse(numberedModels(0, MAX_PROVIDER_DISCOVERED_MODELS + 1)),
      ],
    });
    const caught = await captureError(() =>
      Promise.resolve(
        openAIResponsesAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: `${overflow.url}/v1` }),
        ),
      ),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.category).toBe("protocol");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("1000");
    expect(error.message).not.toContain("sk-secret-123");
    expect(overflow.requests).toHaveLength(1);
  });

  it("fails closed on malformed payloads, entries, and duplicate ids with protocol metadata", async () => {
    const oversizedId = "x".repeat(MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH + 1);
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly response: MockResponseScript;
    }> = [
      {
        name: "malformed json",
        response: {
          status: 200,
          body: "{not-json SECRET_BODY sk-secret-123",
        },
      },
      { name: "non-object root", response: { status: 200, json: [] } },
      { name: "string root", response: { status: 200, json: "list" } },
      { name: "null root", response: { status: 200, json: null } },
      { name: "missing data", response: { status: 200, json: {} } },
      {
        name: "null data",
        response: { status: 200, json: { data: null } },
      },
      {
        name: "non-array data",
        response: { status: 200, json: { data: {} } },
      },
      {
        name: "null entry",
        response: { status: 200, json: { data: [null] } },
      },
      {
        name: "array entry",
        response: { status: 200, json: { data: [[]] } },
      },
      {
        name: "string entry",
        response: { status: 200, json: { data: ["gpt-a"] } },
      },
      { name: "missing id", response: { status: 200, json: { data: [{}] } } },
      {
        name: "null id",
        response: { status: 200, json: { data: [{ id: null }] } },
      },
      {
        name: "numeric id",
        response: { status: 200, json: { data: [{ id: 42 }] } },
      },
      {
        name: "empty id",
        response: { status: 200, json: { data: [{ id: "" }] } },
      },
      {
        name: "blank id",
        response: { status: 200, json: { data: [{ id: "   " }] } },
      },
      {
        name: "control id",
        response: { status: 200, json: { data: [{ id: "bad\nid" }] } },
      },
      {
        name: "oversized id",
        response: { status: 200, json: { data: [{ id: oversizedId }] } },
      },
      {
        name: "duplicate id",
        response: {
          status: 200,
          json: { data: [{ id: "dup" }, { id: "dup" }] },
        },
      },
      {
        name: "duplicate id with additive fields",
        response: {
          status: 200,
          json: {
            data: [
              { id: "dup", object: "model" },
              { id: "dup", owned_by: "example" },
            ],
          },
        },
      },
    ];

    for (const testCase of cases) {
      const server = await startServer({
        responses: [testCase.response],
      });
      const caught = await captureError(() =>
        Promise.resolve(
          openAIResponsesAdapterDefinition.listModels?.(
            createDiagnosticContext({ baseURL: `${server.url}/v1` }),
          ),
        ),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error.category, testCase.name).toBe("protocol");
      expect(error.retryable, testCase.name).toBe(false);
      expect(error.provider, testCase.name).toBe("openai-responses");
      expect(error.connection, testCase.name).toBe("primary");
      expect(error.attempt, testCase.name).toBe(1);
      expect(error.message, testCase.name).not.toContain("SECRET_BODY");
      expect(error.message, testCase.name).not.toContain("sk-secret-123");
      expect(server.requests, testCase.name).toHaveLength(1);
      await server.close();
    }
  });

  it("attaches request metadata to protocol errors and redacts known secrets", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_protocol_1" },
          body: `SECRET_BODY header-secret sk-secret-123`,
        },
      ],
    });
    const base = createDiagnosticContext({
      baseURL: `${server.url}/v1`,
      headers: { "X-Trace-Secret": "header-secret" },
    });
    const caught = await captureError(() =>
      Promise.resolve(openAIResponsesAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "openai-responses",
      connection: "primary",
      attempt: 1,
      requestId: "req_protocol_1",
    });
    expect(error.message).not.toContain("SECRET_BODY");
    expect(error.message).not.toContain("header-secret");
    expect(error.message).not.toContain("sk-secret-123");
    expect(error.detail).toBeUndefined();
  });

  it("sets manual redirect, validates the API base URL, uses injected fetch/now, and keeps headers bounded", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const retryAt = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        init: init ?? {},
      });
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" },
      });
    };
    const base = createDiagnosticContext({
      baseURL: "https://api.openai.com/v1/",
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      fetchImpl,
      now: () => retryAt - 1_000,
    });

    const caught = await captureError(() =>
      Promise.resolve(openAIResponsesAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).retryAfterMs).toBe(1_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/models");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      authorization: "Bearer sk-secret-123",
      accept: "application/json",
    });
  });

  it("maps HTTP failures to sanitized non-retryable errors without response bodies or secrets", async () => {
    const bodySecret = "BODY_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_auth_fail" },
          body: `${bodySecret} sk-secret-123 invalid key`,
        },
        {
          status: 500,
          body: `${bodySecret} sk-secret-123 upstream error`,
        },
      ],
    });
    const base = createDiagnosticContext({ baseURL: `${server.url}/v1` });

    const caught = await captureError(() =>
      Promise.resolve(openAIResponsesAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "openai-responses",
      connection: "primary",
      attempt: 1,
    });
    expect(error.message).toContain("401");
    expect(error.message).not.toContain(bodySecret);
    expect(error.message).not.toContain("sk-secret-123");
    expect(error.detail).toBeUndefined();

    const probeCaught = await captureError(() =>
      Promise.resolve(openAIResponsesAdapterDefinition.probe?.(base)),
    );
    expect(probeCaught).toBeInstanceOf(ProviderError);
    const probeError = probeCaught as ProviderError;
    expect(probeError).toMatchObject({
      category: "server",
      retryable: true,
      status: 500,
      provider: "openai-responses",
    });
    expect(probeError.message).not.toContain(bodySecret);
    expect(probeError.message).not.toContain("sk-secret-123");
  });

  it("redacts secrets from network errors without retrying a redirect", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("connect failed with sk-secret-123 header-secret");
    };
    const networkCaught = await captureError(() =>
      Promise.resolve(
        openAIResponsesAdapterDefinition.listModels?.(
          createDiagnosticContext({
            headers: { "x-trace-secret": "header-secret" },
            fetchImpl,
          }),
        ),
      ),
    );
    expect(networkCaught).toBeInstanceOf(ProviderError);
    const networkError = networkCaught as ProviderError;
    expect(networkError.category).toBe("network");
    expect(networkError.retryable).toBe(true);
    expect(networkError.message).not.toContain("sk-secret-123");
    expect(networkError.message).not.toContain("header-secret");

    const server = await startServer({
      responses: [
        {
          status: 302,
          headers: { location: "https://evil.example/steal?api_key=secret" },
          body: "redirect-body-secret",
        },
      ],
    });
    const redirectCaught = await captureError(() =>
      Promise.resolve(
        openAIResponsesAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: `${server.url}/v1` }),
        ),
      ),
    );
    expect(redirectCaught).toBeInstanceOf(ProviderError);
    const redirectError = redirectCaught as ProviderError;
    expect(redirectError.category).toBe("protocol");
    expect(redirectError.retryable).toBe(false);
    expect(redirectError.status).toBe(302);
    expect(redirectError.message).not.toContain("evil.example");
    expect(redirectError.message).not.toContain("redirect-body-secret");
    expect(server.requests).toHaveLength(1);
  });

  it("rejects invalid credentials, base URLs, auth strategies, and headers before diagnostic I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "sk-bad\r\nX-Injected: 1"]) {
      for (const operation of [
        openAIResponsesAdapterDefinition.listModels,
        openAIResponsesAdapterDefinition.probe,
      ]) {
        const caught = await captureError(() =>
          Promise.resolve(
            operation?.(createDiagnosticContext({ credential, fetchImpl })),
          ),
        );
        expect(caught, JSON.stringify(credential)).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toMatch(/credential/i);
        if (credential.length > 0 && !credential.includes("\r")) {
          expect((caught as Error).message).not.toContain(credential);
        }
      }
    }

    for (const baseURL of [
      "",
      "http://api.example.com/v1",
      "https://api.openai.com/v1?key=base-secret",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1#fragment",
    ]) {
      for (const operation of [
        openAIResponsesAdapterDefinition.listModels,
        openAIResponsesAdapterDefinition.probe,
      ]) {
        const caught = await captureError(() =>
          Promise.resolve(
            operation?.(createDiagnosticContext({ baseURL, fetchImpl })),
          ),
        );
        expect(caught, baseURL).toBeInstanceOf(ConfigError);
        expect((caught as Error).message, baseURL).toMatch(/base url/i);
        expect((caught as Error).message, baseURL).not.toContain("base-secret");
        expect((caught as Error).message, baseURL).not.toContain("pass");
      }
    }

    const reservedHeaderCases: ReadonlyArray<Record<string, string>> = [
      { "openai-beta": "responses=v1" },
      { "OpenAI-Beta": "responses=v1" },
      { Authorization: "Bearer attacker" },
      { authorization: "Bearer attacker" },
    ];
    for (const headers of reservedHeaderCases) {
      for (const operation of [
        openAIResponsesAdapterDefinition.listModels,
        openAIResponsesAdapterDefinition.probe,
      ]) {
        const caught = await captureError(() =>
          Promise.resolve(
            operation?.(createDiagnosticContext({ fetchImpl, headers })),
          ),
        );
        expect(caught, JSON.stringify(headers)).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toMatch(/headers/i);
      }
    }

    for (const strategy of [
      "x-api-key",
      "api-key",
      "x-goog-api-key",
    ] as const) {
      for (const operation of [
        openAIResponsesAdapterDefinition.listModels,
        openAIResponsesAdapterDefinition.probe,
      ]) {
        const caught = await captureError(() =>
          Promise.resolve(
            operation?.(
              createDiagnosticContext({
                auth: authStrategy(strategy),
                fetchImpl,
              }),
            ),
          ),
        );
        expect(caught, strategy).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toMatch(/auth/i);
        expect((caught as Error).message).toContain("bearer");
      }
    }

    expect(fetchCalls).toBe(0);
  });
});
