import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ConfigError,
  createEmptyCapabilityDescriptor,
  ProviderError,
  ProviderRequestError,
} from "@mini-agent/core";
import {
  createProviderRegistry,
  defineProviderAdapter,
  FakeProvider,
  normalizeProviderConfig,
  type ProviderConnectionConfig,
  ProviderExecutionRuntime,
  resolveProviderAuthStrategy,
} from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultGlobalConfigPath } from "./config.js";
import {
  classifyProviderCliError,
  createProviderCliContext,
  PROVIDER_CLI_EXIT_CODES,
  PROVIDER_CLI_SCHEMA_VERSION,
  ProviderCliError,
  parseProviderCliOutputFormat,
  runProviderCliCommand,
} from "./provider-cli.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-cli-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function connectionConfig(): ProviderConnectionConfig {
  const config = normalizeProviderConfig({
    providers: {
      main: {
        adapter: "openai-compatible",
        baseURL: "https://example.com/v1",
        apiKeyEnv: "TEST_KEY",
      },
    },
  }).config;
  return config.providers.main as ProviderConnectionConfig;
}

describe("provider CLI context", () => {
  it("builds default config paths and process-backed ports", async () => {
    const context = createProviderCliContext({
      cwd: root,
      env: { TEST_KEY: "secret" },
    });

    expect(context.cwd).toBe(root);
    expect(context.env).toEqual({ TEST_KEY: "secret" });
    expect(context.outputFormat).toBe("text");
    expect(context.configPaths).toEqual({
      globalConfigPath: defaultGlobalConfigPath(),
      projectConfigPath: path.join(root, ".mini-agent", "config.json"),
    });
    expect(context.registry.has("openai-compatible")).toBe(true);
    expect(context.execution).toBeInstanceOf(ProviderExecutionRuntime);
    expect(context.knownSecrets()).toEqual([]);
    expect(await context.credentials.resolve("main", connectionConfig())).toBe(
      "secret",
    );
    expect(context.knownSecrets()).toEqual(["secret"]);

    const filePath = path.join(root, "context.txt");
    await writeFile(filePath, "hello", "utf8");
    expect(await context.files.readTextFile(filePath)).toBe("hello");
    expect(await context.files.readBoundedTextFile(filePath, 5)).toBe("hello");
  });

  it("honors injected fetch, execution, file, credential, and IO ports", async () => {
    const fetchStub = (async () => new Response("ok")) as typeof fetch;
    const execution = new ProviderExecutionRuntime();
    const files = {
      readTextFile: async () => "stub",
      readBoundedTextFile: async () => "stub-bounded",
      atomicReplaceTextFile: async () => undefined,
      preflightDownloadDestination: async () => undefined,
      writeExclusiveDownloadFiles: async () => undefined,
    };
    const output = { stdout: () => undefined, stderr: () => undefined };
    const context = createProviderCliContext({
      cwd: root,
      env: {},
      outputFormat: "json",
      fetch: fetchStub,
      execution,
      files,
      credentials: {
        async resolve() {
          return "injected-secret";
        },
        async resolveWithSource() {
          return {
            value: "injected-secret",
            source: { kind: "keychain" as const },
          };
        },
        async status() {
          return { source: "none" as const, keychain: "missing" as const };
        },
        async set() {
          return undefined;
        },
        async delete() {
          return "absent" as const;
        },
      },
      io: output,
    });

    expect(context.outputFormat).toBe("json");
    expect(context.fetch).toBe(fetchStub);
    expect(context.execution).toBe(execution);
    expect(context.files).toBe(files);
    expect(context.io).toBe(output);
    expect(await context.files.readTextFile("ignored")).toBe("stub");
    expect(await context.files.readBoundedTextFile("ignored", 12)).toBe(
      "stub-bounded",
    );
    expect(await context.credentials.resolve("main", connectionConfig())).toBe(
      "injected-secret",
    );
    expect(context.knownSecrets()).toEqual(["injected-secret"]);
  });

  it("uses an explicitly injected adapter registry", () => {
    const capabilities = createEmptyCapabilityDescriptor();
    const registry = createProviderRegistry();
    registry.register(
      defineProviderAdapter({
        id: "custom.cli",
        defaultCapabilities: capabilities,
        validateFields: () => ({ ok: true, value: {} }),
        resolveAuth: () => {
          const bearer = resolveProviderAuthStrategy("bearer");
          if (bearer === undefined) {
            throw new Error("Bearer auth strategy is unavailable.");
          }
          return { ok: true, value: bearer };
        },
        createProvider: () =>
          new FakeProvider([], {
            name: "custom.cli",
            capabilities,
          }),
      }),
    );

    const context = createProviderCliContext({
      cwd: root,
      env: {},
      registry,
    });

    expect(context.registry).toBe(registry);
    expect(context.registry.has("custom.cli")).toBe(true);
    expect(context.registry.has("openai-compatible")).toBe(false);
  });

  it("parses only text and json output formats", () => {
    expect(parseProviderCliOutputFormat(undefined)).toBe("text");
    expect(parseProviderCliOutputFormat("text")).toBe("text");
    expect(parseProviderCliOutputFormat("json")).toBe("json");
    expect(() => parseProviderCliOutputFormat("stream-json")).toThrow(
      ProviderCliError,
    );
    let caught: unknown;
    try {
      parseProviderCliOutputFormat("xml");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "invalid_argument", exitCode: 2 });
    expect(() =>
      createProviderCliContext({ outputFormat: "stream-json" }),
    ).toThrow(ProviderCliError);
  });
});

