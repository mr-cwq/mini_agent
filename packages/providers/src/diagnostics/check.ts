import {
  ConfigError,
  missingCapabilities,
  ProviderError,
  sanitizeProviderErrorText,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterRegistry,
} from "../adapters/registry.js";
import {
  type ResolvedProviderProfile,
  resolveProviderProfile,
  resolveProviderRole,
} from "../config/resolve.js";
import type {
  ProviderCapabilityRequirementPath,
  ProviderConfig,
  ProviderConnectionConfig,
} from "../config/schema.js";
import type { ProviderCredentialStatus } from "../credentials/types.js";
import { compareDiagnosticNames } from "./names.js";
import {
  type ProviderCheckTarget,
  resolveProviderCheckTargets,
} from "./targets.js";
import type {
  ProviderCheckEntry,
  ProviderCheckOptions,
  ProviderCheckReport,
  ProviderCheckTargetResult,
  ProviderCredentialStatusReader,
  ProviderRoleCheckResult,
} from "./types.js";

interface CredentialOutcome {
  readonly status: "pass" | "fail";
  readonly detail: string;
  readonly credential?: ProviderCredentialStatus;
}

function credentialDetail(
  connection: ProviderConnectionConfig,
  status: ProviderCredentialStatus,
): CredentialOutcome {
  if (status.source === "env") {
    return {
      status: "pass",
      detail: `Credential source: env (${status.envVar}).`,
      credential: status,
    };
  }
  if (status.source === "keychain") {
    return {
      status: "pass",
      detail: "Credential source: keychain (present).",
      credential: status,
    };
  }
  const reason =
    status.keychain === "missing"
      ? `environment variable "${connection.apiKeyEnv}" is not set; no OS keychain entry`
      : `environment variable "${connection.apiKeyEnv}" is not set; OS keychain is unavailable`;
  return {
    status: "fail",
    detail: `Credential source: none (${reason}).`,
    credential: status,
  };
}

async function readCredentialOutcome(
  credentials: ProviderCredentialStatusReader,
  connectionName: string,
  connection: ProviderConnectionConfig,
): Promise<CredentialOutcome> {
  let status: ProviderCredentialStatus;
  try {
    status = await credentials.status(connectionName, connection);
  } catch (error) {
    if (error instanceof ProviderError && error.category === "credential") {
      return { status: "fail", detail: error.message };
    }
    throw error;
  }
  return credentialDetail(connection, status);
}

function targetStatus(checks: readonly ProviderCheckEntry[]): "pass" | "fail" {
  return checks.some((check) => check.status === "fail") ? "fail" : "pass";
}

/** True when a target's offline configuration or credential checks failed. */
export function providerTargetLocalFailure(
  target: ProviderCheckTargetResult,
): boolean {
  return target.checks.some(
    (check) =>
      (check.id === "config" || check.id === "credential") &&
      check.status === "fail",
  );
}

function credentialCheckEntry(
  credential: CredentialOutcome,
): ProviderCheckEntry {
  return {
    id: "credential",
    status: credential.status,
    detail: credential.detail,
    ...(credential.credential !== undefined
      ? { credential: credential.credential }
      : {}),
  };
}

function skippedCapabilityEntries(
  requestedCapabilities: readonly ProviderCapabilityRequirementPath[],
  detail: string,
): readonly ProviderCheckEntry[] {
  return requestedCapabilities.map((capability) => ({
    id: `capability:${capability}`,
    status: "skip",
    detail,
    capability,
  }));
}

function profileChecks(
  targetName: string,
  resolved: ResolvedProviderProfile,
  requestedCapabilities: readonly ProviderCapabilityRequirementPath[],
  credential: CredentialOutcome,
): ProviderCheckTargetResult {
  const checks: ProviderCheckEntry[] = [
    {
      id: "config",
      status: "pass",
      detail: `Profile "${targetName}" resolves to connection "${resolved.connectionName}" (adapter "${resolved.adapter.id}").`,
    },
  ];
  if (requestedCapabilities.length === 0) {
    checks.push({
      id: "capabilities",
      status: "skip",
      detail: "No capability requirements were requested.",
    });
  } else {
    const missing = new Set(
      missingCapabilities(resolved.capabilities, requestedCapabilities),
    );
    for (const capability of requestedCapabilities) {
      const supported = !missing.has(capability);
      checks.push({
        id: `capability:${capability}`,
        status: supported ? "pass" : "fail",
        detail: `Capability "${capability}" is ${
          supported ? "" : "not "
        }supported.`,
        capability,
      });
    }
  }
  checks.push(credentialCheckEntry(credential));
  return {
    kind: "profile",
    name: targetName,
    status: targetStatus(checks),
    checks,
  };
}

function failedProfileChecks(
  targetName: string,
  detail: string,
  requestedCapabilities: readonly ProviderCapabilityRequirementPath[],
): ProviderCheckTargetResult {
  const skipDetail =
    "Skipped because the profile configuration failed to resolve.";
  return {
    kind: "profile",
    name: targetName,
    status: "fail",
    checks: [
      { id: "config", status: "fail", detail },
      ...(requestedCapabilities.length === 0
        ? [{ id: "capabilities", status: "skip" as const, detail: skipDetail }]
        : skippedCapabilityEntries(requestedCapabilities, skipDetail)),
      {
        id: "credential",
        status: "skip",
        detail: skipDetail,
      },
    ],
  };
}

