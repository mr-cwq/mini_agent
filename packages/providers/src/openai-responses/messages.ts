import {
  type ContentPart,
  MAX_MESSAGE_PROVIDER_METADATA_BYTES,
  type MediaContentPart,
  type Message,
  type ProviderMetadata,
  type ProviderValidationIssue,
  providerMetadataByteLength,
  type ToolCallPart,
  type ToolResultPart,
} from "@mini-agent/core";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import { isJsonRecord } from "./json.js";
import {
  mapOpenAIResponsesMediaPart,
  type OpenAIResponsesInputMediaPart,
  validateOpenAIResponsesMediaPart,
  validateOpenAIResponsesToolResultAttachments,
} from "./multimodal.js";
import {
  type OpenAIResponsesReasoningMetadataTarget,
  selectOpenAIResponsesReasoningMetadata,
} from "./reasoning.js";

export interface OpenAIResponsesInputTextPart {
  readonly type: "input_text";
  readonly text: string;
}

export interface OpenAIResponsesOutputTextPart {
  readonly type: "output_text";
  readonly text: string;
}

export type OpenAIResponsesInputContent =
  | OpenAIResponsesInputTextPart
  | OpenAIResponsesOutputTextPart
  | OpenAIResponsesInputMediaPart;

export interface OpenAIResponsesInputMessage {
  readonly type: "message";
  readonly role: "user" | "assistant";
  readonly content: readonly OpenAIResponsesInputContent[];
}

export interface OpenAIResponsesFunctionCallItem {
  readonly type: "function_call";
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
}

export type OpenAIResponsesFunctionCallOutputContentPart =
  OpenAIResponsesInputTextPart | OpenAIResponsesInputMediaPart;

export interface OpenAIResponsesFunctionCallOutputItem {
  readonly type: "function_call_output";
  readonly call_id: string;
  readonly output:
    | string
    | readonly OpenAIResponsesFunctionCallOutputContentPart[];
}

export interface OpenAIResponsesReasoningSummaryTextPart {
  readonly type: "summary_text";
  readonly text: string;
}

export interface OpenAIResponsesReasoningItem {
  readonly type: "reasoning";
  readonly id: string;
  readonly summary: readonly OpenAIResponsesReasoningSummaryTextPart[];
  readonly encrypted_content: string;
}

export type OpenAIResponsesInputItem =
  | OpenAIResponsesInputMessage
  | OpenAIResponsesFunctionCallItem
  | OpenAIResponsesFunctionCallOutputItem
  | OpenAIResponsesReasoningItem;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Parses one assistant tool_call argument string as a JSON object. Preflight
 * validates this first; direct mapping callers still fail closed on shapes
 * that would not be valid Responses function_call arguments.
 */
export function parseOpenAIResponsesToolCallArguments(
  argumentsText: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    throw new Error(
      "OpenAI Responses tool_call arguments must decode to a JSON object.",
    );
  }
  if (!isJsonRecord(parsed)) {
    throw new Error(
      "OpenAI Responses tool_call arguments must decode to a JSON object.",
    );
  }
  return parsed;
}

