import {
  PROVIDER_NAME_PATTERN,
  type ProviderConfig,
} from "../config/schema.js";
import { ProviderDiagnosticTargetError } from "./errors.js";
import { availableNames, compareDiagnosticNames } from "./names.js";
import type { ProviderModelEntry } from "./types.js";

/** Offline configured profile list, optionally filtered by connection name. */
export function listProviderModels(
  config: ProviderConfig,
  options: { readonly connection?: string } = {},
): readonly ProviderModelEntry[] {
  const connection = options.connection;
  if (connection !== undefined) {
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
  }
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
