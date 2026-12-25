import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  MAX_PROVIDER_EMBEDDING_INPUTS,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
} from "@mini-agent/core";
import {
  createProviderCredentialService,
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
  ProviderKeychainError,
} from "@mini-agent/providers";
import {
  FakeProviderKeychainBackend,
  type MockProviderServer,
  type MockResponseScript,
  startMockProviderServer,
} from "@mini-agent/providers/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProviderCliContext,
  type ProviderCliOutputFormat,
} from "./provider-cli.js";
import { providerEmbedCommand } from "./provider-embed.js";
import {
  createProcessProviderCliInput,
  type ProviderCliInput,
  ProviderBoundedInputError,
} from "./provider-input.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;
const servers: MockProviderServer[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-embed-"));
  projectConfigPath = path.join(root, ".mini-agent", "config.json");
  globalConfigPath = path.join(root, "global-config.json");
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await rm(root, { recursive: true, force: true });
});

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0] = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

async function writeProjectConfig(config: unknown): Promise<void> {
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
}

function embedConfig(
  baseURL: string,
  options: {
    readonly connection?: Record<string, unknown>;
    readonly profile?: Record<string, unknown>;
  } = {},
): unknown {
  return {
    providers: {
      primary: {
        adapter: "openai-compatible",
        baseURL,
        apiKeyEnv: "EMBED_KEY",
        retry: { maxAttempts: 1 },
        ...options.connection,
      },
    },
    models: {
      embed: {
        connection: "primary",
        model: "embedding-model",
        ...options.profile,
      },
      chat: { connection: "primary", model: "chat-model" },
    },
    roles: {
      orchestrator: { candidates: ["embed"], require: ["embeddings"] },
    },
  };
}

function embeddingResponse(
  vectors: readonly (readonly number[])[],
  options: { readonly model?: string; readonly usage?: boolean } = {},
): MockResponseScript {
  return {
    status: 200,
    json: {
      object: "list",
      ...(options.model !== undefined ? { model: options.model } : {}),
      data: vectors.map((embedding, index) => ({
        object: "embedding",
        index,
        embedding,
      })),
      ...(options.usage === false
        ? {}
        : { usage: { prompt_tokens: 5, total_tokens: 5 } }),
    },
  };
}

interface CaptureOptions {
  readonly outputFormat?: ProviderCliOutputFormat;
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly input?: ProviderCliInput;
  readonly signal?: AbortSignal;
  readonly keychainBackend?: FakeProviderKeychainBackend;
  readonly observer?: {
    onAttempt(observation: ProviderAttemptObservation): void;
  };
}

