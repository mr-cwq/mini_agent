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

const MAX_BUDGET_CURRENCY_LENGTH = 16;

const positiveSafeIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const nonNegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

const budgetCurrencySchema = z
  .string()
  .min(1)
  .max(MAX_BUDGET_CURRENCY_LENGTH)
  .refine(
    (value) => !hasControlCharacters(value) && value.trim() !== "",
    "Currency must be a non-blank string without control characters.",
  );

/**
 * Optional run-level budget. At least one limit is required; a cost limit also
 * requires a matching currency. Configs that omit `budget` are unchanged.
 */
export const budgetConfigSchema = z
  .strictObject({
    maxTokens: positiveSafeIntegerSchema.optional(),
    maxCostMicros: nonNegativeSafeIntegerSchema.optional(),
    currency: budgetCurrencySchema.optional(),
  })
  .superRefine((budget, ctx) => {
    if (budget.maxTokens === undefined && budget.maxCostMicros === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "Budget must set at least one of maxTokens or maxCostMicros.",
      });
    }
    if (budget.maxCostMicros !== undefined && budget.currency === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["currency"],
        message: "Budget currency is required when maxCostMicros is set.",
      });
    }
  });

export type BudgetConfig = z.infer<typeof budgetConfigSchema>;

/** Application-level configuration keys owned by core. */
export const APP_CONFIG_KEYS = [
  "maxSteps",
  "permissions",
  "compaction",
  "subagents",
  "delegation",
  "budget",
] as const;

export type AppConfigKey = (typeof APP_CONFIG_KEYS)[number];

export const configSchema = z.strictObject({
  maxSteps: z.number().int().positive().default(50),
  permissions: z.enum(["plan", "ask", "auto"]).default("plan"),
  compaction: compactionConfigSchema,
  subagents: subagentConfigSchema,
  delegation: delegationConfigSchema,
  budget: budgetConfigSchema.optional(),
});

export type MiniAgentConfig = z.infer<typeof configSchema>;

export interface ConfigOverrides {
  permissionMode?: PermissionMode;
  maxSteps?: number;
}

export interface NormalizeAppConfigOptions {
  env?: Record<string, string | undefined>;
  overrides?: ConfigOverrides;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function formatIssues(error: {
  issues: readonly {
    path: readonly PropertyKey[];
    message: string;
    code?: string;
    keys?: readonly string[];
  }[];
}): string {
  const formatted: string[] = [];
  for (const issue of error.issues) {
    const basePath = issue.path.map((part) => String(part));
    if (
      issue.code === "unrecognized_keys" &&
      Array.isArray(issue.keys) &&
      issue.keys.length > 0
    ) {
      for (const key of issue.keys) {
        const path = [...basePath, key].filter(Boolean).join(".");
        formatted.push(
          `${path === "" ? "(root)" : path}: Unrecognized key "${key}".`,
        );
      }
      continue;
    }
    const issuePath = basePath.join(".");
    formatted.push(
      `${issuePath === "" ? "(root)" : issuePath}: ${issue.message}`,
    );
  }
  return formatted.join("; ");
}

function applyAppEnvironment(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  const merged = { ...raw };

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

  const budgetEnv: Record<string, unknown> = {};
  if (env.MINI_AGENT_BUDGET_MAX_TOKENS) {
    budgetEnv.maxTokens = Number(env.MINI_AGENT_BUDGET_MAX_TOKENS);
  }
  if (env.MINI_AGENT_BUDGET_MAX_COST_MICROS) {
    budgetEnv.maxCostMicros = Number(env.MINI_AGENT_BUDGET_MAX_COST_MICROS);
  }
  if (env.MINI_AGENT_BUDGET_CURRENCY) {
    budgetEnv.currency = env.MINI_AGENT_BUDGET_CURRENCY;
  }
  if (Object.keys(budgetEnv).length > 0) {
    const currentBudget = merged.budget;
    if (currentBudget === undefined) {
      merged.budget = { ...budgetEnv };
    } else if (
      typeof currentBudget === "object" &&
      currentBudget !== null &&
      !Array.isArray(currentBudget)
    ) {
      merged.budget = {
        ...(currentBudget as Record<string, unknown>),
        ...budgetEnv,
      };
    }
    // Invalid non-object raw budget values are left in place so validation
    // fails closed instead of silently discarding them.
  }

  return merged;
}

/**
 * Applies app-level environment variables and CLI overrides to a raw
 * application config object, then validates it strictly. Provider sections are
 * owned by the providers package and composed by the CLI loader.
 */
export function normalizeAppConfig(
  raw: Record<string, unknown>,
  options: NormalizeAppConfigOptions = {},
): MiniAgentConfig {
  const merged = applyAppEnvironment(raw, options.env ?? {});
  if (options.overrides?.permissionMode !== undefined) {
    merged.permissions = options.overrides.permissionMode;
  }
  if (options.overrides?.maxSteps !== undefined) {
    merged.maxSteps = options.overrides.maxSteps;
  }
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid configuration: ${formatIssues(parsed.error)}`,
    );
  }
  return parsed.data;
}
