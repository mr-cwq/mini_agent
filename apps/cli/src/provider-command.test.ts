import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createProviderCredentialService,
  ProviderKeychainError,
} from "@mini-agent/providers";
import { FakeProviderKeychainBackend } from "@mini-agent/providers/testing";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderCliContext } from "./provider-cli.js";
import {
  ProviderCliExitSignal,
  registerProviderCommands,
} from "./provider-command.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;
let originalExitCode: typeof process.exitCode;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-command-"));
  projectConfigPath = path.join(root, ".mini-agent", "config.json");
  globalConfigPath = path.join(root, "global-config.json");
  originalExitCode = process.exitCode;
});

afterEach(async () => {
  process.exitCode = originalExitCode;
  await rm(root, { recursive: true, force: true });
});

async function writeLegacyProject(): Promise<void> {
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(
      {
        maxSteps: 20,
        models: {
          main: {
            baseURL: "https://example.com/v1/",
            model: "legacy-model",
          },
        },
        roles: { orchestrator: "main" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function writeCanonicalProject(): Promise<void> {
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(
      {
        providers: {
          primary: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "PRIMARY_KEY",
          },
        },
        models: {
          main: { connection: "primary", model: "main-model" },
        },
        roles: {
          orchestrator: { candidates: ["main"], require: ["streaming"] },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function captureProgram(
  options: {
    env?: Record<string, string | undefined>;
    credentials?: ReturnType<typeof createProviderCredentialService>;
    input?: {
      isTTY: boolean;
      readSecret(prompt: string): Promise<string>;
      readStdin(maxBytes: number): Promise<string>;
    };
    fetch?: typeof fetch;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? {};
  const program = new Command()
    .name("mini-agent")
    .option("--output-format <format>", "text | json", "text");
  registerProviderCommands(program, {
    contextFactory: (defaults) =>
      createProviderCliContext({
        ...defaults,
        cwd: root,
        env,
        configPaths: { globalConfigPath, projectConfigPath },
        ...(options.credentials !== undefined
          ? { credentials: options.credentials }
          : {}),
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        io: {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
        },
      }),
  });
  return {
    program,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("registerProviderCommands", () => {
  it("registers the provider command group with migrate, auth, diagnostics, embed, batch, and shared output format", () => {
    const program = new Command()
      .name("mini-agent")
      .option("--output-format <format>", "text | json", "text");
    registerProviderCommands(program);

    const provider = program.commands.find(
      (command) => command.name() === "provider",
    );
    expect(provider?.commands.map((command) => command.name())).toEqual([
      "migrate",
      "auth",
      "list",
      "check",
      "models",
      "batch",
      "embed",
    ]);
    expect(provider?.options.map((option) => option.long)).toContain(
      "--output-format",
    );
    const migrate = provider?.commands.find(
      (command) => command.name() === "migrate",
    );
    expect(migrate?.options.map((option) => option.long)).toEqual([
      "--scope",
      "--write",
    ]);
    const auth = provider?.commands.find(
      (command) => command.name() === "auth",
    );
    expect(auth?.commands.map((command) => command.name())).toEqual([
      "set",
      "delete",
      "status",
    ]);
    const check = provider?.commands.find(
      (command) => command.name() === "check",
    );
    expect(check?.options.map((option) => option.long)).toEqual([
      "--capability",
      "--live",
    ]);
    const list = provider?.commands.find(
      (command) => command.name() === "list",
    );
    expect(list?.options).toEqual([]);
    const models = provider?.commands.find(
      (command) => command.name() === "models",
    );
    expect(models?.options.map((option) => option.long)).toEqual(["--live"]);
    const embed = provider?.commands.find(
      (command) => command.name() === "embed",
    );
    expect(embed?.options.map((option) => option.long)).toEqual([
      "--model",
      "--input",
      "--input-file",
      "--dimensions",
      "--user",
    ]);
    const batch = provider?.commands.find(
      (command) => command.name() === "batch",
    );
    expect(batch?.commands.map((command) => command.name())).toEqual([
      "submit",
      "status",
      "list",
      "cancel",
      "download",
    ]);
    expect(
      batch?.commands
        .find((command) => command.name() === "submit")
        ?.options.map((option) => option.long),
    ).toEqual(["--model", "--input"]);
    expect(
      batch?.commands
        .find((command) => command.name() === "status")
        ?.options.map((option) => option.long),
    ).toEqual(["--model"]);
    expect(
      batch?.commands
        .find((command) => command.name() === "list")
        ?.options.map((option) => option.long),
    ).toEqual(["--model", "--limit", "--cursor", "--after"]);
    expect(
      batch?.commands
        .find((command) => command.name() === "cancel")
        ?.options.map((option) => option.long),
    ).toEqual(["--model"]);
    expect(
      batch?.commands
        .find((command) => command.name() === "download")
        ?.options.map((option) => option.long),
    ).toEqual(["--model", "--destination", "--result-kind", "--result-id"]);
  });

  it("wires provider auth set and status through Commander with injected ports", async () => {
    await writeLegacyProject();
    const backend = new FakeProviderKeychainBackend();
    const env = {};
    const prompts: string[] = [];
    const captured = captureProgram({
      env,
      credentials: createProviderCredentialService({
        env,
        keychainBackend: backend,
      }),
      input: {
        isTTY: true,
        async readSecret(prompt: string) {
          prompts.push(prompt);
          return "top-secret-key\n";
        },
        async readStdin() {
          throw new Error("unexpected stdin read");
        },
      },
    });

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "auth",
      "set",
      "main",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { connection: "main", keychain: "stored", envOverride: false },
    });
    expect(backend.entries.get("main")).toBe("top-secret-key");
    expect(prompts[0]).toContain('"main"');
    expect(captured.stdout()).not.toContain("top-secret-key");
    expect(captured.stderr()).not.toContain("top-secret-key");

    const statusBackend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "must not touch keychain",
      ),
    });
    const statusEnv = { MINI_AGENT_API_KEY: "env-secret" };
    const status = captureProgram({
      env: statusEnv,
      credentials: createProviderCredentialService({
        env: statusEnv,
        keychainBackend: statusBackend,
      }),
    });
    await status.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "auth",
      "status",
      "main",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(status.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: "main",
        source: "env",
        envVar: "MINI_AGENT_API_KEY",
      },
    });
    expect(statusBackend.calls).toEqual([]);
    expect(status.stdout()).not.toContain("env-secret");
  });

  it("wires provider list, models, and check through Commander with repeatable capabilities", async () => {
    await writeCanonicalProject();
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "offline diagnostics must not touch keychain",
      ),
    });
    const env = { PRIMARY_KEY: "commander-secret-value" };
    const fetchStub = vi.fn(async () => {
      throw new Error("network forbidden");
    });
    const credentials = createProviderCredentialService({
      env,
      keychainBackend: backend,
    });

    const listProgram = captureProgram({
      env,
      credentials,
      fetch: fetchStub as unknown as typeof fetch,
    });
    await listProgram.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "list",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(listProgram.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connections: [
          {
            name: "primary",
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "PRIMARY_KEY",
          },
        ],
        profiles: [
          {
            name: "main",
            connection: "primary",
            model: "main-model",
          },
        ],
        roles: [
          {
            name: "orchestrator",
            candidates: ["main"],
            require: ["streaming"],
          },
        ],
      },
    });

    const modelsProgram = captureProgram({
      env,
      credentials,
      fetch: fetchStub as unknown as typeof fetch,
    });
    await modelsProgram.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "models",
      "primary",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(modelsProgram.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: "primary",
        profiles: [
          { name: "main", connection: "primary", model: "main-model" },
        ],
      },
    });

    const checkProgram = captureProgram({
      env,
      credentials,
      fetch: fetchStub as unknown as typeof fetch,
    });
    await checkProgram.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "check",
      "main",
      "--capability",
      "streaming",
      "--capability",
      "tools",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    const checkEnvelope = JSON.parse(checkProgram.stdout());
    expect(checkEnvelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "main",
            status: "pass",
            checks: [
              { id: "config", status: "pass" },
              { id: "capability:streaming", status: "pass" },
              { id: "capability:tools", status: "pass" },
              { id: "credential", status: "pass" },
            ],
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
    expect(backend.calls).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(listProgram.stdout()).not.toContain("commander-secret-value");
    expect(checkProgram.stdout()).not.toContain("commander-secret-value");
    expect(checkProgram.stderr()).not.toContain("commander-secret-value");
  });

  it("maps provider check failures to exit code 2 while keeping the JSON result envelope", async () => {
    await writeCanonicalProject();
    const env = { PRIMARY_KEY: "secret" };
    const captured = captureProgram({
      env,
      credentials: createProviderCredentialService({
        env,
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
    });

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "check",
      "main",
      "--capability",
      "tokenCounting.provider",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "fail",
        targets: [
          {
            checks: [
              { id: "config", status: "pass" },
              { id: "capability:tokenCounting.provider", status: "fail" },
              { id: "credential", status: "pass" },
            ],
          },
        ],
      },
    });
    expect(captured.stderr()).toBe("");
  });

  it("maps malformed provider check targets to exit code 2 JSON error envelopes", async () => {
    await writeCanonicalProject();
    const captured = captureProgram();

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "check",
      "not:a:target",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });
  });

  it("wires --live for provider check and models through Commander", async () => {
    await writeCanonicalProject();
    const env = { PRIMARY_KEY: "commander-live-secret" };
    const credentials = createProviderCredentialService({
      env,
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const calls: Array<{
      url: string;
      redirect: RequestInit["redirect"];
    }> = [];
    const fetchStub: typeof fetch = async (input, init) => {
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        redirect: init?.redirect,
      });
      return new Response(JSON.stringify({ data: [{ id: "live-model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const check = captureProgram({
      env,
      credentials,
      fetch: fetchStub,
    });
    await check.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "check",
      "main",
      "--live",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(check.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "main",
            checks: expect.arrayContaining([
              {
                id: "live:models",
                status: "pass",
                detail: "Model listing reachable (1 model).",
              },
            ]),
          },
        ],
      },
    });
    expect(check.stdout()).not.toContain("commander-live-secret");

    const models = captureProgram({
      env,
      credentials,
      fetch: fetchStub,
    });
    await models.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "models",
      "--live",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(models.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: null,
        connections: [
          {
            connection: "primary",
            adapter: "openai-compatible",
            models: [{ id: "live-model" }],
          },
        ],
      },
    });
    expect(calls).toEqual([
      { url: "https://example.com/v1/models", redirect: "manual" },
      { url: "https://example.com/v1/models", redirect: "manual" },
    ]);
  });

  it("wires provider embed through Commander with repeatable inputs and JSON output", async () => {
    await writeCanonicalProject();
    const env = { PRIMARY_KEY: "embed-commander-secret" };
    const credentials = createProviderCredentialService({
      env,
      keychainBackend: new FakeProviderKeychainBackend(),
    });
    const bodies: unknown[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          object: "list",
          model: "main-model",
          data: [
            { object: "embedding", index: 0, embedding: [0.1, 0.2] },
            { object: "embedding", index: 1, embedding: [0.3, 0.4] },
          ],
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const captured = captureProgram({ env, credentials, fetch: fetchStub });

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "embed",
      "--model",
      "main",
      "--input",
      "alpha",
      "--input",
      "beta",
      "--dimensions",
      "2",
      "--user",
      "user-1",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(bodies).toEqual([
      {
        model: "main-model",
        input: ["alpha", "beta"],
        encoding_format: "float",
        dimensions: 2,
        user: "user-1",
      },
    ]);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        model: "main-model",
        embeddings: [
          { index: 0, vector: [0.1, 0.2] },
          { index: 1, vector: [0.3, 0.4] },
        ],
      },
    });
    expect(captured.stdout()).not.toContain("embed-commander-secret");
    expect(captured.stderr()).toBe("");
  });

  it("maps provider embed commander parse and local validation errors to exit code 2", async () => {
    await writeCanonicalProject();
    const scenarios: Array<{ readonly args: readonly string[] }> = [
      {
        args: [
          "node",
          "mini-agent",
          "provider",
          "embed",
          "--input",
          "alpha",
          "--output-format",
          "json",
        ],
      },
      {
        args: [
          "node",
          "mini-agent",
          "provider",
          "embed",
          "--model",
          "main",
          "--input",
          "alpha",
          "--input-file",
          path.join(root, "input.txt"),
          "--output-format",
          "json",
        ],
      },
      {
        args: [
          "node",
          "mini-agent",
          "provider",
          "embed",
          "--model",
          "main",
          "--input",
          "alpha",
          "--unknown-flag",
          "--output-format",
          "json",
        ],
      },
    ];

    for (const scenario of scenarios) {
      const captured = captureProgram();
      process.exitCode = 0;
      const error = await captured.program.parseAsync([...scenario.args]).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      if (error !== undefined) {
        expect(error).toBeInstanceOf(ProviderCliExitSignal);
        expect((error as ProviderCliExitSignal).exitCode).toBe(2);
      } else {
        expect(process.exitCode).toBe(2);
      }
      expect(JSON.parse(captured.stdout())).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { exitCode: 2 },
      });
      expect(captured.stderr()).toBe("");
    }
  });

  it("runs provider migrate through Commander in text mode by default", async () => {
    await writeLegacyProject();
    const captured = captureProgram();

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "migrate",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
        },
      },
      roles: { orchestrator: { candidates: ["main"] } },
    });
    expect(captured.stderr()).toContain("legacy_profile_normalized");
  });

  it("forwards --output-format json and --write options with stable exits", async () => {
    await writeLegacyProject();
    const captured = captureProgram();

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "migrate",
      "--write",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        scope: "project",
        path: projectConfigPath,
        write: true,
        changed: true,
        written: true,
      },
    });
    expect(JSON.parse(await readFile(projectConfigPath, "utf8"))).toMatchObject(
      {
        providers: { main: { baseURL: "https://example.com/v1" } },
        models: { main: { connection: "main", model: "legacy-model" } },
      },
    );
  });

  it("maps invalid arguments to JSON error envelopes with exit code 2", async () => {
    await writeLegacyProject();
    const captured = captureProgram();

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "migrate",
      "--scope",
      "bogus",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });
    expect(captured.stderr()).toBe("");
  });

  it("wires provider auth delete through Commander without requiring config", async () => {
    const backend = new FakeProviderKeychainBackend({
      credentials: { "free-name": "stored-secret" },
    });
    const env = {};
    const captured = captureProgram({
      env,
      credentials: createProviderCredentialService({
        env,
        keychainBackend: backend,
      }),
    });

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "auth",
      "delete",
      "free-name",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { connection: "free-name", keychain: "deleted" },
    });
    expect(backend.entries.has("free-name")).toBe(false);
    expect(captured.stdout()).not.toContain("stored-secret");
  });

  it("maps Commander parse errors to exit code 2 and JSON error envelopes", async () => {
    const captured = captureProgram();

    const error = await captured.program
      .parseAsync([
        "node",
        "mini-agent",
        "provider",
        "migrate",
        "--unknown-option",
        "--output-format",
        "json",
      ])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderCliExitSignal);
    expect((error as ProviderCliExitSignal).exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });
    expect(captured.stderr()).toBe("");
  });

  it("maps missing option arguments to redacted text errors on stderr", async () => {
    const captured = captureProgram();

    const error = await captured.program
      .parseAsync(["node", "mini-agent", "provider", "migrate", "--scope"])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderCliExitSignal);
    expect((error as ProviderCliExitSignal).exitCode).toBe(2);
    expect(captured.stdout()).toBe("");
    expect(captured.stderr()).toContain(
      "mini-agent provider: [invalid_argument]",
    );
  });

  it("routes invalid output formats through the injected IO with exit code 2", async () => {
    await writeLegacyProject();
    const captured = captureProgram();

    await captured.program.parseAsync([
      "node",
      "mini-agent",
      "provider",
      "migrate",
      "--output-format",
      "xml",
    ]);

    expect(process.exitCode).toBe(2);
    expect(captured.stdout()).toBe("");
    expect(captured.stderr()).toContain(
      "mini-agent provider: [invalid_argument]",
    );
    expect(captured.stderr()).toContain("Invalid output format");
  });

  it("keeps provider help as a successful documented early exit", async () => {
    const captured = captureProgram();
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    try {
      const error = await captured.program
        .parseAsync(["node", "mini-agent", "provider", "migrate", "--help"])
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProviderCliExitSignal);
      expect((error as ProviderCliExitSignal).exitCode).toBe(0);
      expect(captured.stderr()).toBe("");
    } finally {
      write.mockRestore();
    }
  });
});
