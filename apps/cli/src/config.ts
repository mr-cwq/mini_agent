import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  APP_CONFIG_KEYS,
  ConfigError,
  type ConfigOverrides,
  type MiniAgentConfig,
  normalizeAppConfig,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  normalizeProviderConfig,
  type ProviderAdapterRegistry,
  type ProviderConfig,
  type ProviderConfigWarning,
} from "@mini-agent/providers";

export const PROVIDER_CONFIG_KEYS = ["providers", "models", "roles"] as const;

export type RuntimeConfig = MiniAgentConfig & ProviderConfig;

export interface LoadConfigOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  globalConfigPath?: string;
  projectConfigPath?: string;
  overrides?: ConfigOverrides;
  registry?: ProviderAdapterRegistry;
}

export interface LoadedConfig {
  config: RuntimeConfig;
  sources: string[];
  warnings: readonly ProviderConfigWarning[];
}

export function defaultGlobalConfigPath(): string {
  return path.join(homedir(), ".config", "mini-agent", "config.json");
}

export function defaultProjectConfigPath(cwd: string): string {
  return path.join(cwd, ".mini-agent", "config.json");
}

export function formatProviderConfigWarning(
  warning: ProviderConfigWarning,
): string {
  return `${warning.code} at ${warning.path}: ${warning.message}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function configKind(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (isPlainRecord(value)) {
    return "object";
  }
  return typeof value;
}

/**
 * Merges raw config layers recursively. Plain objects merge key by key, arrays
 * and null replace inherited values, and incompatible non-null kinds fail
 * closed with the conflicting path.
 */
export function mergeConfigObjects(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
  atPath = "",
): Record<string, unknown> {
  const merged = new Map<string, unknown>(Object.entries(base));

  for (const [key, nextValue] of Object.entries(next)) {
    const keyPath = atPath === "" ? key : `${atPath}.${key}`;
    if (!merged.has(key)) {
      merged.set(key, nextValue);
      continue;
    }
    const baseValue = merged.get(key);
    if (baseValue === undefined || baseValue === null || nextValue === null) {
      merged.set(key, nextValue);
      continue;
    }
    if (isPlainRecord(baseValue) && isPlainRecord(nextValue)) {
      merged.set(key, mergeConfigObjects(baseValue, nextValue, keyPath));
      continue;
    }
    if (Array.isArray(baseValue) && Array.isArray(nextValue)) {
      merged.set(key, nextValue);
      continue;
    }
    if (configKind(baseValue) !== configKind(nextValue)) {
      throw new ConfigError(
        `Invalid configuration: configuration type conflict at ${keyPath}: cannot merge ${configKind(baseValue)} with ${configKind(nextValue)}.`,
      );
    }
    merged.set(key, nextValue);
  }

  return Object.fromEntries(merged);
}

async function readConfigFile(
  filePath: string,
): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw new ConfigError(
      `Failed to read config at ${filePath}: ${(error as Error).message}`,
    );
  }

  try {
    const value: unknown = JSON.parse(raw);
    if (!isPlainRecord(value)) {
      throw new Error("configuration must be a JSON object");
    }
    return value;
  } catch (error) {
    throw new ConfigError(
      `Invalid JSON in ${filePath}: ${(error as Error).message}`,
    );
  }
}

/**
 * Combined CLI configuration loader: reads global then project config files,
 * merges raw layers recursively, validates app configuration in core, and
 * normalizes provider configuration (including legacy compatibility) in the
 * providers domain. Environment variables apply after files; CLI flag
 * overrides apply last for application settings.
 */
export async function loadConfig(
  options: LoadConfigOptions,
): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  const globalPath = options.globalConfigPath ?? defaultGlobalConfigPath();
  const projectPath =
    options.projectConfigPath ?? defaultProjectConfigPath(options.cwd);
  const registry = options.registry ?? createDefaultProviderRegistry();

  const sources: string[] = [];
  let merged: Record<string, unknown> = {};

  for (const filePath of [globalPath, projectPath]) {
    const file = await readConfigFile(filePath);
    if (Object.keys(file).length > 0) {
      sources.push(filePath);
    }
    merged = mergeConfigObjects(merged, file);
  }

  const knownTopLevel = new Set<string>([
    ...APP_CONFIG_KEYS,
    ...PROVIDER_CONFIG_KEYS,
  ]);
  const unknownKeys = Object.keys(merged).filter(
    (key) => !knownTopLevel.has(key),
  );
  if (unknownKeys.length > 0) {
    throw new ConfigError(
      `Invalid configuration: ${unknownKeys
        .map((key) => `${key}: Unrecognized key "${key}".`)
        .join("; ")}`,
    );
  }

  const appRaw = Object.fromEntries(
    APP_CONFIG_KEYS.filter((key) => Object.hasOwn(merged, key)).map((key) => [
      key,
      merged[key],
    ]),
  );
  const appConfig = normalizeAppConfig(appRaw, {
    env,
    ...(options.overrides !== undefined
      ? { overrides: options.overrides }
      : {}),
  });

  const providerResult = normalizeProviderConfig(
    {
      providers: merged.providers,
      models: merged.models,
      roles: merged.roles,
    },
    { registry, env },
  );

  const config: RuntimeConfig = {
    ...appConfig,
    ...providerResult.config,
  };

  return {
    config,
    sources,
    warnings: providerResult.warnings,
  };
}
