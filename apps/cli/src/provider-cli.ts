import process from "node:process";
import {
  ConfigError,
  errorMessage,
  ProviderError,
  ProviderRequestError,
  redactSecrets,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  createProviderCredentialService,
  type ProviderAdapterRegistry,
  type ProviderCredentialService,
  ProviderExecutionRuntime,
} from "@mini-agent/providers";
import {
  defaultGlobalConfigPath,
  defaultProjectConfigPath,
  formatProviderConfigWarning,
} from "./config.js";
import {
  nodeProviderCliFilePort,
  type ProviderCliFilePort,
} from "./provider-cli-files.js";
import {
  createProcessProviderCliInput,
  type ProviderCliInput,
} from "./provider-input.js";

export const PROVIDER_CLI_SCHEMA_VERSION = 1 as const;

export const PROVIDER_CLI_OUTPUT_FORMATS = ["text", "json"] as const;
export type ProviderCliOutputFormat =
  (typeof PROVIDER_CLI_OUTPUT_FORMATS)[number];

export const PROVIDER_CLI_EXIT_CODES = Object.freeze({
  success: 0,
  local: 2,
  live: 3,
  internal: 1,
} as const);

export type ProviderCliSuccessExitCode = typeof PROVIDER_CLI_EXIT_CODES.success;
export type ProviderCliFailureExitCode =
  | typeof PROVIDER_CLI_EXIT_CODES.internal
  | typeof PROVIDER_CLI_EXIT_CODES.local
  | typeof PROVIDER_CLI_EXIT_CODES.live;
export type ProviderCliExitCode =
  ProviderCliSuccessExitCode | ProviderCliFailureExitCode;

export interface ProviderCliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface ProviderCliConfigPaths {
  globalConfigPath: string;
  projectConfigPath: string;
}

/** Ports shared by every `provider` subcommand. */
export interface ProviderCliContext {
  readonly io: ProviderCliIO;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly configPaths: ProviderCliConfigPaths;
  readonly registry: ProviderAdapterRegistry;
  readonly credentials: ProviderCredentialService;
  /** Credential values resolved or stored through this context, for redaction. */
  readonly knownSecrets: () => readonly string[];
  readonly input: ProviderCliInput;
  readonly fetch: typeof fetch;
  readonly execution: ProviderExecutionRuntime;
  readonly files: ProviderCliFilePort;
  readonly outputFormat: ProviderCliOutputFormat;
  /** Optional caller cancellation linked into provider operation attempts. */
  readonly signal?: AbortSignal;
}

export interface ProviderCliContextOverrides {
  io?: ProviderCliIO;
  cwd?: string;
  env?: Record<string, string | undefined>;
  configPaths?: Partial<ProviderCliConfigPaths>;
  registry?: ProviderAdapterRegistry;
  credentials?: ProviderCredentialService;
  input?: ProviderCliInput;
  fetch?: typeof fetch;
  execution?: ProviderExecutionRuntime;
  files?: ProviderCliFilePort;
  outputFormat?: string;
  signal?: AbortSignal;
}

export interface ProviderCliErrorOptions {
  exitCode?: ProviderCliFailureExitCode;
  cause?: unknown;
}

/** Stable provider CLI failure carrying its machine code and exit code. */
export class ProviderCliError extends Error {
  readonly code: string;
  readonly exitCode: ProviderCliFailureExitCode;

  constructor(
    code: string,
    message: string,
    options: ProviderCliErrorOptions = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ProviderCliError";
    this.code = code;
    this.exitCode = options.exitCode ?? PROVIDER_CLI_EXIT_CODES.local;
  }
}

