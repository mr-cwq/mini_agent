import {
  PROVIDER_NAME_PATTERN,
  type ProviderConfig,
} from "../config/schema.js";
import { ProviderDiagnosticTargetError } from "./errors.js";
import { availableNames, compareDiagnosticNames } from "./names.js";

export type ProviderCheckTargetKind = "connection" | "profile";

export interface ProviderCheckTarget {
  readonly kind: ProviderCheckTargetKind;
  readonly name: string;
}

function malformedTarget(): ProviderDiagnosticTargetError {
  return new ProviderDiagnosticTargetError(
    "malformed_target",
    "Invalid provider check target. Expected profile:<name>, connection:<name>, or a bare profile/connection name using 1-64 safe identifier characters.",
  );
}

function unknownProfile(name: string, config: ProviderConfig): never {
  throw new ProviderDiagnosticTargetError(
    "target_not_found",
    `Unknown model profile "${name}". Configured profiles: ${availableNames(
      Object.keys(config.models).sort(compareDiagnosticNames),
    )}.`,
  );
}

function unknownConnection(name: string, config: ProviderConfig): never {
  throw new ProviderDiagnosticTargetError(
    "target_not_found",
    `Unknown provider connection "${name}". Configured connections: ${availableNames(
      Object.keys(config.providers).sort(compareDiagnosticNames),
    )}.`,
  );
}

/**
 * Resolves an optional `provider check` target. Bare names prefer a model
 * profile, then a connection; qualified targets require a safe name after the
 * prefix. No target selects every connection, then every profile.
 */
export function resolveProviderCheckTargets(
  config: ProviderConfig,
  target?: string,
): readonly ProviderCheckTarget[] {
  if (target === undefined) {
    return [
      ...Object.keys(config.providers)
        .sort(compareDiagnosticNames)
        .map((name): ProviderCheckTarget => ({ kind: "connection", name })),
      ...Object.keys(config.models)
        .sort(compareDiagnosticNames)
        .map((name): ProviderCheckTarget => ({ kind: "profile", name })),
    ];
  }

  const colon = target.indexOf(":");
  if (colon >= 0) {
    const prefix = target.slice(0, colon);
    const name = target.slice(colon + 1);
    if (
      (prefix !== "profile" && prefix !== "connection") ||
      !PROVIDER_NAME_PATTERN.test(name)
    ) {
      throw malformedTarget();
    }
    if (prefix === "profile") {
      if (!Object.hasOwn(config.models, name)) {
        unknownProfile(name, config);
      }
      return [{ kind: "profile", name }];
    }
    if (!Object.hasOwn(config.providers, name)) {
      unknownConnection(name, config);
    }
    return [{ kind: "connection", name }];
  }

  if (!PROVIDER_NAME_PATTERN.test(target)) {
    throw malformedTarget();
  }
  if (Object.hasOwn(config.models, target)) {
    return [{ kind: "profile", name: target }];
  }
  if (Object.hasOwn(config.providers, target)) {
    return [{ kind: "connection", name: target }];
  }
  throw new ProviderDiagnosticTargetError(
    "target_not_found",
    `Unknown provider check target "${target}". Configured profiles: ${availableNames(
      Object.keys(config.models).sort(compareDiagnosticNames),
    )}. Configured connections: ${availableNames(
      Object.keys(config.providers).sort(compareDiagnosticNames),
    )}.`,
  );
}
