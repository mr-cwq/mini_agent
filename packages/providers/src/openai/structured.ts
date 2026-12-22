import type { ProviderValidationIssue, ResponseFormat } from "@mini-agent/core";
import { isJsonRecord } from "./usage.js";

export const MAX_OPENAI_COMPATIBLE_SCHEMA_NAME_LENGTH = 64;
export const OPENAI_COMPATIBLE_SCHEMA_NAME_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{1,${MAX_OPENAI_COMPATIBLE_SCHEMA_NAME_LENGTH}}$`,
);

/**
 * JSON Schema keywords outside OpenAI strict structured-output mode's
 * supported subset. Rejecting these fails closed instead of silently dropping
 * constraints or rewriting the caller's schema.
 */
export const UNSUPPORTED_STRICT_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "format",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "minProperties",
  "maxProperties",
  "patternProperties",
  "propertyNames",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "if",
  "then",
  "else",
  "not",
  "oneOf",
  "allOf",
  "prefixItems",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
  "discriminator",
]);

function joinPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

export function validateOpenAIResponseFormat(
  responseFormat: ResponseFormat | undefined,
): readonly ProviderValidationIssue[] {
  if (responseFormat === undefined || typeof responseFormat === "string") {
    return [];
  }
  if (
    responseFormat === null ||
    typeof responseFormat !== "object" ||
    Array.isArray(responseFormat)
  ) {
    return [
      {
        path: "responseFormat",
        message: "responseFormat must be a valid structured output option.",
        code: "invalid_request",
      },
    ];
  }
  const issues: ProviderValidationIssue[] = [];
  if (
    typeof responseFormat.name !== "string" ||
    !OPENAI_COMPATIBLE_SCHEMA_NAME_PATTERN.test(responseFormat.name)
  ) {
    issues.push({
      path: "responseFormat.name",
      message: `Structured output name must match ${OPENAI_COMPATIBLE_SCHEMA_NAME_PATTERN.source} (1-${MAX_OPENAI_COMPATIBLE_SCHEMA_NAME_LENGTH} letters, digits, underscores, or hyphens).`,
      code: "invalid_request",
    });
  }
  if (responseFormat.strict === true) {
    validateStrictSchema(
      responseFormat.schema,
      "responseFormat.schema",
      issues,
    );
  }
  return issues;
}

export function toOpenAIResponseFormat(
  responseFormat: ResponseFormat | undefined,
): Record<string, unknown> | undefined {
  if (responseFormat === undefined || responseFormat === "text") {
    return undefined;
  }
  if (responseFormat === "json_object") {
    return { type: "json_object" };
  }
  return {
    type: "json_schema",
    json_schema: {
      name: responseFormat.name,
      schema: responseFormat.schema,
      ...(responseFormat.strict !== undefined
        ? { strict: responseFormat.strict }
        : {}),
    },
  };
}

function validateStrictSchema(
  schema: unknown,
  path: string,
  issues: ProviderValidationIssue[],
): void {
  if (!isJsonRecord(schema)) {
    issues.push({
      path,
      message: "Strict JSON Schema nodes must be objects.",
      code: "invalid_request",
    });
    return;
  }

  for (const key of Object.keys(schema)) {
    if (UNSUPPORTED_STRICT_SCHEMA_KEYWORDS.has(key)) {
      issues.push({
        path: joinPath(path, key),
        message: `Strict structured output does not support JSON Schema keyword "${key}".`,
        code: "unsupported_capability",
      });
    }
  }

  const objectLike =
    schema.type === "object" ||
    (Array.isArray(schema.type) && schema.type.includes("object")) ||
    schema.properties !== undefined ||
    schema.additionalProperties !== undefined;
  if (objectLike) {
    if (schema.type !== "object") {
      issues.push({
        path: joinPath(path, "type"),
        message: 'Strict object schemas require type "object".',
        code: "invalid_request",
      });
    }
    if (schema.additionalProperties !== false) {
      issues.push({
        path: joinPath(path, "additionalProperties"),
        message: "Strict object schemas require additionalProperties: false.",
        code: "invalid_request",
      });
    }
    const properties = schema.properties;
    if (properties !== undefined) {
      if (!isJsonRecord(properties)) {
        issues.push({
          path: joinPath(path, "properties"),
          message: "Schema properties must be an object of schemas.",
          code: "invalid_request",
        });
      } else {
        const required = schema.required;
        if (required !== undefined && !Array.isArray(required)) {
          issues.push({
            path: joinPath(path, "required"),
            message: "Schema required must be an array of property names.",
            code: "invalid_request",
          });
        } else {
          const requiredSet = new Set<string>();
          for (const [index, entry] of (required ?? []).entries()) {
            if (typeof entry !== "string") {
              issues.push({
                path: `${joinPath(path, "required")}[${index}]`,
                message: "Schema required entries must be strings.",
                code: "invalid_request",
              });
              continue;
            }
            requiredSet.add(entry);
          }
          for (const key of Object.keys(properties)) {
            if (!requiredSet.has(key)) {
              issues.push({
                path: joinPath(path, "required"),
                message: `Strict schema property "${key}" must be listed in required.`,
                code: "invalid_request",
              });
            }
          }
        }
        for (const [key, child] of Object.entries(properties)) {
          validateStrictSchema(
            child,
            `${joinPath(path, "properties")}.${key}`,
            issues,
          );
        }
      }
    }
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      issues.push({
        path: joinPath(path, "items"),
        message:
          "Strict structured output does not support tuple-style items arrays.",
        code: "unsupported_capability",
      });
    } else {
      validateStrictSchema(schema.items, joinPath(path, "items"), issues);
    }
  }

  if (schema.anyOf !== undefined) {
    if (!Array.isArray(schema.anyOf)) {
      issues.push({
        path: joinPath(path, "anyOf"),
        message: "Schema anyOf must be an array of schemas.",
        code: "invalid_request",
      });
    } else {
      for (const [index, child] of schema.anyOf.entries()) {
        validateStrictSchema(
          child,
          `${joinPath(path, "anyOf")}[${index}]`,
          issues,
        );
      }
    }
  }

  if (schema.$defs !== undefined) {
    if (!isJsonRecord(schema.$defs)) {
      issues.push({
        path: joinPath(path, "$defs"),
        message: "Schema $defs must be an object of schemas.",
        code: "invalid_request",
      });
    } else {
      for (const [key, child] of Object.entries(schema.$defs)) {
        validateStrictSchema(
          child,
          `${joinPath(path, "$defs")}.${key}`,
          issues,
        );
      }
    }
  }
}
