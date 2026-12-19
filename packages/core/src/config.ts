import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_COMPACTION_THRESHOLD,
  DEFAULT_KEEP_MESSAGES,
} from "./compaction.js";
import {
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
} from "./delegation/budget.js";
import {
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
} from "./delegation/patch.js";
import { ConfigError } from "./errors.js";
import type { PermissionMode } from "./permissions.js";
import {
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
} from "./subagent.js";

export const pricingSchema = z.object({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  cacheReadPerMillion: z.number().nonnegative().optional(),
  cacheWritePerMillion: z.number().nonnegative().optional(),
  currency: z.string().min(1),
});

export type Pricing = z.infer<typeof pricingSchema>;

export const modelProfileSchema = z.object({
  provider: z.literal("openai-compatible").default("openai-compatible"),
  baseURL: z.string().url(),
  model: z.string().min(1),
  apiKeyEnv: z.string().min(1).default("MINI_AGENT_API_KEY"),
  headers: z.record(z.string(), z.string()).optional(),
  contextWindow: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  pricing: pricingSchema.optional(),
});

export type ModelProfile = z.infer<typeof modelProfileSchema>;

export const compactionConfigSchema = z
  .object({
    threshold: z.number().min(0).max(1).default(DEFAULT_COMPACTION_THRESHOLD),
    keepMessages: z.number().int().positive().default(DEFAULT_KEEP_MESSAGES),
  })
  .default({
    threshold: DEFAULT_COMPACTION_THRESHOLD,
    keepMessages: DEFAULT_KEEP_MESSAGES,
  });

export type CompactionConfig = z.infer<typeof compactionConfigSchema>;

export const subagentConfigSchema = z
  .object({
    maxTokens: z.number().int().positive().default(DEFAULT_SUBAGENT_MAX_TOKENS),
    timeoutMs: z.number().int().positive().default(DEFAULT_SUBAGENT_TIMEOUT_MS),
  })
  .default({
    maxTokens: DEFAULT_SUBAGENT_MAX_TOKENS,
    timeoutMs: DEFAULT_SUBAGENT_TIMEOUT_MS,
  });

export type SubagentConfig = z.infer<typeof subagentConfigSchema>;

export const NON_GIT_IMPLEMENTER_POLICIES = [
  "reject",
  "serial-unisolated",
] as const;

/** How a non-git workspace handles implementer nodes. */
export type NonGitImplementerPolicy =
  (typeof NON_GIT_IMPLEMENTER_POLICIES)[number];

export const DEFAULT_NON_GIT_IMPLEMENTERS: NonGitImplementerPolicy = "reject";

export const delegationConfigSchema = z
  .object({
    nonGitImplementers: z
      .enum(NON_GIT_IMPLEMENTER_POLICIES)
      .default(DEFAULT_NON_GIT_IMPLEMENTERS),
    graphMaxTokens: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_GRAPH_MAX_TOKENS),
    graphTimeoutMs: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_GRAPH_TIMEOUT_MS),
    applyMaxPatchBytes: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_APPLY_MAX_PATCH_BYTES),
    applyMaxPatchFiles: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_APPLY_MAX_PATCH_FILES),
  })
  .default({
    nonGitImplementers: DEFAULT_NON_GIT_IMPLEMENTERS,
    graphMaxTokens: DEFAULT_GRAPH_MAX_TOKENS,
    graphTimeoutMs: DEFAULT_GRAPH_TIMEOUT_MS,
    applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
    applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
  });

export type DelegationConfig = z.infer<typeof delegationConfigSchema>;

export const configSchema = z.object({
  models: z.record(z.string(), modelProfileSchema).default({}),
  roles: z.record(z.string(), z.string()).default({}),
  maxSteps: z.number().int().positive().default(50),
  permissions: z.enum(["plan", "ask", "auto"]).default("plan"),
  compaction: compactionConfigSchema,
  subagents: subagentConfigSchema,
  delegation: delegationConfigSchema,
});

export type MiniAgentConfig = z.infer<typeof configSchema>;

export interface ConfigOverrides {
  permissionMode?: PermissionMode;
  maxSteps?: number;
}

export interface LoadConfigOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  globalConfigPath?: string;
  projectConfigPath?: string;
  overrides?: ConfigOverrides;
}

export interface LoadedConfig {
  config: MiniAgentConfig;
  sources: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const issuePath = issue.path.join(".");
      return `${issuePath === "" ? "(root)" : issuePath}: ${issue.message}`;
    })
    .join("; ");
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
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("configuration must be a JSON object");
    }
    return value as Record<string, unknown>;
  } catch (error) {
    throw new ConfigError(
      `Invalid JSON in ${filePath}: ${(error as Error).message}`,
    );
  }
}

function mergeConfig(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const models = { ...asRecord(base.models) };
  for (const [name, profile] of Object.entries(asRecord(next.models))) {
    models[name] = { ...asRecord(models[name]), ...asRecord(profile) };
  }

  return {
    ...base,
    ...next,
    models,
    roles: { ...asRecord(base.roles), ...asRecord(next.roles) },
    compaction: {
      ...asRecord(base.compaction),
      ...asRecord(next.compaction),
    },
    subagents: {
      ...asRecord(base.subagents),
      ...asRecord(next.subagents),
    },
    delegation: {
      ...asRecord(base.delegation),
      ...asRecord(next.delegation),
    },
  };
}

