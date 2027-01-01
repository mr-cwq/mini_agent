import {
  type ProviderRequest,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import { isPlainRecord } from "../adapters/security.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ANTHROPIC_CAPABILITIES } from "./capabilities.js";
import { ANTHROPIC_ADAPTER_ID } from "./constants.js";
import { mapAnthropicMessages, validateAnthropicMessages } from "./messages.js";
import {
  type AnthropicPreflightContext,
  mapAnthropicTools,
  validateAnthropicTools,
} from "./request.js";
import { isNonNegativeSafeInteger } from "./usage.js";

const TOKEN_COUNT_REQUEST_KEYS = new Set([
  "model",
  "system",
  "messages",
  "tools",
  "signal",
]);

function sanitizeCoreMessages(raw: unknown): unknown {
  if (!Array.isArray(raw)) {
    return raw;
  }
  const messages: Record<string, unknown>[] = [];
  for (const message of raw) {
    if (!isPlainRecord(message) || !Array.isArray(message.parts)) {
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    for (const part of message.parts) {
      if (!isPlainRecord(part)) {
        continue;
      }
      if (Array.isArray(part.attachments)) {
        parts.push({
          ...part,
          attachments: part.attachments.filter((attachment) =>
            isPlainRecord(attachment),
          ),
        });
      } else {
        parts.push(part);
      }
    }
    messages.push({ ...message, parts });
  }
  return messages;
}

function collectAnthropicTokenCountIssues(
  request: ProviderTokenCountRequest,
  context: AnthropicPreflightContext,
): ProviderValidationIssue[] {
  if (!isPlainRecord(request)) {
    return [
      {
        path: "request",
        message: "Token count request must be a JSON object.",
        code: "invalid_request",
      },
    ];
  }

  const issues: ProviderValidationIssue[] = [];
  for (const key of Object.keys(request)) {
    if (!TOKEN_COUNT_REQUEST_KEYS.has(key)) {
      issues.push({
        path: key,
        message: `Unrecognized token count request option "${key}".`,
        code: "invalid_request",
      });
    }
  }

  const candidate: Record<string, unknown> = {};
  if (Object.hasOwn(request, "model")) {
    candidate.model = request.model;
  }
  if (request.system !== undefined) {
    candidate.system = request.system;
  }
  if (Object.hasOwn(request, "messages")) {
    candidate.messages = sanitizeCoreMessages(request.messages);
  }
  if (Object.hasOwn(request, "tools")) {
    candidate.tools = request.tools;
  }
  const result = validateProviderRequest(
    candidate as unknown as ProviderRequest,
    {
      adapter: context.adapterName ?? ANTHROPIC_ADAPTER_ID,
      capabilities: context.capabilities ?? ANTHROPIC_CAPABILITIES,
    },
  );
  if (!result.ok) {
    issues.push(...result.issues);
  }

  issues.push(...validateAnthropicMessages(request.messages));
  issues.push(...validateAnthropicTools(request.tools));
  return issues;
}

/**
 * Validates a provider-neutral token-count request against the Anthropic
 * count_tokens contract without generation-only requirements such as
 * maxOutputTokens. Reports path-named issues before any network I/O.
 */
export function preflightAnthropicTokenCountRequest(
  request: ProviderTokenCountRequest,
  context: AnthropicPreflightContext = {},
): void {
  const issues = collectAnthropicTokenCountIssues(request, context);
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

/**
 * Builds the Anthropic `POST /v1/messages/count_tokens` body from the shared
 * system, messages, and tools mapping. Count requests carry no max_tokens or
 * stream flags.
 */
export function buildAnthropicTokenCountRequestBody(
  request: ProviderTokenCountRequest,
  context: AnthropicPreflightContext = {},
): Record<string, unknown> {
  const adapterName = context.adapterName ?? ANTHROPIC_ADAPTER_ID;
  const capabilities = context.capabilities ?? ANTHROPIC_CAPABILITIES;
  const tools = mapAnthropicTools(request.tools);
  const body: Record<string, unknown> = {
    model: request.model,
    messages: mapAnthropicMessages({
      messages: request.messages,
      adapterName,
      model: request.model,
      connection: context.connection ?? adapterName,
      citationsEnabled: capabilities.citations,
    }),
  };
  if (request.system !== undefined && request.system !== "") {
    body.system = request.system;
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  return body;
}

/**
 * Parses an Anthropic count_tokens response. Unknown additive fields are
 * ignored; missing or malformed `input_tokens` fails closed as a sanitized
 * non-retryable protocol error without echoing response data.
 */
export function parseAnthropicTokenCountResponse(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderTokenCountResult {
  if (!isPlainRecord(payload)) {
    throw createProtocolError(
      "Provider token count response must be a JSON object.",
      metadata,
    );
  }
  const inputTokens = payload.input_tokens;
  if (!isNonNegativeSafeInteger(inputTokens)) {
    throw createProtocolError(
      "Provider token count response contained an invalid input_tokens field.",
      metadata,
    );
  }
  return { inputTokens, source: "provider" };
}
