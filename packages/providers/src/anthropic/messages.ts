import type {
  ContentPart,
  Message,
  ProviderValidationIssue,
  TextPart,
  ToolResultPart,
} from "@mini-agent/core";
import type { AnthropicCacheControl } from "./caching.js";
import {
  type AnthropicDocumentBlock,
  type AnthropicImageBlock,
  mapAnthropicMediaPart,
  validateAnthropicMediaPart,
} from "./multimodal.js";
import {
  type AnthropicRedactedThinkingBlock,
  type AnthropicThinkingBlock,
  type AnthropicThinkingMetadataTarget,
  selectAnthropicReasoningBlock,
} from "./thinking.js";
import { isJsonRecord, type JsonRecord } from "./usage.js";

export interface AnthropicTextBlock {
  readonly type: "text";
  readonly text: string;
  readonly cache_control?: AnthropicCacheControl;
}

export interface AnthropicToolUseBlock {
  readonly type: "tool_use";
  readonly id: string;
  readonly name: string;
  readonly input: JsonRecord;
  readonly cache_control?: AnthropicCacheControl;
}

export type AnthropicToolResultContentBlock =
  AnthropicTextBlock | AnthropicImageBlock | AnthropicDocumentBlock;

export interface AnthropicToolResultBlock {
  readonly type: "tool_result";
  readonly tool_use_id: string;
  readonly content: string | AnthropicToolResultContentBlock[];
  readonly is_error: boolean;
  readonly cache_control?: AnthropicCacheControl;
}

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicImageBlock
  | AnthropicDocumentBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock;

export interface AnthropicMessage {
  readonly role: "user" | "assistant";
  readonly content: string | AnthropicContentBlock[];
}

export interface AnthropicMessagesRequest {
  readonly messages: readonly Message[];
  /**
   * Adapter id bound into reasoning metadata replay. Reasoning parts are only
   * replayed when adapterName, model, and connection are supplied and match
   * the persisted metadata binding.
   */
  readonly adapterName?: string;
  /** Request model bound into reasoning metadata replay. */
  readonly model?: string;
  /** Connection bound into reasoning metadata replay; defaults to adapterName. */
  readonly connection?: string;
  /** Whether mapped document blocks enable native citations (default true). */
  readonly citationsEnabled?: boolean;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Parses one assistant tool_call argument string as a JSON object. Preflight
 * validates this first; direct mapping callers still fail closed on shapes
 * that would not be valid Anthropic tool_use input.
 */
export function parseAnthropicToolCallInput(argumentsText: string): JsonRecord {
  const parsed: unknown = JSON.parse(argumentsText);
  if (!isJsonRecord(parsed)) {
    throw new Error(
      "Anthropic tool_call arguments must decode to a JSON object.",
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
  rawPart: JsonRecord,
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
    if (!Array.isArray(rawPart.attachments)) {
      issues.push({
        path: `${partPath}.attachments`,
        message: "Tool result attachments must be an array.",
        code: "invalid_request",
      });
      return;
    }
    for (const [
      attachmentIndex,
      rawAttachment,
    ] of rawPart.attachments.entries()) {
      const attachmentPath = `${partPath}.attachments.${attachmentIndex}`;
      if (!isJsonRecord(rawAttachment)) {
        issues.push({
          path: attachmentPath,
          message: "Tool result attachments must be objects.",
          code: "invalid_request",
        });
        continue;
      }
      const attachmentType = rawAttachment.type;
      if (typeof attachmentType !== "string" || attachmentType.length === 0) {
        issues.push({
          path: `${attachmentPath}.type`,
          message:
            "Tool result attachments require a non-empty string type field.",
          code: "invalid_request",
        });
        continue;
      }
      if (attachmentType !== "image" && attachmentType !== "document") {
        issues.push({
          path: attachmentPath,
          message:
            attachmentType === "audio"
              ? "The Anthropic adapter does not support audio tool-result attachments."
              : "Anthropic tool results support only image and document attachments.",
          code: "unsupported_capability",
        });
        continue;
      }
      validateAnthropicMediaPart(rawAttachment, attachmentPath, issues);
    }
  }
}

/**
 * Validates normalized history for the Anthropic Messages mapper. Unsupported
 * part/role combinations and malformed tool-call JSON fail with path-named
 * preflight issues before any I/O.
 */
export function validateAnthropicMessages(
  messages: readonly unknown[],
): ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (!Array.isArray(messages) || messages.length === 0) {
    issues.push({
      path: "messages",
      message: "Anthropic Messages API requires at least one message.",
      code: "invalid_request",
    });
    return issues;
  }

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
          "Anthropic messages support only user, assistant, and tool roles.",
        code: "invalid_request",
      });
      continue;
    }

    if (role === "tool" && rawMessage.parts.length === 0) {
      issues.push({
        path: `${messagePath}.parts`,
        message: "Tool messages require at least one tool_result part.",
        code: "invalid_request",
      });
    }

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
        if (partType !== "tool_result") {
          issues.push({
            path: partPath,
            message: "Tool messages support only tool_result content parts.",
            code: "invalid_request",
          });
          continue;
        }
        validateToolResultPart(rawPart, partPath, issues);
        continue;
      }

      switch (partType) {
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
          if (rawPart.text !== undefined && typeof rawPart.text !== "string") {
            issues.push({
              path: `${partPath}.text`,
              message: "Reasoning content parts require a string text field.",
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
                "Reasoning content parts require a string summary field.",
              code: "invalid_request",
            });
          }
          break;
        }
        case "image":
        case "document": {
          validateAnthropicMediaPart(rawPart, partPath, issues);
          break;
        }
        case "audio": {
          issues.push({
            path: partPath,
            message:
              "The Anthropic adapter does not support audio content parts.",
            code: "unsupported_capability",
          });
          break;
        }
        default: {
          issues.push({
            path: partPath,
            message: "Unsupported Anthropic message content part type.",
            code: "unsupported_capability",
          });
          break;
        }
      }
    }
  }
  return issues;
}

