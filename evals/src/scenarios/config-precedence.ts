import assert from "node:assert/strict";
import path from "node:path";
import { ConfigError } from "@mini-agent/core";
import { loadConfig } from "../../../apps/cli/src/config.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Proves configuration layers in order: global file, project file, environment,
 * then CLI overrides. An invalid file fails with a readable error that names
 * the offending key.
 */
export const configPrecedenceScenario: EvalScenario = {
  name: "config-precedence",
  fixture: "config-project",
  async run({ workspace }) {
    const globalConfigPath = path.join(workspace, "global-config.json");
    const projectConfigPath = path.join(workspace, "project-config.json");
    const invalidConfigPath = path.join(workspace, "invalid-config.json");
    const environment = {
      MINI_AGENT_PERMISSION_MODE: "auto",
      MINI_AGENT_MAX_STEPS: "30",
    };

    const fileLayer = await loadConfig({
      cwd: workspace,
      env: {},
      globalConfigPath,
      projectConfigPath,
    });
    assert.equal(fileLayer.config.maxSteps, 20);
    assert.equal(fileLayer.config.permissions, "plan");
    assert.equal(fileLayer.config.models.main?.model, "project-model");
    assert.equal(
      fileLayer.config.providers.main?.baseURL,
      "https://global.example/v1",
    );
    assert.deepEqual(fileLayer.sources, [globalConfigPath, projectConfigPath]);

    const environmentLayer = await loadConfig({
      cwd: workspace,
      env: environment,
      globalConfigPath,
      projectConfigPath,
    });
    assert.equal(environmentLayer.config.maxSteps, 30);
    assert.equal(environmentLayer.config.permissions, "auto");
    assert.equal(environmentLayer.config.models.main?.model, "project-model");

    const cliLayer = await loadConfig({
      cwd: workspace,
      env: environment,
      globalConfigPath,
      projectConfigPath,
      overrides: { maxSteps: 40 },
    });
    assert.equal(cliLayer.config.maxSteps, 40);
    assert.equal(cliLayer.config.permissions, "auto");
    assert.equal(cliLayer.config.models.main?.model, "project-model");
    assert.equal(
      cliLayer.config.providers.main?.baseURL,
      "https://global.example/v1",
    );

    let invalid: unknown;
    try {
      await loadConfig({
        cwd: workspace,
        env: {},
        globalConfigPath,
        projectConfigPath: invalidConfigPath,
      });
    } catch (error) {
      invalid = error;
    }

    if (!(invalid instanceof ConfigError)) {
      throw new Error("Expected invalid configuration to raise ConfigError.");
    }
    assert.match(invalid.message, /Invalid configuration/i);
    assert.match(invalid.message, /maxSteps/);
  },
};
