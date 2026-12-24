import type {
  Message,
  ProviderValidationIssue,
  ToolCallPart,
  ToolResultPart,
} from "@mini-agent/core";
import { isJsonRecord, type JsonRecord } from "./json.js";
import {
  isValidGoogleGeminiFunctionName,
  isValidGoogleGeminiToolCallId,
  selectGoogleGeminiToolCallIdOrigin,
} from "./tools.js";

export interface GoogleGeminiTextPart {
  readonly text: string;
}

export interface GoogleGeminiFunctionCall {
  readonly id?: string;
  readonly name: string;
  readonly args: JsonRecord;
}

export interface GoogleGeminiFunctionCallPart {
  readonly functionCall: GoogleGeminiFunctionCall;
}

export interface GoogleGeminiFunctionResponseEnvelope {
  readonly output?: string;
  readonly error?: string;
}

export interface GoogleGeminiFunctionResponse {
  readonly id?: string;
  readonly name: string;
  readonly response: GoogleGeminiFunctionResponseEnvelope;
}

export interface GoogleGeminiFunctionResponsePart {
  readonly functionResponse: GoogleGeminiFunctionResponse;
}

export type GoogleGeminiContentPart =
  | GoogleGeminiTextPart
  | GoogleGeminiFunctionCallPart
  | GoogleGeminiFunctionResponsePart;

export interface GoogleGeminiContent {
  readonly role: "user" | "model";
  readonly parts: readonly GoogleGeminiContentPart[];
}

export interface GoogleGeminiMessageMetadataTarget {
  readonly adapter: string;
  readonly model: string;
  readonly apiVersion: string;
}

