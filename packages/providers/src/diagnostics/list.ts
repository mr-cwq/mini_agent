import { sanitizeProviderErrorUrl } from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterRegistry,
} from "../adapters/registry.js";
import { resolveProviderProfile } from "../config/resolve.js";
import type { ProviderConfig } from "../config/schema.js";
import { compareDiagnosticNames } from "./names.js";
import type { ProviderKnownSecrets, ProviderListReport } from "./types.js";

function sortEntries<T>(
  entries: readonly [string, T][],
): readonly [string, T][] {
  return [...entries].sort(([left], [right]) =>
    compareDiagnosticNames(left, right),
  );
}

/** Offline provider summary; never resolves credentials or makes network calls. */
export function listProviderDiagnostics(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry = createDefaultProviderRegistry(),
  options: { readonly knownSecrets?: ProviderKnownSecrets } = {},
): ProviderListReport {
  const knownSecrets = options.knownSecrets?.() ?? [];
  const connections = sortEntries(Object.entries(config.providers)).map(
    ([name, connection]) => ({
      name,
      adapter: connection.adapter,
      baseURL: sanitizeProviderErrorUrl(connection.baseURL, { knownSecrets }),
      apiKeyEnv: connection.apiKeyEnv,
    }),
  );
  const profiles = sortEntries(Object.entries(config.models)).map(([name]) => {
    const resolved = resolveProviderProfile(config, name, registry);
    return {
      name,
      connection: resolved.connectionName,
      model: resolved.profile.model,
      capabilities: resolved.capabilities,
    };
  });
  const roles = sortEntries(Object.entries(config.roles)).map(
    ([name, role]) => ({
      name,
      candidates: [...role.candidates],
      require: [...(role.require ?? [])],
    }),
  );
  return { connections, profiles, roles };
}
