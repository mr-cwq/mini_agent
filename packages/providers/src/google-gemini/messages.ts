import type {
  Message,
  ProviderValidationIssue,
  ToolCallPart,
  ToolResultPart,
} from "@mini-agent/core";
import { isJsonRecord, type JsonRecord } from "./json.js";
import {
  type GoogleGeminiMediaMappingContext,
  type GoogleGeminiMediaPart,
  mapGoogleGeminiMediaPart,
  validateGoogleGeminiMediaPart,
  validateGoogleGeminiToolResultAttachments,
} from "./media.js";
import { selectGoogleGeminiThoughtSignatures } from "./thinking.js";
import {
  type GoogleGeminiToolCallIdMetadataTarget,
  isValidGoogleGeminiFunctionName,
  isValidGoogleGeminiToolCallId,
  selectGoogleGeminiToolCallIdOrigin,
} from "./tools.js";

export interface GoogleGeminiTextPart {
  readonly text: string;
  readonly thoughtSignature?: string;
}

export interface GoogleGeminiThoughtPart {
  readonly text: string;
  readonly thought: true;
  readonly thoughtSignature: string;
}

export interface GoogleGeminiFunctionCall {
  readonly id?: string;
  readonly name: string;
  readonly args: JsonRecord;
}

export interface GoogleGeminiFunctionCallPart {
  readonly functionCall: GoogleGeminiFunctionCall;
  readonly thoughtSignature?: string;
}

export interface GoogleGeminiFunctionResponseEnvelope {
  readonly output?: string;
  readonly error?: string;
}

export interface GoogleGeminiFunctionResponse {
  readonly id?: string;
  readonly name: string;
  readonly response: GoogleGeminiFunctionResponseEnvelope;
  readonly parts?: readonly GoogleGeminiMediaPart[];
}

export interface GoogleGeminiFunctionResponsePart {
  readonly functionResponse: GoogleGeminiFunctionResponse;
}

export type GoogleGeminiContentPart =
  | GoogleGeminiTextPart
  | GoogleGeminiThoughtPart
  | GoogleGeminiFunctionCallPart
  | GoogleGeminiFunctionResponsePart
  | GoogleGeminiMediaPart;

export interface GoogleGeminiContent {
  readonly role: "user" | "model";
  readonly parts: readonly GoogleGeminiContentPart[];
}

export type GoogleGeminiMessageMetadataTarget =
  GoogleGeminiToolCallIdMetadataTarget;

export interface MapGoogleGeminiMessagesOptions {
  readonly target?: GoogleGeminiMessageMetadataTarget;
  readonly baseURL?: string;
}

interface PendingToolCall {
  readonly id: string;
  readonly name: string;
  readonly callPath: string;
  resultPresent: boolean;
}

/**
 * Parses one assistant tool_call argument string as a JSON object. Preflight
 * validates this first; direct mapping callers still fail closed on invalid
 * arguments.
 */
function parseToolCallArgumentValue(
  argumentsText: string,
):
  | { readonly ok: true; readonly value: JsonRecord }
  | { readonly ok: false; readonly reason: "invalid_json" | "not_object" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!isJsonRecord(parsed)) {
    return { ok: false, reason: "not_object" };
  }
  return { ok: true, value: parsed };
}

export function parseGoogleGeminiToolCallArguments(
  argumentsText: string,
): JsonRecord {
  const parsed = parseToolCallArgumentValue(argumentsText);
  if (!parsed.ok) {
    throw new Error(
      "Google Gemini tool_call arguments must decode to a JSON object.",
    );
  }
  return parsed.value;
}

function validateTextPart(
  rawPart: JsonRecord,
  partPath: string,
  issues: ProviderValidationIssue[],
): void {
  if (typeof rawPart.text !== "string") {
    issues.push({
      path: `${partPath}.text`,
      message: "Text content parts require a string text field.",
      code: "invalid_request",
    });
  }
}

function validateReasoningPart(
  rawPart: JsonRecord,
  partPath: string,
  issues: ProviderValidationIssue[],
): void {
  if (rawPart.text !== undefined && typeof rawPart.text !== "string") {
    issues.push({
      path: `${partPath}.text`,
      message: "Reasoning content parts require a string text field.",
      code: "invalid_request",
    });
  }
  if (rawPart.summary !== undefined && typeof rawPart.summary !== "string") {
    issues.push({
      path: `${partPath}.summary`,
      message: "Reasoning content parts require a string summary field.",
      code: "invalid_request",
    });
  }
}

