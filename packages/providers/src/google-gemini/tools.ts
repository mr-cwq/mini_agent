import {
  findInvalidJsonValue,
  type JsonSchema,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  type ProviderError,
  type ProviderMetadata,
  type ProviderMetadataEntry,
  type ProviderRequest,
  type ProviderValidationIssue,
  providerMetadataEntryByteLength,
} from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import { isJsonRecord, type JsonRecord, utf8ByteLength } from "./json.js";
import { validateGoogleGeminiJsonSchema } from "./schema.js";

export const MAX_GOOGLE_GEMINI_TOOL_NAME_LENGTH = 64;
export const GOOGLE_GEMINI_FUNCTION_NAME_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
export const MAX_GOOGLE_GEMINI_TOOL_CALL_ID_LENGTH = 256;
export const MAX_GOOGLE_GEMINI_TOOL_CALL_ARGUMENT_BYTES = 4 * 1024 * 1024;

/** Dialect marker stored inside tool-call id provenance metadata. */
export const GOOGLE_GEMINI_TOOL_CALL_ID_DIALECT_ID =
  "google-gemini-tool-call-id";
export const GOOGLE_GEMINI_SYNTHETIC_TOOL_CALL_ID_PREFIX =
  "google-gemini-call-";

export type GoogleGeminiFunctionCallingMode = "AUTO" | "NONE" | "ANY";

export interface GoogleGeminiFunctionDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: JsonSchema;
}

export interface GoogleGeminiTool {
  readonly functionDeclarations: readonly GoogleGeminiFunctionDeclaration[];
}

export interface GoogleGeminiFunctionCallingConfig {
  readonly mode: GoogleGeminiFunctionCallingMode;
  readonly allowedFunctionNames?: readonly string[];
}

export interface GoogleGeminiToolConfig {
  readonly functionCallingConfig: GoogleGeminiFunctionCallingConfig;
}

export type GoogleGeminiToolCallIdOrigin = "provider" | "synthetic";

export interface GoogleGeminiToolCallIdMetadataTarget {
  readonly adapter: string;
  readonly model: string;
  readonly connection: string;
  readonly apiVersion: string;
}

export interface GoogleGeminiToolCallIdMetadataRecord {
  readonly callIndex: number;
  readonly callId: string;
  readonly origin: GoogleGeminiToolCallIdOrigin;
}

export interface ParsedGoogleGeminiFunctionCallPart {
  readonly name: string;
  readonly args: JsonRecord;
  readonly argumentsText: string;
  readonly providerId?: string;
}

export function isValidGoogleGeminiFunctionName(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_GOOGLE_GEMINI_TOOL_NAME_LENGTH &&
    GOOGLE_GEMINI_FUNCTION_NAME_PATTERN.test(value)
  );
}

export function isValidGoogleGeminiToolCallId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_GOOGLE_GEMINI_TOOL_CALL_ID_LENGTH &&
    value.trim() !== "" &&
    !hasControlCharacters(value)
  );
}

/**
 * Deterministic synthetic id for a function call that arrived without a
 * provider-supplied id; bases uniqueness on the stable call index.
 */
export function synthesizeGoogleGeminiToolCallId(callIndex: number): string {
  if (!Number.isSafeInteger(callIndex) || callIndex < 0) {
    throw new RangeError(
      "Google Gemini synthetic tool call index must be a non-negative safe integer.",
    );
  }
  return `${GOOGLE_GEMINI_SYNTHETIC_TOOL_CALL_ID_PREFIX}${callIndex}`;
}

