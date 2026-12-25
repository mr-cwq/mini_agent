import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProviderCliContext,
  type ProviderCliContextOverrides,
} from "./provider-cli.js";
import { createNodeProviderCliFilePort } from "./provider-cli-files.js";
import {
  PROVIDER_MIGRATE_SCOPES,
  parseProviderMigrateScope,
  providerMigrateCommand,
} from "./provider-migrate.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-migrate-"));
  projectConfigPath = path.join(root, "project", ".mini-agent", "config.json");
  globalConfigPath = path.join(
    root,
    "home",
    ".config",
    "mini-agent",
    "config.json",
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeConfigFile(
  filePath: string,
  content: string | object,
  options: { mode?: number } = {},
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    typeof content === "string"
      ? content
      : `${JSON.stringify(content, null, 2)}\n`,
    "utf8",
  );
  // Windows has no POSIX file-mode semantics (see CONTRIBUTING.md Supported platforms).
  if (options.mode !== undefined && process.platform !== "win32") {
    await chmod(filePath, options.mode);
  }
}

function makeContext(
  outputFormat: "text" | "json",
  overrides: ProviderCliContextOverrides = {},
) {
  let stdout = "";
  let stderr = "";
  const context = createProviderCliContext({
    cwd: root,
    env: {},
    configPaths: { globalConfigPath, projectConfigPath },
    outputFormat,
    ...overrides,
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
  });
  return { context, stdout: () => stdout, stderr: () => stderr };
}

const LEGACY_DOCUMENT = {
  maxSteps: 20,
  permissions: "ask",
  models: {
    main: {
      baseURL: "https://example.com/v1/",
      model: "legacy-model",
      contextWindow: 32_000,
    },
  },
  roles: { orchestrator: "main" },
};

const CANONICAL_DOCUMENT = {
  maxSteps: 20,
  permissions: "ask",
  providers: {
    main: {
      adapter: "openai-compatible",
      baseURL: "https://example.com/v1",
    },
  },
  models: {
    main: {
      connection: "main",
      model: "legacy-model",
      contextWindow: 32_000,
    },
  },
  roles: { orchestrator: { candidates: ["main"] } },
};

async function listTempFiles(filePath: string): Promise<string[]> {
  const entries = await readdir(path.dirname(filePath));
  return entries.filter((entry) => entry.endsWith(".tmp"));
}

