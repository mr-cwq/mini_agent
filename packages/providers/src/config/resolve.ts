import {
  type CapabilityDescriptor,
  ConfigError,
  DEFAULT_CONTEXT_WINDOW,
  missingCapabilities,
  resolveCapabilities,
} from "@mini-agent/core";
import type {
  ProviderAdapterDefinition,
  ProviderAdapterRegistry,
} from "../adapters/index.js";
import type {
  ModelProfile,
  ProviderCapabilityRequirementPath,
  ProviderConfig,
  ProviderConnectionConfig,
} from "./schema.js";
import { PROVIDER_NAME_PATTERN } from "./schema.js";

export interface ResolvedProviderProfile {
  readonly profileName: string;
  readonly profile: ModelProfile;
  readonly connectionName: string;
  readonly connection: ProviderConnectionConfig;
  readonly adapter: ProviderAdapterDefinition<object>;
  /** Effective capabilities: adapter defaults < model metadata < profile overrides. */
  readonly capabilities: CapabilityDescriptor;
  /** Profile context window, then model metadata, then the default window. */
  readonly contextWindow: number;
}

function adapterForConnection(
  connectionName: string,
  connection: ProviderConnectionConfig,
  registry: ProviderAdapterRegistry,
): ProviderAdapterDefinition<object> {
  return registry.require(connection.adapter, {
    path: `providers.${connectionName}.adapter`,
  });
}

export function profileCapabilities(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  profileName: string,
): CapabilityDescriptor {
  return computeEffectiveCapabilities(config, registry, profileName);
}

function computeEffectiveCapabilities(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  profileName: string,
): CapabilityDescriptor {
  const profile = config.models[profileName];
  if (profile === undefined) {
    throw new ConfigError(
      `Unknown model profile "${profileName}". Available profiles: ${
        Object.keys(config.models).sort().join(", ") || "(none)"
      }.`,
    );
  }
  const connection = config.providers[profile.connection];
  if (connection === undefined) {
    throw new ConfigError(
      `Model profile "${profileName}" references unknown provider connection "${profile.connection}".`,
    );
  }
  const adapter = adapterForConnection(
    profile.connection,
    connection,
    registry,
  );
  const modelMetadata = adapter.getModelMetadata?.(profile.model);
  return resolveCapabilities({
    adapterDefaults: adapter.defaultCapabilities,
    ...(modelMetadata?.capabilities !== undefined
      ? { modelMetadata: modelMetadata.capabilities }
      : {}),
    ...(profile.capabilityOverrides !== undefined
      ? { profileOverrides: profile.capabilityOverrides }
      : {}),
  });
}

/** Resolves one named profile directly, ignoring role requirements. */
export function resolveProviderProfile(
  config: ProviderConfig,
  profileName: string,
  registry: ProviderAdapterRegistry,
): ResolvedProviderProfile {
  if (!PROVIDER_NAME_PATTERN.test(profileName)) {
    throw new ConfigError(
      `Invalid model profile name "${profileName}". Expected 1-64 safe identifier characters.`,
    );
  }
  const profile = config.models[profileName];
  if (profile === undefined) {
    const available = Object.keys(config.models).sort();
    throw new ConfigError(
      `Unknown model profile "${profileName}". Available profiles: ${
        available.length > 0 ? available.join(", ") : "(none)"
      }.`,
    );
  }
  const connection = config.providers[profile.connection];
  if (connection === undefined) {
    throw new ConfigError(
      `Model profile "${profileName}" references unknown provider connection "${profile.connection}".`,
    );
  }
  const adapter = adapterForConnection(
    profile.connection,
    connection,
    registry,
  );
  const modelMetadata = adapter.getModelMetadata?.(profile.model);
  const capabilities = computeEffectiveCapabilities(
    config,
    registry,
    profileName,
  );
  const contextWindow =
    profile.contextWindow ??
    modelMetadata?.contextWindow ??
    DEFAULT_CONTEXT_WINDOW;
  return {
    profileName,
    profile,
    connectionName: profile.connection,
    connection,
    adapter,
    capabilities,
    contextWindow,
  };
}

function resolveRoleProfile(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  roleName: string,
): ResolvedProviderProfile {
  const role = config.roles[roleName];
  if (role === undefined) {
    throw new ConfigError(
      `Unknown model role "${roleName}". Configured roles: ${
        Object.keys(config.roles).sort().join(", ") || "(none)"
      }.`,
    );
  }
  const required: readonly ProviderCapabilityRequirementPath[] =
    role.require ?? [];
  const failures: string[] = [];
  for (const candidate of role.candidates) {
    let resolved: ResolvedProviderProfile;
    try {
      resolved = resolveProviderProfile(config, candidate, registry);
    } catch (error) {
      if (error instanceof ConfigError) {
        failures.push(`${candidate}: ${error.message}`);
        continue;
      }
      throw error;
    }
    const missing = missingCapabilities(resolved.capabilities, required);
    if (missing.length === 0) {
      return resolved;
    }
    failures.push(`${candidate}: missing ${missing.join(", ")}`);
  }
  throw new ConfigError(
    `Model role "${roleName}" has no candidate satisfying require [${
      required.join(", ") || "none"
    }]. Candidates: ${failures.join("; ")}.`,
  );
}

function resolveDefaultProfile(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
): ResolvedProviderProfile {
  if (config.roles.orchestrator !== undefined) {
    return resolveRoleProfile(config, registry, "orchestrator");
  }
  if (config.models.main !== undefined) {
    return resolveProviderProfile(config, "main", registry);
  }
  const first = Object.keys(config.models)[0];
  if (first === undefined) {
    throw new ConfigError(
      "No model profiles are configured. Add a models.main entry or set MINI_AGENT_BASE_URL and MINI_AGENT_MODEL.",
    );
  }
  return resolveProviderProfile(config, first, registry);
}

/**
 * Resolves a requested profile directly (bypassing role requires), or selects
 * the default orchestrator role, models.main, or first configured profile.
 */
export function resolveModelProfile(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  requestedProfile?: string,
): ResolvedProviderProfile {
  if (requestedProfile !== undefined) {
    return resolveProviderProfile(config, requestedProfile, registry);
  }
  return resolveDefaultProfile(config, registry);
}

/**
 * Resolves compaction: compact role, then subagent role, then the selected
 * orchestrator profile. Explicit profile resolution bypasses role requires.
 */
export function resolveCompactionProfile(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  orchestratorProfileName?: string,
): ResolvedProviderProfile {
  if (config.roles.compact !== undefined) {
    return resolveRoleProfile(config, registry, "compact");
  }
  if (config.roles.subagent !== undefined) {
    return resolveRoleProfile(config, registry, "subagent");
  }
  if (orchestratorProfileName !== undefined) {
    return resolveProviderProfile(config, orchestratorProfileName, registry);
  }
  return resolveDefaultProfile(config, registry);
}

/** Resolves subagents: subagent role, then the selected orchestrator profile. */
export function resolveSubagentProfile(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  orchestratorProfileName?: string,
): ResolvedProviderProfile {
  if (config.roles.subagent !== undefined) {
    return resolveRoleProfile(config, registry, "subagent");
  }
  if (orchestratorProfileName !== undefined) {
    return resolveProviderProfile(config, orchestratorProfileName, registry);
  }
  return resolveDefaultProfile(config, registry);
}
