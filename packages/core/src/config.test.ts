import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resolveApiKey, resolveModelProfile } from "./config.js";
import { ConfigError } from "./errors.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-config-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("layers global, project, environment, and flag overrides", async () => {
    const globalPath = path.join(root, "global.json");
    const projectPath = path.join(root, "project.json");

    await writeFile(
      globalPath,
      JSON.stringify({
        models: {
          main: {
            baseURL: "https://global.example/v1",
            model: "global-model",
          },
        },
        maxSteps: 10,
        permissions: "ask",
      }),
    );
    await writeFile(
      projectPath,
      JSON.stringify({
        models: { main: { model: "project-model" } },
        maxSteps: 20,
        roles: { orchestrator: "main" },
      }),
    );

    const { config, sources } = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_PERMISSION_MODE: "auto",
        MINI_AGENT_MAX_STEPS: "30",
      },
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
      overrides: { maxSteps: 40 },
    });

    expect(sources).toEqual([globalPath, projectPath]);
    expect(config.maxSteps).toBe(40);
    expect(config.permissions).toBe("auto");
    expect(config.models.main?.baseURL).toBe("https://global.example/v1");
    expect(config.models.main?.model).toBe("project-model");
  });

  it("synthesizes a main profile from environment variables", async () => {
    const { config } = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_BASE_URL: "https://env.example/v1",
        MINI_AGENT_MODEL: "env-model",
      },
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: path.join(root, "missing-project.json"),
    });

    expect(config.models.main).toMatchObject({
      provider: "openai-compatible",
      baseURL: "https://env.example/v1",
      model: "env-model",
      apiKeyEnv: "MINI_AGENT_API_KEY",
    });
  });

  it("reports invalid configuration readably", async () => {
    const projectPath = path.join(root, "project.json");
    await writeFile(projectPath, JSON.stringify({ maxSteps: 0 }));

    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: path.join(root, "missing-global.json"),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(ConfigError);
  });
});

describe("resolveModelProfile", () => {
  it("uses the orchestrator role by default", async () => {
    const { config } = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_BASE_URL: "https://env.example/v1",
        MINI_AGENT_MODEL: "env-model",
      },
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: path.join(root, "missing-project.json"),
    });
    config.roles.orchestrator = "main";

    const resolved = resolveModelProfile(config);
    expect(resolved.profileName).toBe("main");
    expect(resolved.profile.model).toBe("env-model");
  });

  it("fails clearly for unknown profiles", async () => {
    const { config } = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: path.join(root, "missing-project.json"),
    });

    expect(() => resolveModelProfile(config, "nope")).toThrow(ConfigError);
  });
});

describe("resolveApiKey", () => {
  it("reads the configured environment variable", () => {
    const profile = {
      provider: "openai-compatible" as const,
      baseURL: "https://example/v1",
      model: "m",
      apiKeyEnv: "DEEPSEEK_API_KEY",
    };

    expect(resolveApiKey(profile, { DEEPSEEK_API_KEY: "secret" })).toBe(
      "secret",
    );
    expect(() => resolveApiKey(profile, {})).toThrow(/DEEPSEEK_API_KEY/);
  });
});