function validateToolCallPart(
  rawPart: JsonRecord,
  partPath: string,
  issues: ProviderValidationIssue[],
): void {
  const id = rawPart.id;
  if (!isValidGoogleGeminiToolCallId(id)) {
    issues.push({
      path: `${partPath}.id`,
      message:
        "Tool call parts require a non-empty bounded string id field without control characters.",
      code: "invalid_request",
    });
  }
  if (!isValidGoogleGeminiFunctionName(rawPart.name)) {
    issues.push({
      path: `${partPath}.name`,
      message:
        "Tool call parts require a valid Gemini function name (letter or underscore start, letters/digits/dots/underscores/hyphens, max 64 characters).",
      code: "invalid_request",
    });
  }
  if (typeof rawPart.arguments !== "string") {
    issues.push({
      path: `${partPath}.arguments`,
      message:
        "Tool call parts require a JSON object string in the arguments field.",
      code: "invalid_request",
    });
    return;
  }
  const parsed = parseToolCallArgumentValue(rawPart.arguments);
  if (!parsed.ok) {
    issues.push({
      path: `${partPath}.arguments`,
      message:
        parsed.reason === "invalid_json"
          ? "Tool call arguments must be a valid JSON object string."
          : "Tool call arguments must decode to a JSON object.",
      code: "invalid_request",
    });
  }
}

function requirePartObject(
  rawPart: unknown,
  partPath: string,
  issues: ProviderValidationIssue[],
): JsonRecord | undefined {
  if (!isJsonRecord(rawPart)) {
    issues.push({
      path: partPath,
      message: "Message content part must be an object.",
      code: "invalid_request",
    });
    return undefined;
  }
  return rawPart;
}

/**
 * Validates content part types shared by user and assistant messages. Returns
 * false only for assistant `tool_call` parts, which the assistant branch
 * handles separately because they carry pairing state.
 */
function validateCommonContentPart(
  rawPart: JsonRecord,
  partPath: string,
  role: "user" | "assistant",
  issues: ProviderValidationIssue[],
): boolean {
  switch (rawPart.type) {
    case "text": {
      validateTextPart(rawPart, partPath, issues);
      return true;
    }
    case "image":
    case "document":
    case "audio": {
      if (role === "user") {
        validateGoogleGeminiMediaPart(rawPart, partPath, issues);
        return true;
      }
      issues.push({
        path: partPath,
        message:
          "Google Gemini accepts image, document, and audio content parts only in user messages and tool-result attachments.",
        code: "unsupported_capability",
      });
      return true;
    }
    case "reasoning": {
      if (role === "assistant") {
        validateReasoningPart(rawPart, partPath, issues);
        return true;
      }
      issues.push({
        path: partPath,
        message:
          "Google Gemini accepts reasoning content parts only in assistant messages.",
        code: "unsupported_capability",
      });
      return true;
    }
    case "tool_call": {
      if (role === "assistant") {
        return false;
      }
      issues.push({
        path: partPath,
        message: "tool_call content parts are not valid in user messages.",
        code: "invalid_request",
      });
      return true;
    }
    case "tool_result": {
      issues.push({
        path: partPath,
        message:
          role === "assistant"
            ? "tool_result content parts are only valid in tool messages."
            : "tool_result content parts are not valid in user messages.",
        code: "invalid_request",
      });
      return true;
    }
    default: {
      const type = rawPart.type;
      const hasType = typeof type === "string" && type !== "";
      issues.push({
        path: partPath,
        message: hasType
          ? `Google Gemini does not support ${type} content parts.`
          : "Message content part requires a valid type field.",
        code: hasType ? "unsupported_capability" : "invalid_request",
      });
      return true;
    }
  }
}

