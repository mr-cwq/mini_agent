import {
  type CapabilityDescriptor,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import {
  applyOpenAIResponsesCacheHints,
  validateOpenAIResponsesCacheOptions,
} from "./caching.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE,
} from "./constants.js";
import {
  mapOpenAIResponsesMessages,
  validateOpenAIResponsesMessages,
} from "./messages.js";
import {
  resolveOpenAIResponsesProviderOptions,
  validateOpenAIResponsesProviderOptions,
} from "./provider-options.js";
import {
  toOpenAIResponsesReasoning,
  validateOpenAIResponsesReasoning,
} from "./reasoning.js";
import {
  toOpenAIResponsesTextFormat,
  validateOpenAIResponsesResponseFormat,
} from "./structured.js";

export interface OpenAIResponsesPreflightContext {
  readonly capabilities: CapabilityDescriptor;
}

/**
 * Validates a normalized provider request against the Responses contract and
 * fails with path-named issues before any I/O.
 */
export function preflightOpenAIResponsesRequest(
  request: ProviderRequest,
  context: OpenAIResponsesPreflightContext,
): void {
  const result = validateProviderRequest(request, {
    adapter: OPENAI_RESPONSES_ADAPTER_ID,
    capabilities: context.capabilities,
    validateProviderOptions: validateOpenAIResponsesProviderOptions,
  });
  const issues: ProviderValidationIssue[] = result.ok ? [] : [...result.issues];

  if (request.generation?.topK !== undefined) {
    issues.push({
      path: "generation.topK",
      message:
        "Request sets generation.topK, which OpenAI Responses does not support.",
      code: "unsupported_capability",
    });
  }
  if (request.generation?.stop !== undefined) {
    issues.push({
      path: "generation.stop",
      message:
        "Request sets generation.stop, which OpenAI Responses does not support.",
      code: "unsupported_capability",
    });
  }
  if (request.generation?.seed !== undefined) {
    issues.push({
      path: "generation.seed",
      message:
        "Request sets generation.seed, which OpenAI Responses does not support.",
      code: "unsupported_capability",
    });
  }
  issues.push(...validateOpenAIResponsesResponseFormat(request.responseFormat));
  issues.push(...validateOpenAIResponsesReasoning(request));
  issues.push(...validateOpenAIResponsesCacheOptions(request));
  issues.push(...validateOpenAIResponsesMessages(request.messages));

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

/**
 * Builds the stateless Responses request body: full history input, no
 * server-side storage, encrypted reasoning included for adapter-bound replay,
 * and streaming enabled. Structured output, reasoning controls, cache hints,
 * and vendor fields map per the Stage 6 request boundary contract.
 */
export function buildOpenAIResponsesRequestBody(
  request: ProviderRequest,
): Record<string, unknown> {
  const options = resolveOpenAIResponsesProviderOptions(
    request.providerOptions,
  );
  const body: Record<string, unknown> = {
    model: request.model,
    input: mapOpenAIResponsesMessages(request.messages),
    stream: true,
    store: false,
    include: [OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE],
  };
  if (request.system !== undefined && request.system !== "") {
    body.instructions = request.system;
  }
  if (request.maxOutputTokens !== undefined) {
    body.max_output_tokens = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.generation?.topP !== undefined) {
    body.top_p = request.generation.topP;
  }
  const text = toOpenAIResponsesTextFormat(request.responseFormat);
  if (text !== undefined) {
    body.text = text;
  }
  const reasoning = toOpenAIResponsesReasoning(request);
  if (reasoning !== undefined) {
    body.reasoning = reasoning;
  }
  applyOpenAIResponsesCacheHints(request, options, body);
  if (options.vendorFields !== undefined) {
    Object.assign(body, options.vendorFields);
  }
  return body;
}