function relevantRoleNames(
  config: ProviderConfig,
  targets: readonly ProviderCheckTarget[],
  allRoles: boolean,
): readonly string[] {
  const roleNames = Object.keys(config.roles).sort(compareDiagnosticNames);
  if (allRoles) {
    return roleNames;
  }
  const profileNames = new Set<string>();
  const connectionNames = new Set<string>();
  for (const target of targets) {
    if (target.kind === "profile") {
      profileNames.add(target.name);
    } else {
      connectionNames.add(target.name);
    }
  }
  for (const [name, profile] of Object.entries(config.models)) {
    if (connectionNames.has(profile.connection)) {
      profileNames.add(name);
    }
  }
  return roleNames.filter((roleName) => {
    const role = config.roles[roleName];
    return role?.candidates.some((candidate) => profileNames.has(candidate));
  });
}

function roleChecks(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  roleNames: readonly string[],
): readonly ProviderRoleCheckResult[] {
  return roleNames.flatMap((roleName): ProviderRoleCheckResult[] => {
    const role = config.roles[roleName];
    if (role === undefined) {
      return [];
    }
    try {
      const resolved = resolveProviderRole(config, registry, roleName);
      const required = role.require ?? [];
      const detail =
        required.length > 0
          ? `Role "${roleName}" resolves to profile "${resolved.profileName}" satisfying require [${required.join(", ")}].`
          : `Role "${roleName}" resolves to profile "${resolved.profileName}" (no capability requirements).`;
      return [
        {
          name: roleName,
          status: "pass",
          detail,
          selected: resolved.profileName,
        },
      ];
    } catch (error) {
      if (error instanceof ConfigError) {
        return [{ name: roleName, status: "fail", detail: error.message }];
      }
      throw error;
    }
  });
}

export function sanitizeCheckReport(
  report: ProviderCheckReport,
  knownSecrets: readonly string[],
): ProviderCheckReport {
  const sanitize = (detail: string): string =>
    sanitizeProviderErrorText(detail, { knownSecrets });
  return {
    status: report.status,
    targets: report.targets.map((target) => ({
      ...target,
      checks: target.checks.map((check) => ({
        ...check,
        detail: sanitize(check.detail),
      })),
    })),
    roles: report.roles.map((role) => ({
      ...role,
      detail: sanitize(role.detail),
    })),
  };
}

/**
 * Runs offline provider diagnostics for one profile/connection target or for
 * every configured connection, profile, and role. Uses the same profile and
 * role resolution as runtime; only credential source is reported.
 */
export async function checkProviderDiagnostics(
  options: ProviderCheckOptions,
): Promise<ProviderCheckReport> {
  const registry = options.registry ?? createDefaultProviderRegistry();
  const requestedCapabilities = options.capabilities ?? [];
  const targets = resolveProviderCheckTargets(options.config, options.target);
  const credentialCache = new Map<string, Promise<CredentialOutcome>>();
  const credentialOutcome = (
    name: string,
    connection: ProviderConnectionConfig,
  ): Promise<CredentialOutcome> => {
    const cached = credentialCache.get(name);
    if (cached !== undefined) {
      return cached;
    }
    const outcome = readCredentialOutcome(
      options.credentials,
      name,
      connection,
    );
    credentialCache.set(name, outcome);
    return outcome;
  };

  const targetResults: ProviderCheckTargetResult[] = [];
  for (const target of targets) {
    if (target.kind === "connection") {
      const connectionName = target.name;
      const connection = options.config.providers[connectionName];
      const checks: ProviderCheckEntry[] = [];
      if (connection === undefined) {
        checks.push({
          id: "config",
          status: "fail",
          detail: `Unknown provider connection "${connectionName}".`,
        });
      } else {
        try {
          registry.require(connection.adapter, {
            path: `providers.${connectionName}.adapter`,
          });
          checks.push({
            id: "config",
            status: "pass",
            detail: `Connection "${connectionName}" uses adapter "${connection.adapter}".`,
          });
        } catch (error) {
          if (error instanceof ConfigError) {
            checks.push({
              id: "config",
              status: "fail",
              detail: error.message,
            });
          } else {
            throw error;
          }
        }
      }
      checks.push(
        ...skippedCapabilityEntries(
          requestedCapabilities,
          "Capability requirements apply to model profiles; target a profile to evaluate them.",
        ),
      );
      if (connection === undefined) {
        checks.push({
          id: "credential",
          status: "skip",
          detail: "Skipped because the provider connection is not configured.",
        });
      } else {
        const credential = await credentialOutcome(connectionName, connection);
        checks.push(credentialCheckEntry(credential));
      }
      targetResults.push({
        kind: "connection",
        name: connectionName,
        status: targetStatus(checks),
        checks,
      });
      continue;
    }

    const profileName = target.name;
    let resolved: ResolvedProviderProfile;
    try {
      resolved = resolveProviderProfile(options.config, profileName, registry);
    } catch (error) {
      if (error instanceof ConfigError) {
        targetResults.push(
          failedProfileChecks(
            profileName,
            error.message,
            requestedCapabilities,
          ),
        );
        continue;
      }
      throw error;
    }
    const credential = await credentialOutcome(
      resolved.connectionName,
      resolved.connection,
    );
    targetResults.push(
      profileChecks(profileName, resolved, requestedCapabilities, credential),
    );
  }

  const roles = roleChecks(
    options.config,
    registry,
    relevantRoleNames(options.config, targets, options.target === undefined),
  );
  const status =
    targetResults.some((target) => target.status === "fail") ||
    roles.some((role) => role.status === "fail")
      ? "fail"
      : "pass";
  return sanitizeCheckReport(
    { status, targets: targetResults, roles },
    options.knownSecrets?.() ?? [],
  );
}
