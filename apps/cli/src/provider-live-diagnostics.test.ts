import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
import {
  providerCheckCommand,
  providerListCommand,
  providerModelsCommand,
} from "./provider-diagnostics.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;
const servers: MockProviderServer[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-live-"));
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

function providerEntry(
  baseURL: string,
  apiKeyEnv: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    adapter: "openai-compatible",
    baseURL: `${baseURL}/v1`,
    apiKeyEnv,
    ...extra,
  };
}

function listResponse(ids: readonly string[]): {
  status: number;
  json: unknown;
} {
  return {
    status: 200,
    json: { object: "list", data: ids.map((id) => ({ id })) },
  };
}

interface CaptureOptions {
  outputFormat?: ProviderCliOutputFormat;
  env?: Record<string, string | undefined>;
  backend?: FakeProviderKeychainBackend;
  fetchImpl?: typeof fetch;
  runtime?: ProviderExecutionRuntime;
}

function capture(options: CaptureOptions = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? {};
  const backend = options.backend ?? new FakeProviderKeychainBackend();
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
    ...(options.runtime !== undefined ? { execution: options.runtime } : {}),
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

function observationRecorder(): {
  observations: ProviderAttemptObservation[];
  runtime: ProviderExecutionRuntime;
} {
  const observations: ProviderAttemptObservation[] = [];
  const runtime = new ProviderExecutionRuntime({
    observer: {
      onAttempt(observation) {
        observations.push(observation);
      },
    },
  });
  return { observations, runtime };
}

describe("provider list with Anthropic connection", () => {
  it("lists Anthropic profiles and capabilities offline without network", async () => {
    const server = await startServer({
      defaultResponse: { status: 500, body: "unexpected network access" },
    });
    await writeProjectConfig({
      providers: {
        primary: {
          adapter: "anthropic",
          baseURL: server.url,
          apiKeyEnv: "ANTHROPIC_API_KEY",
        },
      },
      models: {
        main: { connection: "primary", model: "claude-test" },
      },
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { ANTHROPIC_API_KEY: "list-secret-value" },
    });

    const code = await providerListCommand(captured.context);

    expect(code).toBe(0);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connections: [
          {
            name: "primary",
            adapter: "anthropic",
            baseURL: server.url,
            apiKeyEnv: "ANTHROPIC_API_KEY",
          },
        ],
        profiles: [
          {
            name: "main",
            connection: "primary",
            model: "claude-test",
            capabilities: {
              streaming: true,
              tools: true,
              toolChoice: true,
              parallelToolCalls: true,
              modelListing: true,
            },
          },
        ],
      },
    });
    expect(captured.stdout()).not.toContain("list-secret-value");
    expect(captured.stderr()).toBe("");
  });
});

describe("provider models --live", () => {
  it("processes every configured connection sequentially in config order with JSON output", async () => {
    const primary = await startServer({
      responses: [
        {
          status: 200,
          json: {
            data: [
              {
                id: "model-b",
                displayName: "Model B",
                contextWindow: 64_000,
                extra: "ignored",
              },
              { id: "model-a" },
            ],
          },
        },
      ],
    });
    const secondary = await startServer({
      responses: [
        {
          status: 200,
          json: { data: [{ id: "secondary-z" }, { id: "secondary-a" }] },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: providerEntry(primary.url, "PRIMARY_KEY"),
        secondary: providerEntry(secondary.url, "SECONDARY_KEY"),
      },
      models: {},
      roles: {},
    });
    const before = await readFile(projectConfigPath, "utf8");
    const events: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      events.push(`start:${url}`);
      try {
        return await globalThis.fetch(input, init);
      } finally {
        events.push(`end:${url}`);
      }
    };
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "env credentials must not touch keychain",
      ),
    });
    const captured = capture({
      outputFormat: "json",
      env: { PRIMARY_KEY: "primary-secret", SECONDARY_KEY: "secondary-secret" },
      backend,
      fetchImpl,
    });

    const code = await providerModelsCommand(captured.context, undefined, {
      live: true,
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: null,
        connections: [
          {
            connection: "primary",
            adapter: "openai-compatible",
            models: [
              { id: "model-a" },
              {
                id: "model-b",
                displayName: "Model B",
                contextWindow: 64_000,
              },
            ],
          },
          {
            connection: "secondary",
            adapter: "openai-compatible",
            models: [{ id: "secondary-a" }, { id: "secondary-z" }],
          },
        ],
      },
    });
    expect(events).toEqual([
      `start:${primary.url}/v1/models`,
      `end:${primary.url}/v1/models`,
      `start:${secondary.url}/v1/models`,
      `end:${secondary.url}/v1/models`,
    ]);
    expect(primary.requests[0]?.header("authorization")).toBe(
      "Bearer primary-secret",
    );
    expect(secondary.requests[0]?.header("authorization")).toBe(
      "Bearer secondary-secret",
    );
    expect(backend.calls).toEqual([]);
    expect(captured.stdout()).not.toContain("primary-secret");
    expect(captured.stderr()).not.toContain("primary-secret");
    expect(captured.stderr()).toBe("");
    expect(await readFile(projectConfigPath, "utf8")).toBe(before);
  });

  it("filters to one connection and renders text with display metadata", async () => {
    const primary = await startServer({
      responses: [listResponse(["primary-model"])],
    });
    const secondary = await startServer({
      responses: [
        {
          status: 200,
          json: {
            data: [
              { id: "model-b" },
              {
                id: "model-a",
                displayName: "Model A",
                contextWindow: 8_192,
              },
            ],
          },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: providerEntry(primary.url, "PRIMARY_KEY"),
        secondary: providerEntry(secondary.url, "SECONDARY_KEY"),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      env: { PRIMARY_KEY: "p", SECONDARY_KEY: "s" },
    });

    const code = await providerModelsCommand(captured.context, "secondary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(primary.requests).toEqual([]);
    expect(secondary.requests).toHaveLength(1);
    expect(captured.stdout()).toBe(
      [
        "live models:",
        "  secondary (openai-compatible):",
        '    model-a displayName="Model A" contextWindow=8192',
        "    model-b",
        "",
      ].join("\n"),
    );
  });

  it("rejects malformed and unknown connection filters with exit code 2 before any fetch", async () => {
    await writeProjectConfig({
      providers: {
        primary: providerEntry("http://127.0.0.1:1", "PRIMARY_KEY"),
      },
      models: {},
      roles: {},
    });
    const malformed = capture({ outputFormat: "json" });
    expect(
      await providerModelsCommand(malformed.context, "../escape", {
        live: true,
      }),
    ).toBe(2);
    expect(malformed.fetchStub).not.toHaveBeenCalled();
    expect(JSON.parse(malformed.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    const unknown = capture({ outputFormat: "json" });
    expect(
      await providerModelsCommand(unknown.context, "missing", { live: true }),
    ).toBe(2);
    expect(unknown.fetchStub).not.toHaveBeenCalled();
    expect(JSON.parse(unknown.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "connection_not_found", exitCode: 2 },
    });
  });

  it("maps live failure to exit code 3 JSON error envelopes with redaction", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_live_auth" },
          body: "LIVE_BODY_SECRET primary-secret",
        },
        {
          status: 200,
          json: { data: [{ id: "dup" }, { id: "dup" }] },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: providerEntry(server.url, "PRIMARY_KEY"),
      },
      models: {},
      roles: {},
    });
    const env = { PRIMARY_KEY: "primary-secret" };

    const auth = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(auth.context, "primary", { live: true }),
    ).toBe(3);
    const authEnvelope = JSON.parse(auth.stdout());
    expect(authEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_authentication", exitCode: 3 },
    });
    expect(authEnvelope.error.message).toContain("401");
    expect(authEnvelope.error.message).not.toContain("LIVE_BODY_SECRET");
    expect(authEnvelope.error.message).not.toContain("primary-secret");
    expect(auth.stdout()).not.toContain("primary-secret");
    expect(auth.stderr()).not.toContain("primary-secret");

    const duplicate = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(duplicate.context, "primary", { live: true }),
    ).toBe(3);
    expect(JSON.parse(duplicate.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(server.requests).toHaveLength(2);
  });

  it("prefers local failures over live failures while processing all connections", async () => {
    const primary = await startServer({
      responses: [{ status: 500, body: "PRIMARY_BODY_SECRET" }],
    });
    await writeProjectConfig({
      providers: {
        primary: providerEntry(primary.url, "PRIMARY_KEY", {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        }),
        secondary: providerEntry("http://127.0.0.1:1", "SECONDARY_KEY", {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        }),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { PRIMARY_KEY: "primary-secret" },
    });

    const code = await providerModelsCommand(captured.context, undefined, {
      live: true,
    });

    expect(code).toBe(2);
    expect(primary.requests).toHaveLength(1);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
    expect(captured.stdout()).not.toContain("PRIMARY_BODY_SECRET");
    expect(captured.stdout()).not.toContain("primary-secret");
  });

  it("maps missing local credentials to exit code 2 without fetch or keychain writes", async () => {
    const server = await startServer({ responses: [listResponse(["m"])] });
    await writeProjectConfig({
      providers: {
        primary: providerEntry(server.url, "PRIMARY_KEY"),
      },
      models: {},
      roles: {},
    });
    const captured = capture({ outputFormat: "json" });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
  });
});

