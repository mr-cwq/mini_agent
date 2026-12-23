import {
  findInvalidJsonValue,
  type GenerationOptions,
  type ProviderValidationIssue,
  type ResponseFormat,
} from "@mini-agent/core";
import { isJsonRecord } from "./usage.js";

export const MAX_ANTHROPIC_SCHEMA_NAME_LENGTH = 64;
export const ANTHROPIC_SCHEMA_NAME_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{1,${MAX_ANTHROPIC_SCHEMA_NAME_LENGTH}}$`,
);

/**
 * Conservative JSON Schema subset accepted by the Anthropic structured-output
 * mapping. The caller's schema is sent verbatim (never rewritten), so any
 * keyword outside this documented subset fails preflight instead of being
 * silently dropped or approximated:
 *
 * - every node is a JSON object declaring one of `type` (a single string:
 *   `object`, `array`, `string`, `number`, `integer`, `boolean`, or `null`),
 *   `$ref` (a local `#/$defs/<name>` reference), `anyOf`, `enum`, or `const`;
 * - `object` schemas require `additionalProperties: false`, declare every
 *   property in `required`, and only use `properties`/`required`;
 * - `array` schemas require a single-schema `items` field (no tuple arrays);
 * - `enum` and `anyOf` must be non-empty arrays;
 * - `$defs` is allowed only at the schema root and `$ref` may only reference
 *   a definition declared there;
 * - `description` and `title` are accepted as string metadata;
 * - every other keyword (pattern, format, min/max and length/item/property
 *   bounds, minimum/exclusiveMinimum and numeric bounds, oneOf/allOf/not/if/
 *   then/else, patternProperties/propertyNames/dependencies, prefixItems/
 *   additionalItems/unevaluated*, content* keywords, and unknown keywords)
 *   is rejected as unsupported.
 */
export const ANTHROPIC_STRUCTURED_OUTPUT_TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
] as const;

const ANTHROPIC_STRUCTURED_OUTPUT_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "$defs",
  "$ref",
  "description",
  "title",
]);

function joinPath(base: string, key: string): string {
  return `${base}.${key}`;
}

function isStructuredType(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (ANTHROPIC_STRUCTURED_OUTPUT_TYPES as readonly string[]).includes(value)
  );
}

