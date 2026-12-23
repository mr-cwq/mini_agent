import { ConfigError, ProviderError } from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTHROPIC_DEFAULT_API_VERSION,
  ANTHROPIC_MODELS_MAX_ENTRIES,
  ANTHROPIC_MODELS_PAGE_LIMIT,
  type AnthropicFields,
} from "../anthropic.js";
import {
  type MockProviderServer,
  type MockResponseScript,
  startMockProviderServer,
} from "../testing/mock-server.js";
import { anthropicAdapterDefinition } from "./anthropic.js";
import { resolveProviderAuthStrategy } from "./security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH,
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

function authStrategy(id: ProviderAuthStrategyId = "x-api-key") {
  const strategy = resolveProviderAuthStrategy(id);
  if (strategy === undefined) {
    throw new Error(`Missing auth strategy ${id}`);
  }
  return strategy;
}

function createDiagnosticContext(
  overrides: Partial<ProviderAdapterDiagnosticContext<AnthropicFields>> = {},
): ProviderAdapterDiagnosticContext<AnthropicFields> {
  const controller = new AbortController();
  const attempt = {
    attempt: 1,
    signal: controller.signal,
    reportResponseStart() {},
    reportActivity() {},
  };
  return {
    connectionName: "primary",
    baseURL: "https://api.anthropic.com",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "sk-ant-secret-123",
    attempt,
    ...overrides,
  };
}

function contexts(): {
  attempt: ProviderAdapterDiagnosticContext<AnthropicFields>["attempt"];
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

function page(
  data: readonly unknown[],
  options: { hasMore?: boolean; lastId?: string; extra?: object } = {},
): MockResponseScript {
  return {
    status: 200,
    json: {
      data,
      has_more: options.hasMore ?? false,
      ...(options.lastId !== undefined ? { last_id: options.lastId } : {}),
      ...(options.extra ?? {}),
    },
  };
}

function numberedModels(start: number, count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `model-${String(start + index).padStart(4, "0")}`,
  }));
}

