import { ConfigError } from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterRegistry,
} from "../adapters/registry.js";
import { isPlainRecord } from "../adapters/security.js";
import { normalizeProviderConfig } from "./normalize.js";
import type {
  ModelProfile,
  ModelRole,
  ProviderConfigWarning,
  ProviderConnectionConfig,
} from "./schema.js";

const POLICY_KEYS = ["timeouts", "retry", "limits", "circuitBreaker"] as const;

/** Canonical, JSON-serializable provider sections ready to write to disk. */
export interface CanonicalProviderConfigSections {
  readonly providers?: Record<string, Record<string, unknown>>;
  readonly models?: Record<string, Record<string, unknown>>;
  readonly roles?: Record<string, Record<string, unknown>>;
}

export interface MigrateProviderConfigResult {
  /** Only sections present in the input or derived from legacy normalization. */
  readonly sections: CanonicalProviderConfigSections;
  readonly warnings: readonly ProviderConfigWarning[];
}

export interface MigrateProviderConfigOptions {
  registry?: ProviderAdapterRegistry;
}

function canonicalConnection(
  name: string,
  connection: ProviderConnectionConfig,
  rawProvider: Record<string, unknown> | undefined,
  legacyModel: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  entries.set("adapter", connection.adapter);
  entries.set("baseURL", connection.baseURL);

  const source = rawProvider ?? legacyModel;
  if (source !== undefined && Object.hasOwn(source, "apiKeyEnv")) {
    entries.set("apiKeyEnv", connection.apiKeyEnv);
  }
  if (source !== undefined && Object.hasOwn(source, "headers")) {
    entries.set("headers", structuredClone(connection.headers));
  }
  if (connection.auth !== undefined) {
    entries.set("auth", structuredClone(connection.auth));
  }

  if (rawProvider !== undefined) {
    for (const key of POLICY_KEYS) {
      if (Object.hasOwn(rawProvider, key) && rawProvider[key] !== undefined) {
        entries.set(key, structuredClone(rawProvider[key]));
      }
    }
  }

  for (const [key, value] of Object.entries(connection.fields)) {
    if (entries.has(key)) {
      // Defense in depth for custom adapters returning common field names.
      throw new ConfigError(
        `Invalid provider configuration at providers.${name}: adapter field "${key}" conflicts with a common connection field.`,
      );
    }
    entries.set(key, structuredClone(value));
  }

  return Object.fromEntries(entries);
}

function canonicalProfile(profile: ModelProfile): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  entries.set("connection", profile.connection);
  entries.set("model", profile.model);
  if (profile.contextWindow !== undefined) {
    entries.set("contextWindow", profile.contextWindow);
  }
  if (profile.temperature !== undefined) {
    entries.set("temperature", profile.temperature);
  }
  if (profile.maxOutputTokens !== undefined) {
    entries.set("maxOutputTokens", profile.maxOutputTokens);
  }
  if (profile.generation !== undefined) {
    entries.set("generation", structuredClone(profile.generation));
  }
  if (profile.pricing !== undefined) {
    entries.set("pricing", structuredClone(profile.pricing));
  }
  if (profile.capabilityOverrides !== undefined) {
    entries.set(
      "capabilityOverrides",
      structuredClone(profile.capabilityOverrides),
    );
  }
  return Object.fromEntries(entries);
}

function canonicalRole(role: ModelRole): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  entries.set("candidates", [...role.candidates]);
  if (role.require !== undefined) {
    entries.set("require", [...role.require]);
  }
  if (role.fallback !== undefined) {
    entries.set("fallback", role.fallback);
  }
  return Object.fromEntries(entries);
}

/**
 * Canonicalizes only the provider sections of a configuration document:
 * converts legacy inline profiles and string roles into canonical connections,
 * profiles, and roles, normalizes validated values (URLs, headers, policy
 * omissions), and preserves explicit user choices without materializing
 * defaults or consulting environment variables. Validation and conflict errors
 * are the same as `normalizeProviderConfig` and fail closed.
 */
export function migrateProviderConfig(
  raw: unknown,
  options: MigrateProviderConfigOptions = {},
): MigrateProviderConfigResult {
  if (!isPlainRecord(raw)) {
    throw new ConfigError(
      "Invalid provider configuration: (root): Provider configuration must be a JSON object.",
    );
  }
  const registry = options.registry ?? createDefaultProviderRegistry();
  const normalized = normalizeProviderConfig(raw, { registry, env: {} });

  const rawProviders = isPlainRecord(raw.providers) ? raw.providers : {};
  const rawModels = isPlainRecord(raw.models) ? raw.models : {};

  const providers: Record<string, Record<string, unknown>> = {};
  for (const [name, connection] of Object.entries(
    normalized.config.providers,
  )) {
    const candidateProvider = rawProviders[name];
    const rawProvider = isPlainRecord(candidateProvider)
      ? candidateProvider
      : undefined;
    const candidateModel = rawModels[name];
    const legacyModel =
      rawProvider === undefined && isPlainRecord(candidateModel)
        ? candidateModel
        : undefined;
    providers[name] = canonicalConnection(
      name,
      connection,
      rawProvider,
      legacyModel,
    );
  }

  const models: Record<string, Record<string, unknown>> = {};
  for (const [name, profile] of Object.entries(normalized.config.models)) {
    models[name] = canonicalProfile(profile);
  }

  const roles: Record<string, Record<string, unknown>> = {};
  for (const [name, role] of Object.entries(normalized.config.roles)) {
    roles[name] = canonicalRole(role);
  }

  const sections: {
    providers?: Record<string, Record<string, unknown>>;
    models?: Record<string, Record<string, unknown>>;
    roles?: Record<string, Record<string, unknown>>;
  } = {};
  if (Object.hasOwn(raw, "providers") || Object.keys(providers).length > 0) {
    sections.providers = providers;
  }
  if (Object.hasOwn(raw, "models") || Object.keys(models).length > 0) {
    sections.models = models;
  }
  if (Object.hasOwn(raw, "roles") || Object.keys(roles).length > 0) {
    sections.roles = roles;
  }

  return { sections, warnings: normalized.warnings };
}
