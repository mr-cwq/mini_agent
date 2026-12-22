import {
  ConfigError,
  errorMessage,
  ProviderError,
  ProviderRequestError,
} from "@mini-agent/core";
import { resolveProviderConnectionAuth } from "../adapters/connection.js";
import {
  normalizeProviderDiscoveredModels,
  ProviderDiscoveryError,
} from "../adapters/discovery.js";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterRegistry,
} from "../adapters/registry.js";
import { hasControlCharacters, isPlainRecord } from "../adapters/security.js";
import {
  MAX_PROVIDER_PROBE_CHECKS,
  MAX_PROVIDER_PROBE_DETAIL_LENGTH,
  MAX_PROVIDER_PROBE_ID_LENGTH,
  PROVIDER_PROBE_CHECK_STATUSES,
  type ProviderAdapterDefinition,
  type ProviderAdapterDiagnosticContext,
  type ProviderAdapterResolution,
  type ProviderDiscoveredModelCandidate,
  type ProviderProbeCheck,
  type ProviderProbeCheckStatus,
} from "../adapters/types.js";
import type { ProviderConnectionConfig } from "../config/schema.js";
import {
  executeProviderOperation,
  type ProviderAttemptOperation,
  ProviderExecutionRuntime,
  providerConnectionExecutionPolicyInput,
} from "../execution/index.js";
import {
  checkProviderDiagnostics,
  providerTargetLocalFailure,
  sanitizeCheckReport,
} from "./check.js";
import { resolveProviderModelConnectionFilter } from "./models.js";
import type {
  ProviderCheckEntry,
  ProviderCheckFailureKind,
  ProviderCheckReport,
  ProviderCheckTargetResult,
  ProviderLiveCheckOptions,
  ProviderLiveConnectionModels,
  ProviderLiveModelsOptions,
  ProviderLiveModelsReport,
} from "./types.js";

class ProviderProbeReportError extends Error {
  constructor(message: string) {
    super(`Adapter probe returned an invalid report: ${message}`);
    this.name = "ProviderProbeReportError";
  }
}

function normalizeProbeReport(value: unknown): readonly ProviderProbeCheck[] {
  if (!isPlainRecord(value)) {
    throw new ProviderProbeReportError("expected an object.");
  }
  const checks = value.checks;
  if (
    !Array.isArray(checks) ||
    checks.length === 0 ||
    checks.length > MAX_PROVIDER_PROBE_CHECKS
  ) {
    throw new ProviderProbeReportError(
      `expected 1-${MAX_PROVIDER_PROBE_CHECKS} checks.`,
    );
  }
  const seen = new Set<string>();
  return checks.map((check): ProviderProbeCheck => {
    if (!isPlainRecord(check)) {
      throw new ProviderProbeReportError("malformed check entry.");
    }
    const id = check.id;
    if (
      typeof id !== "string" ||
      id.trim() === "" ||
      id.length > MAX_PROVIDER_PROBE_ID_LENGTH ||
      hasControlCharacters(id)
    ) {
      throw new ProviderProbeReportError("invalid check id.");
    }
    if (seen.has(id)) {
      throw new ProviderProbeReportError("duplicate check ids.");
    }
    seen.add(id);
    const status = check.status;
    if (
      typeof status !== "string" ||
      !(PROVIDER_PROBE_CHECK_STATUSES as readonly string[]).includes(status)
    ) {
      throw new ProviderProbeReportError("invalid check status.");
    }
    const detail = check.detail;
    if (
      detail !== undefined &&
      (typeof detail !== "string" ||
        detail.length > MAX_PROVIDER_PROBE_DETAIL_LENGTH ||
        hasControlCharacters(detail))
    ) {
      throw new ProviderProbeReportError("invalid check detail.");
    }
    return {
      id,
      status: status as ProviderProbeCheckStatus,
      ...(detail !== undefined ? { detail } : {}),
    };
  });
}

