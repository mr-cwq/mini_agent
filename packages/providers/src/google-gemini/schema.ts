import {
  findInvalidJsonValue,
  type ProviderValidationIssue,
} from "@mini-agent/core";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";

/**
 * Bounds for the reusable Google Gemini JSON Schema subset validator. Depth
 * counts schema nodes from the root (root = 1); node count counts every
 * visited schema node, including `items`, `properties`, `additionalProperties`,
 * and `anyOf` children.
 */
export const MAX_GOOGLE_GEMINI_SCHEMA_DEPTH = 32;
export const MAX_GOOGLE_GEMINI_SCHEMA_NODES = 1_024;
export const MAX_GOOGLE_GEMINI_SCHEMA_PATTERN_LENGTH = 1_024;

/**
 * JSON Schema types accepted by Gemini structured output and function
 * declarations. Gemini has no `null` type; use `nullable: true` instead.
 */
export const GOOGLE_GEMINI_SCHEMA_TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
] as const;
export type GoogleGeminiSchemaType =
  (typeof GOOGLE_GEMINI_SCHEMA_TYPES)[number];

/**
 * Supported `format` values per scalar schema type: Gemini's documented
 * values plus common standard JSON Schema string annotations passed through
 * verbatim by `responseJsonSchema`.
 */
export const GOOGLE_GEMINI_SCHEMA_FORMATS: Readonly<
  Record<"string" | "number" | "integer", readonly string[]>
> = Object.freeze({
  string: Object.freeze([
    "enum",
    "date-time",
    "date",
    "time",
    "duration",
    "email",
    "hostname",
    "ipv4",
    "ipv6",
    "uri",
    "uri-reference",
    "uuid",
    "regex",
    "json-pointer",
    "relative-json-pointer",
  ]),
  number: Object.freeze(["float", "double"]),
  integer: Object.freeze(["int32", "int64"]),
});

/**
 * Deterministic subset of JSON Schema accepted for Gemini structured output
 * (`responseJsonSchema`) and reusable for tool parameter schemas. Caller
 * schemas are validated verbatim and never rewritten or normalised.
 *
 * Rules:
 * - every node is a JSON object; unknown keywords (including `allOf`,
 *   `oneOf`, `not`, `$ref`, `$defs`, `if`/`then`/`else`, `const`, etc.) fail
 *   closed;
 * - every node declares a single `type` from `GOOGLE_GEMINI_SCHEMA_TYPES`
 *   (the root must be `"object"`); union nodes may use a non-empty `anyOf`
 *   array of child schemas instead of `type`;
 * - `object` keywords (`properties`, `required`, `additionalProperties`,
 *   `propertyOrdering`, `minProperties`, `maxProperties`) are only valid on
 *   object schemas; `required` entries must be unique and declared in
 *   `properties`; `propertyOrdering` entries must be unique declared
 *   properties;
 * - `array` schemas require a single object `items` schema (tuple arrays are
 *   unsupported);
 * - `minItems`/`maxItems`, `minLength`/`maxLength`,
 *   `minProperties`/`maxProperties` are non-negative safe integers with
 *   max >= min; `minimum`/`maximum` are finite numbers with max >= min;
 * - `pattern` must be a bounded valid regular expression;
 * - `format` is limited to supported scalar-type format names;
 * - `enum` is a non-empty array of unique JSON scalars matching `type`;
 * - `description`, `title`, `default`, `example`, and `nullable` are
 *   accepted as metadata/constraints;
 * - schema depth, total node count, and pattern length are bounded.
 */
const GOOGLE_GEMINI_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "description",
  "title",
  "nullable",
  "enum",
  "format",
  "properties",
  "required",
  "items",
  "additionalProperties",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "propertyOrdering",
  "minProperties",
  "maxProperties",
  "anyOf",
  "default",
  "example",
]);

function joinPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

function isSchemaType(value: unknown): value is GoogleGeminiSchemaType {
  return (
    typeof value === "string" &&
    (GOOGLE_GEMINI_SCHEMA_TYPES as readonly string[]).includes(value)
  );
}

function isEnumScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function enumEntryMatchesType(
  value: string | number | boolean,
  type: GoogleGeminiSchemaType | undefined,
): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
    case "array":
    case undefined:
      return type === undefined;
  }
}

interface SchemaValidationState {
  nodes: number;
}

function validateSchemaNode(
  schema: unknown,
  path: string,
  depth: number,
  state: SchemaValidationState,
  issues: ProviderValidationIssue[],
  isRoot = false,
): void {
  state.nodes += 1;
  if (state.nodes > MAX_GOOGLE_GEMINI_SCHEMA_NODES) {
    issues.push({
      path,
      message: `Google Gemini schema exceeds the maximum node count of ${MAX_GOOGLE_GEMINI_SCHEMA_NODES}.`,
      code: "invalid_request",
    });
    return;
  }
  if (depth > MAX_GOOGLE_GEMINI_SCHEMA_DEPTH) {
    issues.push({
      path,
      message: `Google Gemini schema exceeds the maximum nesting depth of ${MAX_GOOGLE_GEMINI_SCHEMA_DEPTH}.`,
      code: "invalid_request",
    });
    return;
  }
  if (!isJsonRecord(schema)) {
    issues.push({
      path,
      message: "Google Gemini schema nodes must be JSON objects.",
      code: "invalid_request",
    });
    return;
  }

  for (const key of Object.keys(schema)) {
    if (!GOOGLE_GEMINI_SCHEMA_KEYWORDS.has(key)) {
      issues.push({
        path: joinPath(path, key),
        message: `Google Gemini schema does not support JSON Schema keyword "${key}".`,
        code: "unsupported_capability",
      });
    }
  }

  const hasType = Object.hasOwn(schema, "type");
  const hasAnyOf = Object.hasOwn(schema, "anyOf");
  let type: GoogleGeminiSchemaType | undefined;
  if (hasType) {
    if (isSchemaType(schema.type)) {
      type = schema.type;
    } else {
      issues.push({
        path: joinPath(path, "type"),
        message: `Google Gemini schema type must be one of: ${GOOGLE_GEMINI_SCHEMA_TYPES.join(", ")}.`,
        code: "invalid_request",
      });
    }
  } else if (!hasAnyOf && !isRoot) {
    issues.push({
      path,
      message: 'Google Gemini schema nodes require "type" (or "anyOf").',
      code: "invalid_request",
    });
  }

  for (const metadataKey of ["description", "title"] as const) {
    if (
      schema[metadataKey] !== undefined &&
      typeof schema[metadataKey] !== "string"
    ) {
      issues.push({
        path: joinPath(path, metadataKey),
        message: `Google Gemini schema ${metadataKey} must be a string.`,
        code: "invalid_request",
      });
    }
  }

  if (schema.nullable !== undefined && typeof schema.nullable !== "boolean") {
    issues.push({
      path: joinPath(path, "nullable"),
      message: "Google Gemini schema nullable must be a boolean.",
      code: "invalid_request",
    });
  }

  if (schema.format !== undefined) {
    const formatPath = joinPath(path, "format");
    if (typeof schema.format !== "string" || schema.format.length === 0) {
      issues.push({
        path: formatPath,
        message: "Google Gemini schema format must be a non-empty string.",
        code: "invalid_request",
      });
    } else if (type === undefined) {
      issues.push({
        path: formatPath,
        message:
          "Google Gemini schema format requires an explicit scalar type.",
        code: "invalid_request",
      });
    } else if (type === "object" || type === "array" || type === "boolean") {
      issues.push({
        path: formatPath,
        message: `Google Gemini schema format is not supported for type "${type}".`,
        code: "invalid_request",
      });
    } else {
      const allowed = GOOGLE_GEMINI_SCHEMA_FORMATS[type];
      if (!allowed.includes(schema.format)) {
        issues.push({
          path: formatPath,
          message: `Google Gemini schema format must be one of: ${allowed.join(", ")} for type "${type}".`,
          code: "invalid_request",
        });
      }
    }
  }

  if (schema.enum !== undefined) {
    const enumPath = joinPath(path, "enum");
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      issues.push({
        path: enumPath,
        message:
          "Google Gemini schema enum must be a non-empty array of JSON scalars.",
        code: "invalid_request",
      });
    } else {
      const seen = new Set<string>();
      for (const [index, entry] of schema.enum.entries()) {
        const entryPath = `${enumPath}[${index}]`;
        if (!isEnumScalar(entry)) {
          issues.push({
            path: entryPath,
            message:
              "Google Gemini schema enum entries must be strings, finite numbers, or booleans.",
            code: "invalid_request",
          });
          continue;
        }
        if (!enumEntryMatchesType(entry, type)) {
          issues.push({
            path: entryPath,
            message: `Google Gemini schema enum entry does not match type "${type}".`,
            code: "invalid_request",
          });
        }
        const key = `${typeof entry}:${String(entry)}`;
        if (seen.has(key)) {
          issues.push({
            path: enumPath,
            message: "Google Gemini schema enum contains duplicate values.",
            code: "invalid_request",
          });
        }
        seen.add(key);
      }
    }
  }

  const properties = schema.properties;
  let propertyNames: readonly string[] = [];
  if (properties !== undefined) {
    const propertiesPath = joinPath(path, "properties");
    if (type !== undefined && type !== "object") {
      issues.push({
        path: propertiesPath,
        message:
          'Google Gemini schema properties are only valid on type "object".',
        code: "invalid_request",
      });
    } else if (!isJsonRecord(properties)) {
      issues.push({
        path: propertiesPath,
        message:
          "Google Gemini schema properties must be an object of schemas.",
        code: "invalid_request",
      });
    } else {
      propertyNames = Object.keys(properties);
      for (const [key, child] of Object.entries(properties)) {
        validateSchemaNode(
          child,
          joinPath(propertiesPath, key),
          depth + 1,
          state,
          issues,
        );
      }
    }
  }

  if (schema.required !== undefined) {
    const requiredPath = joinPath(path, "required");
    if (type !== undefined && type !== "object") {
      issues.push({
        path: requiredPath,
        message:
          'Google Gemini schema required is only valid on type "object".',
        code: "invalid_request",
      });
    } else if (!Array.isArray(schema.required)) {
      issues.push({
        path: requiredPath,
        message:
          "Google Gemini schema required must be an array of property names.",
        code: "invalid_request",
      });
    } else {
      const requiredNames = new Set<string>();
      const declared = new Set(propertyNames);
      for (const [index, entry] of schema.required.entries()) {
        if (typeof entry !== "string") {
          issues.push({
            path: `${requiredPath}[${index}]`,
            message:
              "Google Gemini schema required entries must be property names.",
            code: "invalid_request",
          });
          continue;
        }
        if (requiredNames.has(entry)) {
          issues.push({
            path: requiredPath,
            message: `Google Gemini schema required contains duplicate property "${entry}".`,
            code: "invalid_request",
          });
          continue;
        }
        requiredNames.add(entry);
        if (!declared.has(entry)) {
          issues.push({
            path: requiredPath,
            message: `Google Gemini schema required entry "${entry}" is not declared in properties.`,
            code: "invalid_request",
          });
        }
      }
    }
  }

  if (schema.additionalProperties !== undefined) {
    const additionalPath = joinPath(path, "additionalProperties");
    if (type !== undefined && type !== "object") {
      issues.push({
        path: additionalPath,
        message:
          'Google Gemini schema additionalProperties is only valid on type "object".',
        code: "invalid_request",
      });
    } else if (typeof schema.additionalProperties === "boolean") {
      // Boolean additionalProperties is supported as-is.
    } else if (isJsonRecord(schema.additionalProperties)) {
      validateSchemaNode(
        schema.additionalProperties,
        additionalPath,
        depth + 1,
        state,
        issues,
      );
    } else {
      issues.push({
        path: additionalPath,
        message:
          "Google Gemini schema additionalProperties must be a boolean or a schema object.",
        code: "invalid_request",
      });
    }
  }

  if (schema.propertyOrdering !== undefined) {
    const orderingPath = joinPath(path, "propertyOrdering");
    if (type !== undefined && type !== "object") {
      issues.push({
        path: orderingPath,
        message:
          'Google Gemini schema propertyOrdering is only valid on type "object".',
        code: "invalid_request",
      });
    } else if (!Array.isArray(schema.propertyOrdering)) {
      issues.push({
        path: orderingPath,
        message:
          "Google Gemini schema propertyOrdering must be an array of property names.",
        code: "invalid_request",
      });
    } else {
      const seen = new Set<string>();
      const declared = new Set(propertyNames);
      for (const [index, entry] of schema.propertyOrdering.entries()) {
        if (typeof entry !== "string") {
          issues.push({
            path: `${orderingPath}[${index}]`,
            message:
              "Google Gemini schema propertyOrdering entries must be property names.",
            code: "invalid_request",
          });
          continue;
        }
        if (seen.has(entry)) {
          issues.push({
            path: orderingPath,
            message: `Google Gemini schema propertyOrdering contains duplicate property "${entry}".`,
            code: "invalid_request",
          });
          continue;
        }
        seen.add(entry);
        if (!declared.has(entry)) {
          issues.push({
            path: orderingPath,
            message: `Google Gemini schema propertyOrdering entry "${entry}" is not declared in properties.`,
            code: "invalid_request",
          });
        }
      }
    }
  }

  const validateIntegerBounds = (
    minKey: "minItems" | "minLength" | "minProperties",
    maxKey: "maxItems" | "maxLength" | "maxProperties",
    applicableType: GoogleGeminiSchemaType,
  ): void => {
    const isApplicable = type === applicableType;
    const minValue = schema[minKey];
    const maxValue = schema[maxKey];
    let minValid = false;
    let maxValid = false;
    if (minValue !== undefined) {
      if (!isApplicable) {
        issues.push({
          path: joinPath(path, minKey),
          message: `Google Gemini schema ${minKey} is only valid on type "${applicableType}".`,
          code: "invalid_request",
        });
      } else if (!isNonNegativeSafeInteger(minValue)) {
        issues.push({
          path: joinPath(path, minKey),
          message: `Google Gemini schema ${minKey} must be a non-negative safe integer.`,
          code: "invalid_request",
        });
      } else {
        minValid = true;
      }
    }
    if (maxValue !== undefined) {
      if (!isApplicable) {
        issues.push({
          path: joinPath(path, maxKey),
          message: `Google Gemini schema ${maxKey} is only valid on type "${applicableType}".`,
          code: "invalid_request",
        });
      } else if (!isNonNegativeSafeInteger(maxValue)) {
        issues.push({
          path: joinPath(path, maxKey),
          message: `Google Gemini schema ${maxKey} must be a non-negative safe integer.`,
          code: "invalid_request",
        });
      } else {
        maxValid = true;
      }
    }
    if (
      isApplicable &&
      minValid &&
      maxValid &&
      (maxValue as number) < (minValue as number)
    ) {
      issues.push({
        path: joinPath(path, maxKey),
        message: `Google Gemini schema ${maxKey} must be greater than or equal to ${minKey}.`,
        code: "invalid_request",
      });
    }
  };

  validateIntegerBounds("minItems", "maxItems", "array");
  validateIntegerBounds("minLength", "maxLength", "string");
  validateIntegerBounds("minProperties", "maxProperties", "object");

  if (schema.items !== undefined) {
    const itemsPath = joinPath(path, "items");
    if (Array.isArray(schema.items)) {
      issues.push({
        path: itemsPath,
        message:
          "Google Gemini schema does not support tuple-style items arrays.",
        code: "unsupported_capability",
      });
    } else if (type !== undefined && type !== "array") {
      issues.push({
        path: itemsPath,
        message: 'Google Gemini schema items is only valid on type "array".',
        code: "invalid_request",
      });
    } else if (!isJsonRecord(schema.items)) {
      issues.push({
        path: itemsPath,
        message: "Google Gemini schema items must be a single schema object.",
        code: "invalid_request",
      });
    } else {
      validateSchemaNode(schema.items, itemsPath, depth + 1, state, issues);
    }
  } else if (type === "array") {
    issues.push({
      path: joinPath(path, "items"),
      message: "Google Gemini array schemas require a single items schema.",
      code: "invalid_request",
    });
  }

  if (schema.pattern !== undefined) {
    const patternPath = joinPath(path, "pattern");
    if (type !== undefined && type !== "string") {
      issues.push({
        path: patternPath,
        message: 'Google Gemini schema pattern is only valid on type "string".',
        code: "invalid_request",
      });
    } else if (typeof schema.pattern !== "string") {
      issues.push({
        path: patternPath,
        message: "Google Gemini schema pattern must be a string.",
        code: "invalid_request",
      });
    } else if (
      schema.pattern.length > MAX_GOOGLE_GEMINI_SCHEMA_PATTERN_LENGTH
    ) {
      issues.push({
        path: patternPath,
        message: `Google Gemini schema pattern must be at most ${MAX_GOOGLE_GEMINI_SCHEMA_PATTERN_LENGTH} characters.`,
        code: "invalid_request",
      });
    } else {
      try {
        new RegExp(schema.pattern);
      } catch {
        issues.push({
          path: patternPath,
          message:
            "Google Gemini schema pattern must be a valid regular expression.",
          code: "invalid_request",
        });
      }
    }
  }

  const validateNumberBound = (
    key: "minimum" | "maximum",
  ): number | undefined => {
    const value = schema[key];
    if (value === undefined) {
      return undefined;
    }
    if (type !== "number" && type !== "integer") {
      issues.push({
        path: joinPath(path, key),
        message: `Google Gemini schema ${key} is only valid on numeric types.`,
        code: "invalid_request",
      });
      return undefined;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({
        path: joinPath(path, key),
        message: `Google Gemini schema ${key} must be a finite number.`,
        code: "invalid_request",
      });
      return undefined;
    }
    return value;
  };
  const minimum = validateNumberBound("minimum");
  const maximum = validateNumberBound("maximum");
  if (
    type !== undefined &&
    (type === "number" || type === "integer") &&
    minimum !== undefined &&
    maximum !== undefined &&
    maximum < minimum
  ) {
    issues.push({
      path: joinPath(path, "maximum"),
      message:
        "Google Gemini schema maximum must be greater than or equal to minimum.",
      code: "invalid_request",
    });
  }

  if (schema.anyOf !== undefined) {
    const anyOfPath = joinPath(path, "anyOf");
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      issues.push({
        path: anyOfPath,
        message:
          "Google Gemini schema anyOf must be a non-empty array of schemas.",
        code: "invalid_request",
      });
    } else {
      for (const [index, child] of schema.anyOf.entries()) {
        validateSchemaNode(
          child,
          `${anyOfPath}[${index}]`,
          depth + 1,
          state,
          issues,
        );
      }
    }
  }
}

