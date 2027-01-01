import {
  type CapabilityDescriptor,
  findInvalidJsonValue,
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
import { isJsonRecord } from "./json.js";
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

export const MAX_OPENAI_RESPONSES_TOOL_NAME_LENGTH = 64;

const OPENAI_RESPONSES_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface OpenAIResponsesPreflightContext {
  readonly capabilities: CapabilityDescriptor;
  readonly adapterName?: string;
  readonly connection?: string;
}

export interface OpenAIResponsesRequestBodyContext {
  readonly adapterName?: string;
  readonly connection?: string;
}

export interface BuildOpenAIResponsesRequestBodyOptions {
  /** Emit `stream: true`; false for batch bodies. */
  readonly includeStreamFields?: boolean;
}

/** Validates function tool definitions before any I/O. */
export function validateOpenAIResponsesTools(
  rawTools: unknown,
): ProviderValidationIssue[] {
  if (!Array.isArray(rawTools)) {
    return [];
  }
  const issues: ProviderValidationIssue[] = [];
  const seenNames = new Set<string>();
  for (const [toolIndex, rawTool] of rawTools.entries()) {
    const toolPath = `tools.${toolIndex}`;
    if (!isJsonRecord(rawTool)) {
      issues.push({
        path: toolPath,
        message: "Tool definition must be a JSON object.",
        code: "invalid_request",
      });
      continue;
    }
    const name = rawTool.name;
    if (typeof name !== "string" || name.length === 0) {
      issues.push({
        path: `${toolPath}.name`,
        message: "Tool definitions require a non-empty string name.",
        code: "invalid_request",
      });
    } else if (name.length > MAX_OPENAI_RESPONSES_TOOL_NAME_LENGTH) {
      issues.push({
        path: `${toolPath}.name`,
        message: `Tool names must be at most ${MAX_OPENAI_RESPONSES_TOOL_NAME_LENGTH} characters.`,
        code: "invalid_request",
      });
    } else if (!OPENAI_RESPONSES_TOOL_NAME_PATTERN.test(name)) {
      issues.push({
        path: `${toolPath}.name`,
        message:
          "Tool names may contain only letters, digits, underscores, and hyphens.",
        code: "invalid_request",
      });
    } else if (seenNames.has(name)) {
      issues.push({
        path: `${toolPath}.name`,
        message: "Tool names must be unique within a request.",
        code: "invalid_request",
      });
    } else {
      seenNames.add(name);
    }

    if (typeof rawTool.description !== "string") {
      issues.push({
        path: `${toolPath}.description`,
        message: "Tool definitions require a string description.",
        code: "invalid_request",
      });
    }

    const parameters = rawTool.parameters;
    if (!isJsonRecord(parameters)) {
      issues.push({
        path: `${toolPath}.parameters`,
        message: "Tool definitions require a JSON Schema object in parameters.",
        code: "invalid_request",
      });
    } else {
      const jsonError = findInvalidJsonValue(parameters);
      if (jsonError !== undefined) {
        issues.push({
          path: `${toolPath}.parameters`,
          message: `Tool parameters must be valid JSON: ${jsonError}.`,
          code: "invalid_request",
        });
      } else if (parameters.type !== "object") {
        issues.push({
          path: `${toolPath}.parameters.type`,
          message: 'Tool parameters must declare type "object".',
          code: "invalid_request",
        });
      }
    }
  }
  return issues;
}

function validateOpenAIResponsesToolChoice(
  request: ProviderRequest,
): ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  const rawTools = (request as { readonly tools?: unknown }).tools;
  const tools = Array.isArray(rawTools) ? rawTools : [];
  const hasTools = tools.length > 0;
  const declaredNames = new Set<string>();
  for (const rawTool of tools) {
    if (isJsonRecord(rawTool) && typeof rawTool.name === "string") {
      declaredNames.add(rawTool.name);
    }
  }

  const toolChoice = (request as { readonly toolChoice?: unknown }).toolChoice;
  if (toolChoice === undefined || toolChoice === "none") {
    return issues;
  }
  if (toolChoice === "auto" || toolChoice === "required") {
    if (!hasTools) {
      issues.push({
        path: "toolChoice",
        message:
          'OpenAI Responses toolChoice "auto" or "required" requires at least one declared tool.',
        code: "invalid_request",
      });
    }
    return issues;
  }
  if (isJsonRecord(toolChoice) && typeof toolChoice.name === "string") {
    if (toolChoice.name.trim().length === 0) {
      issues.push({
        path: "toolChoice.name",
        message: "Named toolChoice requires a non-empty tool name.",
        code: "invalid_request",
      });
    } else if (!hasTools) {
      issues.push({
        path: "toolChoice",
        message:
          "OpenAI Responses named toolChoice requires at least one declared tool.",
        code: "invalid_request",
      });
    } else if (!declaredNames.has(toolChoice.name)) {
      issues.push({
        path: "toolChoice.name",
        message:
          "Named toolChoice must reference a tool declared in request.tools.",
        code: "invalid_request",
      });
    }
  }
  return issues;
}