function capture(options: CaptureOptions = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? {};
  const backend = options.keychainBackend ?? new FakeProviderKeychainBackend();
  const fetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const fetchStub = vi.fn(fetchImpl);
  const context = createProviderCliContext({
    cwd: root,
    env,
    configPaths: { globalConfigPath, projectConfigPath },
    outputFormat: options.outputFormat ?? "text",
    credentials: createProviderCredentialService({
      env,
      keychainBackend: backend,
    }),
    fetch: fetchStub as unknown as typeof fetch,
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.observer !== undefined
      ? {
          execution: new ProviderExecutionRuntime({
            observer: options.observer,
          }),
        }
      : {}),
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
  });
  return {
    context,
    backend,
    fetchStub,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("provider embed", () => {
  it("embeds a single input in text mode with dimensions, user, model, and usage summary", async () => {
    const server = await startServer({
      responses: [
        embeddingResponse([[0.1, 0.2]], {
          model: "embedding-model-returned",
        }),
      ],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const captured = capture({
      env: { EMBED_KEY: "sk-embed-secret-1234567890" },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
      dimensions: "2",
      user: "user-1",
    });

    expect(code).toBe(0);
    expect(captured.stderr()).toBe("");
    expect(captured.stdout()).toBe(
      [
        "[0] dim=2 [0.1, 0.2]",
        "profile=embed model=embedding-model-returned usage=input=5 output=0 total=5 source=provider",
        "",
      ].join("\n"),
    );
    expect(captured.stdout()).not.toContain("sk-embed-secret-1234567890");
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/embeddings");
    expect(request?.header("authorization")).toBe(
      "Bearer sk-embed-secret-1234567890",
    );
    expect(request?.json()).toEqual({
      model: "embedding-model",
      input: "alpha",
      encoding_format: "float",
      dimensions: 2,
      user: "user-1",
    });
  });

  it("embeds multiple inputs in JSON mode and preserves normalized order", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            object: "list",
            model: "embedding-model-returned",
            data: [
              { object: "embedding", index: 1, embedding: [0.3, 0.4] },
              { object: "embedding", index: 0, embedding: [0.1, 0.2] },
            ],
            usage: { prompt_tokens: 5, total_tokens: 5 },
          },
        },
      ],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const captured = capture({
      outputFormat: "json",
      env: { EMBED_KEY: "sk-embed-secret-1234567890" },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: ["alpha", "beta"],
    });

    expect(code).toBe(0);
    expect(captured.stderr()).toBe("");
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        embeddings: [
          { index: 0, vector: [0.1, 0.2] },
          { index: 1, vector: [0.3, 0.4] },
        ],
        model: "embedding-model-returned",
        usage: {
          inputTokens: 5,
          outputTokens: 0,
          totalTokens: 5,
          source: "provider",
        },
      },
    });
    expect(server.requests[0]?.json()).toEqual({
      model: "embedding-model",
      input: ["alpha", "beta"],
      encoding_format: "float",
    });
  });

  it("omits optional model and usage fields when the adapter does not return them", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: { embedding: { values: [0.5, 0.75] } },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL: server.url,
          apiKeyEnv: "GEMINI_KEY",
          retry: { maxAttempts: 1 },
        },
      },
      models: {
        embed: { connection: "primary", model: "gemini-embedding" },
      },
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { GEMINI_KEY: "gemini-secret-value" },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: { embeddings: [{ index: 0, vector: [0.5, 0.75] }] },
    });
    expect(server.requests[0]?.path).toBe(
      "/v1beta/models/gemini-embedding:embedContent",
    );
    expect(server.requests[0]?.header("x-goog-api-key")).toBe(
      "gemini-secret-value",
    );
    expect(captured.stdout()).not.toContain("gemini-secret-value");
  });

  it("renders text output without an optional model or usage summary", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: { embedding: { values: [0.5] } },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: {
          adapter: "google-gemini",
          baseURL: server.url,
          apiKeyEnv: "GEMINI_KEY",
        },
      },
      models: {
        embed: { connection: "primary", model: "gemini-embedding" },
      },
      roles: {},
    });
    const captured = capture({ env: { GEMINI_KEY: "gemini-secret-value" } });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(0);
    expect(captured.stdout()).toBe("[0] dim=1 [0.5]\nprofile=embed\n");
  });

  it("reads one input from a file without trimming content", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.25, 0.5]])],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const inputPath = path.join(root, "input.txt");
    await writeFile(inputPath, "line one\n", "utf8");
    const captured = capture({ env: { EMBED_KEY: "secret-value" } });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      inputFile: [inputPath],
    });

    expect(code).toBe(0);
    expect(server.requests[0]?.json()).toEqual({
      model: "embedding-model",
      input: "line one\n",
      encoding_format: "float",
    });
  });

  it("reads stdin with '-' through the bounded stdin seam", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.25]])],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const limits: number[] = [];
    const captured = capture({
      env: { EMBED_KEY: "secret-value" },
      input: {
        isTTY: false,
        async readSecret() {
          return "";
        },
        async readStdin(maxBytes) {
          limits.push(maxBytes);
          return "from stdin\n";
        },
      },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      inputFile: "-",
    });

    expect(code).toBe(0);
    expect(limits).toEqual([MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES]);
    expect(server.requests[0]?.json()).toMatchObject({
      input: "from stdin\n",
    });
  });

  it("reads piped stdin through the process input port", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.75]])],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const stream = new PassThrough();
    Object.defineProperty(stream, "isTTY", {
      value: false,
      configurable: true,
    });
    const captured = capture({
      env: { EMBED_KEY: "secret-value" },
      input: createProcessProviderCliInput({
        stdin: stream as unknown as NodeJS.ReadStream,
      }),
    });

    const pending = providerEmbedCommand(captured.context, {
      model: "embed",
      inputFile: "-",
    });
    stream.end("piped text");
    const code = await pending;

    expect(code).toBe(0);
    expect(server.requests[0]?.json()).toMatchObject({
      input: "piped text",
    });
  });

  it("uses the injected registry, execution runtime, and fetch ports", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.5]])],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const observations: ProviderAttemptObservation[] = [];
    const captured = capture({
      env: { EMBED_KEY: "secret-value" },
      observer: {
        onAttempt(observation) {
          observations.push(observation);
        },
      },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(0);
    expect(captured.fetchStub).toHaveBeenCalledTimes(1);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      adapter: "openai-compatible",
      connection: "primary",
      model: "embedding-model",
      operation: "embed",
      outcome: "success",
      decision: "completed",
    });
  });

  it("rejects mixed, repeated, or missing input options locally without network I/O", async () => {
    const inputPath = path.join(root, "input.txt");
    await writeFile(inputPath, "alpha", "utf8");
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const scenarios: Array<{
      readonly name: string;
      readonly options: Parameters<typeof providerEmbedCommand>[1];
    }> = [
      {
        name: "mixed",
        options: {
          model: "embed",
          input: "alpha",
          inputFile: inputPath,
        },
      },
      {
        name: "repeated input-file",
        options: {
          model: "embed",
          inputFile: [inputPath, inputPath],
        },
      },
      { name: "missing input", options: { model: "embed" } },
      { name: "missing model", options: { input: "alpha" } },
      {
        name: "non-numeric dimensions",
        options: { model: "embed", input: "alpha", dimensions: "abc" },
      },
      {
        name: "negative dimensions",
        options: { model: "embed", input: "alpha", dimensions: "-1" },
      },
    ];

    for (const scenario of scenarios) {
      const captured = capture({ outputFormat: "json" });
      const code = await providerEmbedCommand(
        captured.context,
        scenario.options,
      );
      expect(code, scenario.name).toBe(2);
      expect(captured.fetchStub, scenario.name).not.toHaveBeenCalled();
      expect(JSON.parse(captured.stdout()), scenario.name).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: "invalid_argument", exitCode: 2 },
      });
      expect(captured.stderr(), scenario.name).toBe("");
    }
  });

  it("rejects oversized, unreadable, and invalid UTF-8 input files locally", async () => {
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const oversizedPath = path.join(root, "oversized.txt");
    await writeFile(
      oversizedPath,
      Buffer.alloc(MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES + 1, "x"),
    );
    const invalidUtf8Path = path.join(root, "invalid-utf8.bin");
    await writeFile(invalidUtf8Path, Buffer.from([0xff, 0xfe, 0xfd]));

    const scenarios = [
      {
        path: oversizedPath,
        code: "input_too_large",
        message: /exceeds/i,
      },
      {
        path: path.join(root, "missing.txt"),
        code: "input_read_failed",
        message: /Failed to read/i,
      },
      {
        path: invalidUtf8Path,
        code: "input_invalid_utf8",
        message: /UTF-8/i,
      },
    ];

    for (const scenario of scenarios) {
      const captured = capture({ outputFormat: "json" });
      const code = await providerEmbedCommand(captured.context, {
        model: "embed",
        inputFile: scenario.path,
      });
      expect(code).toBe(2);
      expect(captured.fetchStub).not.toHaveBeenCalled();
      const envelope = JSON.parse(captured.stdout());
      expect(envelope).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: {
          code: scenario.code,
          exitCode: 2,
          message: expect.stringMatching(scenario.message),
        },
      });
    }
  });

  it("maps input preflight failures to local validation errors without network I/O", async () => {
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const emptyFile = path.join(root, "empty.txt");
    await writeFile(emptyFile, "", "utf8");
    const scenarios: Array<{
      readonly name: string;
      readonly options: Parameters<typeof providerEmbedCommand>[1];
    }> = [
      {
        name: "empty inline input",
        options: { model: "embed", input: "" },
      },
      {
        name: "empty file input",
        options: { model: "embed", inputFile: emptyFile },
      },
      {
        name: "too many inputs",
        options: {
          model: "embed",
          input: Array.from(
            { length: MAX_PROVIDER_EMBEDDING_INPUTS + 1 },
            () => "x",
          ),
        },
      },
      {
        name: "oversized inline input",
        options: {
          model: "embed",
          input: "x".repeat(MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES + 1),
        },
      },
      {
        name: "invalid user",
        options: { model: "embed", input: "alpha", user: "bad\nuser" },
      },
      {
        name: "zero dimensions",
        options: { model: "embed", input: "alpha", dimensions: "0" },
      },
      {
        name: "unsafe dimensions",
        options: {
          model: "embed",
          input: "alpha",
          dimensions: "9007199254740992",
        },
      },
    ];

    for (const scenario of scenarios) {
      const captured = capture({ outputFormat: "json" });
      const code = await providerEmbedCommand(
        captured.context,
        scenario.options,
      );
      expect(code, scenario.name).toBe(2);
      expect(captured.fetchStub, scenario.name).not.toHaveBeenCalled();
      expect(JSON.parse(captured.stdout()), scenario.name).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: "invalid_request", exitCode: 2 },
      });
    }
  });

  it("requires an explicit profile and does not resolve roles or fall back", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.5]])],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const captured = capture({
      outputFormat: "json",
      env: { EMBED_KEY: "sk-embed-secret-1234567890" },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "orchestrator",
      input: "alpha",
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "config_invalid", exitCode: 2 },
    });
  });

  it("rejects profiles without the embeddings capability before credentials or network", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.5]])],
    });
    await writeProjectConfig(
      embedConfig(`${server.url}/v1`, {
        profile: { capabilityOverrides: { embeddings: false } },
      }),
    );
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "must not touch keychain",
      ),
    });
    const captured = capture({
      outputFormat: "json",
      keychainBackend: backend,
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(backend.calls).toEqual([]);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "unsupported_capability", exitCode: 2 },
    });
  });

  it("maps credential failures to local exit 2 without network I/O", async () => {
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError("unavailable", "keychain unavailable"),
    });
    const captured = capture({
      outputFormat: "json",
      keychainBackend: backend,
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
  });

  it("classifies network failures as live exit 3 and redacts known secrets", async () => {
    const opaqueSecret = "opaque-embed-secret-value";
    const patternedSecret = "sk-live-embed-1234567890";
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const captured = capture({
      env: { EMBED_KEY: opaqueSecret },
      fetchImpl: async () => {
        throw new Error(`network down: ${opaqueSecret} ${patternedSecret}`);
      },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(3);
    expect(captured.stdout()).toBe("");
    expect(captured.stderr()).toContain("[provider_network]");
    expect(captured.stderr()).toContain("[REDACTED]");
    expect(captured.stderr()).not.toContain(opaqueSecret);
    expect(captured.stderr()).not.toContain(patternedSecret);
  });

  it("writes redacted provider failures to the JSON error envelope", async () => {
    const secret = "sk-server-secret-1234567890";
    const server = await startServer({
      defaultResponse: {
        status: 500,
        json: { error: { message: `server failed ${secret}` } },
      },
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const captured = capture({
      outputFormat: "json",
      env: { EMBED_KEY: secret },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(3);
    expect(server.requests).toHaveLength(1);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_server", exitCode: 3 },
    });
    expect(captured.stdout()).not.toContain(secret);
    expect(captured.stderr()).toBe("");
  });

  it("maps oversized stdin reads to local input errors without network I/O", async () => {
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const captured = capture({
      outputFormat: "json",
      input: {
        isTTY: false,
        async readSecret() {
          return "";
        },
        async readStdin() {
          throw new ProviderBoundedInputError(
            "too_long",
            "Input exceeds the limit.",
          );
        },
      },
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      inputFile: "-",
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "input_too_large", exitCode: 2 },
    });
  });

  it("cancels before dispatch when the context signal is already aborted", async () => {
    const server = await startServer({
      responses: [embeddingResponse([[0.5]])],
    });
    await writeProjectConfig(embedConfig(`${server.url}/v1`));
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    const captured = capture({
      outputFormat: "json",
      env: { EMBED_KEY: "secret-value" },
      signal: controller.signal,
    });

    const code = await providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "cancelled", exitCode: 2 },
    });
  });

  it("aborts an in-flight request and maps it to a local cancellation error", async () => {
    await writeProjectConfig(embedConfig("https://example.com/v1"));
    const controller = new AbortController();
    let markStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const captured = capture({
      outputFormat: "json",
      env: { EMBED_KEY: "secret-value" },
      signal: controller.signal,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          markStarted?.();
          const signal = init?.signal;
          const abort = (): void => {
            reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted === true) {
            abort();
            return;
          }
          signal?.addEventListener("abort", abort, { once: true });
        }),
    });

    const pending = providerEmbedCommand(captured.context, {
      model: "embed",
      input: "alpha",
    });
    await fetchStarted;
    controller.abort(new Error("mid-flight cancel"));
    const code = await pending;

    expect(code).toBe(2);
    expect(captured.fetchStub).toHaveBeenCalledTimes(1);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "cancelled", exitCode: 2 },
    });
  });
});