describe("provider CLI error classification", () => {
  it("maps local, credential, live, and unexpected failures to stable exit codes", () => {
    expect(
      classifyProviderCliError(new ConfigError("bad config")),
    ).toMatchObject({
      code: "config_invalid",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderCliError("config_missing", "missing"),
      ),
    ).toMatchObject({
      code: "config_missing",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderError("no credential", { category: "credential" }),
      ),
    ).toMatchObject({
      code: "credential_error",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderError("capability unsupported", {
          category: "unsupported_capability",
        }),
      ),
    ).toMatchObject({
      code: "unsupported_capability",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderRequestError([
          { path: "batchId", message: "bad id", code: "invalid_request" },
        ]),
      ),
    ).toMatchObject({
      code: "invalid_request",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderRequestError([
          {
            path: "batch",
            message: "batch disabled",
            code: "unsupported_capability",
          },
        ]),
      ),
    ).toMatchObject({
      code: "unsupported_capability",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderError("network down", { category: "network" }),
      ),
    ).toMatchObject({
      code: "provider_network",
      exitCode: PROVIDER_CLI_EXIT_CODES.live,
    });
    expect(
      classifyProviderCliError(
        new ProviderError("server failed", { category: "server" }),
      ),
    ).toMatchObject({
      code: "provider_server",
      exitCode: PROVIDER_CLI_EXIT_CODES.live,
    });
    expect(classifyProviderCliError(new Error("boom"))).toMatchObject({
      code: "internal_error",
      exitCode: PROVIDER_CLI_EXIT_CODES.internal,
    });
  });

  it("maps provider request preflight failures to local validation errors", () => {
    expect(
      classifyProviderCliError(
        new ProviderRequestError([
          {
            path: "input",
            message: "Embedding input must not be empty.",
            code: "invalid_request",
          },
        ]),
      ),
    ).toMatchObject({
      code: "invalid_request",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    expect(
      classifyProviderCliError(
        new ProviderRequestError([
          {
            path: "embeddings",
            message: 'Embedding request requires capability "embeddings".',
            code: "unsupported_capability",
          },
        ]),
      ),
    ).toMatchObject({
      code: "unsupported_capability",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
    const abortError = new DOMException("aborted", "AbortError");
    expect(classifyProviderCliError(abortError)).toMatchObject({
      code: "cancelled",
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    });
  });

  it("redacts secret patterns from classified messages", () => {
    const secret = "sk-live-1234567890abcdef";
    const failure = classifyProviderCliError(
      new Error(`failed with ${secret}`),
    );
    expect(failure.message).not.toContain(secret);
    expect(failure.message).toContain("[REDACTED]");
    const preflightFailure = classifyProviderCliError(
      new ProviderRequestError([
        { path: "items.0", message: `bad ${secret}`, code: "invalid_request" },
      ]),
    );
    expect(preflightFailure.code).toBe("invalid_request");
    expect(preflightFailure.message).not.toContain(secret);
    expect(preflightFailure.message).toContain("[REDACTED]");
  });
});

function captureContext(outputFormat: "text" | "json") {
  let stdout = "";
  let stderr = "";
  const context = createProviderCliContext({
    cwd: root,
    env: {},
    outputFormat,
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
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("runProviderCliCommand", () => {
  it("writes text success and routes warnings to stderr", async () => {
    const captured = captureContext("text");
    const warnings = [
      {
        code: "legacy_role_normalized",
        path: "roles.orchestrator",
        message: "normalized",
      },
    ];

    const code = await runProviderCliCommand(captured.context, async () => ({
      data: { hello: "world" },
      text: "hello\n",
      warnings,
    }));

    expect(code).toBe(PROVIDER_CLI_EXIT_CODES.success);
    expect(captured.stdout()).toBe("hello\n");
    expect(captured.stderr()).toBe(
      "[warning] legacy_role_normalized at roles.orchestrator: normalized\n",
    );
  });

  it("redacts secret patterns in emitted warnings", async () => {
    const captured = captureContext("text");
    const secret = "sk-warning-secret-1234567890";

    const code = await runProviderCliCommand(captured.context, async () => ({
      data: null,
      text: "ok\n",
      warnings: [
        {
          code: "legacy_role_normalized",
          path: `roles.${secret}`,
          message: `Legacy role "${secret}" normalized.`,
        },
      ],
    }));

    expect(code).toBe(0);
    expect(captured.stderr()).toContain("[REDACTED]");
    expect(captured.stderr()).not.toContain(secret);
    expect(captured.stdout()).toBe("ok\n");
  });

  it("writes schema-versioned JSON success without warnings or text pollution", async () => {
    const captured = captureContext("json");

    const code = await runProviderCliCommand(captured.context, async () => ({
      data: { hello: "world" },
      text: "ignored text\n",
      warnings: [
        {
          code: "legacy_profile_normalized",
          path: "models.main",
          message: "normalized",
        },
      ],
    }));

    expect(code).toBe(PROVIDER_CLI_EXIT_CODES.success);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: PROVIDER_CLI_SCHEMA_VERSION,
      ok: true,
      data: { hello: "world" },
    });
    expect(captured.stdout()).not.toContain("normalized");
    expect(captured.stdout()).not.toContain("ignored text");
    expect(captured.stderr()).toContain(
      "[warning] legacy_profile_normalized at models.main: normalized",
    );
  });

  it("writes redacted text errors to stderr and exits with the mapped code", async () => {
    const captured = captureContext("text");
    const secret = "sk-test-secret-1234567890";

    const code = await runProviderCliCommand(captured.context, async () => {
      throw new ProviderCliError("config_invalid", `bad ${secret}`);
    });

    expect(code).toBe(PROVIDER_CLI_EXIT_CODES.local);
    expect(captured.stdout()).toBe("");
    expect(captured.stderr()).toContain("mini-agent provider:");
    expect(captured.stderr()).toContain("[REDACTED]");
    expect(captured.stderr()).not.toContain(secret);
  });

  it("redacts credentials resolved through the context even without a secret pattern", async () => {
    let stderr = "";
    const context = createProviderCliContext({
      cwd: root,
      env: {},
      outputFormat: "text",
      credentials: {
        async resolve() {
          return "opaque-credential-value";
        },
        async resolveWithSource() {
          return {
            value: "opaque-credential-value",
            source: { kind: "keychain" as const },
          };
        },
        async status() {
          return { source: "none" as const, keychain: "missing" as const };
        },
        async set() {
          return undefined;
        },
        async delete() {
          return "absent" as const;
        },
      },
      io: {
        stdout: () => undefined,
        stderr: (text) => {
          stderr += text;
        },
      },
    });
    await context.credentials.resolve("main", connectionConfig());

    const code = await runProviderCliCommand(context, async () => {
      throw new Error("leaked opaque-credential-value in failure");
    });

    expect(code).toBe(PROVIDER_CLI_EXIT_CODES.internal);
    expect(stderr).toContain("[REDACTED]");
    expect(stderr).not.toContain("opaque-credential-value");
  });

  it("writes redacted JSON error envelopes to stdout for live and internal failures", async () => {
    const captured = captureContext("json");
    const secret = "sk-live-secret-1234567890";

    const liveCode = await runProviderCliCommand(captured.context, async () => {
      throw new ProviderError(`upstream failed ${secret}`, {
        category: "network",
      });
    });

    expect(liveCode).toBe(PROVIDER_CLI_EXIT_CODES.live);
    const liveEnvelope = JSON.parse(captured.stdout());
    expect(liveEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: {
        code: "provider_network",
        exitCode: PROVIDER_CLI_EXIT_CODES.live,
      },
    });
    expect(liveEnvelope.error.message).not.toContain(secret);
    expect(liveEnvelope.error.message).toContain("[REDACTED]");
    expect(captured.stderr()).toBe("");

    let stdout = "";
    const internalOutput = createProviderCliContext({
      cwd: root,
      env: {},
      outputFormat: "json",
      io: {
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => undefined,
      },
    });
    const internalCode = await runProviderCliCommand(
      internalOutput,
      async () => {
        throw new Error("unexpected");
      },
    );
    expect(internalCode).toBe(PROVIDER_CLI_EXIT_CODES.internal);
    expect(JSON.parse(stdout)).toEqual({
      schemaVersion: 1,
      ok: false,
      error: {
        code: "internal_error",
        message: "unexpected",
        exitCode: PROVIDER_CLI_EXIT_CODES.internal,
      },
    });
  });

  it("preserves a command result's explicit exit code in text and JSON modes", async () => {
    for (const format of ["text", "json"] as const) {
      const captured = captureContext(format);
      const code = await runProviderCliCommand(captured.context, async () => ({
        data: { status: "fail" },
        text: "check failed\n",
        exitCode: PROVIDER_CLI_EXIT_CODES.local,
      }));
      expect(code).toBe(PROVIDER_CLI_EXIT_CODES.local);
      if (format === "json") {
        expect(JSON.parse(captured.stdout())).toEqual({
          schemaVersion: PROVIDER_CLI_SCHEMA_VERSION,
          ok: true,
          data: { status: "fail" },
        });
      } else {
        expect(captured.stdout()).toBe("check failed\n");
      }
    }
  });
});
