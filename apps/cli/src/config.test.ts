import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConfigError } from "@mini-agent/core";
import { DEFAULT_PROVIDER_EXECUTION_POLICY } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, mergeConfigObjects } from "./config.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-cli-config-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeJson(name: string, value: unknown): Promise<string> {
  const filePath = path.join(root, name);
  await writeFile(filePath, JSON.stringify(value), "utf8");
  return filePath;
}

function globalMissing(): string {
  return path.join(root, "missing-global.json");
}

function projectMissing(): string {
  return path.join(root, "missing-project.json");
}

describe("loadConfig combined layers", () => {
  it("layers canonical provider sections globally and project-wise and keeps full policy", async () => {
    const globalPath = await writeJson("global.json", {
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://global.example/v1/",
          apiKeyEnv: "PRIMARY_KEY",
          headers: { "X-Global": "yes" },
          timeouts: { headersTimeoutMs: 100 },
        },
      },
      models: {
        main: { connection: "primary", model: "global-model" },
      },
      maxSteps: 10,
      permissions: "ask",
    });
    const projectPath = await writeJson("project.json", {
      providers: {
        primary: {
          headers: { "X-Project": "yes" },
          retry: { maxAttempts: 5 },
          limits: { rateLimit: null },
        },
      },
      models: {
        main: { contextWindow: 32_000 },
      },
      roles: {
        orchestrator: { candidates: ["main"], require: ["streaming"] },
      },
      maxSteps: 20,
    });

    const { config, sources, warnings } = await loadConfig({
      cwd: root,
      env: { MINI_AGENT_PERMISSION_MODE: "auto" },
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
      overrides: { maxSteps: 30 },
    });

    expect(sources).toEqual([globalPath, projectPath]);
    expect(warnings).toEqual([]);
    expect(config.maxSteps).toBe(30);
    expect(config.permissions).toBe("auto");
    expect(config.providers.primary).toMatchObject({
      adapter: "openai-compatible",
      baseURL: "https://global.example/v1",
      apiKeyEnv: "PRIMARY_KEY",
      headers: { "X-Global": "yes", "X-Project": "yes" },
      timeouts: {
        headersTimeoutMs: 100,
        idleTimeoutMs: DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts.idleTimeoutMs,
        totalTimeoutMs:
          DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts.totalTimeoutMs,
      },
      retry: {
        maxAttempts: 5,
        baseDelayMs: DEFAULT_PROVIDER_EXECUTION_POLICY.retry.baseDelayMs,
        maxDelayMs: DEFAULT_PROVIDER_EXECUTION_POLICY.retry.maxDelayMs,
        maxRetryAfterMs:
          DEFAULT_PROVIDER_EXECUTION_POLICY.retry.maxRetryAfterMs,
      },
      limits: {
        maxConcurrent: DEFAULT_PROVIDER_EXECUTION_POLICY.limits.maxConcurrent,
        maxQueued: DEFAULT_PROVIDER_EXECUTION_POLICY.limits.maxQueued,
        rateLimit: null,
      },
    });
    expect(config.models.main).toEqual({
      connection: "primary",
      model: "global-model",
      contextWindow: 32_000,
    });
    expect(config.roles.orchestrator).toEqual({
      candidates: ["main"],
      require: ["streaming"],
    });
  });

  it("layers budget configuration and applies budget env aliases", async () => {
    const globalPath = await writeJson("global-budget.json", {
      budget: { maxTokens: 1_000, currency: "EUR" },
      maxSteps: 10,
    });
    const projectPath = await writeJson("project-budget.json", {
      budget: { maxCostMicros: 2_000, currency: "USD" },
    });

    const { config } = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_BUDGET_MAX_TOKENS: "5000",
        MINI_AGENT_BUDGET_MAX_COST_MICROS: "7000",
        MINI_AGENT_BUDGET_CURRENCY: "USD",
      },
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
    });

    expect(config.budget).toEqual({
      maxTokens: 5_000,
      maxCostMicros: 7_000,
      currency: "USD",
    });
  });

  it("rejects invalid budget combinations with paths", async () => {
    const projectPath = await writeJson("invalid-budget.json", {
      budget: { maxCostMicros: 100 },
    });

    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: globalMissing(),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(/budget\.currency/);
  });

  it("normalizes legacy global/project files with warnings while preserving overrides", async () => {
    const globalPath = await writeJson("global.json", {
      models: {
        main: {
          baseURL: "https://global.example/v1",
          model: "global-model",
        },
      },
      maxSteps: 10,
      permissions: "ask",
    });
    const projectPath = await writeJson("project.json", {
      models: { main: { model: "project-model" } },
      roles: { orchestrator: "main" },
      maxSteps: 20,
    });

    const { config, warnings } = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
    });

    expect(config.maxSteps).toBe(20);
    expect(config.permissions).toBe("ask");
    expect(config.providers.main).toMatchObject({
      adapter: "openai-compatible",
      baseURL: "https://global.example/v1",
      apiKeyEnv: "MINI_AGENT_API_KEY",
    });
    expect(config.models.main).toEqual({
      connection: "main",
      model: "project-model",
    });
    expect(config.roles.orchestrator).toEqual({ candidates: ["main"] });
    expect(warnings.map((warning) => warning.code).sort()).toEqual([
      "legacy_profile_normalized",
      "legacy_role_normalized",
    ]);
  });

  it("applies legacy MINI_AGENT_* aliases when no config files exist", async () => {
    const { config, warnings } = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_BASE_URL: "https://env.example/v1",
        MINI_AGENT_MODEL: "env-model",
        MINI_AGENT_API_KEY_ENV: "ENV_KEY",
      },
      globalConfigPath: globalMissing(),
      projectConfigPath: projectMissing(),
    });

    expect(config.providers.main).toMatchObject({
      baseURL: "https://env.example/v1",
      apiKeyEnv: "ENV_KEY",
    });
    expect(config.models.main).toMatchObject({
      connection: "main",
      model: "env-model",
    });
    expect(warnings.map((warning) => warning.code)).toContain(
      "legacy_env_normalized",
    );
    expect(warnings.map((warning) => warning.code)).toContain(
      "legacy_profile_normalized",
    );
  });

  it("fails closed for type conflicts, unknown top-level keys, and invalid JSON", async () => {
    const conflictGlobal = await writeJson("conflict-global.json", {
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://example.com",
        },
      },
      maxSteps: 10,
    });
    const conflictProject = await writeJson("conflict-project.json", {
      providers: "not-an-object",
    });
    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: conflictGlobal,
        projectConfigPath: conflictProject,
      }),
    ).rejects.toThrow(/type conflict at providers/i);

    const unknown = await writeJson("unknown.json", { mystery: true });
    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: unknown,
        projectConfigPath: projectMissing(),
      }),
    ).rejects.toThrow(/mystery/);

    const invalidJson = path.join(root, "invalid.json");
    const secret = "plain-secret-value-without-pattern";
    await writeFile(invalidJson, `{not json "${secret}"`, "utf8");
    const syntaxError = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: globalMissing(),
      projectConfigPath: invalidJson,
    }).catch((error: unknown) => error);
    expect(syntaxError).toBeInstanceOf(ConfigError);
    expect((syntaxError as Error).message).not.toContain(secret);
  });

  it("rejects non-object JSON roots without echoing file contents", async () => {
    const secret = "plain-secret-root-value";
    const arrayFile = path.join(root, "array.json");
    await writeFile(arrayFile, `["${secret}"]`, "utf8");

    const error = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: globalMissing(),
      projectConfigPath: arrayFile,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(/JSON object/);
    expect((error as Error).message).not.toContain(secret);
  });

  it("fails closed when legacy inline fields meet canonical fields across layers", async () => {
    const globalPath = await writeJson("global.json", {
      models: {
        main: {
          baseURL: "https://global.example/v1",
          model: "global-model",
        },
      },
    });
    const projectPath = await writeJson("project.json", {
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://project.example/v1",
        },
      },
      models: { main: { connection: "main" } },
    });

    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: globalPath,
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(/models\.main\.baseURL/);
  });
});

describe("mergeConfigObjects", () => {
  it("merges plain objects recursively, replaces arrays, and allows null overrides", () => {
    expect(
      mergeConfigObjects(
        { a: { b: 1, c: [1, 2] }, d: { e: 1 }, n: { x: 1 } },
        { a: { b: 2, c: [3] }, d: null, n: null },
      ),
    ).toEqual({ a: { b: 2, c: [3] }, d: null, n: null });
  });

  it("rejects incompatible non-null kinds with the path", () => {
    expect(() =>
      mergeConfigObjects(
        { providers: { main: { headers: "bad" } } },
        { providers: { main: { headers: { "X-A": "1" } } } },
      ),
    ).toThrow(/type conflict at providers\.main\.headers/i);
  });
});