describe("provider migrate command", () => {
  it("defaults to the project scope, prints the canonical document, routes warnings to stderr, and leaves the file untouched", async () => {
    await writeConfigFile(projectConfigPath, LEGACY_DOCUMENT);
    await writeConfigFile(globalConfigPath, {
      providers: {
        global: {
          adapter: "openai-compatible",
          baseURL: "https://global.example/v1",
        },
      },
    });
    const before = await readFile(projectConfigPath, "utf8");
    const captured = makeContext("text");

    const code = await providerMigrateCommand(captured.context, {});

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual(CANONICAL_DOCUMENT);
    expect(captured.stderr()).toContain(
      "[warning] legacy_profile_normalized at models.main:",
    );
    expect(captured.stderr()).toContain(
      "[warning] legacy_role_normalized at roles.orchestrator:",
    );
    expect(captured.stdout()).not.toContain("[warning]");
    expect(await readFile(projectConfigPath, "utf8")).toBe(before);
    expect(await listTempFiles(projectConfigPath)).toEqual([]);
  });

  it("supports the global scope and selects only that file", async () => {
    await writeConfigFile(projectConfigPath, LEGACY_DOCUMENT);
    await writeConfigFile(globalConfigPath, {
      models: {
        global: {
          baseURL: "https://global.example/v1",
          model: "global-model",
        },
      },
    });
    const projectBefore = await readFile(projectConfigPath, "utf8");
    const captured = makeContext("text");

    const code = await providerMigrateCommand(captured.context, {
      scope: "global",
    });

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      providers: {
        global: {
          adapter: "openai-compatible",
          baseURL: "https://global.example/v1",
        },
      },
      models: { global: { connection: "global", model: "global-model" } },
    });
    expect(await readFile(projectConfigPath, "utf8")).toBe(projectBefore);
  });

  it("writes the selected file atomically with --write, preserves non-provider keys and mode, and is idempotent", async () => {
    await writeConfigFile(projectConfigPath, LEGACY_DOCUMENT, { mode: 0o640 });
    await writeConfigFile(globalConfigPath, LEGACY_DOCUMENT);
    const globalBefore = await readFile(globalConfigPath, "utf8");
    const captured = makeContext("text");

    const firstCode = await providerMigrateCommand(captured.context, {
      write: true,
    });

    expect(firstCode).toBe(0);
    expect(await readFile(projectConfigPath, "utf8")).toBe(
      `${JSON.stringify(CANONICAL_DOCUMENT, null, 2)}\n`,
    );
    expect(captured.stdout()).toContain(projectConfigPath);
    expect(captured.stdout()).toMatch(/wrote|updated/i);
    expect(captured.stderr()).toContain("legacy_profile_normalized");
    // Windows has no POSIX file-mode semantics (see CONTRIBUTING.md Supported platforms).
    if (process.platform !== "win32") {
      expect((await stat(projectConfigPath)).mode & 0o777).toBe(0o640);
    }
    expect(await listTempFiles(projectConfigPath)).toEqual([]);
    expect(await readFile(globalConfigPath, "utf8")).toBe(globalBefore);

    let writes = 0;
    const delegate = createNodeProviderCliFilePort();
    const files = {
      readTextFile: delegate.readTextFile,
      readBoundedTextFile: delegate.readBoundedTextFile,
      atomicReplaceTextFile: async (filePath: string, content: string) => {
        writes += 1;
        await delegate.atomicReplaceTextFile(filePath, content);
      },
      preflightDownloadDestination: delegate.preflightDownloadDestination,
      writeExclusiveDownloadFiles: delegate.writeExclusiveDownloadFiles,
    };
    const second = makeContext("text", { files });
    const secondCode = await providerMigrateCommand(second.context, {
      write: true,
    });

    expect(secondCode).toBe(0);
    expect(writes).toBe(0);
    expect(second.stdout()).toContain("already canonical");
    expect(second.stdout()).not.toContain("wrote");
    expect(await readFile(projectConfigPath, "utf8")).toBe(
      `${JSON.stringify(CANONICAL_DOCUMENT, null, 2)}\n`,
    );
  });

  it("emits schema-versioned JSON results with warnings only on stderr", async () => {
    await writeConfigFile(projectConfigPath, LEGACY_DOCUMENT);
    const captured = makeContext("json");

    const code = await providerMigrateCommand(captured.context, {});

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        scope: "project",
        path: projectConfigPath,
        write: false,
        changed: true,
        written: false,
        document: CANONICAL_DOCUMENT,
      },
    });
    expect(captured.stderr()).toContain("legacy_profile_normalized");
    expect(captured.stderr()).toContain("legacy_role_normalized");
  });

  it("does not bake environment aliases into the file or read credentials/network ports", async () => {
    await writeConfigFile(projectConfigPath, {
      models: {
        main: {
          baseURL: "https://file.example/v1",
          model: "file-model",
        },
      },
    });
    let credentialCalls = 0;
    let fetchCalls = 0;
    const captured = makeContext("text", {
      env: {
        MINI_AGENT_BASE_URL: "https://env.example/v1",
        MINI_AGENT_MODEL: "env-model",
        MINI_AGENT_API_KEY_ENV: "ENV_KEY",
        SOME_API_KEY: "secret-value-that-must-not-appear",
      },
      credentials: {
        async resolve() {
          credentialCalls += 1;
          return "secret";
        },
        async resolveWithSource() {
          credentialCalls += 1;
          return {
            value: "secret",
            source: { kind: "keychain" as const },
          };
        },
        async status() {
          credentialCalls += 1;
          return { source: "none" as const, keychain: "missing" as const };
        },
        async set() {
          credentialCalls += 1;
        },
        async delete() {
          credentialCalls += 1;
          return "absent" as const;
        },
      },
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("network must not be called");
      },
    });

    const code = await providerMigrateCommand(captured.context, {
      write: true,
    });

    expect(code).toBe(0);
    const written = JSON.parse(
      await readFile(projectConfigPath, "utf8"),
    ) as Record<string, unknown>;
    expect(written).toEqual({
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://file.example/v1",
        },
      },
      models: { main: { connection: "main", model: "file-model" } },
    });
    expect(captured.stdout()).not.toContain("env.example");
    expect(captured.stdout()).not.toContain("env-model");
    expect(captured.stdout()).not.toContain("ENV_KEY");
    expect(captured.stdout()).not.toContain("secret-value");
    expect(captured.stderr()).not.toContain("legacy_env_normalized");
    expect(credentialCalls).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  it("resolves the default project config path from cwd", async () => {
    const defaultProjectPath = path.join(root, ".mini-agent", "config.json");
    await writeConfigFile(defaultProjectPath, LEGACY_DOCUMENT);
    let stdout = "";
    let stderr = "";
    const context = createProviderCliContext({
      cwd: root,
      env: {},
      outputFormat: "json",
      io: {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
    });

    const code = await providerMigrateCommand(context, {});

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        scope: "project",
        path: defaultProjectPath,
        document: CANONICAL_DOCUMENT,
      },
    });
    expect(stderr).toContain("legacy_profile_normalized");
  });

  it("preserves budget alongside canonicalized provider sections", async () => {
    const document = {
      budget: { maxTokens: 1_000, maxCostMicros: 500, currency: "USD" },
      ...LEGACY_DOCUMENT,
    };
    await writeConfigFile(projectConfigPath, document);
    const captured = makeContext("text");

    const code = await providerMigrateCommand(captured.context, {});

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      maxSteps: CANONICAL_DOCUMENT.maxSteps,
      permissions: CANONICAL_DOCUMENT.permissions,
      budget: document.budget,
      providers: CANONICAL_DOCUMENT.providers,
      models: CANONICAL_DOCUMENT.models,
      roles: CANONICAL_DOCUMENT.roles,
    });
    expect(captured.stderr()).toContain("legacy_profile_normalized");
  });

  it("preserves app keys on files without provider sections and treats them as already canonical", async () => {
    const document = {
      maxSteps: 12,
      permissions: "auto",
      compaction: { threshold: 0.5, keepMessages: 4 },
      budget: { maxTokens: 1_000, currency: "USD" },
    };
    await writeConfigFile(projectConfigPath, document);
    let writes = 0;
    const delegate = createNodeProviderCliFilePort();
    const files = {
      readTextFile: delegate.readTextFile,
      readBoundedTextFile: delegate.readBoundedTextFile,
      atomicReplaceTextFile: async (filePath: string, content: string) => {
        writes += 1;
        await delegate.atomicReplaceTextFile(filePath, content);
      },
      preflightDownloadDestination: delegate.preflightDownloadDestination,
      writeExclusiveDownloadFiles: delegate.writeExclusiveDownloadFiles,
    };
    const captured = makeContext("text", { files });

    const code = await providerMigrateCommand(captured.context, {
      write: true,
    });

    expect(code).toBe(0);
    expect(writes).toBe(0);
    expect(JSON.parse(await readFile(projectConfigPath, "utf8"))).toEqual(
      document,
    );
    expect(captured.stdout()).toContain("already canonical");
  });
});

