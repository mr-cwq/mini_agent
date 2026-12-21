import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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

function captureProgram() {
  let stdout = "";
  let stderr = "";
  const program = new Command()
    .name("mini-agent")
    .option("--output-format <format>", "text | json", "text");
  registerProviderCommands(program, {
    contextFactory: (defaults) =>
      createProviderCliContext({
        ...defaults,
        cwd: root,
        env: {},
        configPaths: { globalConfigPath, projectConfigPath },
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
  it("registers the provider command group with migrate and shared output format", () => {
    const program = new Command()
      .name("mini-agent")
      .option("--output-format <format>", "text | json", "text");
    registerProviderCommands(program);

    const provider = program.commands.find(
      (command) => command.name() === "provider",
    );
    expect(provider?.commands.map((command) => command.name())).toEqual([
      "migrate",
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