export interface ProviderCliWarning {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface ProviderCliFailure {
  readonly code: string;
  readonly message: string;
  readonly exitCode: ProviderCliFailureExitCode;
}

export interface ProviderCliSuccessEnvelope<T> {
  readonly schemaVersion: typeof PROVIDER_CLI_SCHEMA_VERSION;
  readonly ok: true;
  readonly data: T;
}

export interface ProviderCliErrorEnvelope {
  readonly schemaVersion: typeof PROVIDER_CLI_SCHEMA_VERSION;
  readonly ok: false;
  readonly error: ProviderCliFailure;
}

export interface ProviderCliCommandResult<T> {
  readonly data: T;
  /** Human-readable output used only in text mode. */
  readonly text: string;
  readonly warnings?: readonly ProviderCliWarning[];
  /** Command-level exit code; defaults to 0 for a completed command result. */
  readonly exitCode?: ProviderCliExitCode;
}

export function parseProviderCliOutputFormat(
  value: string | undefined,
): ProviderCliOutputFormat {
  if (value === undefined) {
    return "text";
  }
  if ((PROVIDER_CLI_OUTPUT_FORMATS as readonly string[]).includes(value)) {
    return value as ProviderCliOutputFormat;
  }
  throw new ProviderCliError(
    "invalid_argument",
    `Invalid output format "${value}". Provider commands support: ${PROVIDER_CLI_OUTPUT_FORMATS.join(", ")}.`,
  );
}

/** Process-backed IO used when no injected context is available. */
export const defaultProviderCliIO: ProviderCliIO = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

const defaultFetch = globalThis.fetch.bind(globalThis);

/**
 * Builds the shared `provider` CLI context from explicit overrides, falling
 * back to Node/process ports. Every provider command consumes this context.
 * Any credential resolved through the context is tracked so later error output
 * can redact it even if a lower layer echoes the value.
 */
export function createProviderCliContext(
  overrides: ProviderCliContextOverrides = {},
): ProviderCliContext {
  const cwd = overrides.cwd ?? process.cwd();
  const env = overrides.env ?? process.env;
  const configPaths: ProviderCliConfigPaths = {
    globalConfigPath:
      overrides.configPaths?.globalConfigPath ?? defaultGlobalConfigPath(),
    projectConfigPath:
      overrides.configPaths?.projectConfigPath ?? defaultProjectConfigPath(cwd),
  };
  const io = overrides.io ?? defaultProviderCliIO;
  const baseCredentials =
    overrides.credentials ?? createProviderCredentialService({ env });
  const resolvedSecrets = new Set<string>();
  const trackSecret = (value: string): void => {
    if (value !== "") {
      resolvedSecrets.add(value);
    }
  };
  const credentials: ProviderCredentialService = {
    async resolve(connectionName, connection) {
      const value = await baseCredentials.resolve(connectionName, connection);
      trackSecret(value);
      return value;
    },
    async resolveWithSource(connectionName, connection) {
      const resolved = await baseCredentials.resolveWithSource(
        connectionName,
        connection,
      );
      trackSecret(resolved.value);
      return resolved;
    },
    status(connectionName, connection) {
      return baseCredentials.status(connectionName, connection);
    },
    async set(connectionName, credential) {
      trackSecret(credential);
      await baseCredentials.set(connectionName, credential);
    },
    delete(connectionName) {
      return baseCredentials.delete(connectionName);
    },
  };
  const input =
    overrides.input ??
    createProcessProviderCliInput({
      writePrompt: (text) => io.stderr(text),
    });
  return {
    io,
    cwd,
    env,
    configPaths,
    registry: overrides.registry ?? createDefaultProviderRegistry(),
    credentials,
    knownSecrets: () => [...resolvedSecrets],
    input,
    fetch: overrides.fetch ?? defaultFetch,
    execution: overrides.execution ?? new ProviderExecutionRuntime(),
    files: overrides.files ?? nodeProviderCliFilePort,
    outputFormat: parseProviderCliOutputFormat(overrides.outputFormat),
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
  };
}

function redactedMessage(
  message: string,
  knownSecrets?: readonly string[],
): string {
  const redacted = redactSecrets(message, {
    ...(knownSecrets !== undefined ? { knownSecrets } : {}),
  });
  return redacted === "" ? "Unexpected internal error." : redacted;
}

function isAbortFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "AbortError" || record.code === "ABORT_ERR";
}

