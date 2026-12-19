import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadConfig,
  resolveApiKey,
  resolveCompactionProfile,
  resolveModelProfile,
  resolveSubagentProfile,
} from "./config.js";
import {
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
} from "./delegation/patch.js";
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

  it("applies compaction defaults and accepts per-profile context windows", async () => {
    const projectPath = path.join(root, "project.json");
    await writeFile(
      projectPath,
      JSON.stringify({
        models: {
          main: {
            baseURL: "https://example/v1",
            model: "m",
            contextWindow: 64_000,
          },
        },
        compaction: { threshold: 0.6, keepMessages: 4 },
      }),
    );

    const { config } = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: projectPath,
    });

    expect(config.models.main?.contextWindow).toBe(64_000);
    expect(config.compaction).toEqual({ threshold: 0.6, keepMessages: 4 });
  });

  it("defaults the compaction threshold and kept message count", async () => {
    const { config } = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: path.join(root, "missing-project.json"),
    });

    expect(config.compaction).toEqual({ threshold: 0.8, keepMessages: 6 });
  });

  it("defaults and layers subagent budgets", async () => {
    const defaults = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: path.join(root, "missing-project.json"),
    });
    expect(defaults.config.subagents).toEqual({
      maxTokens: 100_000,
      timeoutMs: 600_000,
    });

    const globalPath = path.join(root, "global.json");
    const projectPath = path.join(root, "project.json");
    await writeFile(
      globalPath,
      JSON.stringify({ subagents: { maxTokens: 50_000 } }),
    );
    await writeFile(
      projectPath,
      JSON.stringify({ subagents: { timeoutMs: 120_000 } }),
    );

    const layered = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_SUBAGENT_MAX_TOKENS: "25000",
        MINI_AGENT_SUBAGENT_TIMEOUT_MS: "30000",
      },
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
    });
    expect(layered.config.subagents).toEqual({
      maxTokens: 25_000,
      timeoutMs: 30_000,
    });
  });

  it("rejects invalid subagent budgets", async () => {
    const projectPath = path.join(root, "project.json");
    await writeFile(
      projectPath,
      JSON.stringify({ subagents: { maxTokens: 0, timeoutMs: -1 } }),
    );

    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: path.join(root, "missing-global.json"),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("defaults and layers the non-git implementer policy", async () => {
    const globalPath = path.join(root, "global.json");
    const missing = path.join(root, "missing.json");

    const defaults = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: missing,
      projectConfigPath: missing,
    });
    expect(defaults.config.delegation).toEqual({
      nonGitImplementers: "reject",
      graphMaxTokens: 500_000,
      graphTimeoutMs: 1_800_000,
      applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
      applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
    });

    await writeFile(
      globalPath,
      JSON.stringify({
        delegation: { nonGitImplementers: "serial-unisolated" },
      }),
    );
    const fromFile = await loadConfig({
      cwd: root,
      env: { MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS: "reject" },
      globalConfigPath: globalPath,
      projectConfigPath: missing,
    });
    expect(fromFile.config.delegation).toEqual({
      nonGitImplementers: "reject",
      graphMaxTokens: 500_000,
      graphTimeoutMs: 1_800_000,
      applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
      applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
    });

    const fromEnvironment = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS: "serial-unisolated",
      },
      globalConfigPath: missing,
      projectConfigPath: missing,
    });
    expect(fromEnvironment.config.delegation).toEqual({
      nonGitImplementers: "serial-unisolated",
      graphMaxTokens: 500_000,
      graphTimeoutMs: 1_800_000,
      applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
      applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
    });
  });

  it("defaults and layers graph budgets", async () => {
    const missing = path.join(root, "missing.json");
    const defaults = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: missing,
      projectConfigPath: missing,
    });
    expect(defaults.config.delegation).toMatchObject({
      graphMaxTokens: 500_000,
      graphTimeoutMs: 1_800_000,
    });

    const globalPath = path.join(root, "global.json");
    const projectPath = path.join(root, "project.json");
    await writeFile(
      globalPath,
      JSON.stringify({ delegation: { graphMaxTokens: 200_000 } }),
    );
    await writeFile(
      projectPath,
      JSON.stringify({ delegation: { graphTimeoutMs: 900_000 } }),
    );

    const layered = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS: "150000",
        MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS: "600000",
      },
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
    });
    expect(layered.config.delegation).toMatchObject({
      graphMaxTokens: 150_000,
      graphTimeoutMs: 600_000,
    });

    const fromFile = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: globalPath,
      projectConfigPath: projectPath,
    });
    expect(fromFile.config.delegation).toMatchObject({
      graphMaxTokens: 200_000,
      graphTimeoutMs: 900_000,
    });
  });

  it("rejects invalid graph budgets", async () => {
    const missing = path.join(root, "missing.json");

    for (const value of [0, -1, 1.5, "not-a-number"]) {
      const projectPath = path.join(root, `project-${String(value)}.json`);
      await writeFile(
        projectPath,
        JSON.stringify({ delegation: { graphMaxTokens: value } }),
      );
      await expect(
        loadConfig({
          cwd: root,
          env: {},
          globalConfigPath: missing,
          projectConfigPath: projectPath,
        }),
      ).rejects.toThrow(ConfigError);
    }

    for (const value of ["0", "-1", "1.5", "abc", "Infinity"]) {
      await expect(
        loadConfig({
          cwd: root,
          env: { MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS: value },
          globalConfigPath: missing,
          projectConfigPath: missing,
        }),
      ).rejects.toThrow(ConfigError);
    }
  });

  it("defaults and layers apply patch caps", async () => {
    const missing = path.join(root, "missing.json");
    const defaults = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: missing,
      projectConfigPath: missing,
    });
    expect(defaults.config.delegation).toMatchObject({
      applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
      applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
    });

    const projectPath = path.join(root, "project.json");
    await writeFile(
      projectPath,
      JSON.stringify({
        delegation: { applyMaxPatchBytes: 4096, applyMaxPatchFiles: 25 },
      }),
    );
    const fromFile = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: missing,
      projectConfigPath: projectPath,
    });
    expect(fromFile.config.delegation).toMatchObject({
      applyMaxPatchBytes: 4096,
      applyMaxPatchFiles: 25,
    });

    const fromEnvironment = await loadConfig({
      cwd: root,
      env: {
        MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES: "2048",
        MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES: "10",
      },
      globalConfigPath: missing,
      projectConfigPath: projectPath,
    });
    expect(fromEnvironment.config.delegation).toMatchObject({
      applyMaxPatchBytes: 2048,
      applyMaxPatchFiles: 10,
    });
  });

  it("rejects invalid apply patch caps", async () => {
    const missing = path.join(root, "missing.json");
    for (const value of [0, -1, 1.5, "not-a-number"]) {
      const projectPath = path.join(root, `apply-caps-${String(value)}.json`);
      await writeFile(
        projectPath,
        JSON.stringify({ delegation: { applyMaxPatchBytes: value } }),
      );
      await expect(
        loadConfig({
          cwd: root,
          env: {},
          globalConfigPath: missing,
          projectConfigPath: projectPath,
        }),
      ).rejects.toThrow(ConfigError);
    }
    for (const variable of [
      "MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES",
      "MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES",
    ]) {
      for (const value of ["0", "-1", "1.5", "abc", "Infinity"]) {
        await expect(
          loadConfig({
            cwd: root,
            env: { [variable]: value },
            globalConfigPath: missing,
            projectConfigPath: missing,
          }),
        ).rejects.toThrow(ConfigError);
      }
    }
  });

  it("rejects an unknown non-git implementer policy", async () => {
    const projectPath = path.join(root, "project.json");
    await writeFile(
      projectPath,
      JSON.stringify({ delegation: { nonGitImplementers: "unisolated" } }),
    );

    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: path.join(root, "missing.json"),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(ConfigError);

    await expect(
      loadConfig({
        cwd: root,
        env: { MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS: "always" },
        globalConfigPath: path.join(root, "missing.json"),
        projectConfigPath: path.join(root, "missing.json"),
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("rejects invalid context windows and compaction settings", async () => {
    const projectPath = path.join(root, "project.json");
    await writeFile(
      projectPath,
      JSON.stringify({
        models: {
          main: {
            baseURL: "https://example/v1",
            model: "m",
            contextWindow: 0,
          },
        },
        compaction: { threshold: 1.5, keepMessages: 0 },
      }),
    );

    await expect(
      loadConfig({
        cwd: root,
        env: {},
        globalConfigPath: path.join(root, "missing-global.json"),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(ConfigError);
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

  it("accepts optional cache pricing rates alongside input and output rates", async () => {
    const projectPath = path.join(root, "pricing.json");
    await writeFile(
      projectPath,
      JSON.stringify({
        models: {
          main: {
            baseURL: "https://example/v1",
            model: "m",
            pricing: {
              inputPerMillion: 0.27,
              outputPerMillion: 1.1,
              cacheReadPerMillion: 0.05,
              cacheWritePerMillion: 0.3,
              currency: "USD",
            },
          },
          legacy: {
            baseURL: "https://example/v1",
            model: "legacy-model",
            pricing: {
              inputPerMillion: 1,
              outputPerMillion: 2,
              currency: "USD",
            },
          },
        },
      }),
    );

    const { config } = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: projectPath,
    });

    expect(config.models.main?.pricing).toEqual({
      inputPerMillion: 0.27,
      outputPerMillion: 1.1,
      cacheReadPerMillion: 0.05,
      cacheWritePerMillion: 0.3,
      currency: "USD",
    });
    expect(config.models.legacy?.pricing).toEqual({
      inputPerMillion: 1,
      outputPerMillion: 2,
      currency: "USD",
    });
  });

  it.each<{ label: string; pricing: string; path: string }>([
    {
      label: "negative cache read rate",
      pricing:
        '{"inputPerMillion":1,"outputPerMillion":2,"cacheReadPerMillion":-0.01,"currency":"USD"}',
      path: "models.main.pricing.cacheReadPerMillion",
    },
    {
      label: "negative cache write rate",
      pricing:
        '{"inputPerMillion":1,"outputPerMillion":2,"cacheWritePerMillion":-0.01,"currency":"USD"}',
      path: "models.main.pricing.cacheWritePerMillion",
    },
    {
      label: "non-numeric cache read rate",
      pricing:
        '{"inputPerMillion":1,"outputPerMillion":2,"cacheReadPerMillion":"0.1","currency":"USD"}',
      path: "models.main.pricing.cacheReadPerMillion",
    },
    {
      label: "non-finite cache write rate",
      pricing:
        '{"inputPerMillion":1,"outputPerMillion":2,"cacheWritePerMillion":1e999,"currency":"USD"}',
      path: "models.main.pricing.cacheWritePerMillion",
    },
    {
      label: "negative input rate",
      pricing: '{"inputPerMillion":-1,"outputPerMillion":2,"currency":"USD"}',
      path: "models.main.pricing.inputPerMillion",
    },
    {
      label: "negative output rate",
      pricing: '{"inputPerMillion":1,"outputPerMillion":-2,"currency":"USD"}',
      path: "models.main.pricing.outputPerMillion",
    },
    {
      label: "empty currency",
      pricing: '{"inputPerMillion":1,"outputPerMillion":2,"currency":""}',
      path: "models.main.pricing.currency",
    },
  ])("rejects pricing with $label", async ({ pricing, path: expectedPath }) => {
    const projectPath = path.join(root, "bad-pricing.json");
    await writeFile(
      projectPath,
      `{"models":{"main":{"baseURL":"https://example/v1","model":"m","pricing":${pricing}}}}`,
    );

    const error = await loadConfig({
      cwd: root,
      env: {},
      globalConfigPath: path.join(root, "missing-global.json"),
      projectConfigPath: projectPath,
    }).then(
      () => {
        throw new Error("expected invalid pricing to be rejected");
      },
      (thrown: unknown) => thrown as Error,
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toContain(expectedPath);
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

describe("resolveCompactionProfile", () => {
  function configWithRoles(roles: Record<string, string>) {
    return {
      models: {
        main: {
          provider: "openai-compatible" as const,
          baseURL: "https://example/v1",
          model: "main-model",
          apiKeyEnv: "KEY",
        },
        cheap: {
          provider: "openai-compatible" as const,
          baseURL: "https://example/v1",
          model: "cheap-model",
          apiKeyEnv: "KEY",
        },
      },
      roles,
      maxSteps: 10,
      permissions: "plan" as const,
      compaction: { threshold: 0.8, keepMessages: 6 },
      subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
      delegation: {
        nonGitImplementers: "reject" as const,
        graphMaxTokens: 500_000,
        graphTimeoutMs: 1_800_000,
        applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
        applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
      },
    };
  }

  it("prefers the compact role", () => {
    expect(
      resolveCompactionProfile(
        configWithRoles({ compact: "cheap", subagent: "main" }),
      ).profileName,
    ).toBe("cheap");
  });

  it("falls back to subagent and then the orchestrator", () => {
    expect(
      resolveCompactionProfile(configWithRoles({ subagent: "cheap" }))
        .profileName,
    ).toBe("cheap");
    expect(
      resolveCompactionProfile(configWithRoles({ orchestrator: "main" }))
        .profileName,
    ).toBe("main");
  });

  it("uses the selected orchestrator when no role is configured", () => {
    expect(
      resolveCompactionProfile(configWithRoles({}), "cheap").profileName,
    ).toBe("cheap");
  });
});

describe("resolveSubagentProfile", () => {
  function configWithRoles(roles: Record<string, string>) {
    return {
      models: {
        main: {
          provider: "openai-compatible" as const,
          baseURL: "https://example/v1",
          model: "main-model",
          apiKeyEnv: "KEY",
        },
        cheap: {
          provider: "openai-compatible" as const,
          baseURL: "https://example/v1",
          model: "cheap-model",
          apiKeyEnv: "KEY",
        },
      },
      roles,
      maxSteps: 10,
      permissions: "plan" as const,
      compaction: { threshold: 0.8, keepMessages: 6 },
      subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
      delegation: {
        nonGitImplementers: "reject" as const,
        graphMaxTokens: 500_000,
        graphTimeoutMs: 1_800_000,
        applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
        applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
      },
    };
  }

  it("prefers the subagent role and otherwise uses the orchestrator", () => {
    expect(
      resolveSubagentProfile(configWithRoles({ subagent: "cheap" }))
        .profileName,
    ).toBe("cheap");
    expect(
      resolveSubagentProfile(configWithRoles({}), "main").profileName,
    ).toBe("main");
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
