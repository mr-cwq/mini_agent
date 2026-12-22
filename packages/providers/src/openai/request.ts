import {
  type CapabilityDescriptor,
  type Message,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  type ToolChoice,
  type ToolDefinition,
  validateProviderRequest,
} from "@mini-agent/core";
import {
  applyStandardCacheBreakpoints,
  validateStandardCacheOptions,
} from "./caching.js";
import type {
  OpenAICompatibleDialectDefinition,
  OpenAICompatibleVariant,
} from "./dialects.js";
import type { OpenAIMessage, OpenAIToolCall } from "./messages.js";
import {
  joinTextParts,
  mapStandardUserContent,
  validateStandardMultimodalRequest,
} from "./multimodal.js";
import {
  resolveOpenAICompatibleProviderOptions,
  validateOpenAICompatibleProviderOptions,
} from "./provider-options.js";
import {
  toOpenAIResponseFormat,
  validateOpenAIResponseFormat,
} from "./structured.js";

export const MAX_OPENAI_COMPATIBLE_STOP_SEQUENCES = 4;

export interface OpenAICompatiblePreflightContext {
  readonly capabilities: CapabilityDescriptor;
  readonly dialect: OpenAICompatibleDialectDefinition;
  readonly variant: OpenAICompatibleVariant;
}

/**
 * Validates a normalized provider request against the standard Chat
 * Completions contract and fails with path-named issues before any I/O.
 */
export function preflightOpenAICompatibleRequest(
  request: ProviderRequest,
  context: OpenAICompatiblePreflightContext,
): void {
  const result = validateProviderRequest(request, {
    adapter: "openai-compatible",
    capabilities: context.capabilities,
    validateProviderOptions: (options) =>
      validateOpenAICompatibleProviderOptions(options),
  });
  const issues: ProviderValidationIssue[] = result.ok ? [] : [...result.issues];

  if (request.generation?.topK !== undefined) {
    issues.push({
      path: "generation.topK",
      message:
        "Request sets generation.topK, which OpenAI Chat Completions does not support.",
      code: "unsupported_capability",
    });
  }
  if (
    request.generation?.stop !== undefined &&
    request.generation.stop.length > MAX_OPENAI_COMPATIBLE_STOP_SEQUENCES
  ) {
    issues.push({
      path: "generation.stop",
      message: `OpenAI Chat Completions supports at most ${MAX_OPENAI_COMPATIBLE_STOP_SEQUENCES} stop sequences.`,
      code: "invalid_request",
    });
  }
  issues.push(...validateOpenAIResponseFormat(request.responseFormat));
  issues.push(...validateStandardCacheOptions(request));
  issues.push(...validateStandardMultimodalRequest(request));

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

export function buildOpenAICompatibleRequestBody(
  request: ProviderRequest,
  context: OpenAICompatiblePreflightContext,
): Record<string, unknown> {
  const options = resolveOpenAICompatibleProviderOptions(
    request.providerOptions,
    context.dialect,
  );
  const mappedMessages = toOpenAIMessages(request.system, request.messages);
  const cacheApplied = applyStandardCacheBreakpoints(
    request,
    mappedMessages.messages,
    mappedMessages.sourceToWireIndex,
  );
  const body: Record<string, unknown> = {
    model: request.model,
    messages: cacheApplied.messages,
    stream: true,
  };

  if (cacheApplied.requestCacheOptions !== undefined) {
    body.prompt_cache_options = cacheApplied.requestCacheOptions;
  }
  if (options.streamUsage) {
    body.stream_options = { include_usage: true };
  }
  if (request.tools.length > 0) {
    body.tools = toOpenAITools(request.tools);
  }
  if (request.toolChoice !== undefined) {
    body.tool_choice = toOpenAIToolChoice(request.toolChoice);
  }
  if (request.parallelToolCalls !== undefined) {
    body.parallel_tool_calls = request.parallelToolCalls;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.n !== undefined) {
    body.n = request.n;
  }
  if (request.maxOutputTokens !== undefined) {
    body[options.maxTokensField] = request.maxOutputTokens;
  }
  if (request.generation?.topP !== undefined) {
    body.top_p = request.generation.topP;
  }
  if (
    request.generation?.stop !== undefined &&
    request.generation.stop.length > 0
  ) {
    body.stop = [...request.generation.stop];
  }
  if (request.generation?.seed !== undefined) {
    body.seed = request.generation.seed;
  }
  if (options.reasoningEffort !== undefined) {
    body.reasoning_effort = options.reasoningEffort;
  }
  const responseFormat = toOpenAIResponseFormat(request.responseFormat);
  if (responseFormat !== undefined) {
    body.response_format = responseFormat;
  }
  if (options.vendorFields !== undefined) {
    Object.assign(body, options.vendorFields as Record<string, unknown>);
  }

  return body;
}

interface MappedMessages {
  readonly messages: OpenAIMessage[];
  readonly sourceToWireIndex: number[];
}

function toOpenAIMessages(
  system: string | undefined,
  messages: readonly Message[],
): MappedMessages {
  const output: OpenAIMessage[] = [];
  const sourceToWireIndex = new Array<number>(messages.length).fill(-1);
  if (system !== undefined && system !== "") {
    output.push({ role: "system", content: system });
  }

  for (const [sourceIndex, message] of messages.entries()) {
    if (message.role === "tool") {
      for (const part of message.parts) {
        if (part.type === "tool_result") {
          output.push({
            role: "tool",
            tool_call_id: part.toolCallId,
            content: part.content,
          });
          sourceToWireIndex[sourceIndex] = output.length - 1;
        }
      }
      continue;
    }

    if (message.role === "user") {
      output.push({
        role: "user",
        content: mapStandardUserContent(message),
      });
      sourceToWireIndex[sourceIndex] = output.length - 1;
      continue;
    }

    const text = joinTextParts(message);
    const toolCalls: OpenAIToolCall[] = message.parts
      .filter((part) => part.type === "tool_call")
      .map((part) => ({
        id: part.id,
        type: "function",
        function: { name: part.name, arguments: part.arguments },
      }));

    if (toolCalls.length > 0) {
      output.push({
        role: "assistant",
        content: text === "" ? null : text,
        tool_calls: toolCalls,
      });
    } else {
      output.push({ role: "assistant", content: text });
    }
    sourceToWireIndex[sourceIndex] = output.length - 1;
  }
  return { messages: output, sourceToWireIndex };
}

function toOpenAITools(tools: readonly ToolDefinition[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function toOpenAIToolChoice(toolChoice: ToolChoice): unknown {
  if (typeof toolChoice === "string") {
    return toolChoice;
  }
  return { type: "function", function: { name: toolChoice.name } };
}
