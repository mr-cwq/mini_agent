import { ConfigError } from "@mini-agent/core";
import type {
  ProviderAdapterDefinition,
  ProviderAuthStrategy,
} from "./types.js";

/** Resolves adapter-owned auth or throws a path-named ConfigError. */
export function resolveProviderConnectionAuth(
  adapter: ProviderAdapterDefinition<object>,
  connectionName: string,
  auth: unknown,
): ProviderAuthStrategy {
  const result = adapter.resolveAuth(auth, {
    connectionName,
    path: `providers.${connectionName}`,
  });
  if (!result.ok) {
    throw new ConfigError(
      `Invalid auth configuration for provider connection "${connectionName}": ${result.issues
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return result.value;
}
