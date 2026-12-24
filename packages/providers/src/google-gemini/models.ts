import type { ProviderValidationIssue } from "@mini-agent/core";
import { MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH } from "./constants.js";

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Normalizes a configured or requested Gemini model id. A single leading
 * `models/` resource prefix is accepted; otherwise only a bounded bare id is
 * allowed (no path separators, query/fragment characters, or whitespace).
 */
export function normalizeGoogleGeminiModelId(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const bare = value.startsWith("models/")
    ? value.slice("models/".length)
    : value;
  if (
    bare.length === 0 ||
    bare.length > MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH ||
    !MODEL_ID_PATTERN.test(bare)
  ) {
    return undefined;
  }
  return bare;
}

export function validateGoogleGeminiModelId(
  value: unknown,
  path = "model",
): readonly ProviderValidationIssue[] {
  if (normalizeGoogleGeminiModelId(value) !== undefined) {
    return [];
  }
  return [
    {
      path,
      message: `Google Gemini model id must be a bounded id of at most ${MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH} safe characters, with an optional single "models/" prefix.`,
      code: "invalid_request",
    },
  ];
}
