import {
  type CapabilityDescriptor,
  ConfigError,
  type Message,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  type ToolChoice,
  type ToolDefinition,
  validateProviderRequest,
} from "@mini-agent/core";
import type {
  OpenAICompatibleDialectDefinition,
  OpenAICompatibleVariant,
} from "./dialects.js";
import {
  resolveOpenAICompatibleProviderOptions,
  validateOpenAICompatibleProviderOptions,
} from "./provider-options.js";

export const MAX_OPENAI_COMPATIBLE_STOP_SEQUENCES = 4;

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: OpenAIToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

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
  if (!context.capabilities.reasoning.blocks) {
    for (const [messageIndex, message] of request.messages.entries()) {
      for (const [partIndex, part] of message.parts.entries()) {
        if (part.type === "reasoning") {
          issues.push({
            path: `messages.${messageIndex}.parts.${partIndex}`,
            message:
              'Request includes reasoning content, but capability "reasoning.blocks" is unsupported.',
            code: "unsupported_capability",
          });
        }
      }
    }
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
  if (
    request.responseFormat !== undefined &&
    request.responseFormat !== "text"
  ) {
    // Core capability validation reports this while structured output is
    // disabled; keep the guard explicit for dialects that advertise support
    // before their request mapping is enabled.
    if (!issues.some((issue) => issue.path === "responseFormat")) {
      issues.push({
        path: "responseFormat",
        message:
          "The standard dialect does not implement structured output in this slice.",
        code: "unsupported_capability",
      });
    }
  }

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
  const body: Record<string, unknown> = {
    model: request.model,
    messages: toOpenAIMessages(request.system, request.messages),
    stream: true,
  };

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
  if (
    request.responseFormat !== undefined &&
    request.responseFormat !== "text"
  ) {
    throw new ConfigError(
      "OpenAI-compatible responseFormat is not supported by this dialect slice.",
    );
  }
  if (options.vendorFields !== undefined) {
    Object.assign(body, options.vendorFields as Record<string, unknown>);
  }

  return body;
}

function toOpenAIMessages(
  system: string | undefined,
  messages: readonly Message[],
): OpenAIMessage[] {
  const output: OpenAIMessage[] = [];
  if (system !== undefined && system !== "") {
    output.push({ role: "system", content: system });
  }

  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.parts) {
        if (part.type === "tool_result") {
          output.push({
            role: "tool",
            tool_call_id: part.toolCallId,
            content: part.content,
          });
        }
      }
      continue;
    }

    const text = message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");

    if (message.role === "user") {
      output.push({ role: "user", content: text });
      continue;
    }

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
  }
  return output;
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
