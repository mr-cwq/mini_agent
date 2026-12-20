import { type MiniAgentConfig, normalizeAppConfig } from "@mini-agent/core";
import {
  type ModelProfile,
  normalizeProviderConfig,
  type ProviderConnectionConfig,
} from "@mini-agent/providers";
import type { RuntimeConfig } from "./config.js";

export interface RuntimeConfigInput {
  providers?: Record<string, unknown>;
  models?: Record<string, unknown>;
  roles?: Record<string, unknown>;
  app?: Partial<MiniAgentConfig>;
}

export const DEFAULT_TEST_APP_CONFIG: MiniAgentConfig = normalizeAppConfig({
  maxSteps: 5,
  permissions: "ask",
  compaction: { threshold: 0.8, keepMessages: 6 },
  subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
});

export function makeRuntimeConfig(
  input: RuntimeConfigInput = {},
): RuntimeConfig {
  const providerConfig = normalizeProviderConfig({
    providers: input.providers,
    models: input.models,
    roles: input.roles,
  }).config;
  return {
    ...DEFAULT_TEST_APP_CONFIG,
    ...providerConfig,
    ...(input.app ?? {}),
  };
}

export function makeLegacyRuntimeConfig(
  models: Record<string, unknown>,
  roles: Record<string, unknown> = {},
  app: Partial<MiniAgentConfig> = {},
): RuntimeConfig {
  return makeRuntimeConfig({ models, roles, app });
}

export function canonicalConnection(
  baseURL = "https://example.com/v1",
  apiKeyEnv = "TEST_KEY",
): ProviderConnectionConfig {
  return normalizeProviderConfig({
    providers: {
      main: {
        adapter: "openai-compatible",
        baseURL,
        apiKeyEnv,
      },
    },
  }).config.providers.main as ProviderConnectionConfig;
}

export function canonicalProfile(
  connection = "main",
  model = "test-model",
): ModelProfile {
  return { connection, model };
}
