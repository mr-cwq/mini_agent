import { ConfigError } from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import type {
  ProviderAdapterIssue,
  ProviderAdapterValidationContext,
  ProviderAdapterValidationResult,
} from "../adapters/types.js";
import { validationOk } from "../adapters/validation.js";
import {
  ANTHROPIC_DEFAULT_API_VERSION,
  MAX_ANTHROPIC_API_VERSION_LENGTH,
} from "./constants.js";

const API_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KNOWN_FIELDS = new Set(["apiVersion"]);

/** Explicit `anthropic` connection fields; defaults are resolved lazily. */
export interface AnthropicFields {
  readonly apiVersion?: string;
}

export interface ResolvedAnthropicConfig {
  readonly apiVersion: string;
}

function isValidApiVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ANTHROPIC_API_VERSION_LENGTH &&
    !hasControlCharacters(value) &&
    API_VERSION_PATTERN.test(value)
  );
}

export function validateAnthropicFields(
  raw: Readonly<Record<string, unknown>>,
  context: ProviderAdapterValidationContext,
): ProviderAdapterValidationResult<AnthropicFields> {
  const issues: ProviderAdapterIssue[] = [];
  const fieldPath = (name: string) => `${context.path}.${name}`;

  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) {
      issues.push({
        path: fieldPath(key),
        message: 'Unknown field for adapter "anthropic".',
      });
    }
  }

  let apiVersion: string | undefined;
  if (raw.apiVersion !== undefined) {
    if (!isValidApiVersion(raw.apiVersion)) {
      issues.push({
        path: fieldPath("apiVersion"),
        message: `apiVersion must be 1-${MAX_ANTHROPIC_API_VERSION_LENGTH} characters using letters, digits, dots, underscores, or hyphens.`,
      });
    } else {
      apiVersion = raw.apiVersion;
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return validationOk(
    Object.freeze({
      ...(apiVersion !== undefined ? { apiVersion } : {}),
    }),
  );
}

export function resolveAnthropicConfig(
  fields: AnthropicFields,
): ResolvedAnthropicConfig {
  if (fields.apiVersion !== undefined) {
    if (!isValidApiVersion(fields.apiVersion)) {
      throw new ConfigError(
        "Anthropic apiVersion is not a valid bounded token.",
      );
    }
    return { apiVersion: fields.apiVersion };
  }
  return { apiVersion: ANTHROPIC_DEFAULT_API_VERSION };
}