/** Synthesizes a deterministic id that does not collide with used ids. */
export function synthesizeUniqueGoogleGeminiToolCallId(
  callIndex: number,
  usedIds: ReadonlySet<string>,
): string {
  const base = synthesizeGoogleGeminiToolCallId(callIndex);
  if (!usedIds.has(base)) {
    return base;
  }
  let suffix = 1;
  let candidate = `${base}-${suffix}`;
  while (usedIds.has(candidate)) {
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

export function createGoogleGeminiToolCallIdMetadataEntry(
  target: GoogleGeminiToolCallIdMetadataTarget,
  record: GoogleGeminiToolCallIdMetadataRecord,
): ProviderMetadataEntry {
  return {
    adapter: target.adapter,
    model: target.model,
    connection: target.connection,
    data: {
      kind: "tool_call_id",
      dialect: GOOGLE_GEMINI_TOOL_CALL_ID_DIALECT_ID,
      apiVersion: target.apiVersion,
      callIndex: record.callIndex,
      callId: record.callId,
      origin: record.origin,
    },
  };
}

/**
 * Selects the provenance origin for one history tool call. Foreign,
 * mismatched, malformed, oversized, missing, or conflicting metadata yields
 * undefined, which replay treats as non-provider (omit the id).
 */
export function selectGoogleGeminiToolCallIdOrigin(
  metadata: ProviderMetadata | undefined,
  target: GoogleGeminiToolCallIdMetadataTarget,
  callIndex: number,
  callId: string,
): GoogleGeminiToolCallIdOrigin | undefined {
  if (
    !Array.isArray(metadata) ||
    typeof target.adapter !== "string" ||
    target.adapter === "" ||
    typeof target.model !== "string" ||
    target.model === "" ||
    typeof target.connection !== "string" ||
    target.connection === "" ||
    typeof target.apiVersion !== "string" ||
    target.apiVersion === ""
  ) {
    return undefined;
  }
  const origins = new Set<GoogleGeminiToolCallIdOrigin>();
  for (const entry of metadata) {
    if (!isJsonRecord(entry)) {
      continue;
    }
    if (
      entry.adapter !== target.adapter ||
      entry.model !== target.model ||
      entry.connection !== target.connection
    ) {
      continue;
    }
    if (
      providerMetadataEntryByteLength(entry as ProviderMetadataEntry) >
      MAX_PROVIDER_METADATA_ENTRY_BYTES
    ) {
      continue;
    }
    const data = entry.data;
    if (!isJsonRecord(data)) {
      continue;
    }
    if (
      data.kind !== "tool_call_id" ||
      data.dialect !== GOOGLE_GEMINI_TOOL_CALL_ID_DIALECT_ID ||
      data.apiVersion !== target.apiVersion ||
      data.callIndex !== callIndex ||
      data.callId !== callId
    ) {
      continue;
    }
    if (data.origin === "provider" || data.origin === "synthetic") {
      origins.add(data.origin);
    }
  }
  return origins.size === 1 ? [...origins][0] : undefined;
}

/**
 * Strips the root `$schema` dialect marker that core tool conversion (Zod)
 * emits. Gemini function declarations use the supported JSON Schema subset
 * directly; nested `$schema` keywords are still rejected by the validator.
 */
function stripRootSchemaDialect(parameters: unknown): unknown {
  if (!isJsonRecord(parameters) || !Object.hasOwn(parameters, "$schema")) {
    return parameters;
  }
  const { $schema: _dialect, ...rest } = parameters;
  return rest;
}

/**
 * Validates function tool declarations: unique bounded Gemini-valid names,
 * string descriptions, and reusable Gemini JSON Schema validation for
 * `parametersJsonSchema`.
 */
export function validateGoogleGeminiTools(
  rawTools: unknown,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (!Array.isArray(rawTools)) {
    return issues;
  }
  const seenNames = new Set<string>();
  for (const [toolIndex, rawTool] of rawTools.entries()) {
    const toolPath = `tools.${toolIndex}`;
    if (!isJsonRecord(rawTool)) {
      issues.push({
        path: toolPath,
        message: "Tool definition must be a JSON object.",
        code: "invalid_request",
      });
      continue;
    }
    const name = rawTool.name;
    if (typeof name !== "string" || name.length === 0) {
      issues.push({
        path: `${toolPath}.name`,
        message: "Tool definitions require a non-empty string name.",
        code: "invalid_request",
      });
    } else if (!isValidGoogleGeminiFunctionName(name)) {
      issues.push({
        path: `${toolPath}.name`,
        message: `Tool names must start with a letter or underscore and contain only letters, digits, dots, underscores, or hyphens (max ${MAX_GOOGLE_GEMINI_TOOL_NAME_LENGTH} characters).`,
        code: "invalid_request",
      });
    } else if (seenNames.has(name)) {
      issues.push({
        path: `${toolPath}.name`,
        message: "Tool names must be unique within a request.",
        code: "invalid_request",
      });
    } else {
      seenNames.add(name);
    }

    if (typeof rawTool.description !== "string") {
      issues.push({
        path: `${toolPath}.description`,
        message: "Tool definitions require a string description.",
        code: "invalid_request",
      });
    }

    if (
      isJsonRecord(rawTool.parameters) &&
      Object.hasOwn(rawTool.parameters, "$schema") &&
      (typeof rawTool.parameters.$schema !== "string" ||
        rawTool.parameters.$schema.trim() === "")
    ) {
      issues.push({
        path: `${toolPath}.parameters.$schema`,
        message: "Google Gemini schema $schema must be a non-empty string.",
        code: "invalid_request",
      });
    }

    issues.push(
      ...validateGoogleGeminiJsonSchema(
        stripRootSchemaDialect(rawTool.parameters),
        `${toolPath}.parameters`,
      ),
    );
  }
  return issues;
}

/** Validates core toolChoice against declared tool names before I/O. */
export function validateGoogleGeminiToolChoice(
  request: ProviderRequest,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  const rawTools = (request as { readonly tools?: unknown }).tools;
  const tools = Array.isArray(rawTools) ? rawTools : [];
  const hasTools = tools.length > 0;
  const declaredNames = new Set<string>();
  for (const rawTool of tools) {
    if (isJsonRecord(rawTool) && typeof rawTool.name === "string") {
      declaredNames.add(rawTool.name);
    }
  }

  const toolChoice = request.toolChoice;
  if (toolChoice === undefined || toolChoice === "none") {
    return issues;
  }
  if (toolChoice === "auto" || toolChoice === "required") {
    if (!hasTools) {
      issues.push({
        path: "toolChoice",
        message: `Google Gemini toolChoice "${toolChoice}" requires at least one declared tool.`,
        code: "invalid_request",
      });
    }
    return issues;
  }
  if (isJsonRecord(toolChoice) && typeof toolChoice.name === "string") {
    if (toolChoice.name.trim() === "") {
      issues.push({
        path: "toolChoice.name",
        message: "Named toolChoice requires a non-empty tool name.",
        code: "invalid_request",
      });
    } else if (!hasTools) {
      issues.push({
        path: "toolChoice",
        message:
          "Google Gemini named toolChoice requires at least one declared tool.",
        code: "invalid_request",
      });
    } else if (!declaredNames.has(toolChoice.name)) {
      issues.push({
        path: "toolChoice.name",
        message:
          "Named toolChoice must reference a tool declared in request.tools.",
        code: "invalid_request",
      });
    }
  }
  return issues;
}

/** Maps validated core tools to a Gemini functionDeclarations tool entry. */
export function mapGoogleGeminiTools(rawTools: unknown): GoogleGeminiTool[] {
  if (!Array.isArray(rawTools)) {
    return [];
  }
  const declarations: GoogleGeminiFunctionDeclaration[] = [];
  for (const rawTool of rawTools) {
    if (!isJsonRecord(rawTool) || typeof rawTool.name !== "string") {
      continue;
    }
    declarations.push({
      name: rawTool.name,
      description:
        typeof rawTool.description === "string" ? rawTool.description : "",
      parametersJsonSchema: stripRootSchemaDialect(
        rawTool.parameters,
      ) as JsonSchema,
    });
  }
  return declarations.length > 0
    ? [{ functionDeclarations: declarations }]
    : [];
}

/** Maps core toolChoice to Gemini toolConfig.functionCallingConfig. */
export function mapGoogleGeminiToolConfig(
  request: ProviderRequest,
  hasTools: boolean,
): GoogleGeminiToolConfig | undefined {
  const toolChoice = request.toolChoice;
  if (toolChoice === undefined) {
    return undefined;
  }
  if (toolChoice === "none") {
    return { functionCallingConfig: { mode: "NONE" } };
  }
  if (!hasTools) {
    return undefined;
  }
  if (toolChoice === "auto") {
    return { functionCallingConfig: { mode: "AUTO" } };
  }
  if (toolChoice === "required") {
    return { functionCallingConfig: { mode: "ANY" } };
  }
  if (
    isJsonRecord(toolChoice) &&
    typeof toolChoice.name === "string" &&
    toolChoice.name !== ""
  ) {
    return {
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: [toolChoice.name],
      },
    };
  }
  return undefined;
}

/**
 * Parses one complete streamed Gemini functionCall part. Fragmented
 * streamed-argument fields are rejected because the adapter never enables
 * streamFunctionCallArguments.
 */
export function parseGoogleGeminiFunctionCallPart(
  rawPart: JsonRecord,
  fail: (message: string) => ProviderError,
): ParsedGoogleGeminiFunctionCallPart {
  const rawFunctionCall = rawPart.functionCall;
  if (!isJsonRecord(rawFunctionCall)) {
    throw fail("Google Gemini stream contained a malformed functionCall part.");
  }
  if (
    Object.hasOwn(rawFunctionCall, "partialArgs") &&
    rawFunctionCall.partialArgs !== undefined
  ) {
    throw fail(
      "Google Gemini stream functionCall used unsupported streamed partialArgs.",
    );
  }
  if (
    Object.hasOwn(rawFunctionCall, "willContinue") &&
    rawFunctionCall.willContinue !== undefined
  ) {
    if (typeof rawFunctionCall.willContinue !== "boolean") {
      throw fail(
        "Google Gemini stream functionCall contained an invalid willContinue field.",
      );
    }
    if (rawFunctionCall.willContinue) {
      throw fail(
        "Google Gemini stream functionCall used unsupported streamed function arguments.",
      );
    }
  }

  const name = rawFunctionCall.name;
  if (!isValidGoogleGeminiFunctionName(name)) {
    throw fail(
      "Google Gemini stream contained a functionCall with an invalid name.",
    );
  }

  let args: JsonRecord = {};
  if (
    Object.hasOwn(rawFunctionCall, "args") &&
    rawFunctionCall.args !== undefined
  ) {
    if (!isJsonRecord(rawFunctionCall.args)) {
      throw fail(
        "Google Gemini stream contained a functionCall with invalid args.",
      );
    }
    const jsonError = findInvalidJsonValue(rawFunctionCall.args);
    if (jsonError !== undefined) {
      throw fail(
        "Google Gemini stream contained a functionCall with invalid args.",
      );
    }
    args = rawFunctionCall.args;
  }

  let providerId: string | undefined;
  if (
    Object.hasOwn(rawFunctionCall, "id") &&
    rawFunctionCall.id !== undefined
  ) {
    if (!isValidGoogleGeminiToolCallId(rawFunctionCall.id)) {
      throw fail(
        "Google Gemini stream contained a functionCall with an invalid id.",
      );
    }
    providerId = rawFunctionCall.id;
  }

  let argumentsText: string;
  try {
    const serialized = JSON.stringify(args);
    if (serialized === undefined) {
      throw new Error("undefined");
    }
    argumentsText = serialized;
  } catch {
    throw fail(
      "Google Gemini stream contained a functionCall with invalid args.",
    );
  }
  if (
    utf8ByteLength(argumentsText) > MAX_GOOGLE_GEMINI_TOOL_CALL_ARGUMENT_BYTES
  ) {
    throw fail(
      `Google Gemini stream exceeded the maximum tool call arguments of ${MAX_GOOGLE_GEMINI_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
    );
  }

  return {
    name,
    args,
    argumentsText,
    ...(providerId !== undefined ? { providerId } : {}),
  };
}