describe("provider check --live", () => {
  function checkConfig(
    baseURL: string,
    options: {
      capabilityOverrides?: Record<string, boolean>;
      providerExtra?: Record<string, unknown>;
      roles?: Record<string, unknown>;
    } = {},
  ): Record<string, unknown> {
    return {
      providers: {
        primary: providerEntry(baseURL, "PRIMARY_KEY", options.providerExtra),
      },
      models: {
        main: {
          connection: "primary",
          model: "main-model",
          ...(options.capabilityOverrides !== undefined
            ? { capabilityOverrides: options.capabilityOverrides }
            : {}),
        },
      },
      roles: options.roles ?? { orchestrator: { candidates: ["main"] } },
    };
  }

  it("appends live probe checks with retries and shared runtime observations", async () => {
    const server = await startServer({
      responses: [
        { status: 429, headers: { "retry-after": "0" }, body: "RATE_SECRET" },
        listResponse(["a", "b"]),
      ],
    });
    await writeProjectConfig(
      checkConfig(server.url, {
        providerExtra: {
          limits: { rateLimit: null },
          retry: {
            maxAttempts: 2,
            baseDelayMs: 1,
            maxDelayMs: 5,
            maxRetryAfterMs: 1_000,
          },
        },
      }),
    );
    const { observations, runtime } = observationRecorder();
    const captured = capture({
      outputFormat: "json",
      env: { PRIMARY_KEY: "primary-secret" },
      runtime,
    });

    const code = await providerCheckCommand(captured.context, {
      target: "main",
      capabilities: ["streaming"],
      live: true,
    });

    expect(code).toBe(0);
    expect(server.requests).toHaveLength(2);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "main",
            status: "pass",
          },
        ],
        roles: [
          {
            name: "orchestrator",
            status: "pass",
            selected: "main",
          },
        ],
      },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "config", status: "pass" }),
        expect.objectContaining({
          id: "capability:streaming",
          status: "pass",
        }),
        expect.objectContaining({
          id: "credential",
          status: "pass",
          credential: { source: "env", envVar: "PRIMARY_KEY" },
        }),
        {
          id: "live:models",
          status: "pass",
          detail: "Model listing reachable (2 models).",
        },
      ]),
    );
    expect(observations.map((entry) => entry.decision)).toEqual([
      "retry",
      "completed",
    ]);
    expect(observations[0]).toMatchObject({
      connection: "primary",
      attempt: 1,
      category: "rate_limit",
      waitMs: 0,
    });
    expect(observations[1]).toMatchObject({
      attempt: 2,
      decision: "completed",
    });
    expect(
      observations.every((entry) => entry.breakerState === undefined),
    ).toBe(true);
    expect(captured.stdout()).not.toContain("primary-secret");
    expect(captured.stderr()).not.toContain("primary-secret");
  });

  it("renders live checks in text mode and keeps offline runs network-free", async () => {
    const server = await startServer({
      responses: [listResponse(["a", "b"]), listResponse(["a", "b"])],
    });
    await writeProjectConfig(checkConfig(server.url));
    const env = { PRIMARY_KEY: "primary-secret" };

    const offlineCheck = capture({ env });
    expect(
      await providerCheckCommand(offlineCheck.context, { target: "main" }),
    ).toBe(0);
    expect(offlineCheck.fetchStub).not.toHaveBeenCalled();
    const offlineModels = capture({ env });
    expect(await providerModelsCommand(offlineModels.context, "primary")).toBe(
      0,
    );
    expect(offlineModels.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);

    const live = capture({ env });
    expect(
      await providerCheckCommand(live.context, {
        target: "main",
        live: true,
      }),
    ).toBe(0);
    expect(live.fetchStub).toHaveBeenCalledTimes(1);
    expect(live.stdout()).toContain("provider check: pass\n");
    expect(live.stdout()).toContain(
      "  PASS live:models: Model listing reachable (2 models).\n",
    );
    expect(live.stderr()).toBe("");
  });

  it("maps upstream probe failures to exit code 3 check results without bodies or secrets", async () => {
    const server = await startServer({
      responses: [
        { status: 500, body: "SERVER_BODY_SECRET primary-secret" },
        { status: 500, body: "SERVER_BODY_SECRET primary-secret" },
      ],
    });
    await writeProjectConfig(
      checkConfig(server.url, {
        providerExtra: { retry: { maxAttempts: 1, baseDelayMs: 0 } },
      }),
    );
    const env = { PRIMARY_KEY: "primary-secret" };

    const json = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(json.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(3);
    const envelope = JSON.parse(json.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    const liveCheck = envelope.data.targets[0].checks.find(
      (check: { id: string }) => check.id === "live:probe",
    );
    expect(liveCheck).toMatchObject({
      id: "live:probe",
      status: "fail",
      failureKind: "live",
    });
    expect(liveCheck.detail).toContain("500");
    expect(json.stdout()).not.toContain("SERVER_BODY_SECRET");
    expect(json.stdout()).not.toContain("primary-secret");
    expect(json.stderr()).not.toContain("SERVER_BODY_SECRET");
    expect(json.stderr()).not.toContain("primary-secret");

    const text = capture({ env });
    expect(
      await providerCheckCommand(text.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(3);
    expect(text.stdout()).toContain("provider check: fail\n");
    expect(text.stdout()).toContain("  FAIL live:probe: ");
    expect(text.stdout()).not.toContain("SERVER_BODY_SECRET");
  });

  it("keeps local failure precedence exit code 2 over live failures", async () => {
    const server = await startServer({
      responses: [{ status: 500, body: "SERVER_BODY_SECRET" }],
    });
    await writeProjectConfig(
      checkConfig(server.url, {
        capabilityOverrides: { tools: false },
        providerExtra: { retry: { maxAttempts: 1, baseDelayMs: 0 } },
        roles: {},
      }),
    );
    const captured = capture({
      outputFormat: "json",
      env: { PRIMARY_KEY: "primary-secret" },
    });

    const code = await providerCheckCommand(captured.context, {
      target: "main",
      capabilities: ["tools"],
      live: true,
    });

    expect(code).toBe(2);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope.data.status).toBe("fail");
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "capability:tools",
          status: "fail",
        }),
        expect.objectContaining({
          id: "live:probe",
          status: "fail",
          failureKind: "live",
        }),
      ]),
    );
    expect(server.requests).toHaveLength(1);
  });

  it("skips live probes on missing credentials and exits 2 without network", async () => {
    const server = await startServer({ responses: [listResponse(["a"])] });
    await writeProjectConfig(checkConfig(server.url));
    const captured = capture({ outputFormat: "json" });

    const code = await providerCheckCommand(captured.context, {
      target: "connection:primary",
      live: true,
    });

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "credential",
          status: "fail",
        }),
        {
          id: "live:probe",
          status: "skip",
          detail:
            "Skipped because local configuration or credential checks failed.",
        },
      ]),
    );
  });

  it("maps live probe timeouts to exit code 3", async () => {
    const server = await startServer({
      responses: [{ delayMs: 200, ...listResponse(["late"]) }],
    });
    await writeProjectConfig(
      checkConfig(server.url, {
        providerExtra: {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
          timeouts: {
            headersTimeoutMs: 25,
            idleTimeoutMs: 1_000,
            totalTimeoutMs: 1_000,
          },
        },
      }),
    );
    const captured = capture({
      outputFormat: "json",
      env: { PRIMARY_KEY: "primary-secret" },
    });

    const code = await providerCheckCommand(captured.context, {
      target: "connection:primary",
      live: true,
    });

    expect(code).toBe(3);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
  });

  it("routes live config warnings to stderr while keeping JSON stdout clean", async () => {
    const server = await startServer({ responses: [listResponse(["legacy"])] });
    await writeProjectConfig({
      models: {
        main: {
          baseURL: `${server.url}/v1`,
          model: "legacy-model",
        },
      },
      roles: { orchestrator: "main" },
    });
    const captured = capture({
      outputFormat: "json",
      env: { MINI_AGENT_API_KEY: "legacy-secret" },
    });

    const code = await providerCheckCommand(captured.context, {
      target: "main",
      live: true,
    });

    expect(code).toBe(0);
    expect(captured.stderr()).toContain("legacy_profile_normalized");
    expect(captured.stderr()).toContain("legacy_role_normalized");
    expect(captured.stdout()).not.toContain("legacy_profile_normalized");
    expect(captured.stdout()).not.toContain("legacy-secret");
    expect(captured.stderr()).not.toContain("legacy-secret");
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "pass" },
    });
  });
});