function joinTextParts(parts: readonly ContentPart[]): string {
  return parts
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function mapAssistantPart(
  part: ContentPart,
  message: Message,
  target: AnthropicThinkingMetadataTarget | undefined,
): AnthropicContentBlock | undefined {
  switch (part.type) {
    case "text": {
      return { type: "text", text: part.text };
    }
    case "tool_call": {
      return {
        type: "tool_use",
        id: part.id,
        name: part.name,
        input: parseAnthropicToolCallInput(part.arguments),
      };
    }
    case "reasoning": {
      if (target === undefined) {
        return undefined;
      }
      // A part that explicitly carries metadata is authoritative (including
      // foreign metadata); only an unbound part falls back to message metadata.
      const metadata =
        part.providerMetadata !== undefined
          ? part.providerMetadata
          : message.providerMetadata;
      return selectAnthropicReasoningBlock(metadata, target, part.text);
    }
    default: {
      return undefined;
    }
  }
}

function mapAssistantMessage(
  message: Message,
  target: AnthropicThinkingMetadataTarget | undefined,
): AnthropicMessage {
  const hasToolCalls = message.parts.some((part) => part.type === "tool_call");
  const hasReplayableReasoning =
    target !== undefined &&
    message.parts.some(
      (part) =>
        part.type === "reasoning" &&
        mapAssistantPart(part, message, target) !== undefined,
    );
  if (!hasToolCalls && !hasReplayableReasoning) {
    return { role: "assistant", content: joinTextParts(message.parts) };
  }
  const blocks: AnthropicContentBlock[] = [];
  for (const part of message.parts) {
    const block = mapAssistantPart(part, message, target);
    if (block !== undefined) {
      blocks.push(block);
    }
  }
  return { role: "assistant", content: blocks };
}

function mapUserMessage(
  message: Message,
  citationsEnabled: boolean,
): AnthropicMessage {
  // Text-only turns keep compact string content; mixed turns map parts in
  // order and skip only empty text parts so wire blocks stay non-empty.
  const hasMedia = message.parts.some(
    (part) =>
      part.type === "image" ||
      part.type === "document" ||
      part.type === "audio",
  );
  if (!hasMedia) {
    return { role: "user", content: joinTextParts(message.parts) };
  }
  const blocks: AnthropicContentBlock[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      if (part.text !== "") {
        blocks.push({ type: "text", text: part.text });
      }
      continue;
    }
    if (
      part.type === "image" ||
      part.type === "document" ||
      part.type === "audio"
    ) {
      blocks.push(mapAnthropicMediaPart(part, { citationsEnabled }));
    }
  }
  return { role: "user", content: blocks };
}

function mapToolResultContent(
  part: ToolResultPart,
  citationsEnabled: boolean,
): string | AnthropicToolResultContentBlock[] {
  const attachments = part.attachments;
  if (attachments === undefined) {
    return part.content;
  }
  if (!Array.isArray(attachments)) {
    throw new Error("Tool result attachments must be an array.");
  }
  if (attachments.length === 0) {
    return part.content;
  }
  const blocks: AnthropicToolResultContentBlock[] = [];
  if (part.content !== "") {
    blocks.push({ type: "text", text: part.content });
  }
  for (const attachment of attachments) {
    blocks.push(mapAnthropicMediaPart(attachment, { citationsEnabled }));
  }
  return blocks;
}

function mapToolResultParts(
  parts: readonly ContentPart[],
  citationsEnabled: boolean,
): AnthropicToolResultBlock[] {
  // Emit is_error explicitly (including false) to preserve the core boolean
  // and Anthropic's documented optional flag in one deterministic shape.
  return parts
    .filter((part): part is ToolResultPart => part.type === "tool_result")
    .map((part) => ({
      type: "tool_result",
      tool_use_id: part.toolCallId,
      content: mapToolResultContent(part, citationsEnabled),
      is_error: part.isError,
    }));
}