function validateAnthropicSchemaNode(
  schema: unknown,
  path: string,
  issues: ProviderValidationIssue[],
  root: { readonly defs: ReadonlySet<string>; readonly isRoot: boolean },
): void {
  if (!isJsonRecord(schema)) {
    issues.push({
      path,
      message: "Structured output schema nodes must be JSON objects.",
      code: "invalid_request",
    });
    return;
  }

  for (const key of Object.keys(schema)) {
    if (!ANTHROPIC_STRUCTURED_OUTPUT_KEYWORDS.has(key)) {
      issues.push({
        path: joinPath(path, key),
        message: `Anthropic structured output does not support JSON Schema keyword "${key}".`,
        code: "unsupported_capability",
      });
    }
  }

  for (const metadataKey of ["description", "title"] as const) {
    if (
      schema[metadataKey] !== undefined &&
      typeof schema[metadataKey] !== "string"
    ) {
      issues.push({
        path: joinPath(path, metadataKey),
        message: `Schema ${metadataKey} must be a string.`,
        code: "invalid_request",
      });
    }
  }

  const hasRef = schema.$ref !== undefined;
  if (hasRef) {
    for (const key of Object.keys(schema)) {
      if (key !== "$ref" && key !== "description" && key !== "title") {
        issues.push({
          path: joinPath(path, "$ref"),
          message:
            "Schema $ref nodes may only carry description or title alongside $ref.",
          code: "unsupported_capability",
        });
        break;
      }
    }
    if (
      typeof schema.$ref !== "string" ||
      !schema.$ref.startsWith("#/$defs/")
    ) {
      issues.push({
        path: joinPath(path, "$ref"),
        message:
          'Schema $ref must reference a local "#/$defs/<name>" definition.',
        code: "invalid_request",
      });
    } else {
      const defName = schema.$ref.slice("#/$defs/".length);
      if (defName === "" || defName.includes("/") || !root.defs.has(defName)) {
        issues.push({
          path: joinPath(path, "$ref"),
          message: `Schema $ref "${schema.$ref}" does not match a root $defs entry.`,
          code: "invalid_request",
        });
      }
    }
  }

  const type = schema.type;
  if (type !== undefined && !isStructuredType(type)) {
    issues.push({
      path: joinPath(path, "type"),
      message: `Structured output schema type must be one of: ${ANTHROPIC_STRUCTURED_OUTPUT_TYPES.join(", ")}.`,
      code: "invalid_request",
    });
  }
  const objectSchema = type === "object";
  const arraySchema = type === "array";

  if (
    !hasRef &&
    type === undefined &&
    schema.anyOf === undefined &&
    schema.enum === undefined &&
    !Object.hasOwn(schema, "const")
  ) {
    issues.push({
      path,
      message: "Schema nodes require one of type, $ref, anyOf, enum, or const.",
      code: "invalid_request",
    });
  }

  if (schema.$defs !== undefined) {
    if (!root.isRoot) {
      issues.push({
        path: joinPath(path, "$defs"),
        message: "Schema $defs is only supported at the root of the schema.",
        code: "unsupported_capability",
      });
    } else if (!isJsonRecord(schema.$defs)) {
      issues.push({
        path: joinPath(path, "$defs"),
        message: "Schema $defs must be an object of schemas.",
        code: "invalid_request",
      });
    } else {
      for (const [key, child] of Object.entries(schema.$defs)) {
        validateAnthropicSchemaNode(
          child,
          joinPath(joinPath(path, "$defs"), key),
          issues,
          { ...root, isRoot: false },
        );
      }
    }
  }

  if (schema.properties !== undefined || schema.required !== undefined) {
    if (!objectSchema) {
      issues.push({
        path: joinPath(
          path,
          schema.properties !== undefined ? "properties" : "required",
        ),
        message:
          'Schema properties and required are only valid when type is "object".',
        code: "invalid_request",
      });
    }
  }

  if (schema.additionalProperties !== undefined && !objectSchema) {
    issues.push({
      path: joinPath(path, "additionalProperties"),
      message:
        'Schema additionalProperties is only valid when type is "object".',
      code: "invalid_request",
    });
  }

  let propertyNames: readonly string[] = [];
  if (schema.properties !== undefined) {
    if (!isJsonRecord(schema.properties)) {
      issues.push({
        path: joinPath(path, "properties"),
        message: "Schema properties must be an object of schemas.",
        code: "invalid_request",
      });
    } else {
      propertyNames = Object.keys(schema.properties);
      const childRoot = { ...root, isRoot: false };
      for (const [key, child] of Object.entries(schema.properties)) {
        validateAnthropicSchemaNode(
          child,
          joinPath(joinPath(path, "properties"), key),
          issues,
          childRoot,
        );
      }
    }
  }

  if (objectSchema) {
    if (schema.additionalProperties !== false) {
      issues.push({
        path: joinPath(path, "additionalProperties"),
        message:
          "Structured output object schemas require additionalProperties: false.",
        code: "invalid_request",
      });
    }
    const required = schema.required;
    if (required !== undefined && !Array.isArray(required)) {
      issues.push({
        path: joinPath(path, "required"),
        message: "Schema required must be an array of property names.",
        code: "invalid_request",
      });
    } else {
      const requiredNames = new Set<string>();
      for (const [index, entry] of (required ?? []).entries()) {
        if (typeof entry !== "string") {
          issues.push({
            path: `${joinPath(path, "required")}[${index}]`,
            message: "Schema required entries must be strings.",
            code: "invalid_request",
          });
          continue;
        }
        if (requiredNames.has(entry)) {
          issues.push({
            path: joinPath(path, "required"),
            message: `Schema required contains duplicate property "${entry}".`,
            code: "invalid_request",
          });
          continue;
        }
        requiredNames.add(entry);
        if (!propertyNames.includes(entry)) {
          issues.push({
            path: joinPath(path, "required"),
            message: `Schema required entry "${entry}" is not declared in properties.`,
            code: "invalid_request",
          });
        }
      }
      if (schema.properties !== undefined) {
        for (const key of propertyNames) {
          if (!requiredNames.has(key)) {
            issues.push({
              path: joinPath(path, "required"),
              message: `Structured output property "${key}" must be listed in required.`,
              code: "invalid_request",
            });
          }
        }
      }
    }
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      issues.push({
        path: joinPath(path, "items"),
        message:
          "Anthropic structured output does not support tuple-style items arrays.",
        code: "unsupported_capability",
      });
    } else if (!arraySchema) {
      issues.push({
        path: joinPath(path, "items"),
        message: 'Schema items is only valid when type is "array".',
        code: "invalid_request",
      });
    } else {
      validateAnthropicSchemaNode(
        schema.items,
        joinPath(path, "items"),
        issues,
        { ...root, isRoot: false },
      );
    }
  } else if (arraySchema) {
    issues.push({
      path: joinPath(path, "items"),
      message: "Structured output array schemas require a single items schema.",
      code: "invalid_request",
    });
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      issues.push({
        path: joinPath(path, "enum"),
        message: "Schema enum must be a non-empty array of JSON values.",
        code: "invalid_request",
      });
    }
  }

  if (schema.anyOf !== undefined) {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      issues.push({
        path: joinPath(path, "anyOf"),
        message: "Schema anyOf must be a non-empty array of schemas.",
        code: "invalid_request",
      });
    } else {
      for (const [index, child] of schema.anyOf.entries()) {
        validateAnthropicSchemaNode(
          child,
          `${joinPath(path, "anyOf")}[${index}]`,
          issues,
          { ...root, isRoot: false },
        );
      }
    }
  }
}