/**
 * Validates a normalized provider request against the Responses contract and
 * fails with path-named issues before any I/O.
 */
export function preflightOpenAIResponsesRequest(
  request: ProviderRequest,
  context: OpenAIResponsesPreflightContext,
): void {
  const adapterName = context.adapterName ?? OPENAI_RESPONSES_ADAPTER_ID;
  const result = validateProviderRequest(request, {
    adapter: adapterName,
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
  issues.push(...validateOpenAIResponsesReasoning(request, adapterName));
  issues.push(...validateOpenAIResponsesCacheOptions(request, adapterName));
  issues.push(...validateOpenAIResponsesMessages(request.messages));
  issues.push(...validateOpenAIResponsesTools(request.tools));
  issues.push(...validateOpenAIResponsesToolChoice(request));

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

/** Maps function tool definitions; parameters are sent verbatim. */
export function mapOpenAIResponsesTools(
  rawTools: unknown,
): Record<string, unknown>[] {
  if (!Array.isArray(rawTools)) {
    return [];
  }
  const tools: Record<string, unknown>[] = [];
  for (const rawTool of rawTools) {
    if (!isJsonRecord(rawTool)) {
      continue;
    }
    tools.push({
      type: "function",
      name: rawTool.name,
      description: rawTool.description,
      parameters: rawTool.parameters,
    });
  }
  return tools;
}

function toOpenAIResponsesToolChoice(
  request: ProviderRequest,
  hasTools: boolean,
): unknown {
  const toolChoice = request.toolChoice;
  if (toolChoice === undefined) {
    return undefined;
  }
  if (toolChoice === "none") {
    return "none";
  }
  if (!hasTools) {
    // Preflight rejects this; direct body builders still avoid emitting an
    // invalid tool_choice without tools.
    return undefined;
  }
  if (toolChoice === "auto" || toolChoice === "required") {
    return toolChoice;
  }
  return { type: "function", name: toolChoice.name };
}

/**
 * Builds the stateless Responses request body: full history input, no
 * server-side storage, encrypted reasoning included for adapter-bound replay,
 * and streaming enabled. Structured output, tools, reasoning controls, cache
 * hints, and vendor fields map per the Stage 6 request boundary contract.
 */
export function buildOpenAIResponsesRequestBody(
  request: ProviderRequest,
  context: OpenAIResponsesRequestBodyContext = {},
  buildOptions: BuildOpenAIResponsesRequestBodyOptions = {},
): Record<string, unknown> {
  const adapterName = context.adapterName ?? OPENAI_RESPONSES_ADAPTER_ID;
  const options = resolveOpenAIResponsesProviderOptions(
    request.providerOptions,
    adapterName,
  );
  const rawTools = (request as { readonly tools?: unknown }).tools;
  const tools = mapOpenAIResponsesTools(rawTools);
  const body: Record<string, unknown> = {
    model: request.model,
    input: mapOpenAIResponsesMessages(request.messages, {
      adapterName,
      model: request.model,
      connection: context.connection ?? adapterName,
    }),
    ...(buildOptions.includeStreamFields !== false ? { stream: true } : {}),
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
  if (tools.length > 0) {
    body.tools = tools;
  }
  const toolChoice = toOpenAIResponsesToolChoice(request, tools.length > 0);
  if (toolChoice !== undefined) {
    body.tool_choice = toolChoice;
  }
  if (request.parallelToolCalls !== undefined) {
    body.parallel_tool_calls = request.parallelToolCalls;
  }
  const text = toOpenAIResponsesTextFormat(request.responseFormat);
  if (text !== undefined) {
    body.text = text;
  }
  const reasoning = toOpenAIResponsesReasoning(request, adapterName);
  if (reasoning !== undefined) {
    body.reasoning = reasoning;
  }
  applyOpenAIResponsesCacheHints(request, options, body);
  if (options.vendorFields !== undefined) {
    Object.assign(body, options.vendorFields);
  }
  return body;
}
