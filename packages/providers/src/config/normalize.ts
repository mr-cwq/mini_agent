import { ConfigError } from "@mini-agent/core";
import type { ProviderAdapterRegistry } from "../adapters/registry.js";
import { createDefaultProviderRegistry } from "../adapters/registry.js";
import {
  isPlainRecord,
  validateProviderBaseURL,
  validateProviderHeaders,
} from "../adapters/security.js";
import type {
  ProviderAdapterIssue,
  ProviderAuthStrategy,
} from "../adapters/types.js";
import {
  type ProviderExecutionPolicy,
  type ProviderExecutionPolicyInput,
  resolveProviderExecutionPolicy,
} from "../execution/policy.js";
import {
  legacyModelProfileSchema,
  type ModelProfile,
  type ModelRole,
  modelProfileSchema,
  modelRoleSchema,
  type NormalizedProviderConfigResult,
  type NormalizeProviderConfigOptions,
  PROVIDER_NAME_PATTERN,
  type ProviderCapabilityRequirementPath,
  type ProviderConfigWarning,
  type ProviderConnectionConfig,
  providerEnvVarNameSchema,
  providerExecutionPolicyInputSchema,
  providerNameSchema,
} from "./schema.js";

const CONNECTION_COMMON_KEYS = new Set([
  "adapter",
  "baseURL",
  "apiKeyEnv",
  "headers",
  "auth",
  "timeouts",
  "retry",
  "limits",
  "circuitBreaker",
]);

const LEGACY_CONNECTION_FIELDS = [
  "provider",
  "baseURL",
  "apiKeyEnv",
  "headers",
] as const;

const LEGACY_ENV_ALIASES = [
  ["MINI_AGENT_BASE_URL", "baseURL"],
  ["MINI_AGENT_MODEL", "model"],
  ["MINI_AGENT_API_KEY_ENV", "apiKeyEnv"],
] as const;

function joinPath(...parts: Array<string | number>): string {
  return parts
    .map((part) => String(part))
    .filter((part) => part !== "")
    .join(".");
}

interface ZodIssueLike {
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly code?: string;
  readonly keys?: readonly string[];
}

function zodIssues(
  error: { readonly issues: readonly ZodIssueLike[] },
  prefix: string,
): ProviderAdapterIssue[] {
  const issues: ProviderAdapterIssue[] = [];
  for (const issue of error.issues) {
    const basePath = issue.path.map((part) => String(part));
    if (
      issue.code === "unrecognized_keys" &&
      Array.isArray(issue.keys) &&
      issue.keys.length > 0
    ) {
      for (const key of issue.keys) {
        issues.push({
          path: joinPath(prefix, ...basePath, key),
          message: `Unrecognized key "${key}".`,
        });
      }
      continue;
    }
    issues.push({
      path: joinPath(prefix, ...basePath),
      message: issue.message,
    });
  }
  return issues;
}

function throwIssues(issues: readonly ProviderAdapterIssue[]): never {
  throw new ConfigError(
    `Invalid provider configuration: ${issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ")}`,
  );
}

