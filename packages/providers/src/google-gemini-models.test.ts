import { ConfigError, ProviderError } from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { googleGeminiAdapterDefinition } from "./adapters/google-gemini.js";
import { resolveProviderAuthStrategy } from "./adapters/security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
  type ProviderAdapterDiagnosticContext,
  type ProviderAuthStrategyId,
} from "./adapters/types.js";
import {
  createGoogleGeminiRoutes,
  GOOGLE_GEMINI_CAPABILITIES,
  GOOGLE_GEMINI_MODELS_MAX_ENTRIES,
  GOOGLE_GEMINI_MODELS_PAGE_SIZE,
  type GoogleGeminiFields,
  MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH,
  MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH,
  normalizeGoogleGeminiModelId,
  validateGoogleGeminiModelId,
} from "./google-gemini.js";
import {
  type MockProviderServer,
  type MockResponseScript,
  startMockProviderServer,
} from "./testing/mock-server.js";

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

function authStrategy(id: ProviderAuthStrategyId = "x-goog-api-key") {
  const strategy = resolveProviderAuthStrategy(id);
  if (strategy === undefined) {
    throw new Error(`Missing auth strategy ${id}`);
  }
  return strategy;
}

function createDiagnosticContext(
  overrides: Partial<ProviderAdapterDiagnosticContext<GoogleGeminiFields>> = {},
): ProviderAdapterDiagnosticContext<GoogleGeminiFields> {
  const controller = new AbortController();
  const attempt = {
    attempt: 1,
    signal: controller.signal,
    reportResponseStart() {},
    reportActivity() {},
  };
  return {
    connectionName: "primary",
    baseURL: "https://generativelanguage.googleapis.com",
    fields: {},
    headers: {},
    auth: authStrategy(),
    credential: "gemini-secret-123",
    attempt,
    ...overrides,
  };
}

function contexts(): {
  attempt: ProviderAdapterDiagnosticContext<GoogleGeminiFields>["attempt"];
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
  models: readonly unknown[],
  nextPageToken?: string,
  extra: Record<string, unknown> = {},
): MockResponseScript {
  return {
    status: 200,
    json: {
      models,
      ...(nextPageToken !== undefined ? { nextPageToken } : {}),
      ...extra,
    },
  };
}

function numberedModels(start: number, count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `models/model-${String(start + index).padStart(4, "0")}`,
  }));
}

describe("Google Gemini model discovery foundation", () => {
  it("advertises model listing and exposes bounded pagination constants", () => {
    expect(GOOGLE_GEMINI_CAPABILITIES.modelListing).toBe(true);
    expect(googleGeminiAdapterDefinition.defaultCapabilities.modelListing).toBe(
      true,
    );
    expect(GOOGLE_GEMINI_MODELS_PAGE_SIZE).toBe(100);
    expect(GOOGLE_GEMINI_MODELS_MAX_ENTRIES).toBe(1_000);
    expect(MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH).toBe(1_024);
  });

  it("builds the models route with optional pageSize and pageToken query parameters", () => {
    const routes = createGoogleGeminiRoutes(
      "https://generativelanguage.googleapis.com/",
      "v1beta",
    );
    expect(routes.models()).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models",
    );
    expect(routes.models({ pageSize: 100 })).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
    );
    expect(routes.models({ pageSize: 100, pageToken: "a&b=c d" })).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&pageToken=a%26b%3Dc+d",
    );
    expect(routes.models({ pageToken: "opaque/token+value" })).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models?pageToken=opaque%2Ftoken%2Bvalue",
    );

    const proxyRoutes = createGoogleGeminiRoutes(
      "https://proxy.example/gemini/",
    );
    expect(proxyRoutes.models({ pageSize: 100, pageToken: "next" })).toBe(
      "https://proxy.example/gemini/v1beta/models?pageSize=100&pageToken=next",
    );
  });

  it("accepts bare and single models/ prefixed configured model ids at the boundary", () => {
    const maxId = `g${"x".repeat(MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH - 1)}`;
    expect(maxId).toHaveLength(MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH);
    const routes = createGoogleGeminiRoutes(
      "https://generativelanguage.googleapis.com",
    );

    for (const model of [maxId, `models/${maxId}`]) {
      expect(normalizeGoogleGeminiModelId(model)).toBe(maxId);
      expect(validateGoogleGeminiModelId(model)).toEqual([]);
      expect(routes.generateContent(model)).toBe(
        `https://generativelanguage.googleapis.com/v1beta/models/${maxId}:generateContent`,
      );
    }

    const invalidModels: readonly unknown[] = [
      "",
      " ",
      "models/",
      "models/models/gemini",
      `models/models/${maxId}`,
      "gemini/path",
      "models/gemini/path",
      "gemini\\path",
      "models/gemini\\path",
      "models//gemini",
      "../escape",
      "models/../escape",
      "gemini?key=secret",
      "models/gemini?key=secret",
      "gemini#frag",
      "models/gemini#frag",
      "gemini\nx",
      "models/gemini\nx",
      " gemini",
      "gemini ",
      "-gemini",
      ".gemini",
      "_gemini",
      `a${"x".repeat(MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH)}`,
      `models/${maxId}x`,
      null,
      42,
    ];
    for (const invalid of invalidModels) {
      expect(
        normalizeGoogleGeminiModelId(invalid),
        String(invalid),
      ).toBeUndefined();
      expect(validateGoogleGeminiModelId(invalid), String(invalid)).toEqual([
        expect.objectContaining({ path: "model", code: "invalid_request" }),
      ]);
    }
    expect(() => routes.generateContent("models/models/gemini")).toThrow(
      ConfigError,
    );
  });
});