function validateToolResultPart(
  rawPart: JsonRecord,
  partPath: string,
  issues: ProviderValidationIssue[],
): string | undefined {
  const toolCallId = rawPart.toolCallId;
  if (!isValidGoogleGeminiToolCallId(toolCallId)) {
    issues.push({
      path: `${partPath}.toolCallId`,
      message:
        "Tool result parts require a non-empty bounded string toolCallId field without control characters.",
      code: "invalid_request",
    });
  }
  if (typeof rawPart.content !== "string") {
    issues.push({
      path: `${partPath}.content`,
      message: "Tool result parts require a string content field.",
      code: "invalid_request",
    });
  }
  if (typeof rawPart.isError !== "boolean") {
    issues.push({
      path: `${partPath}.isError`,
      message: "Tool result parts require a boolean isError field.",
      code: "invalid_request",
    });
  }
  if (rawPart.attachments !== undefined) {
    validateGoogleGeminiToolResultAttachments(
      rawPart.attachments,
      `${partPath}.attachments`,
      issues,
    );
  }
  return isValidGoogleGeminiToolCallId(toolCallId) ? toolCallId : undefined;
}

/**
 * Validates normalized history for the Gemini mapper: text turns, assistant
 * tool calls, and consecutive tool-result messages grouped after an assistant
 * turn. Tool results pair one-to-one with pending assistant calls in call
 * order; unknown, duplicate, and missing results fail closed with path-named
 * preflight issues before any I/O.
 */
export function validateGoogleGeminiMessages(
  messages: readonly unknown[],
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (!Array.isArray(messages) || messages.length === 0) {
    issues.push({
      path: "messages",
      message: "Google Gemini API requires at least one message.",
      code: "invalid_request",
    });
    return issues;
  }

  let activeCalls: Map<string, PendingToolCall> | undefined;

  const finishActiveToolCalls = (): void => {
    if (activeCalls === undefined) {
      return;
    }
    for (const call of activeCalls.values()) {
      if (!call.resultPresent) {
        issues.push({
          path: `${call.callPath}.id`,
          message: `Tool call "${call.id}" is missing a matching tool_result.`,
          code: "invalid_request",
        });
      }
    }
    activeCalls = undefined;
  };

  for (const [messageIndex, rawMessage] of messages.entries()) {
    const messagePath = `messages.${messageIndex}`;
    if (!isJsonRecord(rawMessage) || !Array.isArray(rawMessage.parts)) {
      issues.push({
        path: messagePath,
        message: "Message must be an object with a parts array.",
        code: "invalid_request",
      });
      continue;
    }

    const role = rawMessage.role;
    if (role !== "user" && role !== "assistant" && role !== "tool") {
      issues.push({
        path: `${messagePath}.role`,
        message:
          "Google Gemini messages support only user, assistant, and tool roles.",
        code: "invalid_request",
      });
      continue;
    }

    if (rawMessage.parts.length === 0) {
      issues.push({
        path: `${messagePath}.parts`,
        message:
          role === "tool"
            ? "Tool messages require at least one tool_result part."
            : "Messages require at least one content part.",
        code: "invalid_request",
      });
      continue;
    }

    if (role === "user") {
      finishActiveToolCalls();
      for (const [partIndex, rawPart] of rawMessage.parts.entries()) {
        const partPath = `${messagePath}.parts.${partIndex}`;
        const part = requirePartObject(rawPart, partPath, issues);
        if (part !== undefined) {
          validateCommonContentPart(part, partPath, "user", issues);
        }
      }
      continue;
    }

    if (role === "assistant") {
      finishActiveToolCalls();
      const turnCalls = new Map<string, PendingToolCall>();
      const seenCallIds = new Set<string>();
      for (const [partIndex, rawPart] of rawMessage.parts.entries()) {
        const partPath = `${messagePath}.parts.${partIndex}`;
        const part = requirePartObject(rawPart, partPath, issues);
        if (part === undefined) {
          continue;
        }
        if (validateCommonContentPart(part, partPath, "assistant", issues)) {
          continue;
        }
        validateToolCallPart(part, partPath, issues);
        if (!isValidGoogleGeminiToolCallId(part.id)) {
          continue;
        }
        if (seenCallIds.has(part.id)) {
          issues.push({
            path: `${partPath}.id`,
            message: `Duplicate tool call id "${part.id}" in assistant history.`,
            code: "invalid_request",
          });
          continue;
        }
        seenCallIds.add(part.id);
        turnCalls.set(part.id, {
          id: part.id,
          name: typeof part.name === "string" ? part.name : "",
          callPath: partPath,
          resultPresent: false,
        });
      }
      if (turnCalls.size > 0) {
        activeCalls = turnCalls;
      }
      continue;
    }

    // role === "tool"
    for (const [partIndex, rawPart] of rawMessage.parts.entries()) {
      const partPath = `${messagePath}.parts.${partIndex}`;
      const part = requirePartObject(rawPart, partPath, issues);
      if (part === undefined) {
        continue;
      }
      if (part.type !== "tool_result") {
        issues.push({
          path: partPath,
          message: "Tool messages support only tool_result content parts.",
          code: "invalid_request",
        });
        continue;
      }
      const toolCallId = validateToolResultPart(part, partPath, issues);
      if (toolCallId === undefined) {
        continue;
      }
      if (activeCalls === undefined) {
        issues.push({
          path: `${partPath}.toolCallId`,
          message: `Tool result references unknown tool call "${toolCallId}".`,
          code: "invalid_request",
        });
        continue;
      }
      const call = activeCalls.get(toolCallId);
      if (call === undefined) {
        issues.push({
          path: `${partPath}.toolCallId`,
          message: `Tool result references unknown tool call "${toolCallId}".`,
          code: "invalid_request",
        });
        continue;
      }
      if (call.resultPresent) {
        issues.push({
          path: `${partPath}.toolCallId`,
          message: `Duplicate tool result for call "${toolCallId}".`,
          code: "invalid_request",
        });
        continue;
      }
      call.resultPresent = true;
    }
  }

  finishActiveToolCalls();
  return issues;
}

