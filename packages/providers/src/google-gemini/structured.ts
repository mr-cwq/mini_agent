import type {
  JsonSchema,
  ProviderValidationIssue,
  ResponseFormat,
} from "@mini-agent/core";
import { validateGoogleGeminiJsonSchema } from "./schema.js";

export interface GoogleGeminiResponseFormatConfig {
  readonly responseMimeType?: "application/json";
  readonly responseJsonSchema?: JsonSchema;
}

/**
 * Validates core `responseFormat` for the Gemini structured-output contract.
 * `text` and `json_object` need no schema validation; `json_schema` schemas
 * are validated against the reusable Gemini subset without rewriting them.
 */
export function validateGoogleGeminiResponseFormat(
  responseFormat: ResponseFormat | undefined,
): readonly ProviderValidationIssue[] {
  if (
    responseFormat === undefined ||
    responseFormat === "text" ||
    responseFormat === "json_object"
  ) {
    return [];
  }
  if (
    responseFormat === null ||
    typeof responseFormat !== "object" ||
    Array.isArray(responseFormat) ||
    responseFormat.type !== "json_schema"
  ) {
    return [
      {
        path: "responseFormat",
        message: "responseFormat must be a valid structured output option.",
        code: "invalid_request",
      },
    ];
  }
  return validateGoogleGeminiJsonSchema(
    responseFormat.schema,
    "responseFormat.schema",
  );
}

/**
 * Maps core `responseFormat` onto Gemini generation config fields. The
 * caller's schema is embedded by reference in `responseJsonSchema`, verbatim
 * and never rewritten. `undefined` and `"text"` omit both fields.
 */
export function mapGoogleGeminiResponseFormat(
  responseFormat: ResponseFormat | undefined,
): GoogleGeminiResponseFormatConfig {
  if (responseFormat === undefined || responseFormat === "text") {
    return {};
  }
  if (responseFormat === "json_object") {
    return { responseMimeType: "application/json" };
  }
  if (
    typeof responseFormat !== "object" ||
    responseFormat === null ||
    Array.isArray(responseFormat) ||
    responseFormat.type !== "json_schema"
  ) {
    return {};
  }
  return {
    responseMimeType: "application/json",
    responseJsonSchema: responseFormat.schema,
  };
}
