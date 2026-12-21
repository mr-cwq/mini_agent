import { ConfigError } from "@mini-agent/core";
import {
  PROVIDER_NAME_PATTERN,
  type ProviderConnectionConfig,
  providerCredentialEnvironmentValue,
  stripOneTrailingNewline,
  validateProviderCredential,
} from "@mini-agent/providers";
import { loadConfig } from "./config.js";
import {
  type ProviderCliCommandResult,
  type ProviderCliContext,
  ProviderCliError,
  type ProviderCliExitCode,
  type ProviderCliWarning,
  runProviderCliCommand,
} from "./provider-cli.js";
import { ProviderCredentialInputError } from "./provider-input.js";

export interface ProviderAuthSetResult {
  readonly connection: string;
  readonly keychain: "stored";
  readonly envOverride: boolean;
}

export interface ProviderAuthDeleteResult {
  readonly connection: string;
  readonly keychain: "deleted" | "absent";
}

export type ProviderAuthStatusResult =
  | {
      readonly connection: string;
      readonly source: "env";
      readonly envVar: string;
    }
  | {
      readonly connection: string;
      readonly source: "keychain";
      readonly keychain: "present";
    }
  | {
      readonly connection: string;
      readonly source: "none";
      readonly keychain: "missing" | "unavailable";
    };

function requireSafeConnectionName(name: string): string {
  if (!PROVIDER_NAME_PATTERN.test(name)) {
    throw new ProviderCliError(
      "invalid_argument",
      "Invalid connection name. Expected 1-64 safe identifier characters.",
    );
  }
  return name;
}

async function loadConfiguredConnection(
  context: ProviderCliContext,
  connectionName: string,
): Promise<{
  connection: ProviderConnectionConfig;
  warnings: readonly ProviderCliWarning[];
}> {
  let loaded: Awaited<ReturnType<typeof loadConfig>>;
  try {
    loaded = await loadConfig({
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
  const connection = loaded.config.providers[connectionName];
  if (connection === undefined) {
    const available = Object.keys(loaded.config.providers).sort();
    throw new ProviderCliError(
      "connection_not_found",
      `Unknown provider connection "${connectionName}". Configured connections: ${
        available.length > 0 ? available.join(", ") : "(none)"
      }.`,
    );
  }
  return { connection, warnings: loaded.warnings };
}

function validateInputCredential(
  connectionName: string,
  credential: string,
): void {
  const validated = validateProviderCredential(credential, {
    path: "credential input",
  });
  if (!validated.ok) {
    const detail = validated.issues.map((issue) => issue.message).join("; ");
    throw new ProviderCliError(
      "credential_invalid",
      `Invalid credential for provider connection "${connectionName}": ${detail}`,
    );
  }
}

async function readCredentialSecret(
  context: ProviderCliContext,
  connectionName: string,
): Promise<string> {
  try {
    return await context.input.readSecret(
      `Enter credential for provider connection "${connectionName}": `,
    );
  } catch (error) {
    if (error instanceof ProviderCredentialInputError) {
      const code =
        error.code === "too_long"
          ? "credential_invalid"
          : error.code === "cancelled"
            ? "credential_input_cancelled"
            : "credential_input_failed";
      throw new ProviderCliError(code, error.message, { cause: error });
    }
    throw error;
  }
}

/** `provider auth set <connection>`: hidden/piped input -> keychain upsert. */
export function providerAuthSetCommand(
  context: ProviderCliContext,
  connectionName: string,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderAuthSetResult>> => {
      const name = requireSafeConnectionName(connectionName);
      const { connection, warnings: configWarnings } =
        await loadConfiguredConnection(context, name);
      const raw = await readCredentialSecret(context, name);
      const credential = stripOneTrailingNewline(raw);
      validateInputCredential(name, credential);
      await context.credentials.set(name, credential);

      const envOverride =
        providerCredentialEnvironmentValue(context.env, connection) !==
        undefined;
      const warnings: ProviderCliWarning[] = [...configWarnings];
      if (envOverride) {
        warnings.push({
          code: "credential_env_overrides_keychain",
          path: `env.${connection.apiKeyEnv}`,
          message: `Environment variable "${connection.apiKeyEnv}" is set and takes precedence over the OS keychain for provider connection "${name}".`,
        });
      }
      const data: ProviderAuthSetResult = {
        connection: name,
        keychain: "stored",
        envOverride,
      };
      return {
        data,
        text: `auth set ${name}: stored credential in the OS keychain.\n`,
        warnings,
      };
    },
  );
}

/** `provider auth delete <connection>`: idempotent keychain-only deletion. */
export function providerAuthDeleteCommand(
  context: ProviderCliContext,
  connectionName: string,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderAuthDeleteResult>> => {
      const name = requireSafeConnectionName(connectionName);
      const keychain = await context.credentials.delete(name);
      const data: ProviderAuthDeleteResult = { connection: name, keychain };
      return {
        data,
        text: `auth delete ${name}: ${keychain}.\n`,
      };
    },
  );
}

/** `provider auth status <connection>`: source-only credential diagnostics. */
export function providerAuthStatusCommand(
  context: ProviderCliContext,
  connectionName: string,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderAuthStatusResult>> => {
      const name = requireSafeConnectionName(connectionName);
      const { connection, warnings } = await loadConfiguredConnection(
        context,
        name,
      );
      const status = await context.credentials.status(name, connection);
      let data: ProviderAuthStatusResult;
      let text: string;
      if (status.source === "env") {
        data = { connection: name, source: "env", envVar: status.envVar };
        text = `auth status ${name}: source=env env=${status.envVar}.\n`;
      } else if (status.source === "keychain") {
        data = { connection: name, source: "keychain", keychain: "present" };
        text = `auth status ${name}: source=keychain keychain=present.\n`;
      } else {
        data = {
          connection: name,
          source: "none",
          keychain: status.keychain,
        };
        text = `auth status ${name}: source=none keychain=${status.keychain}.\n`;
      }
      return { data, text, warnings };
    },
  );
}