/**
 * Validates a core `responseFormat` for the Anthropic structured-output
 * contract without mutating the caller's schema. `json_object` and
 * `strict: false` are rejected; `json_schema` with `strict: true` or omitted
 * is accepted when its schema stays within the documented subset.
 */
export function validateAnthropicStructuredOutput(
  responseFormat: ResponseFormat | undefined,
): readonly ProviderValidationIssue[] {
  if (responseFormat === undefined || responseFormat === "text") {
    return [];
  }
  if (responseFormat === "json_object") {
    return [
      {
        path: "responseFormat",
        message:
          'Anthropic structured output does not support responseFormat "json_object"; use a json_schema responseFormat.',
        code: "unsupported_capability",
      },
    ];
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
    !ANTHROPIC_SCHEMA_NAME_PATTERN.test(responseFormat.name)
  ) {
    issues.push({
      path: "responseFormat.name",
      message: `Structured output name must match ${ANTHROPIC_SCHEMA_NAME_PATTERN.source} (1-${MAX_ANTHROPIC_SCHEMA_NAME_LENGTH} letters, digits, underscores, or hyphens).`,
      code: "invalid_request",
    });
  }
  if (responseFormat.strict === false) {
    issues.push({
      path: "responseFormat.strict",
      message:
        "Anthropic structured output does not support strict: false; omit strict or set strict: true.",
      code: "unsupported_capability",
    });
  }

  const schemaPath = "responseFormat.schema";
  const schema = responseFormat.schema;
  if (!isJsonRecord(schema)) {
    issues.push({
      path: schemaPath,
      message: "Structured output requires a JSON Schema object.",
      code: "invalid_request",
    });
    return issues;
  }
  const jsonError = findInvalidJsonValue(schema);
  if (jsonError !== undefined) {
    issues.push({
      path: schemaPath,
      message: `Structured output schema must be valid JSON: ${jsonError}.`,
      code: "invalid_request",
    });
    return issues;
  }
  if (schema.type !== "object") {
    issues.push({
      path: joinPath(schemaPath, "type"),
      message: 'Structured output root schema must declare type "object".',
      code: "invalid_request",
    });
  }

  const defs = new Set<string>();
  if (isJsonRecord(schema.$defs)) {
    for (const key of Object.keys(schema.$defs)) {
      defs.add(key);
    }
  }
  validateAnthropicSchemaNode(schema, schemaPath, issues, {
    defs,
    isRoot: true,
  });
  return issues;
}

/**
 * Builds the Anthropic `output_config` object from structured output and
 * reasoning effort. The caller's schema is embedded by reference, never
 * rewritten. Returns undefined when neither field is present.
 */
export function toAnthropicOutputConfig(
  responseFormat: ResponseFormat | undefined,
  generation: GenerationOptions | undefined,
): Record<string, unknown> | undefined {
  const outputConfig: Record<string, unknown> = {};
  if (
    responseFormat !== undefined &&
    responseFormat !== "text" &&
    responseFormat !== "json_object" &&
    typeof responseFormat === "object" &&
    responseFormat !== null &&
    responseFormat.type === "json_schema"
  ) {
    outputConfig.format = {
      type: "json_schema",
      schema: responseFormat.schema,
    };
  }
  const effort = generation?.reasoning?.effort;
  if (effort === "low" || effort === "medium" || effort === "high") {
    outputConfig.effort = effort;
  }
  return Object.keys(outputConfig).length > 0 ? outputConfig : undefined;
}
