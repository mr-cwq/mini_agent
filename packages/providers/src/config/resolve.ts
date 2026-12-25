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
  return resolveProviderProfile(config, profileName, registry).capabilities;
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
  const adapterCapabilities =
    adapter.resolveCapabilities?.(connection.fields) ??
    adapter.defaultCapabilities;
  const capabilities = resolveCapabilities({
    adapterDefaults: adapterCapabilities,
    ...(modelMetadata?.capabilities !== undefined
      ? { modelMetadata: modelMetadata.capabilities }
      : {}),
    ...(profile.capabilityOverrides !== undefined
      ? { profileOverrides: profile.capabilityOverrides }
      : {}),
  });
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

interface EvaluatedRoleCandidate {
  readonly candidate: string;
  readonly resolved?: ResolvedProviderProfile;
  readonly missing?: readonly string[];
  readonly error?: string;
}

interface EvaluatedRole {
  readonly required: readonly ProviderCapabilityRequirementPath[];
  readonly candidates: readonly EvaluatedRoleCandidate[];
}

function evaluateRoleCandidates(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  roleName: string,
): EvaluatedRole {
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
  const candidates: EvaluatedRoleCandidate[] = [];
  for (const candidate of role.candidates) {
    try {
      const resolved = resolveProviderProfile(config, candidate, registry);
      candidates.push({
        candidate,
        resolved,
        missing: missingCapabilities(resolved.capabilities, required),
      });
    } catch (error) {
      if (!(error instanceof ConfigError)) {
        throw error;
      }
      candidates.push({ candidate, error: error.message });
    }
  }
  return { required, candidates };
}

function roleNoCandidateError(
  roleName: string,
  evaluated: EvaluatedRole,
): ConfigError {
  const failures = evaluated.candidates.flatMap((entry) => {
    if (entry.error !== undefined) {
      return [`${entry.candidate}: ${entry.error}`];
    }
    const missing = entry.missing ?? [];
    return missing.length > 0
      ? [`${entry.candidate}: missing ${missing.join(", ")}`]
      : [];
  });
  return new ConfigError(
    `Model role "${roleName}" has no candidate satisfying require [${
      evaluated.required.join(", ") || "none"
    }]. Candidates: ${failures.join("; ")}.`,
  );
}

/**
 * Returns the smallest effective context window among the role's static
 * candidates that satisfy `role.require`. This is the compaction window for a
 * role-backed Run: every candidate the gateway may select must fit. Throws the
 * same ConfigError as {@link resolveProviderRole} when no candidate satisfies
 * the role.
 */
export function resolveRoleMinimumContextWindow(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  roleName: string,
): number {
  const evaluated = evaluateRoleCandidates(config, registry, roleName);
  let minimum: number | undefined;
  for (const entry of evaluated.candidates) {
    if (entry.resolved === undefined || (entry.missing?.length ?? 0) > 0) {
      continue;
    }
    minimum =
      minimum === undefined
        ? entry.resolved.contextWindow
        : Math.min(minimum, entry.resolved.contextWindow);
  }
  if (minimum === undefined) {
    throw roleNoCandidateError(roleName, evaluated);
  }
  return minimum;
}

/** Resolves a role using runtime candidate ordering and capability requirements. */
export function resolveProviderRole(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  roleName: string,
): ResolvedProviderProfile {
  const evaluated = evaluateRoleCandidates(config, registry, roleName);
  for (const entry of evaluated.candidates) {
    if (entry.resolved !== undefined && (entry.missing?.length ?? 0) === 0) {
      return entry.resolved;
    }
  }
  throw roleNoCandidateError(roleName, evaluated);
}

function resolveDefaultProfile(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
): ResolvedProviderProfile {
  if (config.roles.orchestrator !== undefined) {
    return resolveProviderRole(config, registry, "orchestrator");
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
    return resolveProviderRole(config, registry, "compact");
  }
  if (config.roles.subagent !== undefined) {
    return resolveProviderRole(config, registry, "subagent");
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
    return resolveProviderRole(config, registry, "subagent");
  }
  if (orchestratorProfileName !== undefined) {
    return resolveProviderProfile(config, orchestratorProfileName, registry);
  }
  return resolveDefaultProfile(config, registry);
}
