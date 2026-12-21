import {
  PROVIDER_NAME_PATTERN,
  type ProviderConfig,
} from "../config/schema.js";
import { ProviderDiagnosticTargetError } from "./errors.js";
import { availableNames, compareDiagnosticNames } from "./names.js";
import type { ProviderModelEntry } from "./types.js";

/** Validates an optional model connection filter; returns undefined when omitted. */
export function resolveProviderModelConnectionFilter(
  config: ProviderConfig,
  connection: string | undefined,
): string | undefined {
  if (connection === undefined) {
    return undefined;
  }
  if (!PROVIDER_NAME_PATTERN.test(connection)) {
    throw new ProviderDiagnosticTargetError(
      "malformed_target",
      "Invalid connection name. Expected 1-64 safe identifier characters.",
    );
  }
  if (!Object.hasOwn(config.providers, connection)) {
    throw new ProviderDiagnosticTargetError(
      "target_not_found",
      `Unknown provider connection "${connection}". Configured connections: ${availableNames(
        Object.keys(config.providers).sort(compareDiagnosticNames),
      )}.`,
    );
  }
  return connection;
}

/** Offline configured profile list, optionally filtered by connection name. */
export function listProviderModels(
  config: ProviderConfig,
  options: { readonly connection?: string } = {},
): readonly ProviderModelEntry[] {
  const connection = resolveProviderModelConnectionFilter(
    config,
    options.connection,
  );
  return Object.entries(config.models)
    .sort(([left], [right]) => compareDiagnosticNames(left, right))
    .flatMap(([name, profile]) => {
      if (connection !== undefined && profile.connection !== connection) {
        return [];
      }
      return [
        {
          name,
          connection: profile.connection,
          model: profile.model,
        },
      ];
    });
}