describe("provider migrate failures", () => {
  it("reports missing files with exit code 2 and never writes", async () => {
    const captured = makeContext("text");

    const code = await providerMigrateCommand(captured.context, {
      write: true,
    });

    expect(code).toBe(2);
    expect(captured.stdout()).toBe("");
    expect(captured.stderr()).toContain("Configuration file not found");
    expect(captured.stderr()).toContain(projectConfigPath);
  });

  it("reports invalid JSON with exit code 2 without echoing file contents", async () => {
    const secret = "plain-secret-value-without-pattern";
    await writeConfigFile(projectConfigPath, `{not json "${secret}"`);
    const captured = makeContext("json");

    const code = await providerMigrateCommand(captured.context, {
      write: true,
    });

    expect(code).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: {
        code: "config_invalid",
        exitCode: 2,
      },
    });
    expect(captured.stdout()).not.toContain(secret);
    expect(captured.stderr()).toBe("");
    expect(await readFile(projectConfigPath, "utf8")).toContain(secret);
  });

  it("rejects conflicting and invalid documents with exit code 2 and leaves files untouched", async () => {
    const conflicting = {
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
        },
      },
      models: {
        main: {
          connection: "main",
          baseURL: "https://example.com/v1",
          model: "m",
        },
      },
    };
    await writeConfigFile(projectConfigPath, conflicting);
    const conflictingBefore = await readFile(projectConfigPath, "utf8");
    const conflict = makeContext("text");

    const conflictCode = await providerMigrateCommand(conflict.context, {
      write: true,
    });

    expect(conflictCode).toBe(2);
    expect(conflict.stderr()).toContain("models.main.baseURL");
    expect(await readFile(projectConfigPath, "utf8")).toBe(conflictingBefore);
    expect(await listTempFiles(projectConfigPath)).toEqual([]);

    const invalidApp = { permissions: "bogus", maxSteps: 10 };
    await writeConfigFile(projectConfigPath, invalidApp);
    const invalidBefore = await readFile(projectConfigPath, "utf8");
    const invalid = makeContext("text");

    const invalidCode = await providerMigrateCommand(invalid.context, {
      write: true,
    });

    expect(invalidCode).toBe(2);
    expect(invalid.stderr()).toContain("permissions");
    expect(await readFile(projectConfigPath, "utf8")).toBe(invalidBefore);
  });

  it("rejects invalid scopes with exit code 2 before touching files", async () => {
    await writeConfigFile(projectConfigPath, LEGACY_DOCUMENT);
    const before = await readFile(projectConfigPath, "utf8");
    const captured = makeContext("json");

    const code = await providerMigrateCommand(captured.context, {
      scope: "user",
      write: true,
    });

    expect(code).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });
    expect(await readFile(projectConfigPath, "utf8")).toBe(before);
  });

  it("leaves the original file intact and removes temp files when atomic replacement fails", async () => {
    await writeConfigFile(projectConfigPath, LEGACY_DOCUMENT);
    const before = await readFile(projectConfigPath, "utf8");
    const tempPath = path.join(
      path.dirname(projectConfigPath),
      ".config.json.failed.tmp",
    );
    const files = createNodeProviderCliFilePort({
      createTempPath: () => tempPath,
      rename: async () => {
        const error = new Error("rename failed") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      },
    });
    const captured = makeContext("json", { files });

    const code = await providerMigrateCommand(captured.context, {
      write: true,
    });

    expect(code).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: {
        code: "config_write_failed",
        message: expect.stringContaining("rename failed"),
        exitCode: 2,
      },
    });
    expect(await readFile(projectConfigPath, "utf8")).toBe(before);
    expect(await listTempFiles(projectConfigPath)).toEqual([]);
  });

  it("maps non-missing read failures to config_read_failed with exit code 2", async () => {
    const captured = makeContext("text", {
      files: {
        readTextFile: async () => {
          const error = new Error("permission denied") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        },
        readBoundedTextFile: async () => "",
        atomicReplaceTextFile: async () => undefined,
        preflightDownloadDestination: async () => undefined,
        writeExclusiveDownloadFiles: async () => undefined,
      },
    });

    const code = await providerMigrateCommand(captured.context, {});

    expect(code).toBe(2);
    expect(captured.stderr()).toContain("config_read_failed");
  });

  it("parses known scopes and rejects others", () => {
    expect(PROVIDER_MIGRATE_SCOPES).toEqual(["project", "global"]);
    expect(parseProviderMigrateScope(undefined)).toBe("project");
    expect(parseProviderMigrateScope("project")).toBe("project");
    expect(parseProviderMigrateScope("global")).toBe("global");
    expect(() => parseProviderMigrateScope("bogus")).toThrow(/Invalid scope/);
  });
});