/**
 * Source-message provenance for one mapped wire message. `cacheableBlockIndex`
 * identifies the last cacheable block (everything except thinking and
 * redacted_thinking) in the mapped content; compact string content maps to
 * block index 0 only when non-empty.
 */
export interface AnthropicMappedMessageLocation {
  readonly wireMessageIndex: number;
  readonly cacheableBlockIndex?: number;
}

export interface AnthropicMappedMessagesResult {
  readonly messages: AnthropicMessage[];
  /** One entry per source message, in source order. */
  readonly sourceLocations: (AnthropicMappedMessageLocation | undefined)[];
}

function isCacheableContentBlock(block: AnthropicContentBlock): boolean {
  if (block.type === "thinking" || block.type === "redacted_thinking") {
    return false;
  }
  if (block.type === "text") {
    return block.text.length > 0;
  }
  return true;
}

function lastCacheableBlockIndex(
  blocks: readonly AnthropicContentBlock[],
): number | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block !== undefined && isCacheableContentBlock(block)) {
      return index;
    }
  }
  return undefined;
}

/**
 * Maps normalized messages onto Anthropic messages and records source-to-wire
 * provenance for explicit cache breakpoints. Consecutive tool messages merge
 * into one wire user message, but each source tool message keeps the wire
 * block range of its own tool_result blocks so a breakpoint targets the last
 * cacheable block belonging to that source message.
 */
export function mapAnthropicMessagesWithLocations(
  request: AnthropicMessagesRequest,
): AnthropicMappedMessagesResult {
  const target: AnthropicThinkingMetadataTarget | undefined =
    request.adapterName !== undefined &&
    request.adapterName !== "" &&
    request.model !== undefined &&
    request.model !== "" &&
    (request.connection ?? request.adapterName) !== ""
      ? {
          adapter: request.adapterName,
          model: request.model,
          connection: request.connection ?? request.adapterName,
        }
      : undefined;
  const output: AnthropicMessage[] = [];
  const sourceLocations: (AnthropicMappedMessageLocation | undefined)[] =
    new Array(request.messages.length);
  const citationsEnabled = request.citationsEnabled !== false;
  let lastToolMessage:
    | {
        role: "user";
        content: AnthropicContentBlock[];
      }
    | undefined;
  let lastToolWireIndex = -1;

  for (const [sourceIndex, message] of request.messages.entries()) {
    if (message.role === "tool") {
      const blocks = mapToolResultParts(message.parts, citationsEnabled);
      if (lastToolMessage !== undefined) {
        const startBlockIndex = lastToolMessage.content.length;
        lastToolMessage.content.push(...blocks);
        sourceLocations[sourceIndex] =
          blocks.length > 0
            ? {
                wireMessageIndex: lastToolWireIndex,
                cacheableBlockIndex: startBlockIndex + blocks.length - 1,
              }
            : { wireMessageIndex: lastToolWireIndex };
      } else {
        const wireIndex = output.length;
        lastToolMessage = { role: "user", content: blocks };
        lastToolWireIndex = wireIndex;
        output.push(lastToolMessage);
        sourceLocations[sourceIndex] =
          blocks.length > 0
            ? {
                wireMessageIndex: wireIndex,
                cacheableBlockIndex: blocks.length - 1,
              }
            : { wireMessageIndex: wireIndex };
      }
      continue;
    }
    lastToolMessage = undefined;
    lastToolWireIndex = -1;
    const mapped =
      message.role === "assistant"
        ? mapAssistantMessage(message, target)
        : mapUserMessage(message, citationsEnabled);
    const wireIndex = output.length;
    output.push(mapped);
    if (typeof mapped.content === "string") {
      sourceLocations[sourceIndex] =
        mapped.content.length > 0
          ? { wireMessageIndex: wireIndex, cacheableBlockIndex: 0 }
          : { wireMessageIndex: wireIndex };
      continue;
    }
    const cacheableBlockIndex = lastCacheableBlockIndex(mapped.content);
    sourceLocations[sourceIndex] =
      cacheableBlockIndex === undefined
        ? { wireMessageIndex: wireIndex }
        : { wireMessageIndex: wireIndex, cacheableBlockIndex };
  }
  return { messages: output, sourceLocations };
}

/**
 * Maps normalized messages onto Anthropic messages. Text-only turns keep the
 * compact string content form; assistant tool calls and replayable reasoning
 * blocks become ordered content blocks in original part order; consecutive
 * tool messages merge into one user message whose tool_result blocks preserve
 * order. User media parts become ordered content blocks. Reasoning is replayed
 * only for a supplied adapter/model target whose persisted metadata matches
 * exactly; unbound, foreign, foreign-model, or malformed reasoning is dropped.
 */
export function mapAnthropicMessages(
  request: AnthropicMessagesRequest,
): AnthropicMessage[] {
  return mapAnthropicMessagesWithLocations(request).messages;
}
