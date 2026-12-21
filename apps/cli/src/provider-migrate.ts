import {
  ConfigError,
  errorMessage,
  normalizeAppConfig,
} from "@mini-agent/core";
import {
  type CanonicalProviderConfigSections,
  migrateProviderConfig,
  type ProviderAdapterRegistry,
  type ProviderConfigWarning,
} from "@mini-agent/providers";
import {
  PROVIDER_CONFIG_KEYS,
  parseConfigText,
  splitConfigSections,
  validateConfigRootKeys,
} from "./config.js";
import {
  type ProviderCliCommandResult,
  type ProviderCliContext,
  ProviderCliError,
  type ProviderCliExitCode,
  runProviderCliCommand,
} from "./provider-cli.js";

export const PROVIDER_MIGRATE_SCOPES = ["project", "global"] as const;
export type ProviderMigrateScope = (typeof PROVIDER_MIGRATE_SCOPES)[number];

export interface ProviderMigrateOptions {
  readonly scope?: string;
  readonly write?: boolean;
}

export interface ProviderMigrateResult {
  readonly scope: ProviderMigrateScope;
  readonly path: string;
  readonly write: boolean;
  readonly changed: boolean;
  readonly written: boolean;
  /** Canonical full document, preserving every non-provider key. */
  readonly document: Record<string, unknown>;
}

const PROVIDER_SECTION_KEYS = new Set<string>(PROVIDER_CONFIG_KEYS);

export function parseProviderMigrateScope(
  value: string | undefined,
): ProviderMigrateScope {
  if (value === undefined) {
    return "project";
  }
  if ((PROVIDER_MIGRATE_SCOPES as readonly string[]).includes(value)) {
    return value as ProviderMigrateScope;
  }
  throw new ProviderCliError(
    "invalid_argument",
    `Invalid scope "${value}". Expected one of: ${PROVIDER_MIGRATE_SCOPES.join(", ")}.`,
  );
}

function canonicalSectionsWithPresence(
  sections: CanonicalProviderConfigSections,
): Record<string, Record<string, unknown>> {
  const entries = new Map<string, Record<string, unknown>>();
  for (const key of PROVIDER_CONFIG_KEYS) {
    if (Object.hasOwn(sections, key)) {
      const value = sections[key];
      if (value !== undefined) {
        entries.set(key, structuredClone(value));
      }
    }
  }
  return Object.fromEntries(entries);
}

/**
 * Canonicalizes only the provider sections of a full config document. App
 * sections are validated but preserved byte-for-value; legacy templates that
 * synthesize a new `providers` section keep it before the first provider key.
 */
function canonicalizeProviderDocument(
  document: Record<string, unknown>,
  registry: ProviderAdapterRegistry,
): {
  document: Record<string, unknown>;
  warnings: readonly ProviderConfigWarning[];
} {
  validateConfigRootKeys(document);
  const { appRaw, providerRaw } = splitConfigSections(document);
  normalizeAppConfig(appRaw, { env: {} });
  const migration = migrateProviderConfig(providerRaw, { registry });
  const canonicalSections = canonicalSectionsWithPresence(migration.sections);
  const missingProviderKeys = PROVIDER_CONFIG_KEYS.filter(
    (key) =>
      Object.hasOwn(canonicalSections, key) && !Object.hasOwn(document, key),
  );
  const entries = new Map<string, unknown>();
  let insertedMissing = false;
  const insertMissing = (): void => {
    if (insertedMissing) {
      return;
    }
    for (const key of missingProviderKeys) {
      entries.set(key, structuredClone(canonicalSections[key]));
    }
    insertedMissing = true;
  };

  for (const [key, value] of Object.entries(document)) {
    if (PROVIDER_SECTION_KEYS.has(key)) {
      insertMissing();
      const canonical = canonicalSections[key];
      if (canonical !== undefined) {
        entries.set(key, structuredClone(canonical));
      }
      continue;
    }
    entries.set(key, structuredClone(value));
  }
  insertMissing();

  return {
    document: Object.fromEntries(entries),
    warnings: migration.warnings,
  };
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function renderMigrateText(
  result: ProviderMigrateResult,
  canonicalText: string,
  warningCount: number,
): string {
  if (!result.write) {
    return canonicalText;
  }
  if (result.changed) {
    const noun = warningCount === 1 ? "warning" : "warnings";
    return `Migrated ${result.path} (scope=${result.scope}): wrote canonical provider configuration (${warningCount} ${noun}).\n`;
  }
  return `Migrated ${result.path} (scope=${result.scope}): already canonical; file unchanged.\n`;
}

/**
 * Runs `provider migrate` for the selected scope. Invalid/missing/conflicting
 * configuration throws before any file is touched; `--write` replaces only the
 * selected file atomically and is idempotent on canonical input.
 */
export async function runProviderMigrate(
  context: ProviderCliContext,
  options: ProviderMigrateOptions = {},
): Promise<ProviderCliCommandResult<ProviderMigrateResult>> {
  const scope = parseProviderMigrateScope(options.scope);
  const filePath =
    scope === "global"
      ? context.configPaths.globalConfigPath
      : context.configPaths.projectConfigPath;
  const write = options.write === true;

  let rawText: string;
  try {
    rawText = await context.files.readTextFile(filePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new ProviderCliError(
        "config_missing",
        `Configuration file not found: ${filePath}.`,
        { cause: error },
      );
    }
    throw new ProviderCliError(
      "config_read_failed",
      `Failed to read configuration at ${filePath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  let canonicalDocument: Record<string, unknown>;
  let warnings: readonly ProviderConfigWarning[];
  try {
    const document = parseConfigText(rawText, filePath);
    const canonical = canonicalizeProviderDocument(document, context.registry);
    canonicalDocument = canonical.document;
    warnings = canonical.warnings;
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ProviderCliError("config_invalid", error.message, {
        cause: error,
      });
    }
    throw error;
  }

  const canonicalText = `${JSON.stringify(canonicalDocument, null, 2)}\n`;
  const changed = canonicalText !== rawText;
  let written = false;
  if (write && changed) {
    try {
      await context.files.atomicReplaceTextFile(filePath, canonicalText);
    } catch (error) {
      throw new ProviderCliError(
        "config_write_failed",
        `Failed to write configuration at ${filePath}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    written = true;
  }

  const data: ProviderMigrateResult = {
    scope,
    path: filePath,
    write,
    changed,
    written,
    document: canonicalDocument,
  };
  return {
    data,
    text: renderMigrateText(data, canonicalText, warnings.length),
    warnings,
  };
}

/** CLI entry point: writes output/errors and returns the stable exit code. */
export function providerMigrateCommand(
  context: ProviderCliContext,
  options: ProviderMigrateOptions = {},
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(context, () =>
    runProviderMigrate(context, options),
  );
}