/** Maps any thrown failure to a redacted, exit-coded provider CLI failure. */
export function classifyProviderCliError(
  error: unknown,
  options: { knownSecrets?: readonly string[] } = {},
): ProviderCliFailure {
  const knownSecrets = options.knownSecrets;
  if (error instanceof ProviderCliError) {
    return {
      code: error.code,
      message: redactedMessage(error.message, knownSecrets),
      exitCode: error.exitCode,
    };
  }
  if (error instanceof ProviderRequestError) {
    const unsupported = error.issues.some(
      (issue) => issue.code === "unsupported_capability",
    );
    return {
      code: unsupported ? "unsupported_capability" : "invalid_request",
      message: redactedMessage(error.message, knownSecrets),
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    };
  }
  if (isAbortFailure(error)) {
    return {
      code: "cancelled",
      message: redactedMessage(errorMessage(error), knownSecrets),
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    };
  }
  if (error instanceof ConfigError) {
    return {
      code: "config_invalid",
      message: redactedMessage(error.message, knownSecrets),
      exitCode: PROVIDER_CLI_EXIT_CODES.local,
    };
  }
  if (error instanceof ProviderError) {
    if (error.category === "credential") {
      return {
        code: "credential_error",
        message: redactedMessage(error.message, knownSecrets),
        exitCode: PROVIDER_CLI_EXIT_CODES.local,
      };
    }
    if (error.category === "unsupported_capability") {
      return {
        code: "unsupported_capability",
        message: redactedMessage(error.message, knownSecrets),
        exitCode: PROVIDER_CLI_EXIT_CODES.local,
      };
    }
    return {
      code: `provider_${error.category}`,
      message: redactedMessage(error.message, knownSecrets),
      exitCode: PROVIDER_CLI_EXIT_CODES.live,
    };
  }
  return {
    code: "internal_error",
    message: redactedMessage(errorMessage(error), knownSecrets),
    exitCode: PROVIDER_CLI_EXIT_CODES.internal,
  };
}

export function formatProviderCliWarning(warning: ProviderCliWarning): string {
  return `[warning] ${redactSecrets(formatProviderConfigWarning(warning))}\n`;
}

function emitWarnings(
  context: ProviderCliContext,
  warnings: readonly ProviderCliWarning[] | undefined,
): void {
  for (const warning of warnings ?? []) {
    context.io.stderr(formatProviderCliWarning(warning));
  }
}

/**
 * Renders a redacted provider failure in the active output format and returns
 * its stable exit code.
 */
export function writeProviderCliFailure(
  io: ProviderCliIO,
  outputFormat: ProviderCliOutputFormat,
  error: unknown,
  options: { knownSecrets?: readonly string[] } = {},
): ProviderCliFailureExitCode {
  const failure = classifyProviderCliError(error, options);
  if (outputFormat === "json") {
    const envelope: ProviderCliErrorEnvelope = {
      schemaVersion: PROVIDER_CLI_SCHEMA_VERSION,
      ok: false,
      error: failure,
    };
    io.stdout(`${JSON.stringify(envelope, null, 2)}\n`);
  } else {
    io.stderr(`mini-agent provider: [${failure.code}] ${failure.message}\n`);
  }
  return failure.exitCode;
}

/**
 * Executes one provider CLI command with the shared output/error contract:
 * text output and redacted stderr errors in text mode, schema-versioned JSON
 * envelopes on stdout in JSON mode, warnings always on stderr, and stable exit
 * codes. Never throws.
 */
export async function runProviderCliCommand<T>(
  context: ProviderCliContext,
  command: () => Promise<ProviderCliCommandResult<T>>,
): Promise<ProviderCliExitCode> {
  try {
    const result = await command();
    emitWarnings(context, result.warnings);
    if (context.outputFormat === "json") {
      const envelope: ProviderCliSuccessEnvelope<T> = {
        schemaVersion: PROVIDER_CLI_SCHEMA_VERSION,
        ok: true,
        data: result.data,
      };
      context.io.stdout(`${JSON.stringify(envelope, null, 2)}\n`);
    } else {
      context.io.stdout(result.text);
    }
    return result.exitCode ?? PROVIDER_CLI_EXIT_CODES.success;
  } catch (error) {
    return writeProviderCliFailure(context.io, context.outputFormat, error, {
      knownSecrets: context.knownSecrets(),
    });
  }
}
