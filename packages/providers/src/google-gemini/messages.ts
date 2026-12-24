import type { Message, ProviderValidationIssue } from "@mini-agent/core";
import { isJsonRecord } from "./json.js";

export interface GoogleGeminiTextPart {
  readonly text: string;
}

export interface GoogleGeminiContent {
  readonly role: "user" | "model";
  readonly parts: readonly GoogleGeminiTextPart[];
}

/**
 * Validates normalized history for the text foundation mapper. Only user and
 * assistant text parts are supported in this slice; unsupported media, tool,
 * and reasoning parts fail closed with path-named preflight issues.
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
    if (role !== "user" && role !== "assistant") {
      issues.push({
        path: `${messagePath}.role`,
        message:
          role === "tool"
            ? "Google Gemini tool messages require tools support, which is not implemented."
            : "Google Gemini text foundation supports only user and assistant roles.",
        code: role === "tool" ? "unsupported_capability" : "invalid_request",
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
            typeof rawPart.type === "string" && rawPart.type !== ""
              ? `Google Gemini text foundation does not support ${rawPart.type} content parts.`
              : "Message content part requires a valid type field.",
          code:
            typeof rawPart.type === "string" && rawPart.type !== ""
              ? "unsupported_capability"
              : "invalid_request",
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

/** Maps validated core text history onto Gemini `contents`. */
export function mapGoogleGeminiMessages(
  messages: readonly Message[],
): readonly GoogleGeminiContent[] {
  const contents: GoogleGeminiContent[] = [];
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== "user" && message.role !== "assistant") {
      throw new Error(
        `Unsupported Google Gemini message role at messages.${messageIndex}.`,
      );
    }
    const parts: GoogleGeminiTextPart[] = [];
    for (const [partIndex, part] of message.parts.entries()) {
      if (part.type !== "text") {
        throw new Error(
          `Unsupported Google Gemini content part at messages.${messageIndex}.parts.${partIndex}.`,
        );
      }
      parts.push({ text: part.text });
    }
    contents.push({
      role: message.role === "assistant" ? "model" : "user",
      parts,
    });
  }
  return contents;
}