interface MappedAssistantToolCall {
  readonly id: string;
  readonly name: string;
  readonly includeId: boolean;
}

function mapAssistantMessage(
  message: Message,
  target: GoogleGeminiMessageMetadataTarget | undefined,
): {
  readonly content: GoogleGeminiContent;
  readonly calls: readonly MappedAssistantToolCall[];
} {
  const parts: GoogleGeminiContentPart[] = [];
  const calls: MappedAssistantToolCall[] = [];
  const signatures =
    target === undefined
      ? undefined
      : selectGoogleGeminiThoughtSignatures(message.providerMetadata, target);
  let callIndex = 0;

  for (const [partIndex, part] of message.parts.entries()) {
    const signature = signatures?.get(partIndex);
    if (part.type === "text") {
      parts.push({
        text: part.text,
        ...(signature?.partKind === "text"
          ? { thoughtSignature: signature.signature }
          : {}),
      });
      continue;
    }
    if (part.type === "reasoning") {
      const reasoningText =
        typeof part.text === "string" && part.text !== ""
          ? part.text
          : typeof part.summary === "string" && part.summary !== ""
            ? part.summary
            : undefined;
      if (signature?.partKind !== "thought" || reasoningText === undefined) {
        continue;
      }
      parts.push({
        text: reasoningText,
        thought: true,
        thoughtSignature: signature.signature,
      });
      continue;
    }
    if (part.type === "tool_call") {
      const toolCall = part as ToolCallPart;
      const args = parseGoogleGeminiToolCallArguments(toolCall.arguments);
      const origin =
        target === undefined
          ? undefined
          : selectGoogleGeminiToolCallIdOrigin(
              message.providerMetadata,
              target,
              callIndex,
              toolCall.id,
            );
      const includeId = origin === "provider";
      parts.push({
        functionCall: {
          ...(includeId ? { id: toolCall.id } : {}),
          name: toolCall.name,
          args,
        },
        ...(signature?.partKind === "functionCall"
          ? { thoughtSignature: signature.signature }
          : {}),
      });
      calls.push({
        id: toolCall.id,
        name: toolCall.name,
        includeId,
      });
      callIndex += 1;
      continue;
    }
    throw new Error(
      `Unsupported Google Gemini assistant content part type "${part.type}".`,
    );
  }

  return { content: { role: "model", parts }, calls };
}

