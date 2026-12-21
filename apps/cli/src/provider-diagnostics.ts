import {
  checkProviderDiagnostics,
  checkProviderDiagnosticsLive,
  discoverProviderModels,
  isProviderCapabilityRequirementPath,
  listProviderDiagnostics,
  listProviderModels,
  PROVIDER_CAPABILITY_REQUIREMENT_PATHS,
  type ProviderCapabilityRequirementPath,
  type ProviderCheckReport,
  ProviderDiagnosticTargetError,
  type ProviderListReport,
  type ProviderLiveConnectionModels,
  type ProviderLiveModelsReport,
  type ProviderModelEntry,
  providerCheckFailureKind,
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
  renderProviderLiveModelsText,
  renderProviderModelsText,
} from "./provider-diagnostics-text.js";

export interface ProviderCheckCommandOptions {
  readonly target?: string;
  readonly capabilities?: readonly string[];
  readonly live?: boolean;
}

export interface ProviderModelsCommandOptions {
  readonly live?: boolean;
}

export interface ProviderModelsOfflineResult {
  readonly connection: string | null;
  readonly profiles: readonly ProviderModelEntry[];
}

export interface ProviderModelsLiveResult {
  readonly connection: string | null;
  readonly connections: readonly ProviderLiveConnectionModels[];
}

export type ProviderModelsCommandResult =
  ProviderModelsOfflineResult | ProviderModelsLiveResult;

/** Maps a check report to the provider CLI exit code (0/2/3). */
export function providerCheckExitCode(
  report: ProviderCheckReport,
): ProviderCliExitCode {
  const failure = providerCheckFailureKind(report);
  if (failure === undefined) {
    return PROVIDER_CLI_EXIT_CODES.success;
  }
  return failure === "local"
    ? PROVIDER_CLI_EXIT_CODES.local
    : PROVIDER_CLI_EXIT_CODES.live;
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

/** `provider models [connection]`: offline profiles or explicit live discovery. */
export function providerModelsCommand(
  context: ProviderCliContext,
  connectionName?: string,
  options: ProviderModelsCommandOptions = {},
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<
      ProviderCliCommandResult<ProviderModelsCommandResult>
    > => {
      const { config, warnings } = await loadProviderCliConfig(context);
      if (options.live === true) {
        let report: ProviderLiveModelsReport;
        try {
          report = await discoverProviderModels({
            config,
            credentials: context.credentials,
            registry: context.registry,
            runtime: context.execution,
            ...(connectionName !== undefined
              ? { connection: connectionName }
              : {}),
            fetchImpl: context.fetch,
          });
        } catch (error) {
          rethrowDiagnosticTargetError(error, "connection_not_found");
        }
        const data: ProviderModelsLiveResult = {
          connection: report.connection,
          connections: report.connections,
        };
        return {
          data,
          text: renderProviderLiveModelsText(report),
          warnings,
        };
      }
      let profiles: readonly ProviderModelEntry[];
      try {
        profiles = listProviderModels(
          config,
          connectionName !== undefined ? { connection: connectionName } : {},
        );
      } catch (error) {
        rethrowDiagnosticTargetError(error, "connection_not_found");
      }
      const data: ProviderModelsOfflineResult = {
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

/** `provider check [target] [--capability ...] [--live]`: diagnostics. */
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
        report =
          options.live === true
            ? await checkProviderDiagnosticsLive({
                config,
                registry: context.registry,
                credentials: context.credentials,
                runtime: context.execution,
                fetchImpl: context.fetch,
                ...(options.target !== undefined
                  ? { target: options.target }
                  : {}),
                capabilities,
                knownSecrets: () => context.knownSecrets(),
              })
            : await checkProviderDiagnostics({
                config,
                registry: context.registry,
                credentials: context.credentials,
                ...(options.target !== undefined
                  ? { target: options.target }
                  : {}),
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
        exitCode: providerCheckExitCode(report),
      };
    },
  );
}
