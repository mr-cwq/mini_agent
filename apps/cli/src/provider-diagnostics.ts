import {
  checkProviderDiagnostics,
  isProviderCapabilityRequirementPath,
  listProviderDiagnostics,
  listProviderModels,
  PROVIDER_CAPABILITY_REQUIREMENT_PATHS,
  type ProviderCapabilityRequirementPath,
  type ProviderCheckReport,
  ProviderDiagnosticTargetError,
  type ProviderListReport,
  type ProviderModelEntry,
} from "@mini-agent/providers";
import {
  PROVIDER_CLI_EXIT_CODES,
  type ProviderCliCommandResult,
  type ProviderCliContext,
  ProviderCliError,
  type ProviderCliExitCode,
  runProviderCliCommand,
} from "./provider-cli.js";
import { loadProviderCliConfig } from "./provider-config.js";
import {
  renderProviderCheckText,
  renderProviderListText,
  renderProviderModelsText,
} from "./provider-diagnostics-text.js";

export interface ProviderCheckCommandOptions {
  readonly target?: string;
  readonly capabilities?: readonly string[];
}

export interface ProviderModelsCommandResult {
  readonly connection: string | null;
  readonly profiles: readonly ProviderModelEntry[];
}

/** Validates repeatable `--capability` leaf paths before running checks. */
export function parseProviderCheckCapabilities(
  values: readonly string[] | undefined,
): readonly ProviderCapabilityRequirementPath[] {
  const parsed: ProviderCapabilityRequirementPath[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    if (!isProviderCapabilityRequirementPath(value)) {
      throw new ProviderCliError(
        "invalid_argument",
        `Unknown capability requirement "${value}". Expected one of: ${PROVIDER_CAPABILITY_REQUIREMENT_PATHS.join(", ")}.`,
      );
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    parsed.push(value);
  }
  return parsed;
}

function rethrowDiagnosticTargetError(
  error: unknown,
  notFoundCode: string,
): never {
  if (error instanceof ProviderDiagnosticTargetError) {
    throw new ProviderCliError(
      error.code === "malformed_target" ? "invalid_argument" : notFoundCode,
      error.message,
      { cause: error },
    );
  }
  throw error;
}

/** `provider list`: offline connections, profiles, roles, and capabilities. */
export function providerListCommand(
  context: ProviderCliContext,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderListReport>> => {
      const { config, warnings } = await loadProviderCliConfig(context);
      const data = listProviderDiagnostics(config, context.registry, {
        knownSecrets: () => context.knownSecrets(),
      });
      return { data, text: renderProviderListText(data), warnings };
    },
  );
}

/** `provider models [connection]`: offline configured profile listing. */
export function providerModelsCommand(
  context: ProviderCliContext,
  connectionName?: string,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<
      ProviderCliCommandResult<ProviderModelsCommandResult>
    > => {
      const { config, warnings } = await loadProviderCliConfig(context);
      let profiles: readonly ProviderModelEntry[];
      try {
        profiles = listProviderModels(
          config,
          connectionName !== undefined ? { connection: connectionName } : {},
        );
      } catch (error) {
        rethrowDiagnosticTargetError(error, "connection_not_found");
      }
      const data: ProviderModelsCommandResult = {
        connection: connectionName ?? null,
        profiles,
      };
      return {
        data,
        text: renderProviderModelsText(profiles),
        warnings,
      };
    },
  );
}

/** `provider check [target] [--capability ...]`: offline diagnostics. */
export function providerCheckCommand(
  context: ProviderCliContext,
  options: ProviderCheckCommandOptions = {},
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderCheckReport>> => {
      const capabilities = parseProviderCheckCapabilities(options.capabilities);
      const { config, warnings } = await loadProviderCliConfig(context);
      let report: ProviderCheckReport;
      try {
        report = await checkProviderDiagnostics({
          config,
          registry: context.registry,
          credentials: context.credentials,
          ...(options.target !== undefined ? { target: options.target } : {}),
          capabilities,
          knownSecrets: () => context.knownSecrets(),
        });
      } catch (error) {
        rethrowDiagnosticTargetError(error, "target_not_found");
      }
      return {
        data: report,
        text: renderProviderCheckText(report),
        warnings,
        exitCode:
          report.status === "pass"
            ? PROVIDER_CLI_EXIT_CODES.success
            : PROVIDER_CLI_EXIT_CODES.local,
      };
    },
  );
}
