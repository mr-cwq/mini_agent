import { ConfigError } from "@mini-agent/core";
import { type LoadedConfig, loadConfig } from "./config.js";
import { type ProviderCliContext, ProviderCliError } from "./provider-cli.js";

/** Loads combined app/provider config for provider commands as a local error. */
export async function loadProviderCliConfig(
  context: ProviderCliContext,
): Promise<LoadedConfig> {
  try {
    return await loadConfig({
      cwd: context.cwd,
      env: context.env,
      globalConfigPath: context.configPaths.globalConfigPath,
      projectConfigPath: context.configPaths.projectConfigPath,
      registry: context.registry,
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ProviderCliError("config_invalid", error.message, {
        cause: error,
      });
    }
    throw error;
  }
}