describe("anthropic provider live diagnostics", () => {
  function anthropicProviderEntry(
    baseURL: string,
    apiKeyEnv: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      adapter: "anthropic",
      baseURL,
      apiKeyEnv,
      ...extra,
    };
  }

  it("runs provider models --live against a paginated Anthropic mock with headers, version, auth, and redacted JSON output", async () => {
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
                unknown_field: "ignored",
              },
              { id: "claude-b", status: "retired" },
              { id: "claude-m", display_name: "Middle" },
            ],
            has_more: true,
            first_id: "claude-z",
            last_id: "claude-m",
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
              },
            ],
            has_more: false,
            first_id: "claude-a",
            last_id: "claude-a",
          },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: anthropicProviderEntry(server.url, "ANTHROPIC_KEY", {
          apiVersion: "2023-06-01",
          headers: { "x-trace": "yes" },
        }),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { ANTHROPIC_KEY: "anthropic-secret" },
    });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: "primary",
        connections: [
          {
            connection: "primary",
            adapter: "anthropic",
            models: [
              {
                id: "claude-a",
                displayName: "Alpha",
                contextWindow: 100_000,
              },
              { id: "claude-m", displayName: "Middle" },
              {
                id: "claude-z",
                displayName: "Zeta",
                contextWindow: 200_000,
              },
            ],
          },
        ],
      },
    });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.query).toBe("limit=100");
    expect(server.requests[0]?.header("x-api-key")).toBe("anthropic-secret");
    expect(server.requests[0]?.header("authorization")).toBeUndefined();
    expect(server.requests[0]?.header("anthropic-version")).toBe("2023-06-01");
    expect(server.requests[0]?.header("accept")).toBe("application/json");
    expect(server.requests[0]?.header("x-trace")).toBe("yes");
    expect(server.requests[1]?.path).toBe("/v1/models");
    expect(server.requests[1]?.query).toBe("limit=100&after_id=claude-m");
    expect(server.requests[1]?.header("x-api-key")).toBe("anthropic-secret");
    expect(server.requests[1]?.header("anthropic-version")).toBe("2023-06-01");
    expect(captured.stdout()).not.toContain("anthropic-secret");
    expect(captured.stderr()).not.toContain("anthropic-secret");
    expect(captured.stderr()).toBe("");
  });

  it("supports bearer auth, default API version, and text rendering for Anthropic model listing", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            data: [
              { id: "claude-b", display_name: "Claude B" },
              { id: "claude-a" },
            ],
            has_more: false,
          },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: anthropicProviderEntry(server.url, "ANTHROPIC_KEY", {
          auth: { strategy: "bearer" },
        }),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      env: { ANTHROPIC_KEY: "bearer-secret" },
    });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(captured.stdout()).toBe(
      [
        "live models:",
        "  primary (anthropic):",
        "    claude-a",
        '    claude-b displayName="Claude B"',
        "",
      ].join("\n"),
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.query).toBe("limit=100");
    expect(server.requests[0]?.header("authorization")).toBe(
      "Bearer bearer-secret",
    );
    expect(server.requests[0]?.header("x-api-key")).toBeUndefined();
    expect(server.requests[0]?.header("anthropic-version")).toBe("2026-10-21");
    expect(captured.stdout()).not.toContain("bearer-secret");
  });

  it("runs provider check --live for Anthropic with pagination while keeping offline runs network-free", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: {
            data: [{ id: "claude-a" }],
            has_more: true,
            last_id: "claude-a",
          },
        },
        {
          status: 200,
          json: {
            data: [
              { id: "claude-b", status: "retired" },
              { id: "claude-c", display_name: "Claude C" },
            ],
            has_more: false,
            last_id: "claude-c",
          },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: anthropicProviderEntry(server.url, "ANTHROPIC_KEY"),
      },
      models: {
        main: { connection: "primary", model: "claude-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { ANTHROPIC_KEY: "anthropic-secret" };

    const offlineCheck = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(offlineCheck.context, {
        target: "main",
        capabilities: ["streaming", "modelListing"],
      }),
    ).toBe(0);
    expect(offlineCheck.fetchStub).not.toHaveBeenCalled();
    const offlineModels = capture({ env });
    expect(await providerModelsCommand(offlineModels.context, "primary")).toBe(
      0,
    );
    expect(offlineModels.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);

    const live = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(live.context, {
        target: "main",
        capabilities: ["streaming", "modelListing"],
        live: true,
      }),
    ).toBe(0);
    const envelope = JSON.parse(live.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "main",
            status: "pass",
          },
        ],
        roles: [
          {
            name: "orchestrator",
            status: "pass",
            selected: "main",
          },
        ],
      },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "config", status: "pass" }),
        expect.objectContaining({
          id: "capability:modelListing",
          status: "pass",
        }),
        {
          id: "live:models",
          status: "pass",
          detail: "Model listing reachable (2 models).",
        },
      ]),
    );
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.query).toBe("limit=100");
    expect(server.requests[1]?.path).toBe("/v1/models");
    expect(server.requests[1]?.query).toBe("limit=100&after_id=claude-a");
    expect(server.requests[0]?.header("x-api-key")).toBe("anthropic-secret");
    expect(server.requests[0]?.header("anthropic-version")).toBe("2026-10-21");
    expect(live.stdout()).not.toContain("anthropic-secret");
    expect(live.stderr()).not.toContain("anthropic-secret");
    expect(live.stderr()).toBe("");
  });

  it("skips Anthropic live models and probe without network when credentials are missing", async () => {
    const server = await startServer({
      responses: [
        {
          status: 200,
          json: { data: [{ id: "claude-a" }], has_more: false },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: anthropicProviderEntry(server.url, "ANTHROPIC_KEY"),
      },
      models: {
        main: { connection: "primary", model: "claude-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });

    const models = capture({ outputFormat: "json" });
    expect(
      await providerModelsCommand(models.context, "primary", { live: true }),
    ).toBe(2);
    expect(models.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(JSON.parse(models.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });

    const check = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(check.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(2);
    expect(check.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    const envelope = JSON.parse(check.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "credential", status: "fail" }),
        {
          id: "live:probe",
          status: "skip",
          detail:
            "Skipped because local configuration or credential checks failed.",
        },
      ]),
    );
  });

  it("maps Anthropic live HTTP and protocol failures to exit code 3 with redaction", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_anthropic_auth" },
          body: "ANTHROPIC_BODY_SECRET anthropic-secret",
        },
        {
          status: 200,
          json: {
            data: [{ id: "dup" }, { id: "dup" }],
            has_more: false,
          },
        },
        {
          status: 500,
          body: "ANTHROPIC_BODY_SECRET anthropic-secret",
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: anthropicProviderEntry(server.url, "ANTHROPIC_KEY", {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        }),
      },
      models: {
        main: { connection: "primary", model: "claude-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { ANTHROPIC_KEY: "anthropic-secret" };

    const auth = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(auth.context, "primary", { live: true }),
    ).toBe(3);
    const authEnvelope = JSON.parse(auth.stdout());
    expect(authEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_authentication", exitCode: 3 },
    });
    expect(authEnvelope.error.message).toContain("401");
    expect(authEnvelope.error.message).not.toContain("ANTHROPIC_BODY_SECRET");
    expect(authEnvelope.error.message).not.toContain("anthropic-secret");
    expect(auth.stdout()).not.toContain("anthropic-secret");
    expect(auth.stderr()).not.toContain("anthropic-secret");

    const duplicate = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(duplicate.context, "primary", {
        live: true,
      }),
    ).toBe(3);
    expect(JSON.parse(duplicate.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(duplicate.stdout()).not.toContain("ANTHROPIC_BODY_SECRET");
    expect(duplicate.stdout()).not.toContain("anthropic-secret");

    const check = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(check.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(3);
    const checkEnvelope = JSON.parse(check.stdout());
    expect(checkEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    const liveCheck = checkEnvelope.data.targets[0].checks.find(
      (entry: { id: string }) => entry.id === "live:probe",
    );
    expect(liveCheck).toMatchObject({
      id: "live:probe",
      status: "fail",
      failureKind: "live",
    });
    expect(liveCheck.detail).toContain("500");
    expect(check.stdout()).not.toContain("ANTHROPIC_BODY_SECRET");
    expect(check.stdout()).not.toContain("anthropic-secret");
    expect(check.stderr()).not.toContain("ANTHROPIC_BODY_SECRET");
    expect(check.stderr()).not.toContain("anthropic-secret");
    expect(server.requests).toHaveLength(3);
  });
});

describe("openai-responses provider live diagnostics", () => {
  function openAIResponsesProviderEntry(
    baseURL: string,
    apiKeyEnv: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      adapter: "openai-responses",
      baseURL: `${baseURL}/v1`,
      apiKeyEnv,
      ...extra,
    };
  }

  function responsesListResponse(data: readonly unknown[]): {
    status: number;
    json: unknown;
  } {
    return {
      status: 200,
      json: { object: "list", data },
    };
  }

  it("lists openai-responses profiles and modelListing capability offline without network", async () => {
    const server = await startServer({
      defaultResponse: { status: 500, body: "unexpected network access" },
    });
    await writeProjectConfig({
      providers: {
        primary: openAIResponsesProviderEntry(
          server.url,
          "OPENAI_RESPONSES_KEY",
          {
            headers: { "OpenAI-Organization": "org_123" },
          },
        ),
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { OPENAI_RESPONSES_KEY: "list-secret-value" },
    });

    const code = await providerListCommand(captured.context);

    expect(code).toBe(0);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connections: [
          {
            name: "primary",
            adapter: "openai-responses",
            baseURL: `${server.url}/v1`,
            apiKeyEnv: "OPENAI_RESPONSES_KEY",
          },
        ],
        profiles: [
          {
            name: "main",
            connection: "primary",
            model: "gpt-test",
            capabilities: {
              streaming: true,
              modelListing: true,
            },
          },
        ],
      },
    });
    expect(captured.stdout()).not.toContain("list-secret-value");
    expect(captured.stderr()).toBe("");
  });

  it("runs provider models --live against an openai-responses mock with bearer auth, headers, and redacted JSON output", async () => {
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
                unknown_field: "ignored",
              },
              { id: "gpt-a", extra_additive: true },
            ],
            unknown_root: "ignored",
          },
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: openAIResponsesProviderEntry(
          server.url,
          "OPENAI_RESPONSES_KEY",
          {
            headers: { "x-trace": "yes" },
          },
        ),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { OPENAI_RESPONSES_KEY: "openai-responses-secret" },
    });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: "primary",
        connections: [
          {
            connection: "primary",
            adapter: "openai-responses",
            models: [{ id: "gpt-a" }, { id: "gpt-z" }],
          },
        ],
      },
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.method).toBe("GET");
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.query).toBe("");
    expect(server.requests[0]?.header("authorization")).toBe(
      "Bearer openai-responses-secret",
    );
    expect(server.requests[0]?.header("x-api-key")).toBeUndefined();
    expect(server.requests[0]?.header("accept")).toBe("application/json");
    expect(server.requests[0]?.header("x-trace")).toBe("yes");
    expect(captured.stdout()).not.toContain("openai-responses-secret");
    expect(captured.stderr()).not.toContain("openai-responses-secret");
    expect(captured.stderr()).toBe("");
  });

  it("renders openai-responses model listing in text mode with sorted ids", async () => {
    const server = await startServer({
      responses: [
        responsesListResponse([
          { id: "gpt-b", displayName: "Ignored" },
          { id: "gpt-a" },
        ]),
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: openAIResponsesProviderEntry(
          server.url,
          "OPENAI_RESPONSES_KEY",
        ),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      env: { OPENAI_RESPONSES_KEY: "text-secret" },
    });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(captured.stdout()).toBe(
      [
        "live models:",
        "  primary (openai-responses):",
        "    gpt-a",
        "    gpt-b",
        "",
      ].join("\n"),
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.header("authorization")).toBe(
      "Bearer text-secret",
    );
    expect(server.requests[0]?.header("x-api-key")).toBeUndefined();
    expect(captured.stdout()).not.toContain("text-secret");
  });

  it("runs provider check --live for openai-responses while keeping offline runs network-free", async () => {
    const server = await startServer({
      responses: [responsesListResponse([{ id: "gpt-b" }, { id: "gpt-a" }])],
    });
    await writeProjectConfig({
      providers: {
        primary: openAIResponsesProviderEntry(
          server.url,
          "OPENAI_RESPONSES_KEY",
        ),
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { OPENAI_RESPONSES_KEY: "openai-responses-secret" };

    const offlineCheck = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(offlineCheck.context, {
        target: "main",
        capabilities: ["streaming", "modelListing"],
      }),
    ).toBe(0);
    expect(offlineCheck.fetchStub).not.toHaveBeenCalled();
    const offlineModels = capture({ env });
    expect(await providerModelsCommand(offlineModels.context, "primary")).toBe(
      0,
    );
    expect(offlineModels.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);

    const live = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(live.context, {
        target: "main",
        capabilities: ["streaming", "modelListing"],
        live: true,
      }),
    ).toBe(0);
    const envelope = JSON.parse(live.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "main",
            status: "pass",
          },
        ],
        roles: [
          {
            name: "orchestrator",
            status: "pass",
            selected: "main",
          },
        ],
      },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "config", status: "pass" }),
        expect.objectContaining({
          id: "capability:modelListing",
          status: "pass",
        }),
        {
          id: "live:models",
          status: "pass",
          detail: "Model listing reachable (2 models).",
        },
      ]),
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1/models");
    expect(server.requests[0]?.query).toBe("");
    expect(server.requests[0]?.header("authorization")).toBe(
      "Bearer openai-responses-secret",
    );
    expect(server.requests[0]?.header("x-api-key")).toBeUndefined();
    expect(server.requests[0]?.header("accept")).toBe("application/json");
    expect(live.stdout()).not.toContain("openai-responses-secret");
    expect(live.stderr()).not.toContain("openai-responses-secret");
    expect(live.stderr()).toBe("");
  });

  it("skips openai-responses live models and probe without network when credentials are missing", async () => {
    const server = await startServer({
      responses: [responsesListResponse([{ id: "gpt-a" }])],
    });
    await writeProjectConfig({
      providers: {
        primary: openAIResponsesProviderEntry(
          server.url,
          "OPENAI_RESPONSES_KEY",
        ),
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });

    const models = capture({ outputFormat: "json" });
    expect(
      await providerModelsCommand(models.context, "primary", { live: true }),
    ).toBe(2);
    expect(models.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(JSON.parse(models.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });

    const check = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(check.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(2);
    expect(check.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    const envelope = JSON.parse(check.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "credential", status: "fail" }),
        {
          id: "live:probe",
          status: "skip",
          detail:
            "Skipped because local configuration or credential checks failed.",
        },
      ]),
    );
  });

  it("maps openai-responses live HTTP, protocol, and redirect failures to exit code 3 with redaction", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_responses_auth" },
          body: "RESPONSES_BODY_SECRET openai-responses-secret",
        },
        {
          status: 200,
          json: {
            object: "list",
            data: [{ id: "dup" }, { id: "dup" }],
          },
        },
        {
          status: 302,
          headers: {
            location:
              "https://evil.example/steal?api_key=openai-responses-secret",
          },
          body: "REDIRECT_BODY_SECRET openai-responses-secret",
        },
        {
          status: 500,
          body: "RESPONSES_BODY_SECRET openai-responses-secret",
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: openAIResponsesProviderEntry(
          server.url,
          "OPENAI_RESPONSES_KEY",
          {
            retry: { maxAttempts: 1, baseDelayMs: 0 },
          },
        ),
      },
      models: {
        main: { connection: "primary", model: "gpt-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { OPENAI_RESPONSES_KEY: "openai-responses-secret" };

    const auth = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(auth.context, "primary", { live: true }),
    ).toBe(3);
    const authEnvelope = JSON.parse(auth.stdout());
    expect(authEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_authentication", exitCode: 3 },
    });
    expect(authEnvelope.error.message).toContain("401");
    expect(authEnvelope.error.message).not.toContain("RESPONSES_BODY_SECRET");
    expect(authEnvelope.error.message).not.toContain("openai-responses-secret");
    expect(auth.stdout()).not.toContain("openai-responses-secret");
    expect(auth.stderr()).not.toContain("openai-responses-secret");

    const duplicate = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(duplicate.context, "primary", {
        live: true,
      }),
    ).toBe(3);
    expect(JSON.parse(duplicate.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(duplicate.stdout()).not.toContain("RESPONSES_BODY_SECRET");
    expect(duplicate.stdout()).not.toContain("openai-responses-secret");

    const redirect = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(redirect.context, "primary", {
        live: true,
      }),
    ).toBe(3);
    expect(JSON.parse(redirect.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(redirect.stdout()).not.toContain("evil.example");
    expect(redirect.stdout()).not.toContain("REDIRECT_BODY_SECRET");
    expect(redirect.stdout()).not.toContain("openai-responses-secret");
    expect(redirect.stderr()).not.toContain("evil.example");
    expect(redirect.stderr()).not.toContain("openai-responses-secret");

    const check = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(check.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(3);
    const checkEnvelope = JSON.parse(check.stdout());
    expect(checkEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    const liveCheck = checkEnvelope.data.targets[0].checks.find(
      (entry: { id: string }) => entry.id === "live:probe",
    );
    expect(liveCheck).toMatchObject({
      id: "live:probe",
      status: "fail",
      failureKind: "live",
    });
    expect(liveCheck.detail).toContain("500");
    expect(check.stdout()).not.toContain("RESPONSES_BODY_SECRET");
    expect(check.stdout()).not.toContain("openai-responses-secret");
    expect(check.stderr()).not.toContain("RESPONSES_BODY_SECRET");
    expect(check.stderr()).not.toContain("openai-responses-secret");
    expect(server.requests).toHaveLength(4);
  });
});

describe("google-gemini provider live diagnostics", () => {
  function geminiProviderEntry(
    baseURL: string,
    apiKeyEnv?: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      adapter: "google-gemini",
      baseURL,
      ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
      ...extra,
    };
  }

  function geminiPage(
    models: readonly unknown[],
    nextPageToken?: string,
  ): MockResponseScript {
    return {
      status: 200,
      json: {
        models,
        ...(nextPageToken !== undefined ? { nextPageToken } : {}),
      },
    };
  }

  function geminiNumberedModels(start: number, count: number): unknown[] {
    return Array.from({ length: count }, (_, index) => ({
      name: `models/model-${String(start + index).padStart(4, "0")}`,
    }));
  }

  it("lists google-gemini profiles and modelListing capability offline without network", async () => {
    const server = await startServer({
      defaultResponse: { status: 500, body: "unexpected network access" },
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, undefined, {
          headers: { "x-trace": "yes" },
        }),
      },
      models: {
        main: { connection: "primary", model: "models/gemini-test" },
      },
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { GEMINI_API_KEY: "list-secret-value" },
    });

    const code = await providerListCommand(captured.context);

    expect(code).toBe(0);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connections: [
          {
            name: "primary",
            adapter: "google-gemini",
            baseURL: server.url,
            apiKeyEnv: "GEMINI_API_KEY",
          },
        ],
        profiles: [
          {
            name: "main",
            connection: "primary",
            model: "models/gemini-test",
            capabilities: {
              streaming: true,
              modelListing: true,
            },
          },
        ],
      },
    });
    expect(captured.stdout()).not.toContain("list-secret-value");
    expect(captured.stderr()).toBe("");
  });

  it("runs provider models --live against a paginated Gemini mock with auth, headers, and redacted JSON output", async () => {
    const server = await startServer({
      responses: [
        geminiPage(
          [
            {
              name: "models/gemini-z",
              displayName: "Gemini Z",
              inputTokenLimit: 1_048_576,
              supportedGenerationMethods: ["generateContent"],
              unknown_field: "ignored",
            },
            {
              name: "models/embedding-001",
              displayName: "Embedding",
              inputTokenLimit: 2_048,
              supportedGenerationMethods: ["embedContent"],
            },
            { name: "models/gemini-m" },
          ],
          "page-token-2",
        ),
        geminiPage([
          {
            name: "models/gemini-a",
            displayName: "Gemini A",
            inputTokenLimit: 100_000,
          },
        ]),
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY", {
          apiVersion: "v1beta",
          headers: { "x-trace": "yes" },
        }),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { GEMINI_API_KEY: "gemini-secret" },
    });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: "primary",
        connections: [
          {
            connection: "primary",
            adapter: "google-gemini",
            models: [
              {
                id: "embedding-001",
                displayName: "Embedding",
                contextWindow: 2_048,
              },
              {
                id: "gemini-a",
                displayName: "Gemini A",
                contextWindow: 100_000,
              },
              { id: "gemini-m" },
              {
                id: "gemini-z",
                displayName: "Gemini Z",
                contextWindow: 1_048_576,
              },
            ],
          },
        ],
      },
    });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.method).toBe("GET");
    expect(server.requests[0]?.path).toBe("/v1beta/models");
    expect(server.requests[0]?.query).toBe("pageSize=100");
    expect(server.requests[0]?.header("x-goog-api-key")).toBe("gemini-secret");
    expect(server.requests[0]?.header("authorization")).toBeUndefined();
    expect(server.requests[0]?.header("accept")).toBe("application/json");
    expect(server.requests[0]?.header("x-trace")).toBe("yes");
    expect(server.requests[1]?.method).toBe("GET");
    expect(server.requests[1]?.path).toBe("/v1beta/models");
    expect(server.requests[1]?.query).toBe(
      "pageSize=100&pageToken=page-token-2",
    );
    expect(server.requests[1]?.header("x-goog-api-key")).toBe("gemini-secret");
    expect(captured.stdout()).not.toContain("gemini-secret");
    expect(captured.stderr()).not.toContain("gemini-secret");
    expect(captured.stderr()).toBe("");
  });

  it("renders google-gemini model listing in text mode with sorted ids and metadata", async () => {
    const server = await startServer({
      responses: [
        geminiPage([
          {
            name: "models/gemini-b",
            displayName: "Gemini B",
            inputTokenLimit: 128_000,
          },
          { name: "models/gemini-a" },
        ]),
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY"),
      },
      models: {},
      roles: {},
    });
    const captured = capture({
      env: { GEMINI_API_KEY: "text-secret" },
    });

    const code = await providerModelsCommand(captured.context, "primary", {
      live: true,
    });

    expect(code).toBe(0);
    expect(captured.stdout()).toBe(
      [
        "live models:",
        "  primary (google-gemini):",
        "    gemini-a",
        '    gemini-b displayName="Gemini B" contextWindow=128000',
        "",
      ].join("\n"),
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe("/v1beta/models");
    expect(server.requests[0]?.query).toBe("pageSize=100");
    expect(server.requests[0]?.header("x-goog-api-key")).toBe("text-secret");
    expect(server.requests[0]?.header("authorization")).toBeUndefined();
    expect(captured.stdout()).not.toContain("text-secret");
  });

  it("runs provider check --live for Gemini with pagination while keeping offline runs network-free", async () => {
    const server = await startServer({
      responses: [
        geminiPage([{ name: "models/gemini-a" }], "probe-token"),
        geminiPage([{ name: "models/gemini-b" }]),
        geminiPage([{ name: "models/embedding-001" }]),
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY"),
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { GEMINI_API_KEY: "gemini-secret" };

    const offlineCheck = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(offlineCheck.context, {
        target: "main",
        capabilities: ["streaming", "modelListing"],
      }),
    ).toBe(0);
    expect(offlineCheck.fetchStub).not.toHaveBeenCalled();
    const offlineModels = capture({ env });
    expect(await providerModelsCommand(offlineModels.context, "primary")).toBe(
      0,
    );
    expect(offlineModels.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);

    const live = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(live.context, {
        target: "main",
        capabilities: ["streaming", "modelListing"],
        live: true,
      }),
    ).toBe(0);
    const envelope = JSON.parse(live.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "main",
            status: "pass",
          },
        ],
        roles: [
          {
            name: "orchestrator",
            status: "pass",
            selected: "main",
          },
        ],
      },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "config", status: "pass" }),
        expect.objectContaining({
          id: "capability:modelListing",
          status: "pass",
        }),
        {
          id: "live:models",
          status: "pass",
          detail: "Model listing reachable (2 models).",
        },
      ]),
    );
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.method).toBe("GET");
    expect(server.requests[0]?.path).toBe("/v1beta/models");
    expect(server.requests[0]?.query).toBe("pageSize=100");
    expect(server.requests[1]?.method).toBe("GET");
    expect(server.requests[1]?.path).toBe("/v1beta/models");
    expect(server.requests[1]?.query).toBe(
      "pageSize=100&pageToken=probe-token",
    );
    expect(server.requests[0]?.header("x-goog-api-key")).toBe("gemini-secret");
    expect(server.requests[1]?.header("x-goog-api-key")).toBe("gemini-secret");
    expect(live.stdout()).not.toContain("gemini-secret");
    expect(live.stderr()).not.toContain("gemini-secret");
    expect(live.stderr()).toBe("");

    const liveText = capture({ env });
    expect(
      await providerCheckCommand(liveText.context, {
        target: "main",
        capabilities: ["modelListing"],
        live: true,
      }),
    ).toBe(0);
    expect(liveText.stdout()).toContain("provider check: pass\n");
    expect(liveText.stdout()).toContain(
      "  PASS live:models: Model listing reachable (1 model).\n",
    );
    expect(liveText.stderr()).toBe("");
    expect(server.requests).toHaveLength(3);
    expect(server.requests[2]?.method).toBe("GET");
    expect(server.requests[2]?.path).toBe("/v1beta/models");
    expect(server.requests[2]?.query).toBe("pageSize=100");
    expect(server.requests[2]?.header("x-goog-api-key")).toBe("gemini-secret");
    expect(
      server.requests.every(
        (request) =>
          request.method === "GET" && request.path === "/v1beta/models",
      ),
    ).toBe(true);
  });

  it("skips Gemini live models and probe without network when GEMINI_API_KEY is missing", async () => {
    const server = await startServer({
      responses: [geminiPage([{ name: "models/gemini-a" }])],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url),
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });

    const models = capture({ outputFormat: "json" });
    expect(
      await providerModelsCommand(models.context, "primary", { live: true }),
    ).toBe(2);
    expect(models.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(JSON.parse(models.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
    expect(JSON.parse(models.stdout()).error.message).toContain(
      "GEMINI_API_KEY",
    );

    const check = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(check.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(2);
    expect(check.fetchStub).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    const envelope = JSON.parse(check.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "credential",
          status: "fail",
          detail: expect.stringContaining("GEMINI_API_KEY"),
        }),
        {
          id: "live:probe",
          status: "skip",
          detail:
            "Skipped because local configuration or credential checks failed.",
        },
      ]),
    );
  });

  it("maps Gemini live HTTP, protocol, and redirect failures to exit code 3 with redaction", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_gemini_auth" },
          body: "GEMINI_BODY_SECRET gemini-secret",
        },
        geminiPage([{ name: "models/dup" }, { name: "models/dup" }]),
        {
          status: 302,
          headers: {
            location: "https://evil.example/steal?api_key=gemini-secret",
          },
          body: "REDIRECT_BODY_SECRET gemini-secret",
        },
        {
          status: 500,
          body: "GEMINI_BODY_SECRET gemini-secret",
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY", {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        }),
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { GEMINI_API_KEY: "gemini-secret" };

    const auth = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(auth.context, "primary", { live: true }),
    ).toBe(3);
    const authEnvelope = JSON.parse(auth.stdout());
    expect(authEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_authentication", exitCode: 3 },
    });
    expect(authEnvelope.error.message).toContain("401");
    expect(authEnvelope.error.message).not.toContain("GEMINI_BODY_SECRET");
    expect(authEnvelope.error.message).not.toContain("gemini-secret");
    expect(auth.stdout()).not.toContain("gemini-secret");
    expect(auth.stderr()).not.toContain("gemini-secret");

    const duplicate = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(duplicate.context, "primary", {
        live: true,
      }),
    ).toBe(3);
    expect(JSON.parse(duplicate.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(duplicate.stdout()).not.toContain("GEMINI_BODY_SECRET");
    expect(duplicate.stdout()).not.toContain("gemini-secret");

    const redirect = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(redirect.context, "primary", {
        live: true,
      }),
    ).toBe(3);
    expect(JSON.parse(redirect.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(redirect.stdout()).not.toContain("evil.example");
    expect(redirect.stdout()).not.toContain("REDIRECT_BODY_SECRET");
    expect(redirect.stdout()).not.toContain("gemini-secret");
    expect(redirect.stderr()).not.toContain("evil.example");
    expect(redirect.stderr()).not.toContain("gemini-secret");

    const check = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(check.context, {
        target: "connection:primary",
        live: true,
      }),
    ).toBe(3);
    const checkEnvelope = JSON.parse(check.stdout());
    expect(checkEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "fail" },
    });
    const liveCheck = checkEnvelope.data.targets[0].checks.find(
      (entry: { id: string }) => entry.id === "live:probe",
    );
    expect(liveCheck).toMatchObject({
      id: "live:probe",
      status: "fail",
      failureKind: "live",
    });
    expect(liveCheck.detail).toContain("500");
    expect(check.stdout()).not.toContain("GEMINI_BODY_SECRET");
    expect(check.stdout()).not.toContain("gemini-secret");
    expect(check.stderr()).not.toContain("GEMINI_BODY_SECRET");
    expect(check.stderr()).not.toContain("gemini-secret");
    expect(server.requests).toHaveLength(4);
    expect(
      server.requests.every(
        (request) =>
          request.method === "GET" &&
          request.path === "/v1beta/models" &&
          request.query === "pageSize=100" &&
          request.header("x-goog-api-key") === "gemini-secret",
      ),
    ).toBe(true);
  });

  it("keeps local failure precedence exit code 2 over Gemini live failures", async () => {
    const server = await startServer({
      responses: [{ status: 500, body: "GEMINI_BODY_SECRET gemini-secret" }],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY", {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        }),
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
      roles: {},
    });
    const captured = capture({
      outputFormat: "json",
      env: { GEMINI_API_KEY: "gemini-secret" },
    });

    const code = await providerCheckCommand(captured.context, {
      target: "main",
      capabilities: ["promptCaching.explicitBreakpoints"],
      live: true,
    });

    expect(code).toBe(2);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope.data.status).toBe("fail");
    expect(envelope.data.targets[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "capability:promptCaching.explicitBreakpoints",
          status: "fail",
        }),
        expect.objectContaining({
          id: "live:probe",
          status: "fail",
          failureKind: "live",
        }),
      ]),
    );
    const liveCheck = envelope.data.targets[0].checks.find(
      (entry: { id: string }) => entry.id === "live:probe",
    );
    expect(liveCheck.detail).toContain("500");
    expect(captured.stdout()).not.toContain("GEMINI_BODY_SECRET");
    expect(captured.stdout()).not.toContain("gemini-secret");
    expect(captured.stderr()).not.toContain("gemini-secret");
    expect(server.requests).toHaveLength(1);
  });

  it("bounds Gemini live model output at 1000 entries and fails closed on overflow", async () => {
    const pageCount = 10;
    const responses = Array.from({ length: pageCount }, (_, index) =>
      geminiPage(
        geminiNumberedModels(index * 100, 100),
        index < pageCount - 1 ? `token-${index + 1}` : undefined,
      ),
    );
    const server = await startServer({
      responses: [...responses, geminiPage(geminiNumberedModels(0, 1_001))],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY"),
      },
      models: {},
      roles: {},
    });
    const env = { GEMINI_API_KEY: "bounded-secret" };

    const bounded = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(bounded.context, "primary", { live: true }),
    ).toBe(0);
    const envelope = JSON.parse(bounded.stdout());
    const models = envelope.data.connections[0].models;
    expect(models).toHaveLength(1_000);
    expect(models[0]).toEqual({ id: "model-0000" });
    expect(models[999]).toEqual({ id: "model-0999" });
    expect(server.requests).toHaveLength(pageCount);
    expect(server.requests[0]?.query).toBe("pageSize=100");
    expect(server.requests[pageCount - 1]?.query).toBe(
      "pageSize=100&pageToken=token-9",
    );
    expect(bounded.stdout()).not.toContain("bounded-secret");
    expect(bounded.stderr()).toBe("");

    const overflow = capture({ outputFormat: "json", env });
    expect(
      await providerModelsCommand(overflow.context, "primary", {
        live: true,
      }),
    ).toBe(3);
    const overflowEnvelope = JSON.parse(overflow.stdout());
    expect(overflowEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "provider_protocol", exitCode: 3 },
    });
    expect(overflowEnvelope.error.message).toContain("1000");
    expect(overflow.stdout()).not.toContain("bounded-secret");
    expect(overflow.stderr()).not.toContain("bounded-secret");
    expect(server.requests).toHaveLength(pageCount + 1);
    expect(server.requests[pageCount]?.query).toBe("pageSize=100");
  });

  it("fails closed on Gemini model-list protocol and redirect failures through provider check", async () => {
    const server = await startServer({
      responses: [
        geminiPage([{ name: "models/dup" }, { name: "models/dup" }]),
        {
          status: 302,
          headers: {
            location: "https://evil.example/steal?api_key=gemini-secret",
          },
          body: "REDIRECT_BODY_SECRET gemini-secret",
        },
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(server.url, "GEMINI_API_KEY", {
          retry: { maxAttempts: 1, baseDelayMs: 0 },
        }),
      },
      models: {
        main: { connection: "primary", model: "gemini-test" },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    const env = { GEMINI_API_KEY: "gemini-secret" };

    for (const expected of [
      { detail: /duplicate model ids/i },
      { detail: /redirect|302/i },
    ]) {
      const captured = capture({ outputFormat: "json", env });
      const code = await providerCheckCommand(captured.context, {
        target: "connection:primary",
        live: true,
      });
      expect(code).toBe(3);
      const envelope = JSON.parse(captured.stdout());
      expect(envelope).toMatchObject({
        schemaVersion: 1,
        ok: true,
        data: { status: "fail" },
      });
      const liveCheck = envelope.data.targets[0].checks.find(
        (entry: { id: string }) => entry.id === "live:probe",
      );
      expect(liveCheck).toMatchObject({
        id: "live:probe",
        status: "fail",
        failureKind: "live",
      });
      expect(liveCheck.detail).toMatch(expected.detail);
      for (const forbidden of [
        "GEMINI_BODY_SECRET",
        "REDIRECT_BODY_SECRET",
        "gemini-secret",
        "evil.example",
      ]) {
        expect(captured.stdout(), forbidden).not.toContain(forbidden);
        expect(captured.stderr(), forbidden).not.toContain(forbidden);
      }
      expect(captured.fetchStub).toHaveBeenCalledTimes(1);
    }
    expect(server.requests).toHaveLength(2);
    expect(
      server.requests.every(
        (request) =>
          request.method === "GET" &&
          request.path === "/v1beta/models" &&
          request.query === "pageSize=100" &&
          request.header("x-goog-api-key") === "gemini-secret",
      ),
    ).toBe(true);
  });

  it("orders multi-connection Gemini model listings deterministically", async () => {
    const primary = await startServer({
      responses: [
        geminiPage([{ name: "models/gemini-b" }, { name: "models/gemini-a" }]),
      ],
    });
    const secondary = await startServer({
      responses: [
        geminiPage([
          { name: "models/embedding-z" },
          { name: "models/embedding-a" },
        ]),
      ],
    });
    await writeProjectConfig({
      providers: {
        primary: geminiProviderEntry(primary.url, "GEMINI_PRIMARY_KEY"),
        secondary: geminiProviderEntry(secondary.url, "GEMINI_SECONDARY_KEY"),
      },
      models: {},
      roles: {},
    });
    const events: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      events.push(`start:${url}`);
      try {
        return await globalThis.fetch(input, init);
      } finally {
        events.push(`end:${url}`);
      }
    };
    const captured = capture({
      outputFormat: "json",
      env: {
        GEMINI_PRIMARY_KEY: "primary-gemini-secret",
        GEMINI_SECONDARY_KEY: "secondary-gemini-secret",
      },
      fetchImpl,
    });

    const code = await providerModelsCommand(captured.context, undefined, {
      live: true,
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: null,
        connections: [
          {
            connection: "primary",
            adapter: "google-gemini",
            models: [{ id: "gemini-a" }, { id: "gemini-b" }],
          },
          {
            connection: "secondary",
            adapter: "google-gemini",
            models: [{ id: "embedding-a" }, { id: "embedding-z" }],
          },
        ],
      },
    });
    expect(events).toEqual([
      `start:${primary.url}/v1beta/models?pageSize=100`,
      `end:${primary.url}/v1beta/models?pageSize=100`,
      `start:${secondary.url}/v1beta/models?pageSize=100`,
      `end:${secondary.url}/v1beta/models?pageSize=100`,
    ]);
    expect(primary.requests[0]?.header("x-goog-api-key")).toBe(
      "primary-gemini-secret",
    );
    expect(secondary.requests[0]?.header("x-goog-api-key")).toBe(
      "secondary-gemini-secret",
    );
    expect(captured.stdout()).not.toContain("primary-gemini-secret");
    expect(captured.stdout()).not.toContain("secondary-gemini-secret");
    expect(captured.stderr()).toBe("");
  });
});
