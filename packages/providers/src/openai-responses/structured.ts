import type { ProviderValidationIssue, ResponseFormat } from "@mini-agent/core";
import { validateOpenAIResponseFormat } from "../openai/structured.js";

/**
 * Validates the Responses structured-output request against the shared OpenAI
 * schema-name and strict-subset rules. Issue paths stay rooted at
 * `responseFormat` so preflight diagnostics match the core request field.
 */
export function validateOpenAIResponsesResponseFormat(
  responseFormat: ResponseFormat | undefined,
): readonly ProviderValidationIssue[] {
  return validateOpenAIResponseFormat(responseFormat);
}

/**
 * Maps core `responseFormat` onto the Responses `text` field. The caller's
 * schema is embedded verbatim, never rewritten; `undefined` and `"text"` omit
 * `text` entirely.
 */
export function toOpenAIResponsesTextFormat(
  responseFormat: ResponseFormat | undefined,
): { readonly format: Record<string, unknown> } | undefined {
  if (responseFormat === undefined || responseFormat === "text") {
    return undefined;
  }
  if (responseFormat === "json_object") {
    return { format: { type: "json_object" } };
  }
  if (
    typeof responseFormat !== "object" ||
    responseFormat === null ||
    responseFormat.type !== "json_schema"
  ) {
    return undefined;
  }
  return {
    format: {
      type: "json_schema",
      name: responseFormat.name,
      schema: responseFormat.schema,
      ...(responseFormat.strict !== undefined
        ? { strict: responseFormat.strict }
        : {}),
    },
  };
}
