import {
  type CapabilityDescriptor,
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
import { OPENAI_COMPATIBLE_ADAPTER_ID } from "./constants.js";
import type {
  OpenAICompatibleDialectDefinition,
  OpenAICompatibleVariant,
} from "./dialects.js";
import type { OpenAIMessage, OpenAIToolCall } from "./messages.js";
import {
  joinTextParts,
  mapStandardUserContent,
  mapToolResultContent,
  validateOpenAIMultimodalRequest,
} from "./multimodal.js";
import {
  resolveOpenAICompatibleProviderOptions,
  validateOpenAICompatibleProviderOptions,
} from "./provider-options.js";
import type { DialectMetadataTarget } from "./reasoning.js";
import { validateAzureDeploymentName } from "./routes.js";
import {
  toOpenAIResponseFormat,
  validateOpenAIResponseFormat,
} from "./structured.js";

export const MAX_OPENAI_COMPATIBLE_STOP_SEQUENCES = 4;

export interface OpenAICompatiblePreflightContext {
  readonly capabilities: CapabilityDescriptor;
  readonly dialect: OpenAICompatibleDialectDefinition;
  readonly variant: OpenAICompatibleVariant;
  /** Adapter id used to bind opaque reasoning metadata; defaults to the built-in id. */
  readonly adapterName?: string;
  /** Connection used to bind opaque reasoning metadata; defaults to adapter id. */
  readonly connection?: string;
}

/**
 * Validates a normalized provider request against the dialect's Chat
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
      validateOpenAICompatibleProviderOptions(options, context.dialect),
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
  if (context.variant === "azure") {
    issues.push(...validateAzureDeploymentName(request.model));
  }
  issues.push(
    ...(context.dialect.validateCache ?? validateStandardCacheOptions)(request),
  );
  issues.push(
    ...validateOpenAIMultimodalRequest(
      request,
      context.dialect.multimodal ?? {
        allowToolResultAttachments: false,
        dialectLabel: "standard",
      },
    ),
  );
  if (context.dialect.validateRequest !== undefined) {
    issues.push(...context.dialect.validateRequest(request));
  }

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

export interface BuildOpenAICompatibleBodyOptions {
  /** Emit `stream: true` and `stream_options`; false for batch JSONL bodies. */
  readonly includeStreamFields?: boolean;
}

export function buildOpenAICompatibleRequestBody(
  request: ProviderRequest,
  context: OpenAICompatiblePreflightContext,
  buildOptions: BuildOpenAICompatibleBodyOptions = {},
): Record<string, unknown> {
  const options = resolveOpenAICompatibleProviderOptions(
    request.providerOptions,
    context.dialect,
  );
  const adapterName = context.adapterName ?? OPENAI_COMPATIBLE_ADAPTER_ID;
  const mappedMessages = toOpenAIMessages(request, {
    allowToolResultAttachments:
      context.dialect.multimodal?.allowToolResultAttachments === true,
    dialect: context.dialect,
    reasoningTarget: {
      adapter: adapterName,
      model: request.model,
      connection: context.connection ?? adapterName,
      dialectId: context.dialect.id,
    },
  });
  const rawTools = request.tools.length > 0 ? toOpenAITools(request.tools) : [];
  const cacheInput = {
    request,
    messages: mappedMessages.messages,
    sourceToWireIndex: mappedMessages.sourceToWireIndex,
    tools: rawTools,
  };
  const cacheApplied =
    context.dialect.applyCache?.(cacheInput) ??
    applyStandardCacheBreakpoints(
      request,
      mappedMessages.messages,
      mappedMessages.sourceToWireIndex,
    );
  const tools = cacheApplied.tools ?? rawTools;
  const body: Record<string, unknown> = {
    model: request.model,
    messages: cacheApplied.messages,
  };

  if (buildOptions.includeStreamFields !== false) {
    body.stream = true;
  }
  if (
    buildOptions.includeStreamFields !== false &&
    context.dialect.sendsStreamOptions !== false &&
    options.streamUsage
  ) {
    body.stream_options = { include_usage: true };
  }
  if (cacheApplied.requestCacheOptions !== undefined) {
    body.prompt_cache_options = cacheApplied.requestCacheOptions;
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  if (request.toolChoice !== undefined) {
    body.tool_choice = toOpenAIToolChoice(request.toolChoice);
  }
  if (
    request.parallelToolCalls !== undefined &&
    context.capabilities.parallelToolCalls
  ) {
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
  if (context.dialect.applyReasoningOptions !== undefined) {
    context.dialect.applyReasoningOptions(request, options, body);
  } else if (options.reasoningEffort !== undefined) {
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

interface MessageMappingOptions {
  readonly allowToolResultAttachments: boolean;
  readonly dialect: OpenAICompatibleDialectDefinition;
  readonly reasoningTarget: DialectMetadataTarget;
}

function toOpenAIMessages(
  request: ProviderRequest,
  options: MessageMappingOptions,
): MappedMessages {
  const output: OpenAIMessage[] = [];
  const sourceToWireIndex = new Array<number>(request.messages.length).fill(-1);
  if (request.system !== undefined && request.system !== "") {
    output.push({ role: "system", content: request.system });
  }

  for (const [sourceIndex, message] of request.messages.entries()) {
    if (message.role === "tool") {
      for (const part of message.parts) {
        if (part.type === "tool_result") {
          output.push({
            role: "tool",
            tool_call_id: part.toolCallId,
            content: options.allowToolResultAttachments
              ? mapToolResultContent(part.content, part.attachments)
              : part.content,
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

    const reasoningFields =
      options.dialect.mapAssistantReasoning?.(
        message,
        options.reasoningTarget,
        request,
      ) ?? {};

    const assistant: OpenAIMessage = {
      role: "assistant",
      content:
        text === "" &&
        (toolCalls.length > 0 ||
          reasoningFields.reasoning_details !== undefined)
          ? null
          : text,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...reasoningFields,
    };
    output.push(assistant);
    sourceToWireIndex[sourceIndex] = output.length - 1;
  }
  return { messages: output, sourceToWireIndex };
}

function toOpenAITools(
  tools: readonly ToolDefinition[],
): Record<string, unknown>[] {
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