/**
 * Validates a caller schema against the documented Google Gemini JSON Schema
 * subset. Returns path-named issues rooted at `path` (default `"schema"`).
 * The input is never mutated or rewritten. Reusable for structured output
 * (`responseFormat.schema`) and later tool parameter schemas.
 */
export function validateGoogleGeminiJsonSchema(
  value: unknown,
  path = "schema",
): readonly ProviderValidationIssue[] {
  if (!isJsonRecord(value)) {
    return [
      {
        path,
        message: "Google Gemini schema must be a JSON object.",
        code: "invalid_request",
      },
    ];
  }
  const jsonError = findInvalidJsonValue(value, path);
  if (jsonError !== undefined) {
    return [
      {
        path,
        message: `Google Gemini schema must be valid JSON: ${jsonError}.`,
        code: "invalid_request",
      },
    ];
  }

  const issues: ProviderValidationIssue[] = [];
  validateSchemaNode(value, path, 1, { nodes: 0 }, issues, true);
  if (value.type !== "object") {
    if (value.type === undefined || isSchemaType(value.type)) {
      issues.push({
        path: joinPath(path, "type"),
        message: 'Google Gemini schema root must declare type "object".',
        code: "invalid_request",
      });
    }
  }
  return issues;
}

/** Alias for {@link validateGoogleGeminiJsonSchema}. */
export function validateGoogleGeminiSchema(
  value: unknown,
  path = "schema",
): readonly ProviderValidationIssue[] {
  return validateGoogleGeminiJsonSchema(value, path);
}
