import process from "node:process";
import { ProviderError } from "@mini-agent/core";
import { validateProviderCredential } from "../adapters/security.js";
import type { ProviderConnectionConfig } from "../config/schema.js";
import { PROVIDER_NAME_PATTERN } from "../config/schema.js";
import { createPlatformKeychainBackend } from "./platform.js";
import {
  type ProviderCredentialDeleteResult,
  type ProviderCredentialService,
  type ProviderCredentialServiceOptions,
  type ProviderCredentialStatus,
  type ProviderKeychainBackend,
  ProviderKeychainError,
  type ResolvedProviderCredential,
} from "./types.js";

function credentialError(
  message: string,
  connectionName: string | undefined,
): ProviderError {
  return new ProviderError(message, {
    category: "credential",
    retryable: false,
    ...(connectionName !== undefined ? { connection: connectionName } : {}),
  });
}

/**
 * Returns the non-empty environment credential value, or undefined when the
 * variable is unset or empty. Whitespace-only values remain present so they
 * fail validation instead of silently falling back to the keychain.
 */
export function providerCredentialEnvironmentValue(
  env: Readonly<Record<string, string | undefined>>,
  connection: Pick<ProviderConnectionConfig, "apiKeyEnv">,
): string | undefined {
  const value = env[connection.apiKeyEnv];
  return value !== undefined && value !== "" ? value : undefined;
}

export class DefaultProviderCredentialService
  implements ProviderCredentialService
{
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly keychain: ProviderKeychainBackend;

  constructor(
    env: Readonly<Record<string, string | undefined>>,
    keychain: ProviderKeychainBackend,
  ) {
    this.env = env;
    this.keychain = keychain;
  }

  async resolve(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<string> {
    const resolved = await this.resolveWithSource(connectionName, connection);
    return resolved.value;
  }

  async resolveWithSource(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<ResolvedProviderCredential> {
    const name = requireSafeConnectionName(connectionName);
    const envVar = connection.apiKeyEnv;
    const envValue = providerCredentialEnvironmentValue(this.env, connection);
    if (envValue !== undefined) {
      return {
        value: validateSecret(
          envValue,
          name,
          `environment variable "${envVar}"`,
        ),
        source: { kind: "env", envVar },
      };
    }

    let secret: string;
    try {
      secret = await this.keychain.get(name);
    } catch (error) {
      throw this.resolveKeychainError(name, envVar, error);
    }
    return {
      value: validateSecret(secret, name, "OS keychain"),
      source: { kind: "keychain" },
    };
  }

  async status(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<ProviderCredentialStatus> {
    const name = requireSafeConnectionName(connectionName);
    const envVar = connection.apiKeyEnv;
    const envValue = providerCredentialEnvironmentValue(this.env, connection);
    if (envValue !== undefined) {
      validateSecret(envValue, name, `environment variable "${envVar}"`);
      return { source: "env", envVar };
    }

    let secret: string;
    try {
      secret = await this.keychain.get(name);
    } catch (error) {
      if (error instanceof ProviderKeychainError) {
        if (error.code === "not_found") {
          return { source: "none", keychain: "missing" };
        }
        if (error.code === "unavailable") {
          return { source: "none", keychain: "unavailable" };
        }
      }
      throw credentialError(
        `OS keychain status failed for provider connection "${name}".`,
        name,
      );
    }
    validateSecret(secret, name, "OS keychain");
    return { source: "keychain", keychain: "present" };
  }

  async set(connectionName: string, credential: string): Promise<void> {
    const name = requireSafeConnectionName(connectionName);
    const validated = validateSecret(credential, name, "credential input");
    try {
      await this.keychain.set(name, validated);
    } catch (error) {
      throw this.keychainOperationError("store", name, error);
    }
  }

  async delete(
    connectionName: string,
  ): Promise<ProviderCredentialDeleteResult> {
    const name = requireSafeConnectionName(connectionName);
    try {
      const deleted = await this.keychain.delete(name);
      return deleted ? "deleted" : "absent";
    } catch (error) {
      if (
        error instanceof ProviderKeychainError &&
        error.code === "not_found"
      ) {
        return "absent";
      }
      throw this.keychainOperationError("delete", name, error);
    }
  }

  private resolveKeychainError(
    name: string,
    envVar: string,
    error: unknown,
  ): ProviderError {
    const prefix = `(environment variable "${envVar}" is not set)`;
    if (error instanceof ProviderKeychainError) {
      if (error.code === "not_found") {
        return credentialError(
          `No credential found for provider connection "${name}". Environment variable "${envVar}" is not set and no OS keychain entry exists.`,
          name,
        );
      }
      if (error.code === "unavailable") {
        return credentialError(
          `OS keychain is unavailable for provider connection "${name}" ${prefix}.`,
          name,
        );
      }
      return credentialError(
        `OS keychain lookup failed for provider connection "${name}" ${prefix}.`,
        name,
      );
    }
    return credentialError(
      `OS keychain lookup failed for provider connection "${name}" ${prefix}.`,
      name,
    );
  }

  private keychainOperationError(
    operation: string,
    name: string,
    error: unknown,
  ): ProviderError {
    if (
      error instanceof ProviderKeychainError &&
      error.code === "unavailable"
    ) {
      return credentialError(
        `OS keychain is unavailable for provider connection "${name}".`,
        name,
      );
    }
    return credentialError(
      `OS keychain ${operation} failed for provider connection "${name}".`,
      name,
    );
  }
}

function requireSafeConnectionName(connectionName: string): string {
  if (!PROVIDER_NAME_PATTERN.test(connectionName)) {
    throw credentialError("Invalid provider connection name.", undefined);
  }
  return connectionName;
}

function validateSecret(
  value: string,
  connectionName: string,
  sourceLabel: string,
): string {
  const validated = validateProviderCredential(value, { path: sourceLabel });
  if (!validated.ok) {
    const detail = validated.issues.map((issue) => issue.message).join("; ");
    throw credentialError(
      `Invalid credential for provider connection "${connectionName}" from ${sourceLabel}: ${detail}`,
      connectionName,
    );
  }
  return validated.value;
}

/**
 * Creates the credential service. Resolution order is fixed: non-empty
 * environment value, then OS keychain entry for the canonical connection
 * name, then a sanitized credential error. Nothing is cached.
 */
export function createProviderCredentialService(
  options: ProviderCredentialServiceOptions = {},
): ProviderCredentialService {
  const env = options.env ?? process.env;
  const keychain =
    options.keychainBackend ??
    createPlatformKeychainBackend({
      env,
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.runner !== undefined ? { runner: options.runner } : {}),
    });
  return new DefaultProviderCredentialService(env, keychain);
}
