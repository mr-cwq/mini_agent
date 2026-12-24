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

interface JsonSchemaResponseFormat {
  readonly type: "json_schema";
  readonly schema: JsonSchema;
  readonly strict?: boolean;
}

function isJsonSchemaResponseFormat(
  value: unknown,
): value is JsonSchemaResponseFormat {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as { readonly type?: unknown };
  return candidate.type === "json_schema";
}

/**
 * Validates core `responseFormat` for the Gemini structured-output contract.
 * `text` and `json_object` need no schema validation; `json_schema` schemas
 * are validated against the reusable Gemini subset without rewriting them.
 * Gemini always enforces the supplied schema, so `strict: false` is rejected.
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
  if (!isJsonSchemaResponseFormat(responseFormat)) {
    return [
      {
        path: "responseFormat",
        message: "responseFormat must be a valid structured output option.",
        code: "invalid_request",
      },
    ];
  }
  const issues: ProviderValidationIssue[] = [];
  if (responseFormat.strict === false) {
    issues.push({
      path: "responseFormat.strict",
      message:
        "Google Gemini structured output does not support strict: false; omit strict or set strict: true.",
      code: "unsupported_capability",
    });
  }
  issues.push(
    ...validateGoogleGeminiJsonSchema(
      responseFormat.schema,
      "responseFormat.schema",
    ),
  );
  return issues;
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
  if (!isJsonSchemaResponseFormat(responseFormat)) {
    return {};
  }
  return {
    responseMimeType: "application/json",
    responseJsonSchema: responseFormat.schema,
  };
}
