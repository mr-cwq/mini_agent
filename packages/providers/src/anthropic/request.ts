import {
  type CapabilityDescriptor,
  type JsonObject,
  type ProviderOptionsValidationResult,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import { ANTHROPIC_CAPABILITIES } from "./capabilities.js";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_DEFAULT_API_VERSION,
} from "./constants.js";
import { isJsonRecord } from "./usage.js";

export const MAX_ANTHROPIC_STOP_SEQUENCES = 4;

export interface AnthropicPreflightContext {
  readonly capabilities?: CapabilityDescriptor;
  /** Adapter id used for diagnostics and options binding. */
  readonly adapterName?: string;
  /** Resolved anthropic-version header value; gates version-specific fields. */
  readonly apiVersion?: string;
}

export interface BuildAnthropicRequestBodyOptions {
  /** Emit `stream: true`; false for future non-streaming/batch bodies. */
  readonly includeStreamFields?: boolean;
}

interface AnthropicTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface AnthropicMessage {
  readonly role: "user" | "assistant";
  readonly content: string | AnthropicTextPart[];
}

function validateAnthropicProviderOptions(
  options: JsonObject,
): ProviderOptionsValidationResult {
  const issues = Object.keys(options).map((key) => ({
    path: key,
    message: `Unknown anthropic provider option "${key}".`,
  }));
  return issues.length > 0 ? issues : undefined;
}

function validateAnthropicMessages(
  request: ProviderRequest,
): ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    issues.push({
      path: "messages",
      message: "Anthropic Messages API requires at least one message.",
      code: "invalid_request",
    });
    return issues;
  }

  for (const [messageIndex, rawMessage] of request.messages.entries()) {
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
          "Anthropic text messages support only user and assistant roles.",
        code: "unsupported_capability",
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
      if (rawPart.type !== "text") {
        issues.push({
          path: partPath,
          message:
            "The Anthropic text adapter currently supports text content parts only.",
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

/**
 * Validates a normalized provider request against the Anthropic Messages
 * streaming foundation and fails with path-named issues before I/O.
 */
export function preflightAnthropicRequest(
  request: ProviderRequest,
  context: AnthropicPreflightContext = {},
): void {
  const result = validateProviderRequest(request, {
    adapter: context.adapterName ?? ANTHROPIC_ADAPTER_ID,
    capabilities: context.capabilities ?? ANTHROPIC_CAPABILITIES,
    validateProviderOptions: validateAnthropicProviderOptions,
  });
  const issues: ProviderValidationIssue[] = result.ok ? [] : [...result.issues];

  if (request.maxOutputTokens === undefined) {
    issues.push({
      path: "maxOutputTokens",
      message:
        "Anthropic Messages API requires maxOutputTokens (mapped to max_tokens).",
      code: "invalid_request",
    });
  }
  if (request.generation?.seed !== undefined) {
    issues.push({
      path: "generation.seed",
      message: "Anthropic Messages API does not support generation.seed.",
      code: "unsupported_capability",
    });
  }
  const apiVersion = context.apiVersion ?? ANTHROPIC_DEFAULT_API_VERSION;
  if (apiVersion === ANTHROPIC_DEFAULT_API_VERSION) {
    if (request.temperature !== undefined) {
      issues.push({
        path: "temperature",
        message:
          'Anthropic API version 2026-10-21 removed "temperature"; omit the setting or use a compatible apiVersion.',
        code: "unsupported_capability",
      });
    }
    if (request.generation?.topP !== undefined) {
      issues.push({
        path: "generation.topP",
        message:
          'Anthropic API version 2026-10-21 removed "top_p"; omit the setting or use a compatible apiVersion.',
        code: "unsupported_capability",
      });
    }
    if (request.generation?.topK !== undefined) {
      issues.push({
        path: "generation.topK",
        message:
          'Anthropic API version 2026-10-21 removed "top_k"; omit the setting or use a compatible apiVersion.',
        code: "unsupported_capability",
      });
    }
  }
  if (
    request.generation?.stop !== undefined &&
    request.generation.stop.length > MAX_ANTHROPIC_STOP_SEQUENCES
  ) {
    issues.push({
      path: "generation.stop",
      message: `Anthropic Messages API supports at most ${MAX_ANTHROPIC_STOP_SEQUENCES} stop sequences.`,
      code: "invalid_request",
    });
  }
  issues.push(...validateAnthropicMessages(request));

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

function joinTextParts(message: {
  readonly parts: readonly { readonly type: string; readonly text?: string }[];
}): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

/**
 * Maps core messages onto Anthropic text messages. Later Stage 5 slices extend
 * this mapper with content blocks for tools, media, thinking, and caching.
 */
export function mapAnthropicMessages(
  request: ProviderRequest,
): AnthropicMessage[] {
  return request.messages.map((message) => ({
    role: message.role === "assistant" ? "assistant" : "user",
    content: joinTextParts(message),
  }));
}

export function buildAnthropicRequestBody(
  request: ProviderRequest,
  _context: AnthropicPreflightContext = {},
  buildOptions: BuildAnthropicRequestBodyOptions = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxOutputTokens,
    messages: mapAnthropicMessages(request),
  };
  if (buildOptions.includeStreamFields !== false) {
    body.stream = true;
  }
  if (request.system !== undefined && request.system !== "") {
    body.system = request.system;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.generation?.topP !== undefined) {
    body.top_p = request.generation.topP;
  }
  if (request.generation?.topK !== undefined) {
    body.top_k = request.generation.topK;
  }
  if (
    request.generation?.stop !== undefined &&
    request.generation.stop.length > 0
  ) {
    body.stop_sequences = [...request.generation.stop];
  }
  return body;
}