describe("anthropicAdapterDefinition model discovery", () => {
  it("lists models and probes through the shared transport with version, auth, and connection headers", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_models_1" },
          json: {
            data: [
              {
                type: "model",
                id: "claude-b",
                display_name: "Claude B",
                created_at: "2025-01-01T00:00:00Z",
                unknown_field: { ignored: true },
              },
              { id: "claude-a", extra_additive: true },
            ],
            has_more: false,
            first_id: "claude-b",
            last_id: "claude-a",
            unknown_root: "ignored",
          },
        },
        page([{ id: "claude-a" }]),
        page([]),
      ],
    });
    const attempt = contexts();
    const base = createDiagnosticContext({
      baseURL: `${server.url}/proxy/`,
      fields: { apiVersion: "2023-06-01" },
      headers: { "X-Custom": "yes" },
      attempt: attempt.attempt,
    });

    const models = await anthropicAdapterDefinition.listModels?.(base);
    expect(models).toEqual([
      { id: "claude-a" },
      { id: "claude-b", displayName: "Claude B" },
    ]);
    expect(attempt.counts.responseStarts).toBe(1);
    expect(attempt.counts.activity).toBeGreaterThanOrEqual(1);

    const first = server.requests[0];
    expect(first?.method).toBe("GET");
    expect(first?.path).toBe("/proxy/v1/models");
    expect(first?.query).toBe(`limit=${ANTHROPIC_MODELS_PAGE_LIMIT}`);
    expect(first?.header("x-api-key")).toBe("sk-ant-secret-123");
    expect(first?.header("authorization")).toBeUndefined();
    expect(first?.header("anthropic-version")).toBe("2023-06-01");
    expect(first?.header("accept")).toBe("application/json");
    expect(first?.header("x-custom")).toBe("yes");

    await expect(anthropicAdapterDefinition.probe?.(base)).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (1 model).",
        },
      ],
    });
    expect(server.requests[1]?.path).toBe("/proxy/v1/models");
    expect(server.requests[1]?.query).toBe(
      `limit=${ANTHROPIC_MODELS_PAGE_LIMIT}`,
    );
    expect(server.requests[1]?.header("x-api-key")).toBe("sk-ant-secret-123");
    expect(server.requests[1]?.header("anthropic-version")).toBe("2023-06-01");

    await expect(anthropicAdapterDefinition.probe?.(base)).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (0 models).",
        },
      ],
    });
    expect(server.requests[2]?.path).toBe("/proxy/v1/models");
  });

  it("uses the default x-api-key strategy and version, and supports explicit bearer auth", async () => {
    const server = await startServer({
      responses: [page([{ id: "claude-a" }]), page([{ id: "claude-b" }])],
    });

    await expect(
      anthropicAdapterDefinition.listModels?.(
        createDiagnosticContext({ baseURL: server.url }),
      ),
    ).resolves.toEqual([{ id: "claude-a" }]);
    expect(server.requests[0]?.header("x-api-key")).toBe("sk-ant-secret-123");
    expect(server.requests[0]?.header("authorization")).toBeUndefined();
    expect(server.requests[0]?.header("anthropic-version")).toBe(
      ANTHROPIC_DEFAULT_API_VERSION,
    );

    await expect(
      anthropicAdapterDefinition.listModels?.(
        createDiagnosticContext({
          baseURL: server.url,
          auth: authStrategy("bearer"),
          credential: "bearer-secret",
        }),
      ),
    ).resolves.toEqual([{ id: "claude-b" }]);
    expect(server.requests[1]?.header("authorization")).toBe(
      "Bearer bearer-secret",
    );
    expect(server.requests[1]?.header("x-api-key")).toBeUndefined();
  });

  it("paginates with after_id, normalizes supported metadata, and sorts deterministically", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            data: [
              {
                type: "model",
                id: "claude-z",
                display_name: "Zeta",
                max_input_tokens: 200_000,
                status: "active",
                unknown: "ignored",
              },
              { id: "claude-m", status: "preview" },
            ],
            has_more: true,
            first_id: "claude-z",
            last_id: "claude-m",
            extra_root_field: 42,
          },
        },
        {
          status: 200,
          json: {
            data: [
              {
                id: "claude-a",
                display_name: "Alpha",
                max_input_tokens: 100_000,
                object: "ignored",
              },
            ],
            has_more: false,
            first_id: "claude-a",
            last_id: "claude-a",
          },
        },
      ],
    });
    const base = createDiagnosticContext({ baseURL: server.url });

    await expect(
      anthropicAdapterDefinition.listModels?.(base),
    ).resolves.toEqual([
      { id: "claude-a", displayName: "Alpha", contextWindow: 100_000 },
      { id: "claude-m" },
      { id: "claude-z", displayName: "Zeta", contextWindow: 200_000 },
    ]);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.query).toBe("limit=100");
    expect(server.requests[1]?.path).toBe("/v1/models");
    expect(server.requests[1]?.query).toBe("limit=100&after_id=claude-m");
  });

  it("filters retired models before requiring active-model metadata", async () => {
    const server = await startServer({
      responses: [
        page([
          { id: "claude-retired-status", status: "retired" },
          { id: "claude-retired-upper", status: " RETIRED " },
          {
            id: "claude-retired-flag",
            retired: true,
            display_name: 42,
            max_input_tokens: -1,
          },
          {
            id: "claude-active",
            status: "active",
            display_name: "Active",
            max_input_tokens: 50_000,
          },
          {
            id: "claude-active-false-flag",
            retired: false,
            status: "active",
            display_name: "Active False",
          },
          {
            id: "claude-unknown-status",
            status: "preview",
            display_name: "Preview",
          },
          { id: "claude-no-status" },
        ]),
      ],
    });

    await expect(
      anthropicAdapterDefinition.listModels?.(
        createDiagnosticContext({ baseURL: server.url }),
      ),
    ).resolves.toEqual([
      { id: "claude-active", displayName: "Active", contextWindow: 50_000 },
      { id: "claude-active-false-flag", displayName: "Active False" },
      { id: "claude-no-status" },
      { id: "claude-unknown-status", displayName: "Preview" },
    ]);
  });

  it("accepts exactly the 1000 entry pagination cap and stops on the final page", async () => {
    const pageCount = ANTHROPIC_MODELS_MAX_ENTRIES / 100;
    const responses = Array.from({ length: pageCount }, (_, index) => {
      const data = numberedModels(index * 100, 100);
      const lastId = `model-${String(index * 100 + 99).padStart(4, "0")}`;
      return page(data, {
        hasMore: index < pageCount - 1,
        lastId,
      });
    });
    const server = await startServer({ responses });
    const models = await anthropicAdapterDefinition.listModels?.(
      createDiagnosticContext({ baseURL: server.url }),
    );

    expect(models).toHaveLength(ANTHROPIC_MODELS_MAX_ENTRIES);
    expect(models?.[0]?.id).toBe("model-0000");
    expect(models?.[models.length - 1]?.id).toBe("model-0999");
    expect(server.requests).toHaveLength(pageCount);
  });

  it("fails closed when more pages remain at the entry cap without requesting more", async () => {
    const pageCount = ANTHROPIC_MODELS_MAX_ENTRIES / 100;
    const responses = Array.from({ length: pageCount }, (_, index) =>
      page(numberedModels(index * 100, 100), {
        hasMore: true,
        lastId: `model-${String(index * 100 + 99).padStart(4, "0")}`,
      }),
    );
    const server = await startServer({ responses });
    const caught = await captureError(() =>
      Promise.resolve(
        anthropicAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: server.url }),
        ),
      ),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.category).toBe("protocol");
    expect(error.retryable).toBe(false);
    expect(error.message).not.toContain("sk-ant-secret-123");
    expect(server.requests).toHaveLength(pageCount);
  });

  it("rejects pages that overflow the 1000 entry cap", async () => {
    const singleOverflow = await startServer({
      responses: [page(numberedModels(0, ANTHROPIC_MODELS_MAX_ENTRIES + 1))],
    });
    const singleCaught = await captureError(() =>
      Promise.resolve(
        anthropicAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: singleOverflow.url }),
        ),
      ),
    );
    expect(singleCaught).toBeInstanceOf(ProviderError);
    expect((singleCaught as ProviderError).category).toBe("protocol");
    expect(singleOverflow.requests).toHaveLength(1);

    const multiOverflow = await startServer({
      responses: [
        page(numberedModels(0, 999), {
          hasMore: true,
          lastId: "model-0998",
        }),
        page(numberedModels(999, 2)),
      ],
    });
    const multiCaught = await captureError(() =>
      Promise.resolve(
        anthropicAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: multiOverflow.url }),
        ),
      ),
    );
    expect(multiCaught).toBeInstanceOf(ProviderError);
    expect((multiCaught as ProviderError).category).toBe("protocol");
    expect(multiOverflow.requests).toHaveLength(2);
  });

  it("fails closed on malformed pages, invalid metadata, bad cursors, and duplicate ids", async () => {
    const oversizedId = "x".repeat(MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH + 1);
    const oversizedDisplayName = "x".repeat(
      MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH + 1,
    );
    const oversizedCursor = "c".repeat(
      MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH + 1,
    );
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly responses: readonly MockResponseScript[];
      readonly requests: number;
    }> = [
      {
        name: "malformed json",
        responses: [
          {
            status: 200,
            body: "{not-json SECRET_BODY sk-ant-secret-123",
          },
        ],
        requests: 1,
      },
      {
        name: "non-object root",
        responses: [{ status: 200, json: [] }],
        requests: 1,
      },
      {
        name: "missing data",
        responses: [{ status: 200, json: { has_more: false } }],
        requests: 1,
      },
      {
        name: "non-array data",
        responses: [{ status: 200, json: { data: {}, has_more: false } }],
        requests: 1,
      },
      {
        name: "non-object entry",
        responses: [page([null])],
        requests: 1,
      },
      { name: "missing id", responses: [page([{}])], requests: 1 },
      { name: "blank id", responses: [page([{ id: "   " }])], requests: 1 },
      {
        name: "control id",
        responses: [page([{ id: "bad\nid" }])],
        requests: 1,
      },
      {
        name: "oversized id",
        responses: [page([{ id: oversizedId }])],
        requests: 1,
      },
      {
        name: "duplicate id on one page",
        responses: [page([{ id: "dup" }, { id: "dup" }])],
        requests: 1,
      },
      {
        name: "duplicate id across pages",
        responses: [
          page([{ id: "dup" }], { hasMore: true, lastId: "dup" }),
          page([{ id: "dup" }]),
        ],
        requests: 2,
      },
      {
        name: "duplicate retired id",
        responses: [
          page([
            { id: "dup", status: "retired" },
            { id: "dup", status: "retired" },
          ]),
        ],
        requests: 1,
      },
      {
        name: "invalid display_name",
        responses: [page([{ id: "m", display_name: 42 }])],
        requests: 1,
      },
      {
        name: "control display_name",
        responses: [page([{ id: "m", display_name: "bad\u0000name" }])],
        requests: 1,
      },
      {
        name: "oversized display_name",
        responses: [page([{ id: "m", display_name: oversizedDisplayName }])],
        requests: 1,
      },
      {
        name: "null display_name",
        responses: [page([{ id: "m", display_name: null }])],
        requests: 1,
      },
      {
        name: "zero max_input_tokens",
        responses: [page([{ id: "m", max_input_tokens: 0 }])],
        requests: 1,
      },
      {
        name: "negative max_input_tokens",
        responses: [page([{ id: "m", max_input_tokens: -1 }])],
        requests: 1,
      },
      {
        name: "fractional max_input_tokens",
        responses: [page([{ id: "m", max_input_tokens: 1.5 }])],
        requests: 1,
      },
      {
        name: "string max_input_tokens",
        responses: [page([{ id: "m", max_input_tokens: "128000" }])],
        requests: 1,
      },
      {
        name: "unsafe max_input_tokens",
        responses: [
          page([{ id: "m", max_input_tokens: Number.MAX_SAFE_INTEGER + 2 }]),
        ],
        requests: 1,
      },
      {
        name: "null max_input_tokens",
        responses: [page([{ id: "m", max_input_tokens: null }])],
        requests: 1,
      },
      {
        name: "non-boolean has_more",
        responses: [
          { status: 200, json: { data: [{ id: "m" }], has_more: "yes" } },
        ],
        requests: 1,
      },
      {
        name: "null has_more",
        responses: [
          { status: 200, json: { data: [{ id: "m" }], has_more: null } },
        ],
        requests: 1,
      },
      {
        name: "has_more without last_id",
        responses: [
          { status: 200, json: { data: [{ id: "m" }], has_more: true } },
        ],
        requests: 1,
      },
      {
        name: "has_more with empty last_id",
        responses: [
          {
            status: 200,
            json: { data: [{ id: "m" }], has_more: true, last_id: "" },
          },
        ],
        requests: 1,
      },
      {
        name: "has_more with blank last_id",
        responses: [
          {
            status: 200,
            json: { data: [{ id: "m" }], has_more: true, last_id: "   " },
          },
        ],
        requests: 1,
      },
      {
        name: "has_more with non-string last_id",
        responses: [
          {
            status: 200,
            json: { data: [{ id: "m" }], has_more: true, last_id: 42 },
          },
        ],
        requests: 1,
      },
      {
        name: "has_more with control last_id",
        responses: [
          {
            status: 200,
            json: { data: [{ id: "m" }], has_more: true, last_id: "m\n1" },
          },
        ],
        requests: 1,
      },
      {
        name: "has_more with oversized last_id",
        responses: [
          {
            status: 200,
            json: {
              data: [{ id: "m" }],
              has_more: true,
              last_id: oversizedCursor,
            },
          },
        ],
        requests: 1,
      },
      {
        name: "has_more on an empty page",
        responses: [page([], { hasMore: true, lastId: "cursor-1" })],
        requests: 1,
      },
      {
        name: "repeated cursor",
        responses: [
          page([{ id: "m1" }], { hasMore: true, lastId: "cursor-1" }),
          page([{ id: "m2" }], { hasMore: true, lastId: "cursor-1" }),
        ],
        requests: 2,
      },
      {
        name: "repeated cursor cycle",
        responses: [
          page([{ id: "m1" }], { hasMore: true, lastId: "cursor-1" }),
          page([{ id: "m2" }], { hasMore: true, lastId: "cursor-2" }),
          page([{ id: "m3" }], { hasMore: true, lastId: "cursor-1" }),
        ],
        requests: 3,
      },
      {
        name: "malformed later page",
        responses: [
          page([{ id: "m1" }], { hasMore: true, lastId: "cursor-1" }),
          { status: 200, json: { data: "nope", has_more: false } },
        ],
        requests: 2,
      },
    ];

    for (const testCase of cases) {
      const server = await startServer({
        responses: testCase.responses,
      });
      const caught = await captureError(() =>
        Promise.resolve(
          anthropicAdapterDefinition.listModels?.(
            createDiagnosticContext({ baseURL: server.url }),
          ),
        ),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error.category, testCase.name).toBe("protocol");
      expect(error.retryable, testCase.name).toBe(false);
      expect(error.message, testCase.name).not.toContain("SECRET_BODY");
      expect(error.message, testCase.name).not.toContain("sk-ant-secret-123");
      expect(server.requests, testCase.name).toHaveLength(testCase.requests);
      await server.close();
    }
  });

  it("sets manual redirect, uses injected fetch/now, and keeps headers bounded", async () => {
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
      baseURL: "https://api.example.com/anthropic",
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      fetchImpl,
      now: () => retryAt - 1_000,
    });

    const caught = await captureError(() =>
      Promise.resolve(anthropicAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).retryAfterMs).toBe(1_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.example.com/anthropic/v1/models?limit=100",
    );
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      "x-api-key": "sk-ant-secret-123",
      "anthropic-version": ANTHROPIC_DEFAULT_API_VERSION,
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
          body: `${bodySecret} sk-ant-secret-123 invalid key`,
        },
        {
          status: 500,
          body: `${bodySecret} sk-ant-secret-123 upstream error`,
        },
      ],
    });
    const base = createDiagnosticContext({ baseURL: server.url });

    const caught = await captureError(() =>
      Promise.resolve(anthropicAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "anthropic",
      connection: "primary",
      attempt: 1,
    });
    expect(error.message).toContain("401");
    expect(error.message).not.toContain(bodySecret);
    expect(error.message).not.toContain("sk-ant-secret-123");
    expect(error.detail).toBeUndefined();

    const probeCaught = await captureError(() =>
      Promise.resolve(anthropicAdapterDefinition.probe?.(base)),
    );
    expect(probeCaught).toBeInstanceOf(ProviderError);
    const probeError = probeCaught as ProviderError;
    expect(probeError).toMatchObject({
      category: "server",
      retryable: true,
      status: 500,
      provider: "anthropic",
    });
    expect(probeError.message).not.toContain(bodySecret);
    expect(probeError.message).not.toContain("sk-ant-secret-123");
  });

  it("redacts secrets from network errors without retrying a redirect", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("connect failed with sk-ant-secret-123 header-secret");
    };
    const networkCaught = await captureError(() =>
      Promise.resolve(
        anthropicAdapterDefinition.listModels?.(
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
    expect(networkError.message).not.toContain("sk-ant-secret-123");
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
        anthropicAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: server.url }),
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

  it("rejects invalid credentials, auth strategies, fields, and headers before diagnostic I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "sk-bad\r\nX-Injected: 1"]) {
      for (const operation of [
        anthropicAdapterDefinition.listModels,
        anthropicAdapterDefinition.probe,
      ]) {
        const caught = await captureError(() =>
          Promise.resolve(
            operation?.(
              createDiagnosticContext({
                credential,
                fetchImpl,
              }),
            ),
          ),
        );
        expect(caught, JSON.stringify(credential)).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toMatch(/credential/i);
        if (credential.length > 0 && !credential.includes("\r")) {
          expect((caught as Error).message).not.toContain(credential);
        }
      }
    }

    const reservedHeaderCases: ReadonlyArray<Record<string, string>> = [
      { "anthropic-version": "2023-06-01" },
      { "Anthropic-Beta": "tools-2024" },
      { "x-api-key": "attacker" },
    ];
    for (const headers of reservedHeaderCases) {
      const caught = await captureError(() =>
        Promise.resolve(
          anthropicAdapterDefinition.listModels?.(
            createDiagnosticContext({ fetchImpl, headers }),
          ),
        ),
      );
      expect(caught, JSON.stringify(headers)).toBeInstanceOf(ConfigError);
      expect((caught as Error).message).toMatch(/headers/i);
    }

    for (const strategy of ["api-key", "x-goog-api-key"] as const) {
      for (const operation of [
        anthropicAdapterDefinition.listModels,
        anthropicAdapterDefinition.probe,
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
      }
    }

    const invalidVersion = await captureError(() =>
      Promise.resolve(
        anthropicAdapterDefinition.listModels?.(
          createDiagnosticContext({
            fields: { apiVersion: "bad value" },
            fetchImpl,
          }),
        ),
      ),
    );
    expect(invalidVersion).toBeInstanceOf(ConfigError);
    expect(fetchCalls).toBe(0);
  });
});