function validateTextPart(
  rawPart: Record<string, unknown>,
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
  rawPart: Record<string, unknown>,
  partPath: string,
  issues: ProviderValidationIssue[],
): void {
  if (!isNonEmptyString(rawPart.id)) {
    issues.push({
      path: `${partPath}.id`,
      message: "Tool call parts require a non-empty string id field.",
      code: "invalid_request",
    });
  }
  if (!isNonEmptyString(rawPart.name)) {
    issues.push({
      path: `${partPath}.name`,
      message: "Tool call parts require a non-empty string name field.",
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
  rawPart: Record<string, unknown>,
  partPath: string,
  issues: ProviderValidationIssue[],
): void {
  if (!isNonEmptyString(rawPart.toolCallId)) {
    issues.push({
      path: `${partPath}.toolCallId`,
      message: "Tool result parts require a non-empty string toolCallId field.",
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
    validateOpenAIResponsesToolResultAttachments(
      rawPart.attachments,
      `${partPath}.attachments`,
      issues,
    );
  }
}

/**
 * Validates normalized history for the Responses mapper. Unsupported
 * part/role combinations, malformed tool-call JSON, duplicate call ids, and
 * broken pending call/result pairing fail with path-named preflight issues
 * before any I/O.
 */
export function validateOpenAIResponsesMessages(
  messages: readonly unknown[],
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (!Array.isArray(messages) || messages.length === 0) {
    issues.push({
      path: "messages",
      message: "OpenAI Responses API requires at least one message.",
      code: "invalid_request",
    });
    return issues;
  }

  const seenCallIds = new Set<string>();
  const resolvedCallIds = new Set<string>();
  // Call id -> assistant tool_call id path for calls still awaiting results.
  let pendingCalls = new Map<string, string>();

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
          "OpenAI Responses messages support only user, assistant, and tool roles.",
        code: "invalid_request",
      });
      continue;
    }

    if (role !== "tool" && pendingCalls.size > 0) {
      issues.push({
        path: messagePath,
        message:
          "Pending tool calls require matching tool_result parts before the next user or assistant turn.",
        code: "invalid_request",
      });
      pendingCalls = new Map();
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

    const assistantCallIds = new Map<string, string>();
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

      const partType = rawPart.type;
      if (
        (partType === "image" ||
          partType === "document" ||
          partType === "audio") &&
        role !== "user"
      ) {
        issues.push({
          path: partPath,
          message: `${partType} input is only supported in user messages.`,
          code: "unsupported_capability",
        });
        continue;
      }
      if (role === "tool") {
        if (rawPart.type !== "tool_result") {
          issues.push({
            path: partPath,
            message: "Tool messages support only tool_result content parts.",
            code: "invalid_request",
          });
          continue;
        }
        validateToolResultPart(rawPart, partPath, issues);
        if (!isNonEmptyString(rawPart.toolCallId)) {
          continue;
        }
        if (pendingCalls.has(rawPart.toolCallId)) {
          pendingCalls.delete(rawPart.toolCallId);
          resolvedCallIds.add(rawPart.toolCallId);
        } else {
          issues.push({
            path: `${partPath}.toolCallId`,
            message: resolvedCallIds.has(rawPart.toolCallId)
              ? "Tool result duplicates an already resolved tool call id."
              : "Tool result references an unknown tool call id.",
            code: "invalid_request",
          });
        }
        continue;
      }

      switch (rawPart.type) {
        case "text": {
          validateTextPart(rawPart, partPath, issues);
          break;
        }
        case "tool_call": {
          if (role !== "assistant") {
            issues.push({
              path: partPath,
              message:
                "tool_call content parts are only valid in assistant messages.",
              code: "invalid_request",
            });
            break;
          }
          validateToolCallPart(rawPart, partPath, issues);
          if (isNonEmptyString(rawPart.id)) {
            if (seenCallIds.has(rawPart.id)) {
              issues.push({
                path: `${partPath}.id`,
                message: "Tool call ids must be unique across history.",
                code: "invalid_request",
              });
            } else {
              seenCallIds.add(rawPart.id);
              assistantCallIds.set(rawPart.id, `${partPath}.id`);
            }
          }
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
        case "reasoning": {
          if (role !== "assistant") {
            issues.push({
              path: partPath,
              message:
                "reasoning content parts are only valid in assistant messages.",
              code: "invalid_request",
            });
            break;
          }
          // Metadata is untrusted history: foreign, malformed, or oversized
          // entries are dropped during mapping rather than rejected here.
          if (rawPart.text !== undefined && typeof rawPart.text !== "string") {
            issues.push({
              path: `${partPath}.text`,
              message:
                "Reasoning content parts require a string text field when present.",
              code: "invalid_request",
            });
          }
          if (
            rawPart.summary !== undefined &&
            typeof rawPart.summary !== "string"
          ) {
            issues.push({
              path: `${partPath}.summary`,
              message:
                "Reasoning content parts require a string summary field when present.",
              code: "invalid_request",
            });
          }
          break;
        }
        case "image":
        case "document":
        case "audio": {
          validateOpenAIResponsesMediaPart(rawPart, partPath, issues);
          break;
        }
        default: {
          issues.push({
            path: partPath,
            message: "Unsupported OpenAI Responses message content part type.",
            code: "unsupported_capability",
          });
          break;
        }
      }
    }

    if (assistantCallIds.size > 0) {
      pendingCalls = new Map(assistantCallIds);
    }
  }

  for (const [, idPath] of pendingCalls) {
    issues.push({
      path: idPath,
      message: "Tool call is missing a matching tool_result.",
      code: "invalid_request",
    });
  }
  return issues;
}

function isMediaPart(part: ContentPart): part is MediaContentPart {
  return (
    part.type === "image" || part.type === "document" || part.type === "audio"
  );
}

function mapToolResultOutput(
  result: ToolResultPart,
): string | readonly OpenAIResponsesFunctionCallOutputContentPart[] {
  const attachments = result.attachments;
  if (attachments === undefined) {
    return result.content;
  }
  if (!Array.isArray(attachments)) {
    throw new Error("Tool result attachments must be an array.");
  }
  if (attachments.length === 0) {
    return result.content;
  }
  const content: OpenAIResponsesFunctionCallOutputContentPart[] = [];
  if (result.content !== "") {
    content.push({ type: "input_text", text: result.content });
  }
  for (const attachment of attachments) {
    if (attachment.type === "audio") {
      throw new Error(
        "The OpenAI Responses adapter does not support audio tool-result attachments.",
      );
    }
    if (attachment.type !== "image" && attachment.type !== "document") {
      throw new Error(
        "OpenAI Responses tool results support only image and document attachments.",
      );
    }
    content.push(mapOpenAIResponsesMediaPart(attachment));
  }
  return content;
}

function metadataArrayByteLength(value: unknown): number {
  return Array.isArray(value)
    ? providerMetadataByteLength(value as ProviderMetadata)
    : 0;
}

/**
 * Mirrors core's per-message metadata bound for untrusted history: a message
 * whose metadata (message, parts, and attachments) exceeds 1 MiB is malformed
 * and its reasoning is dropped rather than replayed.
 */
function messageMetadataWithinBounds(message: Message): boolean {
  let total = metadataArrayByteLength(message.providerMetadata);
  for (const part of message.parts) {
    total += metadataArrayByteLength(part.providerMetadata);
    if (part.type === "tool_result" && Array.isArray(part.attachments)) {
      for (const attachment of part.attachments) {
        total += metadataArrayByteLength(attachment.providerMetadata);
      }
    }
    if (total > MAX_MESSAGE_PROVIDER_METADATA_BYTES) {
      return false;
    }
  }
  return total <= MAX_MESSAGE_PROVIDER_METADATA_BYTES;
}

export interface MapOpenAIResponsesMessagesOptions {
  readonly adapterName?: OpenAIResponsesReasoningMetadataTarget["adapter"];
  readonly model?: OpenAIResponsesReasoningMetadataTarget["model"];
  readonly connection?: OpenAIResponsesReasoningMetadataTarget["connection"];
}

/**
 * Maps validated core history to stateless Responses input items. Assistant
 * text runs merge into one message item, each assistant tool_call becomes a
 * function_call item in part order, and tool-role results map to
 * function_call_output items in part order. User text and media parts preserve
 * order, and tool-result attachments follow optional leading text. Reasoning
 * parts replay as encrypted reasoning items only when their effective metadata
 * is bound to the exact target adapter/model; foreign, unbound, malformed, or
 * oversized reasoning is dropped without sending reasoning text to the model.
 */
export function mapOpenAIResponsesMessages(
  messages: readonly Message[],
  options: MapOpenAIResponsesMessagesOptions = {},
): OpenAIResponsesInputItem[] {
  const items: OpenAIResponsesInputItem[] = [];
  const adapterName = options.adapterName ?? OPENAI_RESPONSES_ADAPTER_ID;
  const connection = options.connection ?? adapterName;
  const target: OpenAIResponsesReasoningMetadataTarget | undefined =
    options.model !== undefined && options.model !== "" && connection !== ""
      ? { adapter: adapterName, model: options.model, connection }
      : undefined;
  const seenReasoningIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "user") {
      const hasMedia = message.parts.some(isMediaPart);
      const content: OpenAIResponsesInputContent[] = [];
      for (const part of message.parts) {
        if (part.type === "text") {
          if (hasMedia && part.text === "") {
            continue;
          }
          content.push({ type: "input_text", text: part.text });
          continue;
        }
        if (isMediaPart(part)) {
          content.push(mapOpenAIResponsesMediaPart(part));
          continue;
        }
        throw new Error(
          "OpenAI Responses user messages support only text and media content parts.",
        );
      }
      if (content.length === 0) {
        throw new Error("OpenAI Responses messages require a content part.");
      }
      items.push({ type: "message", role: "user", content });
      continue;
    }

    if (message.role === "assistant") {
      if (message.parts.length === 0) {
        throw new Error("OpenAI Responses messages require a content part.");
      }
      const metadataWithinBounds = messageMetadataWithinBounds(message);
      let textRun: OpenAIResponsesOutputTextPart[] = [];
      const flushTextRun = (): void => {
        if (textRun.length === 0) {
          return;
        }
        items.push({ type: "message", role: "assistant", content: textRun });
        textRun = [];
      };
      for (const part of message.parts) {
        if (part.type === "text") {
          textRun.push({ type: "output_text", text: part.text });
          continue;
        }
        if (part.type === "reasoning") {
          if (target === undefined || !metadataWithinBounds) {
            continue;
          }
          // Non-empty part metadata is authoritative (including foreign
          // metadata); absent or empty part metadata falls back to message
          // metadata, matching core projection semantics.
          const partMetadata = part.providerMetadata;
          const metadata =
            partMetadata !== undefined && partMetadata.length > 0
              ? partMetadata
              : message.providerMetadata;
          const [selected] = selectOpenAIResponsesReasoningMetadata(
            metadata,
            target,
          );
          // Replaying the same reasoning item id twice is malformed; this also
          // keeps message-level metadata fallback from duplicating one item.
          if (selected === undefined || seenReasoningIds.has(selected.itemId)) {
            continue;
          }
          seenReasoningIds.add(selected.itemId);
          flushTextRun();
          items.push({
            type: "reasoning",
            id: selected.itemId,
            summary: [],
            encrypted_content: selected.encryptedContent,
          });
          continue;
        }
        if (part.type === "tool_call") {
          const toolCall = part as ToolCallPart;
          if (
            !isNonEmptyString(toolCall.id) ||
            !isNonEmptyString(toolCall.name)
          ) {
            throw new Error(
              "OpenAI Responses tool_call parts require non-empty id and name fields.",
            );
          }
          parseOpenAIResponsesToolCallArguments(toolCall.arguments);
          flushTextRun();
          items.push({
            type: "function_call",
            call_id: toolCall.id,
            name: toolCall.name,
            arguments: toolCall.arguments,
          });
          continue;
        }
        if (part.type === "tool_result") {
          throw new Error(
            "tool_result content parts are only valid in tool messages.",
          );
        }
        throw new Error(
          "OpenAI Responses assistant messages support only text, reasoning, and tool_call content parts.",
        );
      }
      flushTextRun();
      continue;
    }

    if (message.role === "tool") {
      if (message.parts.length === 0) {
        throw new Error("Tool messages require at least one tool_result part.");
      }
      for (const part of message.parts) {
        if (part.type !== "tool_result") {
          throw new Error(
            "Tool messages support only tool_result content parts.",
          );
        }
        const result = part as ToolResultPart;
        items.push({
          type: "function_call_output",
          call_id: result.toolCallId,
          output: mapToolResultOutput(result),
        });
      }
      continue;
    }

    throw new Error(
      "OpenAI Responses history supports only user, assistant, and tool messages.",
    );
  }
  return items;
}