function cloneConfigValue(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function availableList(names: readonly string[]): string {
  return names.length > 0 ? names.join(", ") : "(none)";
}

/**
 * Normalizes canonical provider configuration plus deterministic legacy
 * normalization (inline profiles, string roles, MINI_AGENT_* aliases).
 * Errors name offending paths; warnings describe every legacy normalization
 * and never contain secret values.
 */
export function normalizeProviderConfig(
  raw: unknown,
  options: NormalizeProviderConfigOptions = {},
): NormalizedProviderConfigResult {
  if (!isPlainRecord(raw)) {
    throwIssues([
      {
        path: "(root)",
        message: "Provider configuration must be a JSON object.",
      },
    ]);
  }

  const registry: ProviderAdapterRegistry =
    options.registry ?? createDefaultProviderRegistry();
  const env = options.env ?? {};
  const warnings: ProviderConfigWarning[] = [];

  const unknownKeys = Object.keys(raw).filter(
    (key) => key !== "providers" && key !== "models" && key !== "roles",
  );
  if (unknownKeys.length > 0) {
    throwIssues(
      unknownKeys.map((key) => ({
        path: key,
        message: `Unrecognized key "${key}".`,
      })),
    );
  }

  const rawProviders =
    raw.providers === undefined ? {} : (raw.providers as unknown);
  if (!isPlainRecord(rawProviders)) {
    throwIssues([
      { path: "providers", message: "Provider connections must be an object." },
    ]);
  }

  const rawModelsValue: unknown =
    raw.models === undefined ? {} : (raw.models as unknown);
  if (!isPlainRecord(rawModelsValue)) {
    throwIssues([
      { path: "models", message: "Model profiles must be an object." },
    ]);
  }
  let rawModels: Record<string, unknown> = rawModelsValue;
  const rawRoles = raw.roles === undefined ? {} : (raw.roles as unknown);
  if (!isPlainRecord(rawRoles)) {
    throwIssues([{ path: "roles", message: "Model roles must be an object." }]);
  }

  // Legacy environment aliases synthesize/update a legacy models.main entry.
  const legacyEnvFields: Record<string, string> = {};
  for (const [envName, field] of LEGACY_ENV_ALIASES) {
    const value = env[envName];
    if (value === undefined || value === "") {
      continue;
    }
    legacyEnvFields[field] = value;
    warnings.push({
      code: "legacy_env_normalized",
      path: `env.${envName}`,
      message: `Environment variable ${envName} is a legacy alias applied to models.main; migrate to canonical providers/models.`,
    });
  }
  if (Object.keys(legacyEnvFields).length > 0) {
    const existingMain = rawModels.main;
    if (existingMain !== undefined && !isPlainRecord(existingMain)) {
      throwIssues([
        {
          path: "models.main",
          message:
            "Model profile must be an object before environment aliases can be applied.",
        },
      ]);
    }
    if (
      isPlainRecord(existingMain) &&
      Object.hasOwn(existingMain, "connection")
    ) {
      throwIssues([
        {
          path: "models.main",
          message:
            "Legacy MINI_AGENT_* environment aliases cannot be combined with canonical models.main.connection; unset the legacy aliases or remove the canonical main profile.",
        },
      ]);
    }
    rawModels = {
      ...rawModels,
      main: {
        ...(isPlainRecord(existingMain) ? existingMain : {}),
        ...legacyEnvFields,
      },
    };
  }

  const providers: Record<string, ProviderConnectionConfig> = {};
  const providerIssues: ProviderAdapterIssue[] = [];
  for (const [name, rawConnection] of Object.entries(rawProviders)) {
    const path = `providers.${name}`;
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      providerIssues.push({
        path,
        message:
          "Invalid provider connection name. Expected 1-64 characters starting with a letter or digit using letters, digits, dots, underscores, or hyphens.",
      });
      continue;
    }
    if (!isPlainRecord(rawConnection)) {
      providerIssues.push({
        path,
        message: "Provider connection must be an object.",
      });
      continue;
    }
    const connection = normalizeConnection(
      name,
      rawConnection,
      registry,
      path,
      providerIssues,
    );
    if (connection !== undefined) {
      providers[name] = connection;
    }
  }
  if (providerIssues.length > 0) {
    throwIssues(providerIssues);
  }

  const models: Record<string, ModelProfile> = {};
  const modelIssues: ProviderAdapterIssue[] = [];
  for (const [name, rawModel] of Object.entries(rawModels)) {
    const path = `models.${name}`;
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      modelIssues.push({
        path,
        message:
          "Invalid model profile name. Expected 1-64 characters starting with a letter or digit using letters, digits, dots, underscores, or hyphens.",
      });
      continue;
    }
    if (!isPlainRecord(rawModel)) {
      modelIssues.push({
        path,
        message: "Model profile must be an object.",
      });
      continue;
    }

    if (Object.hasOwn(rawModel, "connection")) {
      const conflicts = LEGACY_CONNECTION_FIELDS.filter((field) =>
        Object.hasOwn(rawModel, field),
      );
      if (conflicts.length > 0) {
        for (const field of conflicts) {
          modelIssues.push({
            path: `${path}.${field}`,
            message:
              'Legacy inline field cannot be combined with "connection"; move endpoint settings to providers.<connection>.',
          });
        }
        continue;
      }
      const parsed = modelProfileSchema.safeParse(rawModel);
      if (!parsed.success) {
        modelIssues.push(...zodIssues(parsed.error, path));
        continue;
      }
      models[name] = parsed.data;
      continue;
    }

    if (
      Object.hasOwn(rawModel, "provider") &&
      rawModel.provider !== "openai-compatible"
    ) {
      modelIssues.push({
        path: `${path}.provider`,
        message:
          'Legacy inline profiles only support provider "openai-compatible"; define a canonical provider connection for other adapters.',
      });
      continue;
    }

    const parsedLegacy = legacyModelProfileSchema.safeParse(rawModel);
    if (!parsedLegacy.success) {
      modelIssues.push(...zodIssues(parsedLegacy.error, path));
      continue;
    }
    const legacy = parsedLegacy.data;
    if (Object.hasOwn(rawProviders, name)) {
      modelIssues.push({
        path: `providers.${name}`,
        message: `Cannot synthesize legacy connection "${name}" because providers.${name} is already defined.`,
      });
      continue;
    }

    const adapterDef = registry.require("openai-compatible", {
      path: `${path}.provider`,
    });
    const context = { connectionName: name, path };
    const legacyIssues: ProviderAdapterIssue[] = [];

    let baseURL: string | undefined;
    const baseResult = validateProviderBaseURL(legacy.baseURL, {
      path: `${path}.baseURL`,
    });
    if (!baseResult.ok) {
      legacyIssues.push(...baseResult.issues);
    } else {
      const endpoint = adapterDef.validateEndpoint
        ? adapterDef.validateEndpoint(baseResult.value, context)
        : { ok: true as const, value: baseResult.value.normalized };
      if (!endpoint.ok) {
        legacyIssues.push(...endpoint.issues);
      } else {
        baseURL = endpoint.value;
      }
    }

    const authResult = adapterDef.resolveAuth(undefined, context);
    let authStrategy: ProviderAuthStrategy | undefined;
    if (!authResult.ok) {
      legacyIssues.push(...authResult.issues);
    } else {
      authStrategy = authResult.value;
    }

    const headersResult = validateProviderHeaders(legacy.headers, {
      path: `${path}.headers`,
      reservedHeaders: [
        ...(adapterDef.reservedHeaders ?? []),
        ...(authStrategy?.reservedHeaders ?? []),
      ],
    });
    if (!headersResult.ok) {
      legacyIssues.push(...headersResult.issues);
    }

    const apiKeyEnv = legacy.apiKeyEnv ?? adapterDef.defaultCredentialEnv;
    if (apiKeyEnv === undefined) {
      legacyIssues.push({
        path: `${path}.apiKeyEnv`,
        message: `Required because adapter "${adapterDef.id}" has no default credential environment variable.`,
      });
    }

    const fieldsResult = adapterDef.validateFields({}, context);
    if (!fieldsResult.ok) {
      legacyIssues.push(...fieldsResult.issues);
    }

    if (
      legacyIssues.length > 0 ||
      baseURL === undefined ||
      apiKeyEnv === undefined ||
      !headersResult.ok ||
      !fieldsResult.ok
    ) {
      modelIssues.push(...legacyIssues);
      continue;
    }

    const policy = resolveProviderExecutionPolicy();
    providers[name] = {
      adapter: adapterDef.id,
      baseURL,
      apiKeyEnv,
      headers: { ...headersResult.value },
      timeouts: policy.timeouts,
      retry: policy.retry,
      limits: policy.limits,
      circuitBreaker: policy.circuitBreaker,
      fields: fieldsResult.value,
    };

    const canonicalProfile = {
      connection: name,
      model: legacy.model,
      ...(legacy.contextWindow !== undefined
        ? { contextWindow: legacy.contextWindow }
        : {}),
      ...(legacy.temperature !== undefined
        ? { temperature: legacy.temperature }
        : {}),
      ...(legacy.maxOutputTokens !== undefined
        ? { maxOutputTokens: legacy.maxOutputTokens }
        : {}),
      ...(legacy.pricing !== undefined ? { pricing: legacy.pricing } : {}),
    };
    const parsedProfile = modelProfileSchema.safeParse(canonicalProfile);
    if (!parsedProfile.success) {
      modelIssues.push(...zodIssues(parsedProfile.error, path));
      continue;
    }
    models[name] = parsedProfile.data;
    warnings.push({
      code: "legacy_profile_normalized",
      path,
      message: `Legacy inline model profile "${name}" normalized to provider connection "${name}".`,
    });
  }
  if (modelIssues.length > 0) {
    throwIssues(modelIssues);
  }

  const roles: Record<string, ModelRole> = {};
  const roleIssues: ProviderAdapterIssue[] = [];
  for (const [name, rawRole] of Object.entries(rawRoles)) {
    const path = `roles.${name}`;
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      roleIssues.push({
        path,
        message:
          "Invalid model role name. Expected 1-64 characters starting with a letter or digit using letters, digits, dots, underscores, or hyphens.",
      });
      continue;
    }
    if (typeof rawRole === "string") {
      const parsedCandidate = providerNameSchema.safeParse(rawRole);
      if (!parsedCandidate.success) {
        roleIssues.push({
          path,
          message:
            "Legacy role must name a valid model profile (1-64 safe identifier characters).",
        });
        continue;
      }
      roles[name] = { candidates: [parsedCandidate.data] };
      warnings.push({
        code: "legacy_role_normalized",
        path,
        message: `Legacy role "${name}" string normalized to candidates ["${rawRole}"].`,
      });
      continue;
    }
    const parsed = modelRoleSchema.safeParse(rawRole);
    if (!parsed.success) {
      roleIssues.push(...zodIssues(parsed.error, path));
      continue;
    }
    roles[name] = parsed.data;
  }
  if (roleIssues.length > 0) {
    throwIssues(roleIssues);
  }

  const referenceIssues: ProviderAdapterIssue[] = [];
  const connectionNames = Object.keys(providers).sort();
  for (const [name, profile] of Object.entries(models)) {
    if (!Object.hasOwn(providers, profile.connection)) {
      referenceIssues.push({
        path: `models.${name}.connection`,
        message: `Unknown provider connection "${profile.connection}". Available connections: ${availableList(connectionNames)}.`,
      });
    }
  }
  const profileNames = Object.keys(models).sort();
  for (const [name, role] of Object.entries(roles)) {
    for (const [index, candidate] of role.candidates.entries()) {
      if (!Object.hasOwn(models, candidate)) {
        referenceIssues.push({
          path: `roles.${name}.candidates.${index}`,
          message: `Unknown model profile "${candidate}". Available profiles: ${availableList(profileNames)}.`,
        });
      }
    }
  }
  if (referenceIssues.length > 0) {
    throwIssues(referenceIssues);
  }

  return {
    config: { providers, models, roles },
    warnings,
  };
}

