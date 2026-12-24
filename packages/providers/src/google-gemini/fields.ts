import { ConfigError } from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import type {
  ProviderAdapterIssue,
  ProviderAdapterValidationContext,
  ProviderAdapterValidationResult,
} from "../adapters/types.js";
import { validationOk } from "../adapters/validation.js";
import {
  type GoogleGeminiApiProfile,
  type GoogleGeminiApiVersion,
  resolveGoogleGeminiApiProfile,
  supportedGoogleGeminiApiVersions,
} from "./api-profiles.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_DEFAULT_API_VERSION,
  MAX_GOOGLE_GEMINI_API_VERSION_LENGTH,
} from "./constants.js";

const API_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KNOWN_FIELDS = new Set(["apiVersion"]);

/** Explicit `google-gemini` connection fields; defaults resolve lazily. */
export interface GoogleGeminiFields {
  readonly apiVersion?: string;
}

export interface ResolvedGoogleGeminiConfig {
  readonly apiVersion: GoogleGeminiApiVersion;
  readonly profile: GoogleGeminiApiProfile;
}

function isValidApiVersionShape(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_GOOGLE_GEMINI_API_VERSION_LENGTH &&
    !hasControlCharacters(value) &&
    API_VERSION_PATTERN.test(value)
  );
}

export function validateGoogleGeminiFields(
  raw: Readonly<Record<string, unknown>>,
  context: ProviderAdapterValidationContext,
): ProviderAdapterValidationResult<GoogleGeminiFields> {
  const issues: ProviderAdapterIssue[] = [];
  const fieldPath = (name: string) => `${context.path}.${name}`;

  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) {
      issues.push({
        path: fieldPath(key),
        message: `Unknown field for adapter "${GOOGLE_GEMINI_ADAPTER_ID}".`,
      });
    }
  }

  let apiVersion: string | undefined;
  if (raw.apiVersion !== undefined) {
    if (!isValidApiVersionShape(raw.apiVersion)) {
      issues.push({
        path: fieldPath("apiVersion"),
        message: `apiVersion must be 1-${MAX_GOOGLE_GEMINI_API_VERSION_LENGTH} characters using letters, digits, dots, underscores, or hyphens.`,
      });
    } else if (resolveGoogleGeminiApiProfile(raw.apiVersion) === undefined) {
      issues.push({
        path: fieldPath("apiVersion"),
        message: `Unsupported Google Gemini apiVersion "${raw.apiVersion}". Supported versions: ${supportedGoogleGeminiApiVersions().join(", ")}.`,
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

export function resolveGoogleGeminiConfig(
  fields: GoogleGeminiFields,
): ResolvedGoogleGeminiConfig {
  const requested = fields.apiVersion ?? GOOGLE_GEMINI_DEFAULT_API_VERSION;
  if (!isValidApiVersionShape(requested)) {
    throw new ConfigError(
      "Google Gemini apiVersion is not a valid bounded token.",
    );
  }
  const profile = resolveGoogleGeminiApiProfile(requested);
  if (profile === undefined) {
    throw new ConfigError(
      `Unsupported Google Gemini apiVersion "${requested}". Supported versions: ${supportedGoogleGeminiApiVersions().join(", ")}.`,
    );
  }
  return { apiVersion: profile.apiVersion, profile };
}