export interface MapGoogleGeminiMessagesOptions {
  readonly target?: GoogleGeminiMessageMetadataTarget;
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
export function parseGoogleGeminiToolCallArguments(
  argumentsText: string,
): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    throw new Error(
      "Google Gemini tool_call arguments must decode to a JSON object.",
    );
  }
  if (!isJsonRecord(parsed)) {
    throw new Error(
      "Google Gemini tool_call arguments must decode to a JSON object.",
    );
  }
  return parsed;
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPart.arguments);
  } catch {
    issues.push({
      path: `${partPath}.arguments`,
      message: "Tool call arguments must be a valid JSON object string.",
      code: "invalid_request",
    });
    return;
  }
  if (!isJsonRecord(parsed)) {
    issues.push({
      path: `${partPath}.arguments`,
      message: "Tool call arguments must decode to a JSON object.",
      code: "invalid_request",
    });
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
    issues.push({
      path: `${partPath}.attachments`,
      message:
        "Google Gemini tool-result attachments are not supported until multimodal support lands.",
      code: "unsupported_capability",
    });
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
        if (!isJsonRecord(rawPart)) {
          issues.push({
            path: partPath,
            message: "Message content part must be an object.",
            code: "invalid_request",
          });
          continue;
        }
        switch (rawPart.type) {
          case "text": {
            validateTextPart(rawPart, partPath, issues);
            break;
          }
          case "image":
          case "document":
          case "audio":
          case "reasoning": {
            issues.push({
              path: partPath,
              message: `Google Gemini does not yet support ${String(rawPart.type)} content parts.`,
              code: "unsupported_capability",
            });
            break;
          }
          case "tool_call":
          case "tool_result": {
            issues.push({
              path: partPath,
              message: `${String(rawPart.type)} content parts are not valid in user messages.`,
              code: "invalid_request",
            });
            break;
          }
          default: {
            issues.push({
              path: partPath,
              message:
                typeof rawPart.type === "string" && rawPart.type !== ""
                  ? `Google Gemini does not support ${rawPart.type} content parts.`
                  : "Message content part requires a valid type field.",
              code:
                typeof rawPart.type === "string" && rawPart.type !== ""
                  ? "unsupported_capability"
                  : "invalid_request",
            });
            break;
          }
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
        if (!isJsonRecord(rawPart)) {
          issues.push({
            path: partPath,
            message: "Message content part must be an object.",
            code: "invalid_request",
          });
          continue;
        }
        switch (rawPart.type) {
          case "text": {
            validateTextPart(rawPart, partPath, issues);
            break;
          }
          case "tool_call": {
            validateToolCallPart(rawPart, partPath, issues);
            if (!isValidGoogleGeminiToolCallId(rawPart.id)) {
              break;
            }
            if (seenCallIds.has(rawPart.id)) {
              issues.push({
                path: `${partPath}.id`,
                message: `Duplicate tool call id "${rawPart.id}" in assistant history.`,
                code: "invalid_request",
              });
              break;
            }
            seenCallIds.add(rawPart.id);
            turnCalls.set(rawPart.id, {
              id: rawPart.id,
              name: typeof rawPart.name === "string" ? rawPart.name : "",
              callPath: partPath,
              resultPresent: false,
            });
            break;
          }
          case "image":
          case "document":
          case "audio":
          case "reasoning": {
            issues.push({
              path: partPath,
              message: `Google Gemini does not yet support ${String(rawPart.type)} content parts.`,
              code: "unsupported_capability",
            });
            break;
          }
          case "tool_result": {
            issues.push({
              path: partPath,
              message:
                "tool_result content parts are only valid in tool messages.",
              code: "invalid_request",
            });
            break;
          }
          default: {
            issues.push({
              path: partPath,
              message:
                typeof rawPart.type === "string" && rawPart.type !== ""
                  ? `Google Gemini does not support ${rawPart.type} content parts.`
                  : "Message content part requires a valid type field.",
              code:
                typeof rawPart.type === "string" && rawPart.type !== ""
                  ? "unsupported_capability"
                  : "invalid_request",
            });
            break;
          }
        }
      }
      if (turnCalls.size > 0) {
        activeCalls = turnCalls;
      }
      continue;
    }

    // role === "tool"
    for (const [partIndex, rawPart] of rawMessage.parts.entries()) {
      const partPath = `${messagePath}.parts.${partIndex}`;
      if (!isJsonRecord(rawPart)) {
        issues.push({
          path: partPath,
          message: "Message content part must be an object.",
          code: "invalid_request",
        });
        continue;
      }
      if (rawPart.type !== "tool_result") {
        issues.push({
          path: partPath,
          message: "Tool messages support only tool_result content parts.",
          code: "invalid_request",
        });
        continue;
      }
      const toolCallId = validateToolResultPart(rawPart, partPath, issues);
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
  let callIndex = 0;

  for (const part of message.parts) {
    if (part.type === "text") {
      parts.push({ text: part.text });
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

function mapUserMessage(message: Message): GoogleGeminiContent {
  const parts: GoogleGeminiContentPart[] = [];
  for (const part of message.parts) {
    if (part.type !== "text") {
      throw new Error(
        `Unsupported Google Gemini user content part type "${part.type}".`,
      );
    }
    parts.push({ text: part.text });
  }
  return { role: "user", parts };
}

function mapFunctionResponsePart(
  call: MappedAssistantToolCall,
  result: ToolResultPart,
): GoogleGeminiFunctionResponsePart {
  if (result.attachments !== undefined) {
    throw new Error("Google Gemini tool-result attachments are not supported.");
  }
  return {
    functionResponse: {
      ...(call.includeId ? { id: call.id } : {}),
      name: call.name,
      response: result.isError
        ? { error: result.content }
        : { output: result.content },
    },
  };
}

/**
 * Maps validated core history onto Gemini `contents`. Assistant tool calls
 * become ordered `functionCall` parts (with ids only when provider-originated
 * metadata matches the exact adapter/model/apiVersion target); consecutive
 * tool messages merge into one immediately following user turn whose
 * `functionResponse` parts follow assistant call order with deterministic
 * output/error envelopes.
 */
export function mapGoogleGeminiMessages(
  messages: readonly Message[],
  options: MapGoogleGeminiMessagesOptions = {},
): readonly GoogleGeminiContent[] {
  const output: GoogleGeminiContent[] = [];
  const target = options.target;

  for (let index = 0; index < messages.length; ) {
    const message = messages[index];
    if (message === undefined) {
      break;
    }
    if (message.role === "user") {
      output.push(mapUserMessage(message));
      index += 1;
      continue;
    }
    if (message.role !== "assistant") {
      throw new Error(
        `Google Gemini tool message at messages.${index} has no preceding assistant tool call.`,
      );
    }

    const mapped = mapAssistantMessage(message, target);
    output.push(mapped.content);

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
      responseParts.push(mapFunctionResponsePart(call, result));
    }
    output.push({ role: "user", parts: responseParts });
    index = nextIndex;
  }

  return output;
}