describe("googleGeminiAdapterDefinition model discovery", () => {
  it("lists models and probes through the shared transport with auth, headers, pagination, and pluralization", async () => {
    const token = "opaque/token+with=chars&more";
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_models_1" },
          json: {
            models: [
              {
                name: "models/gemini-z",
                displayName: "Gemini Z",
                inputTokenLimit: 1_048_576,
                supportedGenerationMethods: ["generateContent"],
                unknown_field: { ignored: true },
              },
              {
                name: "models/embedding-001",
                displayName: "Embedding 001",
                inputTokenLimit: 2_048,
                supportedGenerationMethods: ["embedContent"],
              },
              {
                name: "models/gemini-a",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
            nextPageToken: token,
            unknown_root: "ignored",
          },
        },
        page([
          {
            name: "models/gemini-m",
            displayName: "Gemini M",
            supportedGenerationMethods: ["generateContent"],
          },
        ]),
        page([{ name: "models/gemini-a" }]),
        page([]),
      ],
    });
    const attempt = contexts();
    const base = createDiagnosticContext({
      baseURL: `${server.url}/gemini/`,
      headers: { "X-Custom": "yes" },
      attempt: attempt.attempt,
    });

    const models = await googleGeminiAdapterDefinition.listModels?.(base);
    expect(models).toEqual([
      {
        id: "embedding-001",
        displayName: "Embedding 001",
        contextWindow: 2_048,
      },
      { id: "gemini-a" },
      { id: "gemini-m", displayName: "Gemini M" },
      {
        id: "gemini-z",
        displayName: "Gemini Z",
        contextWindow: 1_048_576,
      },
    ]);
    expect(attempt.counts.responseStarts).toBe(2);
    expect(attempt.counts.activity).toBeGreaterThanOrEqual(2);

    const first = server.requests[0];
    expect(first?.method).toBe("GET");
    expect(first?.path).toBe("/gemini/v1beta/models");
    expect(first?.query).toBe("pageSize=100");
    expect(first?.header("x-goog-api-key")).toBe("gemini-secret-123");
    expect(first?.header("authorization")).toBeUndefined();
    expect(first?.header("accept")).toBe("application/json");
    expect(first?.header("x-custom")).toBe("yes");

    const second = server.requests[1];
    expect(second?.method).toBe("GET");
    expect(second?.path).toBe("/gemini/v1beta/models");
    expect(second?.query).toBe(
      new URLSearchParams({
        pageSize: String(GOOGLE_GEMINI_MODELS_PAGE_SIZE),
        pageToken: token,
      }).toString(),
    );
    expect(second?.header("x-goog-api-key")).toBe("gemini-secret-123");

    await expect(googleGeminiAdapterDefinition.probe?.(base)).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (1 model).",
        },
      ],
    });
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/gemini/v1beta/models");
    expect(server.requests[2]?.query).toBe("pageSize=100");
    expect(server.requests[2]?.header("x-goog-api-key")).toBe(
      "gemini-secret-123",
    );
    expect(server.requests[2]?.header("accept")).toBe("application/json");

    await expect(googleGeminiAdapterDefinition.probe?.(base)).resolves.toEqual({
      checks: [
        {
          id: "models",
          status: "pass",
          detail: "Model listing reachable (0 models).",
        },
      ],
    });
    expect(server.requests[3]?.method).toBe("GET");
    expect(server.requests[3]?.path).toBe("/gemini/v1beta/models");
    expect(server.requests[3]?.query).toBe("pageSize=100");
    expect(server.requests[3]?.header("x-goog-api-key")).toBe(
      "gemini-secret-123",
    );
  });

  it("accepts metadata and model id boundaries, ignores unknown fields, and sorts deterministically", async () => {
    const maxId = `g${"x".repeat(MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH - 1)}`;
    const maxDisplayName = "d".repeat(
      MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
    );
    const server = await startServer({
      responses: [
        page([
          {
            name: `models/${maxId}`,
            displayName: maxDisplayName,
            inputTokenLimit: Number.MAX_SAFE_INTEGER,
            supportedGenerationMethods: ["countTokens"],
          },
          {
            name: "models/a.b_c-1",
            inputTokenLimit: 1,
            supportedGenerationMethods: ["embedContent"],
          },
          {
            name: "models/gemini-z",
            displayName: "Gemini Z",
            inputTokenLimit: 100,
            supportedGenerationMethods: ["generateContent"],
            extra: { ignored: true },
          },
        ]),
      ],
    });

    await expect(
      googleGeminiAdapterDefinition.listModels?.(
        createDiagnosticContext({ baseURL: `${server.url}/gemini` }),
      ),
    ).resolves.toEqual([
      { id: "a.b_c-1", contextWindow: 1 },
      {
        id: "gemini-z",
        displayName: "Gemini Z",
        contextWindow: 100,
      },
      {
        id: maxId,
        displayName: maxDisplayName,
        contextWindow: Number.MAX_SAFE_INTEGER,
      },
    ]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/gemini/v1beta/models");
    expect(server.requests[0]?.query).toBe("pageSize=100");
  });

  it("accepts bounded opaque page tokens up to the maximum length", async () => {
    const token = "t".repeat(MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH);
    const server = await startServer({
      responses: [
        page([{ name: "models/gemini-b" }], token),
        page([{ name: "models/gemini-a" }]),
      ],
    });

    await expect(
      googleGeminiAdapterDefinition.listModels?.(
        createDiagnosticContext({ baseURL: server.url }),
      ),
    ).resolves.toEqual([{ id: "gemini-a" }, { id: "gemini-b" }]);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.query).toBe(
      new URLSearchParams({
        pageSize: String(GOOGLE_GEMINI_MODELS_PAGE_SIZE),
        pageToken: token,
      }).toString(),
    );
  });

  it("accepts exactly 1000 entries across pages and stops on the final page", async () => {
    const pageCount =
      GOOGLE_GEMINI_MODELS_MAX_ENTRIES / GOOGLE_GEMINI_MODELS_PAGE_SIZE;
    const responses = Array.from({ length: pageCount }, (_, index) =>
      page(
        numberedModels(index * GOOGLE_GEMINI_MODELS_PAGE_SIZE, 100),
        index < pageCount - 1 ? `token-${index + 1}` : undefined,
      ),
    );
    const server = await startServer({ responses });
    const models = await googleGeminiAdapterDefinition.listModels?.(
      createDiagnosticContext({ baseURL: server.url }),
    );

    expect(models).toHaveLength(GOOGLE_GEMINI_MODELS_MAX_ENTRIES);
    expect(models?.[0]?.id).toBe("model-0000");
    expect(models?.[models.length - 1]?.id).toBe("model-0999");
    expect(server.requests).toHaveLength(pageCount);
    expect(server.requests[0]?.query).toBe("pageSize=100");
    expect(server.requests[pageCount - 1]?.query).toBe(
      `pageSize=100&pageToken=token-${pageCount - 1}`,
    );
  });

  it("fails closed when more pages remain at the 1000 entry cap without requesting more", async () => {
    const pageCount =
      GOOGLE_GEMINI_MODELS_MAX_ENTRIES / GOOGLE_GEMINI_MODELS_PAGE_SIZE;
    const responses = Array.from({ length: pageCount }, (_, index) =>
      page(
        numberedModels(index * GOOGLE_GEMINI_MODELS_PAGE_SIZE, 100),
        `token-${index + 1}`,
      ),
    );
    responses[pageCount - 1] = {
      ...responses[pageCount - 1],
      headers: { "x-request-id": "req_models_cap" },
    };
    const server = await startServer({ responses });
    const caught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: server.url }),
        ),
      ),
    );

    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.category).toBe("protocol");
    expect(error.retryable).toBe(false);
    expect(error.provider).toBe("google-gemini");
    expect(error.connection).toBe("primary");
    expect(error.attempt).toBe(1);
    expect(error.requestId).toBe("req_models_cap");
    expect(error.model).toBeUndefined();
    expect(error.message).toContain("1000");
    expect(error.message).not.toContain("gemini-secret-123");
    expect(server.requests).toHaveLength(pageCount);
  });

  it("fails closed when a single page or a later page overflows the 1000 entry cap", async () => {
    const singleOverflow = await startServer({
      responses: [
        page(numberedModels(0, GOOGLE_GEMINI_MODELS_MAX_ENTRIES + 1)),
      ],
    });
    const singleCaught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: singleOverflow.url }),
        ),
      ),
    );
    expect(singleCaught).toBeInstanceOf(ProviderError);
    expect((singleCaught as ProviderError).category).toBe("protocol");
    expect((singleCaught as ProviderError).retryable).toBe(false);
    expect(singleOverflow.requests).toHaveLength(1);

    const multiOverflow = await startServer({
      responses: [
        page(numberedModels(0, 999), "token-1"),
        page(numberedModels(999, 2)),
      ],
    });
    const multiCaught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: multiOverflow.url }),
        ),
      ),
    );
    expect(multiCaught).toBeInstanceOf(ProviderError);
    expect((multiCaught as ProviderError).category).toBe("protocol");
    expect((multiCaught as ProviderError).retryable).toBe(false);
    expect(multiOverflow.requests).toHaveLength(2);
  });

  it("fails closed on malformed payloads, invalid entries, bad tokens, and duplicate ids", async () => {
    const oversizedId = "x".repeat(MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH + 1);
    const oversizedDisplayName = "x".repeat(
      MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH + 1,
    );
    const oversizedToken = "t".repeat(MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH + 1);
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
            body: "{not-json SECRET_BODY gemini-secret-123",
          },
        ],
        requests: 1,
      },
      {
        name: "non-object root array",
        responses: [{ status: 200, json: [] }],
        requests: 1,
      },
      {
        name: "non-object root string",
        responses: [{ status: 200, json: "models" }],
        requests: 1,
      },
      {
        name: "non-object root null",
        responses: [{ status: 200, json: null }],
        requests: 1,
      },
      {
        name: "missing models",
        responses: [{ status: 200, json: {} }],
        requests: 1,
      },
      {
        name: "null models",
        responses: [{ status: 200, json: { models: null } }],
        requests: 1,
      },
      {
        name: "non-array models",
        responses: [{ status: 200, json: { models: {} } }],
        requests: 1,
      },
      {
        name: "string models",
        responses: [{ status: 200, json: { models: "models/x" } }],
        requests: 1,
      },
      { name: "null entry", responses: [page([null])], requests: 1 },
      { name: "array entry", responses: [page([[]])], requests: 1 },
      {
        name: "string entry",
        responses: [page(["models/gemini-a"])],
        requests: 1,
      },
      { name: "missing name", responses: [page([{}])], requests: 1 },
      { name: "null name", responses: [page([{ name: null }])], requests: 1 },
      { name: "numeric name", responses: [page([{ name: 42 }])], requests: 1 },
      {
        name: "bare name without resource prefix",
        responses: [page([{ name: "gemini-a" }])],
        requests: 1,
      },
      {
        name: "prefix only",
        responses: [page([{ name: "models/" }])],
        requests: 1,
      },
      {
        name: "double models prefix",
        responses: [page([{ name: "models/models/gemini" }])],
        requests: 1,
      },
      {
        name: "path separator",
        responses: [page([{ name: "models/gemini/path" }])],
        requests: 1,
      },
      {
        name: "backslash separator",
        responses: [page([{ name: "models/gemini\\path" }])],
        requests: 1,
      },
      {
        name: "empty path segment",
        responses: [page([{ name: "models//gemini" }])],
        requests: 1,
      },
      {
        name: "parent path segment",
        responses: [page([{ name: "models/../gemini" }])],
        requests: 1,
      },
      {
        name: "current path segment",
        responses: [page([{ name: "models/./gemini" }])],
        requests: 1,
      },
      {
        name: "query character",
        responses: [page([{ name: "models/gemini?key=secret" }])],
        requests: 1,
      },
      {
        name: "fragment character",
        responses: [page([{ name: "models/gemini#frag" }])],
        requests: 1,
      },
      {
        name: "trailing whitespace",
        responses: [page([{ name: "models/gemini " }])],
        requests: 1,
      },
      {
        name: "leading whitespace",
        responses: [page([{ name: " models/gemini" }])],
        requests: 1,
      },
      {
        name: "control character",
        responses: [page([{ name: "models/gemini\nx" }])],
        requests: 1,
      },
      {
        name: "null byte",
        responses: [page([{ name: "models/gemini\u0000x" }])],
        requests: 1,
      },
      {
        name: "C1 control character",
        responses: [page([{ name: "models/gemini\u0085x" }])],
        requests: 1,
      },
      {
        name: "zero-width model name",
        responses: [page([{ name: "models/gemini\u200bx" }])],
        requests: 1,
      },
      {
        name: "leading hyphen",
        responses: [page([{ name: "models/-gemini" }])],
        requests: 1,
      },
      {
        name: "leading dot",
        responses: [page([{ name: "models/.gemini" }])],
        requests: 1,
      },
      {
        name: "leading underscore",
        responses: [page([{ name: "models/_gemini" }])],
        requests: 1,
      },
      {
        name: "oversized id",
        responses: [page([{ name: `models/${oversizedId}` }])],
        requests: 1,
      },
      {
        name: "duplicate id on one page",
        responses: [page([{ name: "models/dup" }, { name: "models/dup" }])],
        requests: 1,
      },
      {
        name: "duplicate id across pages",
        responses: [
          page([{ name: "models/dup" }], "token-1"),
          page([{ name: "models/dup" }]),
        ],
        requests: 2,
      },
      {
        name: "duplicate id with additive fields",
        responses: [
          page([
            { name: "models/dup", displayName: "First" },
            { name: "models/dup", inputTokenLimit: 1 },
          ]),
        ],
        requests: 1,
      },
      {
        name: "invalid displayName",
        responses: [page([{ name: "models/m", displayName: 42 }])],
        requests: 1,
      },
      {
        name: "null displayName",
        responses: [page([{ name: "models/m", displayName: null }])],
        requests: 1,
      },
      {
        name: "control displayName",
        responses: [page([{ name: "models/m", displayName: "bad\u0000name" }])],
        requests: 1,
      },
      {
        name: "C1 control displayName",
        responses: [page([{ name: "models/m", displayName: "bad\u0085name" }])],
        requests: 1,
      },
      {
        name: "zero-width displayName",
        responses: [page([{ name: "models/m", displayName: "bad\u200bname" }])],
        requests: 1,
      },
      {
        name: "oversized displayName",
        responses: [
          page([{ name: "models/m", displayName: oversizedDisplayName }]),
        ],
        requests: 1,
      },
      {
        name: "zero inputTokenLimit",
        responses: [page([{ name: "models/m", inputTokenLimit: 0 }])],
        requests: 1,
      },
      {
        name: "negative inputTokenLimit",
        responses: [page([{ name: "models/m", inputTokenLimit: -1 }])],
        requests: 1,
      },
      {
        name: "fractional inputTokenLimit",
        responses: [page([{ name: "models/m", inputTokenLimit: 1.5 }])],
        requests: 1,
      },
      {
        name: "string inputTokenLimit",
        responses: [page([{ name: "models/m", inputTokenLimit: "128000" }])],
        requests: 1,
      },
      {
        name: "unsafe inputTokenLimit",
        responses: [
          page([
            { name: "models/m", inputTokenLimit: Number.MAX_SAFE_INTEGER + 2 },
          ]),
        ],
        requests: 1,
      },
      {
        name: "null inputTokenLimit",
        responses: [page([{ name: "models/m", inputTokenLimit: null }])],
        requests: 1,
      },
      {
        name: "numeric nextPageToken",
        responses: [
          page([{ name: "models/m" }], undefined, { nextPageToken: 42 }),
        ],
        requests: 1,
      },
      {
        name: "null nextPageToken",
        responses: [
          page([{ name: "models/m" }], undefined, { nextPageToken: null }),
        ],
        requests: 1,
      },
      {
        name: "object nextPageToken",
        responses: [
          page([{ name: "models/m" }], undefined, { nextPageToken: {} }),
        ],
        requests: 1,
      },
      {
        name: "array nextPageToken",
        responses: [
          page([{ name: "models/m" }], undefined, { nextPageToken: [] }),
        ],
        requests: 1,
      },
      {
        name: "empty nextPageToken",
        responses: [page([{ name: "models/m" }], "")],
        requests: 1,
      },
      {
        name: "blank nextPageToken",
        responses: [page([{ name: "models/m" }], "   ")],
        requests: 1,
      },
      {
        name: "control nextPageToken",
        responses: [page([{ name: "models/m" }], "token\n1")],
        requests: 1,
      },
      {
        name: "oversized nextPageToken",
        responses: [page([{ name: "models/m" }], oversizedToken)],
        requests: 1,
      },
      {
        name: "more pages on empty page",
        responses: [page([], "token-1")],
        requests: 1,
      },
      {
        name: "repeated token",
        responses: [
          page([{ name: "models/m1" }], "token-1"),
          page([{ name: "models/m2" }], "token-1"),
        ],
        requests: 2,
      },
      {
        name: "repeated token cycle",
        responses: [
          page([{ name: "models/m1" }], "token-1"),
          page([{ name: "models/m2" }], "token-2"),
          page([{ name: "models/m3" }], "token-1"),
        ],
        requests: 3,
      },
      {
        name: "malformed later page",
        responses: [
          page([{ name: "models/m1" }], "token-1"),
          { status: 200, json: { models: "nope" } },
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
          googleGeminiAdapterDefinition.listModels?.(
            createDiagnosticContext({ baseURL: server.url }),
          ),
        ),
      );
      expect(caught, testCase.name).toBeInstanceOf(ProviderError);
      const error = caught as ProviderError;
      expect(error.category, testCase.name).toBe("protocol");
      expect(error.retryable, testCase.name).toBe(false);
      expect(error.provider, testCase.name).toBe("google-gemini");
      expect(error.connection, testCase.name).toBe("primary");
      expect(error.attempt, testCase.name).toBe(1);
      expect(error.model, testCase.name).toBeUndefined();
      expect(error.message, testCase.name).not.toContain("SECRET_BODY");
      expect(error.message, testCase.name).not.toContain("gemini-secret-123");
      expect(server.requests, testCase.name).toHaveLength(testCase.requests);
      await server.close();
    }
  });

  it("attaches request metadata to transport and parse protocol errors and redacts known secrets", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          headers: { "x-request-id": "req_transport_1" },
          body: "SECRET_BODY header-secret gemini-secret-123",
        },
        {
          status: 200,
          headers: { "x-request-id": "req_parse_1" },
          json: {
            models: [{ name: "models/dup" }, { name: "models/dup" }],
          },
        },
      ],
    });
    const base = createDiagnosticContext({
      baseURL: `${server.url}/gemini`,
      headers: { "X-Trace-Secret": "header-secret" },
    });

    const transportCaught = await captureError(() =>
      Promise.resolve(googleGeminiAdapterDefinition.listModels?.(base)),
    );
    expect(transportCaught).toBeInstanceOf(ProviderError);
    const transportError = transportCaught as ProviderError;
    expect(transportError).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "google-gemini",
      connection: "primary",
      attempt: 1,
      requestId: "req_transport_1",
    });
    expect(transportError.model).toBeUndefined();
    expect(transportError.message).not.toContain("SECRET_BODY");
    expect(transportError.message).not.toContain("header-secret");
    expect(transportError.message).not.toContain("gemini-secret-123");
    expect(transportError.detail).toBeUndefined();

    const parseCaught = await captureError(() =>
      Promise.resolve(googleGeminiAdapterDefinition.listModels?.(base)),
    );
    expect(parseCaught).toBeInstanceOf(ProviderError);
    const parseError = parseCaught as ProviderError;
    expect(parseError).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "google-gemini",
      connection: "primary",
      attempt: 1,
      requestId: "req_parse_1",
    });
    expect(parseError.model).toBeUndefined();
    expect(parseError.message).not.toContain("header-secret");
    expect(parseError.message).not.toContain("gemini-secret-123");
  });

  it("sets manual redirect, uses injected fetch/now, keeps headers bounded, and applies Google RPC error hints", async () => {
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
      baseURL: "https://api.example.com/gemini",
      headers: { "X-Trace": "trace-1", Accept: "text/plain" },
      fetchImpl,
      now: () => retryAt - 1_000,
    });

    const caught = await captureError(() =>
      Promise.resolve(googleGeminiAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.category).toBe("rate_limit");
    expect(error.retryAfterMs).toBe(1_000);
    expect(error.provider).toBe("google-gemini");
    expect(error.connection).toBe("primary");
    expect(error.attempt).toBe(1);
    expect(error.model).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.example.com/gemini/v1beta/models?pageSize=100",
    );
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.headers).toEqual({
      "X-Trace": "trace-1",
      "x-goog-api-key": "gemini-secret-123",
      accept: "application/json",
    });

    let hintCalls = 0;
    const hintFetch: typeof fetch = async () => {
      hintCalls += 1;
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "Quota exceeded for project",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.RetryInfo",
                retryDelay: "2.5s",
              },
            ],
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    };
    const hintCaught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({ fetchImpl: hintFetch }),
        ),
      ),
    );
    expect(hintCaught).toBeInstanceOf(ProviderError);
    const hintError = hintCaught as ProviderError;
    expect(hintError).toMatchObject({
      category: "quota",
      retryable: false,
      status: 429,
      retryAfterMs: 2_500,
      provider: "google-gemini",
      connection: "primary",
      attempt: 1,
    });
    expect(hintError.message).not.toContain("gemini-secret-123");
    expect(hintCalls).toBe(1);

    const rateLimitFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "Rate limit exceeded",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.RetryInfo",
                retryDelay: "0.5s",
              },
            ],
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    const rateLimitCaught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({ fetchImpl: rateLimitFetch }),
        ),
      ),
    );
    expect(rateLimitCaught).toBeInstanceOf(ProviderError);
    expect(rateLimitCaught as ProviderError).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 429,
      retryAfterMs: 500,
      provider: "google-gemini",
      connection: "primary",
      attempt: 1,
    });
  });

  it("maps HTTP failures to sanitized errors without response bodies or secrets", async () => {
    const bodySecret = "BODY_SECRET_MARKER";
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_auth_fail" },
          body: `${bodySecret} gemini-secret-123 invalid key`,
        },
        {
          status: 500,
          body: `${bodySecret} gemini-secret-123 upstream error`,
        },
      ],
    });
    const base = createDiagnosticContext({ baseURL: server.url });

    const caught = await captureError(() =>
      Promise.resolve(googleGeminiAdapterDefinition.listModels?.(base)),
    );
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error).toMatchObject({
      category: "authentication",
      retryable: false,
      status: 401,
      provider: "google-gemini",
      connection: "primary",
      attempt: 1,
      requestId: "req_auth_fail",
    });
    expect(error.model).toBeUndefined();
    expect(error.message).toContain("401");
    expect(error.message).not.toContain(bodySecret);
    expect(error.message).not.toContain("gemini-secret-123");
    expect(error.detail).toBeUndefined();

    const probeCaught = await captureError(() =>
      Promise.resolve(googleGeminiAdapterDefinition.probe?.(base)),
    );
    expect(probeCaught).toBeInstanceOf(ProviderError);
    const probeError = probeCaught as ProviderError;
    expect(probeError).toMatchObject({
      category: "server",
      retryable: true,
      status: 500,
      provider: "google-gemini",
      connection: "primary",
      attempt: 1,
    });
    expect(probeError.model).toBeUndefined();
    expect(probeError.message).not.toContain(bodySecret);
    expect(probeError.message).not.toContain("gemini-secret-123");
  });

  it("redacts secrets from network errors without retrying a redirect", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("connect failed with gemini-secret-123 header-secret");
    };
    const networkCaught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({
            headers: { "X-Trace-Secret": "header-secret" },
            fetchImpl,
          }),
        ),
      ),
    );
    expect(networkCaught).toBeInstanceOf(ProviderError);
    const networkError = networkCaught as ProviderError;
    expect(networkError.category).toBe("network");
    expect(networkError.retryable).toBe(true);
    expect(networkError.provider).toBe("google-gemini");
    expect(networkError.model).toBeUndefined();
    expect(networkError.message).not.toContain("gemini-secret-123");
    expect(networkError.message).not.toContain("header-secret");

    const server = await startServer({
      responses: [
        {
          status: 302,
          headers: {
            location: "https://evil.example/steal?api_key=gemini-secret-123",
          },
          body: "redirect-body-secret",
        },
      ],
    });
    const redirectCaught = await captureError(() =>
      Promise.resolve(
        googleGeminiAdapterDefinition.listModels?.(
          createDiagnosticContext({ baseURL: server.url }),
        ),
      ),
    );
    expect(redirectCaught).toBeInstanceOf(ProviderError);
    const redirectError = redirectCaught as ProviderError;
    expect(redirectError.category).toBe("protocol");
    expect(redirectError.retryable).toBe(false);
    expect(redirectError.status).toBe(302);
    expect(redirectError.provider).toBe("google-gemini");
    expect(redirectError.model).toBeUndefined();
    expect(redirectError.message).not.toContain("evil.example");
    expect(redirectError.message).not.toContain("redirect-body-secret");
    expect(redirectError.message).not.toContain("gemini-secret-123");
    expect(server.requests).toHaveLength(1);
  });

  it("rejects invalid credentials, auth strategies, fields, base URLs, and headers before diagnostic I/O", async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be reached");
    };

    for (const credential of ["", "   ", "gemini-bad\r\nX-Injected: 1"]) {
      for (const operation of [
        googleGeminiAdapterDefinition.listModels,
        googleGeminiAdapterDefinition.probe,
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

    const baseURLCases = [
      "",
      "http://api.example.com/gemini",
      "https://api.example.com/gemini?key=base-secret",
      "https://user:pass@api.example.com/gemini",
      "https://api.example.com/gemini#fragment",
    ];
    for (const baseURL of baseURLCases) {
      for (const operation of [
        googleGeminiAdapterDefinition.listModels,
        googleGeminiAdapterDefinition.probe,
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
      { "x-goog-api-key": "attacker" },
      { "X-Goog-Api-Key": "attacker" },
      { Authorization: "Bearer attacker" },
    ];
    for (const headers of reservedHeaderCases) {
      for (const operation of [
        googleGeminiAdapterDefinition.listModels,
        googleGeminiAdapterDefinition.probe,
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

    for (const strategy of ["bearer", "x-api-key", "api-key"] as const) {
      for (const operation of [
        googleGeminiAdapterDefinition.listModels,
        googleGeminiAdapterDefinition.probe,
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
        expect((caught as Error).message).toContain("x-goog-api-key");
      }
    }

    for (const apiVersion of ["v1", "bad value"]) {
      for (const operation of [
        googleGeminiAdapterDefinition.listModels,
        googleGeminiAdapterDefinition.probe,
      ]) {
        const caught = await captureError(() =>
          Promise.resolve(
            operation?.(
              createDiagnosticContext({
                fields: { apiVersion },
                fetchImpl,
              }),
            ),
          ),
        );
        expect(caught, apiVersion).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toMatch(/apiVersion/i);
      }
    }

    expect(fetchCalls).toBe(0);
  });
});