function normalizeConnection(
  name: string,
  raw: Record<string, unknown>,
  registry: ProviderAdapterRegistry,
  path: string,
  issues: ProviderAdapterIssue[],
): ProviderConnectionConfig | undefined {
  const start = issues.length;
  const adapterRaw = raw.adapter;
  if (typeof adapterRaw !== "string" || adapterRaw.trim() === "") {
    issues.push({
      path: `${path}.adapter`,
      message: "Adapter id is required.",
    });
    return undefined;
  }
  const adapterDef = registry.require(adapterRaw, {
    path: `${path}.adapter`,
  });
  const context = { connectionName: name, path };

  let baseURL: string | undefined;
  const baseResult = validateProviderBaseURL(raw.baseURL, {
    path: `${path}.baseURL`,
  });
  if (!baseResult.ok) {
    issues.push(...baseResult.issues);
  } else {
    const endpoint = adapterDef.validateEndpoint
      ? adapterDef.validateEndpoint(baseResult.value, context)
      : { ok: true as const, value: baseResult.value.normalized };
    if (!endpoint.ok) {
      issues.push(...endpoint.issues);
    } else {
      baseURL = endpoint.value;
    }
  }

  let apiKeyEnv: string | undefined;
  if (raw.apiKeyEnv !== undefined) {
    const parsed = providerEnvVarNameSchema.safeParse(raw.apiKeyEnv);
    if (!parsed.success) {
      issues.push(...zodIssues(parsed.error, `${path}.apiKeyEnv`));
    } else {
      apiKeyEnv = parsed.data;
    }
  } else {
    const fallback = adapterDef.defaultCredentialEnv;
    if (fallback === undefined) {
      issues.push({
        path: `${path}.apiKeyEnv`,
        message: `Required because adapter "${adapterDef.id}" has no default credential environment variable.`,
      });
    } else {
      const parsed = providerEnvVarNameSchema.safeParse(fallback);
      if (!parsed.success) {
        issues.push({
          path: `${path}.apiKeyEnv`,
          message:
            "Adapter default credential environment variable is not a valid environment variable name.",
        });
      } else {
        apiKeyEnv = parsed.data;
      }
    }
  }

  const authResult = adapterDef.resolveAuth(raw.auth, context);
  let authStrategy: ProviderAuthStrategy | undefined;
  if (!authResult.ok) {
    issues.push(...authResult.issues);
  } else {
    authStrategy = authResult.value;
  }

  const headersResult = validateProviderHeaders(raw.headers, {
    path: `${path}.headers`,
    reservedHeaders: [
      ...(adapterDef.reservedHeaders ?? []),
      ...(authStrategy?.reservedHeaders ?? []),
    ],
  });
  if (!headersResult.ok) {
    issues.push(...headersResult.issues);
  }

  const adapterFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!CONNECTION_COMMON_KEYS.has(key)) {
      adapterFields[key] = value;
    }
  }
  const fieldsResult = adapterDef.validateFields(adapterFields, context);
  if (!fieldsResult.ok) {
    issues.push(...fieldsResult.issues);
  }

  const policyRaw: Record<string, unknown> = {};
  for (const key of [
    "timeouts",
    "retry",
    "limits",
    "circuitBreaker",
  ] as const) {
    if (raw[key] !== undefined) {
      policyRaw[key] = raw[key];
    }
  }
  const parsedPolicy = providerExecutionPolicyInputSchema.safeParse(policyRaw);
  let policy: ProviderExecutionPolicy | undefined;
  if (!parsedPolicy.success) {
    issues.push(...zodIssues(parsedPolicy.error, path));
  } else {
    try {
      policy = resolveProviderExecutionPolicy(
        parsedPolicy.data as ProviderExecutionPolicyInput,
      );
    } catch (error) {
      if (error instanceof ConfigError) {
        issues.push({ path, message: error.message });
      } else {
        throw error;
      }
    }
  }

  if (
    issues.length > start ||
    baseURL === undefined ||
    apiKeyEnv === undefined ||
    policy === undefined ||
    !headersResult.ok ||
    !fieldsResult.ok
  ) {
    return undefined;
  }

  return {
    adapter: adapterDef.id,
    baseURL,
    apiKeyEnv,
    headers: { ...headersResult.value },
    ...(raw.auth !== undefined
      ? { auth: cloneConfigValue(raw.auth) as unknown }
      : {}),
    timeouts: policy.timeouts,
    retry: policy.retry,
    limits: policy.limits,
    circuitBreaker: policy.circuitBreaker,
    fields: fieldsResult.value,
  };
}

export type { ProviderCapabilityRequirementPath };