function applyEnvironment(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  const merged = structuredClone(raw) as Record<string, unknown>;

  if (env.MINI_AGENT_PERMISSION_MODE) {
    merged.permissions = env.MINI_AGENT_PERMISSION_MODE;
  }

  if (env.MINI_AGENT_MAX_STEPS) {
    merged.maxSteps = Number(env.MINI_AGENT_MAX_STEPS);
  }

  if (env.MINI_AGENT_SUBAGENT_MAX_TOKENS) {
    merged.subagents = {
      ...asRecord(merged.subagents),
      maxTokens: Number(env.MINI_AGENT_SUBAGENT_MAX_TOKENS),
    };
  }

  if (env.MINI_AGENT_SUBAGENT_TIMEOUT_MS) {
    merged.subagents = {
      ...asRecord(merged.subagents),
      timeoutMs: Number(env.MINI_AGENT_SUBAGENT_TIMEOUT_MS),
    };
  }

  if (env.MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS) {
    merged.delegation = {
      ...asRecord(merged.delegation),
      nonGitImplementers: env.MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS,
    };
  }

  if (env.MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS) {
    merged.delegation = {
      ...asRecord(merged.delegation),
      graphMaxTokens: Number(env.MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS),
    };
  }

  if (env.MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS) {
    merged.delegation = {
      ...asRecord(merged.delegation),
      graphTimeoutMs: Number(env.MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS),
    };
  }

  if (env.MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES) {
    merged.delegation = {
      ...asRecord(merged.delegation),
      applyMaxPatchBytes: Number(
        env.MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES,
      ),
    };
  }

  if (env.MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES) {
    merged.delegation = {
      ...asRecord(merged.delegation),
      applyMaxPatchFiles: Number(
        env.MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES,
      ),
    };
  }

  const baseURL = env.MINI_AGENT_BASE_URL;
  const model = env.MINI_AGENT_MODEL;
  const apiKeyEnv = env.MINI_AGENT_API_KEY_ENV;
  if (baseURL || model || apiKeyEnv) {
    const models = asRecord(merged.models);
    models.main = {
      ...asRecord(models.main),
      ...(baseURL ? { baseURL } : {}),
      ...(model ? { model } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
    };
    merged.models = models;
  }

  return merged;
}

export async function loadConfig(
  options: LoadConfigOptions,
): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  const globalPath =
    options.globalConfigPath ??
    path.join(homedir(), ".config", "mini-agent", "config.json");
  const projectPath =
    options.projectConfigPath ??
    path.join(options.cwd, ".mini-agent", "config.json");

  const sources: string[] = [];
  let raw: Record<string, unknown> = {};

  for (const filePath of [globalPath, projectPath]) {
    const file = await readConfigFile(filePath);
    if (Object.keys(file).length > 0) {
      sources.push(filePath);
    }
    raw = mergeConfig(raw, file);
  }

  raw = applyEnvironment(raw, env);

  if (options.overrides?.permissionMode !== undefined) {
    raw.permissions = options.overrides.permissionMode;
  }
  if (options.overrides?.maxSteps !== undefined) {
    raw.maxSteps = options.overrides.maxSteps;
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid configuration: ${formatIssues(parsed.error)}`,
    );
  }

  return { config: parsed.data, sources };
}

export interface ResolvedModelProfile {
  profileName: string;
  profile: ModelProfile;
}

export function resolveModelProfile(
  config: MiniAgentConfig,
  requestedProfile?: string,
): ResolvedModelProfile {
  const configuredNames = Object.keys(config.models);
  const profileName =
    requestedProfile ??
    config.roles.orchestrator ??
    (config.models.main ? "main" : configuredNames[0]);

  if (profileName === undefined) {
    throw new ConfigError(
      "No model profiles are configured. Add a models.main entry or set MINI_AGENT_BASE_URL and MINI_AGENT_MODEL.",
    );
  }

  const profile = config.models[profileName];
  if (!profile) {
    const available =
      configuredNames.length > 0 ? configuredNames.join(", ") : "(none)";
    throw new ConfigError(
      `Unknown model profile "${profileName}". Available profiles: ${available}.`,
    );
  }

  return { profileName, profile };
}

/**
 * Resolves the model profile used for compaction summaries. The compact role
 * falls back to the subagent and orchestrator roles.
 */
export function resolveCompactionProfile(
  config: MiniAgentConfig,
  orchestratorProfile?: string,
): ResolvedModelProfile {
  const roleName = config.roles.compact ?? config.roles.subagent;
  return resolveModelProfile(config, roleName ?? orchestratorProfile);
}

/**
 * Resolves the model profile used for delegated subagents. The subagent role
 * falls back to the selected orchestrator profile.
 */
export function resolveSubagentProfile(
  config: MiniAgentConfig,
  orchestratorProfile?: string,
): ResolvedModelProfile {
  return resolveModelProfile(
    config,
    config.roles.subagent ?? orchestratorProfile,
  );
}

export function resolveApiKey(
  profile: ModelProfile,
  env: Record<string, string | undefined> = process.env,
): string {
  const value = env[profile.apiKeyEnv];
  if (!value) {
    throw new ConfigError(
      `Environment variable "${profile.apiKeyEnv}" is not set.`,
    );
  }
  return value;
}