function liveFailureCheck(
  detail: string,
  failureKind: ProviderCheckFailureKind,
): ProviderCheckEntry {
  return {
    id: "live:probe",
    status: "fail",
    detail,
    failureKind,
  };
}

function liveSkipCheck(detail: string): ProviderCheckEntry {
  return { id: "live:probe", status: "skip", detail };
}

function normalizedConfigError(error: unknown): ProviderError | undefined {
  if (
    error instanceof ProviderError &&
    error.category === "protocol" &&
    typeof error.cause === "string" &&
    error.cause.startsWith("ConfigError:")
  ) {
    return error;
  }
  return undefined;
}

function isLocalLiveError(error: unknown): boolean {
  if (error instanceof ConfigError || error instanceof ProviderRequestError) {
    return true;
  }
  if (error instanceof ProviderError) {
    return (
      error.category === "credential" ||
      error.category === "unsupported_capability" ||
      normalizedConfigError(error) !== undefined
    );
  }
  return false;
}

function liveProbeFailureKind(error: unknown): ProviderCheckFailureKind {
  if (error instanceof ProviderProbeReportError) {
    return "live";
  }
  return isLocalLiveError(error) ? "local" : "live";
}

function diagnosticResolution(
  adapter: ProviderAdapterDefinition<object>,
  connectionName: string,
  connection: ProviderConnectionConfig,
  credential: string,
  options: { readonly fetchImpl?: typeof fetch },
): ProviderAdapterResolution<object> {
  return {
    connectionName,
    baseURL: connection.baseURL,
    fields: connection.fields,
    headers: connection.headers,
    auth: resolveProviderConnectionAuth(
      adapter,
      connectionName,
      connection.auth,
      connection.fields,
    ),
    credential,
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  };
}

async function runLiveOperation<TResult>(
  options: { readonly fetchImpl?: typeof fetch; readonly signal?: AbortSignal },
  adapter: ProviderAdapterDefinition<object>,
  connectionName: string,
  connection: ProviderConnectionConfig,
  runtime: ProviderExecutionRuntime,
  resolution: ProviderAdapterResolution<object>,
  operationKind: ProviderAttemptOperation,
  operation: (
    context: ProviderAdapterDiagnosticContext<object>,
  ) => Promise<TResult>,
): Promise<TResult> {
  try {
    return await executeProviderOperation({
      adapter: adapter.id,
      connection: connectionName,
      runtime,
      policy: providerConnectionExecutionPolicyInput(connection),
      bypassCircuitBreaker: true,
      operationKind,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      operation: (attempt) => operation({ ...resolution, attempt }),
    });
  } catch (error) {
    const configError = normalizedConfigError(error);
    if (configError !== undefined) {
      throw new ConfigError(configError.message, { cause: error });
    }
    throw error;
  }
}

async function discoverConnectionModels(
  options: ProviderLiveModelsOptions,
  registry: ProviderAdapterRegistry,
  runtime: ProviderExecutionRuntime,
  connectionName: string,
): Promise<ProviderLiveConnectionModels> {
  const connection = options.config.providers[connectionName];
  if (connection === undefined) {
    throw new ConfigError(`Unknown provider connection "${connectionName}".`);
  }
  const adapter = registry.require(connection.adapter, {
    path: `providers.${connectionName}.adapter`,
  });
  const listModels = adapter.listModels;
  if (listModels === undefined) {
    throw new ProviderError(
      `Adapter "${adapter.id}" does not implement model listing.`,
      {
        category: "unsupported_capability",
        retryable: false,
        provider: adapter.id,
        connection: connectionName,
      },
    );
  }
  const credential = await options.credentials.resolve(
    connectionName,
    connection,
  );
  const resolution = diagnosticResolution(
    adapter,
    connectionName,
    connection,
    credential,
    options,
  );
  const raw = await runLiveOperation(
    options,
    adapter,
    connectionName,
    connection,
    runtime,
    resolution,
    "models",
    (context) => listModels(context),
  );
  let models: readonly ProviderDiscoveredModelCandidate[];
  try {
    models = normalizeProviderDiscoveredModels(raw);
  } catch (error) {
    if (error instanceof ProviderDiscoveryError) {
      throw new ProviderError(error.message, {
        category: "protocol",
        retryable: false,
        provider: adapter.id,
        connection: connectionName,
      });
    }
    throw error;
  }
  return { connection: connectionName, adapter: adapter.id, models };
}

