import type {
  Message,
  ProviderValidationIssue,
  TextPart,
} from "@mini-agent/core";
import { isJsonRecord } from "./usage.js";

export interface OpenAIResponsesInputTextPart {
  readonly type: "input_text";
  readonly text: string;
}

export interface OpenAIResponsesOutputTextPart {
  readonly type: "output_text";
  readonly text: string;
}

export type OpenAIResponsesInputContent =
  OpenAIResponsesInputTextPart | OpenAIResponsesOutputTextPart;

export interface OpenAIResponsesInputMessage {
  readonly type: "message";
  readonly role: "user" | "assistant";
  readonly content: readonly OpenAIResponsesInputContent[];
}

export type OpenAIResponsesInputItem = OpenAIResponsesInputMessage;

/**
 * Validates normalized history for the Responses foundation mapper. Unsupported
 * part/role combinations fail with path-named preflight issues before I/O.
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
    if (role === "tool") {
      issues.push({
        path: messagePath,
        message:
          "OpenAI Responses tool messages are not supported in this foundation slice.",
        code: "unsupported_capability",
      });
      continue;
    }
    if (rawMessage.parts.length === 0) {
      issues.push({
        path: `${messagePath}.parts`,
        message: "Messages require at least one content part.",
        code: "invalid_request",
      });
      continue;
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
      if (rawPart.type !== "text") {
        issues.push({
          path: partPath,
          message:
            "OpenAI Responses foundation supports only text content parts.",
          code: "unsupported_capability",
        });
        continue;
      }
      if (typeof rawPart.text !== "string") {
        issues.push({
          path: `${partPath}.text`,
          message: "Text content parts require a string text field.",
          code: "invalid_request",
        });
      }
    }
  }
  return issues;
}

/** Maps validated core history to stateless Responses input message items. */
export function mapOpenAIResponsesMessages(
  messages: readonly Message[],
): OpenAIResponsesInputItem[] {
  const items: OpenAIResponsesInputItem[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") {
      throw new Error(
        "OpenAI Responses history supports only user and assistant messages.",
      );
    }
    const content: OpenAIResponsesInputContent[] = [];
    for (const part of message.parts) {
      if (part.type !== "text") {
        throw new Error(
          "OpenAI Responses foundation supports only text content parts.",
        );
      }
      const text = (part as TextPart).text;
      content.push(
        message.role === "user"
          ? { type: "input_text", text }
          : { type: "output_text", text },
      );
    }
    items.push({ type: "message", role: message.role, content });
  }
  return items;
}