function mapUserMessage(
  message: Message,
  mediaContext: GoogleGeminiMediaMappingContext,
): GoogleGeminiContent {
  const parts: GoogleGeminiContentPart[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      parts.push({ text: part.text });
      continue;
    }
    if (
      part.type === "image" ||
      part.type === "document" ||
      part.type === "audio"
    ) {
      parts.push(mapGoogleGeminiMediaPart(part, mediaContext));
      continue;
    }
    throw new Error(
      `Unsupported Google Gemini user content part type "${part.type}".`,
    );
  }
  return { role: "user", parts };
}

function mapFunctionResponsePart(
  call: MappedAssistantToolCall,
  result: ToolResultPart,
  mediaContext: GoogleGeminiMediaMappingContext,
): GoogleGeminiFunctionResponsePart {
  if (result.attachments !== undefined && !Array.isArray(result.attachments)) {
    throw new Error("Google Gemini tool-result attachments must be an array.");
  }
  const attachmentParts = (result.attachments ?? []).map((attachment) =>
    mapGoogleGeminiMediaPart(attachment, mediaContext),
  );
  return {
    functionResponse: {
      ...(call.includeId ? { id: call.id } : {}),
      name: call.name,
      response: result.isError
        ? { error: result.content }
        : { output: result.content },
      ...(attachmentParts.length > 0 ? { parts: attachmentParts } : {}),
    },
  };
}

/**
 * Maps validated core history onto Gemini `contents`. Assistant tool calls
 * become ordered `functionCall` parts (with ids only when provider-originated
 * metadata matches the exact adapter/model/apiVersion target); signed thought
 * and text/functionCall parts replay signatures only from exact-bound
 * metadata while unsigned thought summaries are display-only; consecutive tool
 * messages merge into one immediately following user turn whose
 * `functionResponse` parts follow assistant call order with deterministic
 * output/error envelopes and ordered media attachments.
 */
export function mapGoogleGeminiMessages(
  messages: readonly Message[],
  options: MapGoogleGeminiMessagesOptions = {},
): readonly GoogleGeminiContent[] {
  const output: GoogleGeminiContent[] = [];
  const target = options.target;
  const mediaContext: GoogleGeminiMediaMappingContext = {
    ...(options.baseURL !== undefined ? { baseURL: options.baseURL } : {}),
    ...(target?.apiVersion !== undefined
      ? { apiVersion: target.apiVersion }
      : {}),
  };

  for (let index = 0; index < messages.length; ) {
    const message = messages[index];
    if (message === undefined) {
      break;
    }
    if (message.role === "user") {
      output.push(mapUserMessage(message, mediaContext));
      index += 1;
      continue;
    }
    if (message.role !== "assistant") {
      throw new Error(
        `Google Gemini tool message at messages.${index} has no preceding assistant tool call.`,
      );
    }

    const mapped = mapAssistantMessage(message, target);
    if (mapped.content.parts.length > 0) {
      output.push(mapped.content);
    }

    if (mapped.calls.length === 0) {
      index += 1;
      continue;
    }

    const callIds = new Set(mapped.calls.map((call) => call.id));
    const results = new Map<string, ToolResultPart>();
    let nextIndex = index + 1;
    while (
      nextIndex < messages.length &&
      messages[nextIndex]?.role === "tool"
    ) {
      const toolMessage = messages[nextIndex];
      if (toolMessage === undefined) {
        break;
      }
      for (const part of toolMessage.parts) {
        if (part.type !== "tool_result") {
          throw new Error(
            "Google Gemini tool messages support only tool_result parts.",
          );
        }
        if (!callIds.has(part.toolCallId)) {
          throw new Error(
            `Unexpected Google Gemini tool result for unknown call "${part.toolCallId}".`,
          );
        }
        if (results.has(part.toolCallId)) {
          throw new Error(
            `Duplicate Google Gemini tool result for call "${part.toolCallId}".`,
          );
        }
        results.set(part.toolCallId, part);
      }
      nextIndex += 1;
    }

    const responseParts: GoogleGeminiContentPart[] = [];
    for (const call of mapped.calls) {
      const result = results.get(call.id);
      if (result === undefined) {
        throw new Error(
          `Google Gemini tool call "${call.id}" is missing a matching tool_result.`,
        );
      }
      responseParts.push(mapFunctionResponsePart(call, result, mediaContext));
    }
    output.push({ role: "user", parts: responseParts });
    index = nextIndex;
  }

  return output;
}