/**
 * Explicit live model discovery through the shared operation engine. Without a
 * connection filter, configured connections are processed sequentially in
 * config order; breaker reads and writes are bypassed while permits, timers,
 * retry, observations, and cancellation still apply. All connections are
 * attempted before reporting a failure, preferring local failures for exit 2.
 */
export async function discoverProviderModels(
  options: ProviderLiveModelsOptions,
): Promise<ProviderLiveModelsReport> {
  const registry = options.registry ?? createDefaultProviderRegistry();
  const runtime = options.runtime ?? new ProviderExecutionRuntime();
  const connection = resolveProviderModelConnectionFilter(
    options.config,
    options.connection,
  );
  const names =
    connection !== undefined
      ? [connection]
      : Object.keys(options.config.providers);
  const connections: ProviderLiveConnectionModels[] = [];
  const failures: unknown[] = [];
  for (const name of names) {
    try {
      connections.push(
        await discoverConnectionModels(options, registry, runtime, name),
      );
    } catch (error) {
      if (options.signal?.aborted === true) {
        throw error;
      }
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures.find((error) => isLocalLiveError(error)) ?? failures[0];
  }
  return { connection: connection ?? null, connections };
}

async function probeConnection(
  options: ProviderLiveCheckOptions,
  registry: ProviderAdapterRegistry,
  runtime: ProviderExecutionRuntime,
  connectionName: string,
): Promise<readonly ProviderCheckEntry[]> {
  const connection = options.config.providers[connectionName];
  if (connection === undefined) {
    return [
      liveFailureCheck(
        `Unknown provider connection "${connectionName}".`,
        "local",
      ),
    ];
  }
  let adapter: ProviderAdapterDefinition<object>;
  try {
    adapter = registry.require(connection.adapter, {
      path: `providers.${connectionName}.adapter`,
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      return [liveFailureCheck(error.message, "local")];
    }
    throw error;
  }
  const probe = adapter.probe;
  if (probe === undefined) {
    return [
      liveSkipCheck(`Adapter "${adapter.id}" does not implement a live probe.`),
    ];
  }
  let resolution: ProviderAdapterResolution<object>;
  try {
    const credential = await options.credentials.resolve(
      connectionName,
      connection,
    );
    resolution = diagnosticResolution(
      adapter,
      connectionName,
      connection,
      credential,
      options,
    );
  } catch (error) {
    if (error instanceof ProviderError || error instanceof ConfigError) {
      return [liveFailureCheck(error.message, "local")];
    }
    throw error;
  }
  try {
    const raw = await runLiveOperation(
      options,
      adapter,
      connectionName,
      connection,
      runtime,
      resolution,
      "probe",
      (context) => probe(context),
    );
    return normalizeProbeReport(raw).map((check) => ({
      id: `live:${check.id}`,
      status: check.status,
      detail:
        check.detail ??
        `Adapter probe check "${check.id}" returned ${check.status}.`,
      ...(check.status === "fail" ? { failureKind: "live" as const } : {}),
    }));
  } catch (error) {
    if (options.signal?.aborted === true) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : errorMessage(error);
    return [
      liveFailureCheck(
        detail.trim() === "" ? "Live provider probe failed." : detail,
        liveProbeFailureKind(error),
      ),
    ];
  }
}

/**
 * Runs offline checks, then explicit live adapter probes for each selected
 * connection through the shared operation engine. Probe failures become failed
 * live check entries; offline failures keep exit-2 precedence.
 */
export async function checkProviderDiagnosticsLive(
  options: ProviderLiveCheckOptions,
): Promise<ProviderCheckReport> {
  const registry = options.registry ?? createDefaultProviderRegistry();
  const runtime = options.runtime ?? new ProviderExecutionRuntime();
  const offline = await checkProviderDiagnostics({
    config: options.config,
    credentials: options.credentials,
    registry,
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(options.capabilities !== undefined
      ? { capabilities: options.capabilities }
      : {}),
    ...(options.knownSecrets !== undefined
      ? { knownSecrets: options.knownSecrets }
      : {}),
  });
  const connectionTargets = new Set(
    offline.targets
      .filter((target) => target.kind === "connection")
      .map((target) => target.name),
  );
  const probeCache = new Map<string, Promise<readonly ProviderCheckEntry[]>>();
  const probeFor = (
    connectionName: string,
  ): Promise<readonly ProviderCheckEntry[]> => {
    const cached = probeCache.get(connectionName);
    if (cached !== undefined) {
      return cached;
    }
    const result = probeConnection(options, registry, runtime, connectionName);
    probeCache.set(connectionName, result);
    return result;
  };

  const neededConnections = new Set<string>();
  for (const target of offline.targets) {
    if (target.kind === "connection") {
      if (!providerTargetLocalFailure(target)) {
        neededConnections.add(target.name);
      }
      continue;
    }
    const profile = options.config.models[target.name];
    if (
      profile !== undefined &&
      Object.hasOwn(options.config.providers, profile.connection) &&
      !connectionTargets.has(profile.connection) &&
      !providerTargetLocalFailure(target)
    ) {
      neededConnections.add(profile.connection);
    }
  }
  for (const connectionName of Object.keys(options.config.providers)) {
    if (neededConnections.has(connectionName)) {
      await probeFor(connectionName);
    }
  }

  const targets: ProviderCheckTargetResult[] = [];
  for (const target of offline.targets) {
    let liveChecks: readonly ProviderCheckEntry[];
    if (target.kind === "connection") {
      liveChecks = providerTargetLocalFailure(target)
        ? [
            liveSkipCheck(
              "Skipped because local configuration or credential checks failed.",
            ),
          ]
        : await probeFor(target.name);
    } else {
      const profile = options.config.models[target.name];
      if (
        profile === undefined ||
        !Object.hasOwn(options.config.providers, profile.connection)
      ) {
        liveChecks = [
          liveSkipCheck(
            "Skipped because the profile configuration failed to resolve.",
          ),
        ];
      } else if (connectionTargets.has(profile.connection)) {
        liveChecks = [];
      } else if (providerTargetLocalFailure(target)) {
        liveChecks = [
          liveSkipCheck(
            "Skipped because local configuration or credential checks failed.",
          ),
        ];
      } else {
        liveChecks = await probeFor(profile.connection);
      }
    }
    const checks = [...target.checks, ...liveChecks];
    targets.push({
      ...target,
      checks,
      status: checks.some((check) => check.status === "fail") ? "fail" : "pass",
    });
  }
  const roles = offline.roles;
  const status =
    targets.some((target) => target.status === "fail") ||
    roles.some((role) => role.status === "fail")
      ? "fail"
      : "pass";
  return sanitizeCheckReport(
    { status, targets, roles },
    options.knownSecrets?.() ?? [],
  );
}

/** Classifies a failed check report as local (exit 2) or live (exit 3). */
export function providerCheckFailureKind(
  report: ProviderCheckReport,
): ProviderCheckFailureKind | undefined {
  if (report.status === "pass") {
    return undefined;
  }
  const failedChecks = report.targets.flatMap((target) =>
    target.checks.filter((check) => check.status === "fail"),
  );
  if (
    report.roles.some((role) => role.status === "fail") ||
    failedChecks.some((check) => check.failureKind !== "live")
  ) {
    return "local";
  }
  return failedChecks.some((check) => check.failureKind === "live")
    ? "live"
    : "local";
}
