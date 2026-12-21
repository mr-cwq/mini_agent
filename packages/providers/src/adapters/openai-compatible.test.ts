import {
  ConfigError,
  ProviderError,
  type ProviderRequest,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type MockProviderServer,
  startMockProviderServer,
} from "../testing/mock-server.js";
import {
  OPENAI_COMPATIBLE_ADAPTER_ID,
  OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV,
  openAICompatibleAdapterDefinition,
} from "./openai-compatible.js";
import { resolveProviderAuthStrategy } from "./security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderAdapterDiagnosticContext,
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

function createDiagnosticContext(
  overrides: Partial<
    ProviderAdapterDiagnosticContext<Record<string, never>>
  > = {},
): ProviderAdapterDiagnosticContext<Record<string, never>> {
  const controller = new AbortController();
  const attempt = {
    attempt: 1,
    signal: controller.signal,
    reportResponseStart() {},
    reportActivity() {},
  };
  return {
    connectionName: "primary",
    baseURL: "https://api.example.com/v1",
    fields: {},
    headers: {},
    auth: resolveProviderAuthStrategy("bearer") as NonNullable<
      ReturnType<typeof resolveProviderAuthStrategy>
    >,
    credential: "sk-secret-123",
    attempt,
    ...overrides,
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

function contexts(): {
  attempt: ProviderAdapterDiagnosticContext<Record<string, never>>["attempt"];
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

describe("openAICompatibleAdapterDefinition", () => {
  it("exposes identity, defaults, capabilities, and strict empty adapter fields", () => {
    expect(openAICompatibleAdapterDefinition.id).toBe(
      OPENAI_COMPATIBLE_ADAPTER_ID,
    );
    expect(openAICompatibleAdapterDefinition.id).toBe("openai-compatible");
    expect(openAICompatibleAdapterDefinition.defaultCredentialEnv).toBe(
      OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV,
    );
    expect(openAICompatibleAdapterDefinition.defaultCapabilities).toMatchObject(
      {
        streaming: true,
        tools: true,
        inputModalities: { text: true },
        modelListing: true,
        tokenCounting: { estimated: true },
      },
    );

    expect(
      openAICompatibleAdapterDefinition.validateFields(
        {},
        { connectionName: "primary", path: "providers.primary" },
      ),
    ).toEqual({ ok: true, value: {} });
    const invalid = openAICompatibleAdapterDefinition.validateFields(
      { deployment: "x", region: "east" },
      { connectionName: "primary", path: "providers.primary" },
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.issues.map((issue) => issue.path)).toEqual([
        "providers.primary.deployment",
        "providers.primary.region",
      ]);
      expect(invalid.issues[0]?.message).toContain("openai-compatible");
    }
  });

  it("accepts omitted or explicit bearer auth and rejects other auth config", () => {
    const validation = {
      connectionName: "primary",
      path: "providers.primary",
    };
    const omitted = openAICompatibleAdapterDefinition.resolveAuth(
      undefined,
      validation,
    );
    expect(omitted.ok && omitted.value.id).toBe("bearer");
    const explicit = openAICompatibleAdapterDefinition.resolveAuth(
      { strategy: "bearer" },
      validation,
    );
    expect(explicit.ok && explicit.value.id).toBe("bearer");

    for (const [raw, expectedPath] of [
      [{ strategy: "x-api-key" }, "providers.primary.auth.strategy"],
      [{ strategy: "bearer", extra: true }, "providers.primary.auth.extra"],
      [{}, "providers.primary.auth.strategy"],
      [null, "providers.primary.auth"],
      ["bearer", "providers.primary.auth"],
    ] as const) {
      const result = openAICompatibleAdapterDefinition.resolveAuth(
        raw,
        validation,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues[0]?.path).toBe(expectedPath);
      }
    }
  });

  it("normalizes endpoint URLs and constructs the existing provider", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          sse: {
            events: [
              { data: { choices: [{ delta: { content: "ok" } }] } },
              {
                data: {
                  choices: [{ delta: {}, finish_reason: "stop" }],
                },
              },
            ],
            done: true,
          },
        },
      ],
    });
    const validation = {
      connectionName: "primary",
      path: "providers.primary",
    };
    const baseURL = {
      url: new URL(`${server.url}/v1/`),
      normalized: `${server.url}/v1`,
      loopback: true,
    };
    expect(
      openAICompatibleAdapterDefinition.validateEndpoint?.(baseURL, validation),
    ).toEqual({ ok: true, value: `${server.url}/v1` });

    const auth = openAICompatibleAdapterDefinition.resolveAuth(
      { strategy: "bearer" },
      validation,
    );
    expect(auth.ok).toBe(true);
    if (!auth.ok) {
      return;
    }
    const provider = openAICompatibleAdapterDefinition.createProvider({
      connectionName: "primary",
      baseURL: `${server.url}/v1`,
      fields: {},
      headers: { "X-Custom": "yes" },
      auth: auth.value,
      credential: "sk-real-secret",
    });
    expect(provider.name).toBe("openai-compatible");
    expect(provider.capabilities?.modelListing).toBe(true);

    const request: ProviderRequest = {
      model: "test-model",
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
      tools: [],
    };
    const events = [];
    for await (const event of provider.stream(request)) {
      events.push(event);
    }
    expect(events.some((event) => event.type === "text_delta")).toBe(true);
    const captured = server.requests[0];
    expect(captured?.method).toBe("POST");
    expect(captured?.path).toBe("/v1/chat/completions");
    expect(captured?.header("authorization")).toBe("Bearer sk-real-secret");
    expect(captured?.header("x-custom")).toBe("yes");
    expect(captured?.header("content-type")).toBe("application/json");
  });

  it("rejects invalid credentials at provider construction without echoing them", () => {
    const auth = openAICompatibleAdapterDefinition.resolveAuth(undefined, {
      connectionName: "primary",
      path: "providers.primary",
    });
    if (!auth.ok) {
      throw new Error("bearer auth should resolve");
    }
    for (const credential of [
      "",
      "   ",
      "bad\r\nvalue",
      "k".repeat(16 * 1024 + 1),
    ]) {
      let caught: unknown;
      try {
        openAICompatibleAdapterDefinition.createProvider({
          connectionName: "primary",
          baseURL: "https://api.example.com/v1",
          fields: {},
          headers: {},
          auth: auth.value,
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
  });

  it("lists models and probes through the shared transport with connection headers", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_models_1" },
          json: {
            object: "list",
            data: [
              { id: "gpt-a", object: "model", owned_by: "example" },
              { id: "gpt-b", object: "model", extra: { ignored: true } },
            ],
          },
        },
        {
          status: 200,
          json: { object: "list", data: [{ id: "gpt-a" }] },
        },
        {
          status: 200,
          json: { object: "list", data: [] },
        },
      ],
    });
    const attempt = contexts();
    const base = createDiagnosticContext({
      baseURL: `${server.url}/v1`,
      headers: { "X-Custom": "yes" },
      attempt: attempt.attempt,
    });

    const models = await openAICompatibleAdapterDefinition.listModels?.(base);
    expect(models).toEqual([{ id: "gpt-a" }, { id: "gpt-b" }]);
    expect(attempt.counts.responseStarts).toBe(1);
    expect(attempt.counts.activity).toBeGreaterThanOrEqual(1);
    const first = server.requests[0];
    expect(first?.method).toBe("GET");
    expect(first?.path).toBe("/v1/models");
    expect(first?.header("authorization")).toBe("Bearer sk-secret-123");
    expect(first?.header("x-custom")).toBe("yes");
    expect(first?.header("accept")).toBe("application/json");

    await expect(
      openAICompatibleAdapterDefinition.probe?.(base),
    ).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (1 model).",
        },
      ],
    });
    expect(server.requests[1]?.path).toBe("/v1/models");

    await expect(
      openAICompatibleAdapterDefinition.probe?.(base),
    ).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (0 models).",
        },
      ],
    });
  });

  it("normalizes discovered models with display metadata, ignored extras, and id order", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            object: "list",
            data: [
              {
                id: "gpt-b",
                displayName: "GPT B",
                contextWindow: 128_000,
                object: "model",
                owned_by: "example",
                extra: { ignored: true },
              },
              { id: "gpt-a", unknownField: "ignored" },
            ],
          },
        },
      ],
    });
    const base = createDiagnosticContext({ baseURL: `${server.url}/v1` });

    await expect(
      openAICompatibleAdapterDefinition.listModels?.(base),
    ).resolves.toEqual([
      { id: "gpt-a" },
      { id: "gpt-b", displayName: "GPT B", contextWindow: 128_000 },
    ]);
  });

  it("sets manual redirect and non-leaking request metadata with injected fetch", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        init: init ?? {},
      });
      return new Response(
        JSON.stringify({ object: "list", data: [{ id: "remote-1" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const base = createDiagnosticContext({
      baseURL: "https://api.example.com/v1",
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      fetchImpl,
      now: () => 1_000,
    });

    const models = await openAICompatibleAdapterDefinition.listModels?.(base);
    expect(models).toEqual([{ id: "remote-1" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.example.com/v1/models");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      authorization: "Bearer sk-secret-123",
      accept: "application/json",
    });
  });

  it("maps HTTP failures to sanitized non-retryable errors without response bodies", async () => {
    const bodySecret = "BODY_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_auth_fail" },
          body: `${bodySecret} sk-secret-123 invalid key`,
        },
      ],
    });
    const base = createDiagnosticContext({
      baseURL: `${server.url}/v1`,
      credential: "sk-secret-123",
    });
    const caught = await captureError(() =>
      Promise.resolve(openAICompatibleAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "openai-compatible",
      connection: "primary",
      attempt: 1,
    });
    expect(error.message).toContain("401");
    expect(error.message).not.toContain(bodySecret);
    expect(error.message).not.toContain("sk-secret-123");
    expect(error.detail).toBeUndefined();

    const probeCaught = await captureError(() =>
      Promise.resolve(openAICompatibleAdapterDefinition.probe?.(base)),
    );
    expect(probeCaught).toBeInstanceOf(ProviderError);
  });

  it("rejects redirects without following them and redacts locations", async () => {
    const server = await startServer({
      responses: [
        {
          status: 302,
          headers: {
            location: "https://evil.example/steal?api_key=secret",
          },
          body: "redirect-body-secret",
        },
      ],
    });
    const base = createDiagnosticContext({
      baseURL: `${server.url}/v1`,
    });
    const caught = await captureError(() =>
      Promise.resolve(openAICompatibleAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.category).toBe("protocol");
    expect(error.retryable).toBe(false);
    expect(error.status).toBe(302);
    expect(error.message).not.toContain("evil.example");
    expect(error.message).not.toContain("redirect-body-secret");
    expect(server.requests).toHaveLength(1);
  });

  it("fails closed on malformed, oversized, and duplicate model listings", async () => {
    const cases: ReadonlyArray<
      | { readonly name: string; readonly body: string }
      | { readonly name: string; readonly json: unknown }
    > = [
      { name: "malformed json", body: "{not-json" },
      { name: "non-object root", json: [] },
      { name: "missing data", json: {} },
      { name: "non-array data", json: { data: {} } },
      { name: "non-object entry", json: { data: [null] } },
      { name: "missing id", json: { data: [{}] } },
      { name: "blank id", json: { data: [{ id: "   " }] } },
      { name: "control id", json: { data: [{ id: "bad\nid" }] } },
      {
        name: "oversized id",
        json: {
          data: [
            { id: "x".repeat(MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH + 1) },
          ],
        },
      },
      {
        name: "duplicate id",
        json: { data: [{ id: "dup" }, { id: "dup" }] },
      },
      {
        name: "invalid displayName",
        json: { data: [{ id: "m", displayName: 42 }] },
      },
      {
        name: "control displayName",
        json: { data: [{ id: "m", displayName: "bad\u0000name" }] },
      },
      {
        name: "oversized displayName",
        json: {
          data: [
            {
              id: "m",
              displayName: "x".repeat(
                MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH + 1,
              ),
            },
          ],
        },
      },
      {
        name: "invalid contextWindow",
        json: { data: [{ id: "m", contextWindow: 0 }] },
      },
      {
        name: "fractional contextWindow",
        json: { data: [{ id: "m", contextWindow: 1.5 }] },
      },
      {
        name: "too many entries",
        json: {
          data: Array.from(
            { length: MAX_PROVIDER_DISCOVERED_MODELS + 1 },
            (_, index) => ({ id: `model-${index}` }),
          ),
        },
      },
    ];

    for (const testCase of cases) {
      const server = await startServer({
        responses: [
          "body" in testCase
            ? { status: 200, body: testCase.body }
            : { status: 200, json: testCase.json },
        ],
      });
      const caught = await captureError(() =>
        Promise.resolve(
          openAICompatibleAdapterDefinition.listModels?.(
            createDiagnosticContext({
              baseURL: `${server.url}/v1`,
            }),
          ),
        ),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error.category, testCase.name).toBe("protocol");
      expect(error.retryable, testCase.name).toBe(false);
      expect(error.message, testCase.name).not.toContain("SECRET_BODY");
      expect(error.message, testCase.name).not.toContain("sk-secret-123");
      await server.close();
    }
  });
  it("rejects invalid credentials, auth strategies, and headers before diagnostic I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "sk-bad\r\nX-Injected: 1"]) {
      for (const operation of [
        openAICompatibleAdapterDefinition.listModels,
        openAICompatibleAdapterDefinition.probe,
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

    const reservedHeader = await captureError(() =>
      Promise.resolve(
        openAICompatibleAdapterDefinition.listModels?.(
          createDiagnosticContext({
            fetchImpl,
            headers: { Authorization: "Bearer attacker" },
          }),
        ),
      ),
    );
    expect(reservedHeader).toBeInstanceOf(ConfigError);
    expect((reservedHeader as Error).message).toMatch(/headers/i);
    expect(fetchCalls).toBe(0);

    const auth = openAICompatibleAdapterDefinition.resolveAuth(undefined, {
      connectionName: "primary",
      path: "providers.primary",
    });
    if (!auth.ok) {
      throw new Error("bearer auth should resolve");
    }
    const wrongAuth = resolveProviderAuthStrategy("x-api-key");
    if (wrongAuth === undefined) {
      throw new Error("x-api-key strategy should exist");
    }
    expect(() =>
      openAICompatibleAdapterDefinition.createProvider({
        ...createDiagnosticContext(),
        auth: wrongAuth,
      }),
    ).toThrow(ConfigError);

    expect(() =>
      openAICompatibleAdapterDefinition.createProvider({
        ...createDiagnosticContext(),
        baseURL: "http://api.example.com/v1",
      }),
    ).toThrow(ConfigError);
  });
});
