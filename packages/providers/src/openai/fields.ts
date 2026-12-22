import { ConfigError } from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import type {
  ProviderAdapterIssue,
  ProviderAdapterValidationContext,
  ProviderAdapterValidationResult,
} from "../adapters/types.js";
import { validationOk } from "../adapters/validation.js";
import {
  getDefaultOpenAICompatibleDialectRegistry,
  isOpenAICompatibleVariant,
  isValidOpenAICompatibleDialectId,
  OPENAI_COMPATIBLE_DEFAULT_DIALECT,
  OPENAI_COMPATIBLE_DEFAULT_VARIANT,
  OPENAI_COMPATIBLE_VARIANTS,
  type OpenAICompatibleDialectDefinition,
  type OpenAICompatibleDialectRegistry,
  type OpenAICompatibleVariant,
} from "./dialects.js";

export const MAX_OPENAI_COMPATIBLE_API_VERSION_LENGTH = 128;
const API_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Explicit `openai-compatible` connection fields; defaults are resolved lazily. */
export interface OpenAICompatibleFields {
  readonly variant?: OpenAICompatibleVariant;
  readonly dialect?: string;
  readonly apiVersion?: string;
}

export interface ResolvedOpenAICompatibleConfig {
  readonly variant: OpenAICompatibleVariant;
  readonly dialect: OpenAICompatibleDialectDefinition;
  readonly apiVersion?: string;
}

const KNOWN_FIELDS = new Set(["variant", "dialect", "apiVersion"]);

function isValidApiVersion(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_OPENAI_COMPATIBLE_API_VERSION_LENGTH &&
    !hasControlCharacters(value) &&
    API_VERSION_PATTERN.test(value)
  );
}

export function validateOpenAICompatibleFields(
  raw: Readonly<Record<string, unknown>>,
  context: ProviderAdapterValidationContext,
  dialects: OpenAICompatibleDialectRegistry = getDefaultOpenAICompatibleDialectRegistry(),
): ProviderAdapterValidationResult<OpenAICompatibleFields> {
  const issues: ProviderAdapterIssue[] = [];
  const fieldPath = (name: string) => `${context.path}.${name}`;

  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) {
      issues.push({
        path: fieldPath(key),
        message: 'Unknown field for adapter "openai-compatible".',
      });
    }
  }

  let variant: OpenAICompatibleVariant | undefined;
  if (raw.variant !== undefined) {
    if (isOpenAICompatibleVariant(raw.variant)) {
      variant = raw.variant;
    } else {
      issues.push({
        path: fieldPath("variant"),
        message: `Unknown variant. Expected one of: ${OPENAI_COMPATIBLE_VARIANTS.join(", ")}.`,
      });
    }
  }

  let dialect: string | undefined;
  if (raw.dialect !== undefined) {
    if (!isValidOpenAICompatibleDialectId(raw.dialect)) {
      issues.push({
        path: fieldPath("dialect"),
        message: 'Dialect must be a lower-case identifier like "standard".',
      });
    } else if (dialects.get(raw.dialect) === undefined) {
      issues.push({
        path: fieldPath("dialect"),
        message: `Unknown dialect "${raw.dialect}". Available dialects: ${dialects.ids().join(", ")}.`,
      });
    } else {
      dialect = raw.dialect;
    }
  }

  let apiVersion: string | undefined;
  if (raw.apiVersion !== undefined) {
    if (
      typeof raw.apiVersion !== "string" ||
      !isValidApiVersion(raw.apiVersion)
    ) {
      issues.push({
        path: fieldPath("apiVersion"),
        message: `apiVersion must be 1-${MAX_OPENAI_COMPATIBLE_API_VERSION_LENGTH} characters using letters, digits, dots, underscores, or hyphens.`,
      });
    } else {
      apiVersion = raw.apiVersion;
    }
  }

  const effectiveVariant =
    raw.variant === undefined ? OPENAI_COMPATIBLE_DEFAULT_VARIANT : variant;
  if (effectiveVariant === "azure" && raw.apiVersion === undefined) {
    issues.push({
      path: fieldPath("apiVersion"),
      message: 'apiVersion is required for the "azure" variant.',
    });
  }
  if (effectiveVariant === "openai" && raw.apiVersion !== undefined) {
    issues.push({
      path: fieldPath("apiVersion"),
      message: 'apiVersion is only valid for the "azure" variant.',
    });
  }
  if (
    effectiveVariant === "azure" &&
    dialect !== undefined &&
    dialect !== OPENAI_COMPATIBLE_DEFAULT_DIALECT
  ) {
    issues.push({
      path: fieldPath("dialect"),
      message:
        'The "azure" variant supports only the "standard" dialect; other dialects are unsupported.',
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return validationOk(
    Object.freeze({
      ...(variant !== undefined ? { variant } : {}),
      ...(dialect !== undefined ? { dialect } : {}),
      ...(apiVersion !== undefined ? { apiVersion } : {}),
    }),
  );
}

export function resolveOpenAICompatibleConfig(
  fields: OpenAICompatibleFields,
  dialects: OpenAICompatibleDialectRegistry = getDefaultOpenAICompatibleDialectRegistry(),
): ResolvedOpenAICompatibleConfig {
  const variant = fields.variant ?? OPENAI_COMPATIBLE_DEFAULT_VARIANT;
  if (!isOpenAICompatibleVariant(variant)) {
    throw new ConfigError(
      `Unknown OpenAI-compatible variant "${String(variant)}".`,
    );
  }
  const dialectId = fields.dialect ?? OPENAI_COMPATIBLE_DEFAULT_DIALECT;
  const dialect = dialects.require(dialectId, { path: "dialect" });
  if (variant === "azure") {
    if (fields.apiVersion === undefined) {
      throw new ConfigError(
        'OpenAI-compatible variant "azure" requires apiVersion.',
      );
    }
    if (!isValidApiVersion(fields.apiVersion)) {
      throw new ConfigError(
        "OpenAI-compatible apiVersion is not a valid bounded token.",
      );
    }
    if (dialect.id !== OPENAI_COMPATIBLE_DEFAULT_DIALECT) {
      throw new ConfigError(
        'OpenAI-compatible variant "azure" supports only the "standard" dialect.',
      );
    }
  } else if (fields.apiVersion !== undefined) {
    throw new ConfigError(
      'OpenAI-compatible apiVersion is only valid for variant "azure".',
    );
  }
  return {
    variant,
    dialect,
    ...(fields.apiVersion !== undefined
      ? { apiVersion: fields.apiVersion }
      : {}),
  };
}
