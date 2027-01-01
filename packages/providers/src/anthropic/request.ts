import {
  type CapabilityDescriptor,
  findInvalidJsonValue,
  type JsonObject,
  type ProviderOptionsValidationIssue,
  type ProviderOptionsValidationResult,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import {
  applyAnthropicCacheBreakpoints,
  validateAnthropicCacheOptions,
} from "./caching.js";
import { ANTHROPIC_CAPABILITIES } from "./capabilities.js";
import { messagesContainDocumentParts } from "./citations.js";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_DEFAULT_API_VERSION,
} from "./constants.js";
import {
  mapAnthropicMessages,
  mapAnthropicMessagesWithLocations,
  validateAnthropicMessages,
} from "./messages.js";
import {
  toAnthropicOutputConfig,
  validateAnthropicStructuredOutput,
} from "./structured.js";
import {
  toAnthropicThinking,
  validateAnthropicThinking,
  validateAnthropicThinkingOptions,
} from "./thinking.js";
import { isJsonRecord } from "./usage.js";

export const MAX_ANTHROPIC_STOP_SEQUENCES = 4;
export const MAX_ANTHROPIC_TOOL_NAME_LENGTH = 128;

const ANTHROPIC_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export type { AnthropicMessage } from "./messages.js";

export interface AnthropicPreflightContext {
  readonly capabilities?: CapabilityDescriptor;
  /** Adapter id used for diagnostics and options binding. */
  readonly adapterName?: string;
  /** Connection used for metadata binding; defaults to adapter id. */
  readonly connection?: string;
  /** Resolved anthropic-version header value; gates version-specific fields. */
  readonly apiVersion?: string;
}

export interface BuildAnthropicRequestBodyOptions {
  /** Emit `stream: true`; false for future non-streaming/batch bodies. */
  readonly includeStreamFields?: boolean;
}

function validateAnthropicProviderOptions(
  options: JsonObject,
): ProviderOptionsValidationResult {
  const issues: ProviderOptionsValidationIssue[] = [];
  for (const key of Object.keys(options)) {
    if (key !== "thinking") {
      issues.push({
        path: key,
        message: `Unknown anthropic provider option "${key}".`,
      });
    }
  }
  if (options.thinking !== undefined) {
    issues.push(...validateAnthropicThinkingOptions(options.thinking));
  }
  return issues.length > 0 ? issues : undefined;
}

export function validateAnthropicTools(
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
    } else if (name.length > MAX_ANTHROPIC_TOOL_NAME_LENGTH) {
      issues.push({
        path: `${toolPath}.name`,
        message: `Tool names must be at most ${MAX_ANTHROPIC_TOOL_NAME_LENGTH} characters.`,
        code: "invalid_request",
      });
    } else if (!ANTHROPIC_TOOL_NAME_PATTERN.test(name)) {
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

function validateAnthropicToolChoice(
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
          'Anthropic toolChoice "auto" or "required" requires at least one declared tool.',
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
          "Anthropic named toolChoice requires at least one declared tool.",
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
 * Validates a normalized provider request against the Anthropic Messages
 * contract and fails with path-named issues before I/O.
 */
export function preflightAnthropicRequest(
  request: ProviderRequest,
  context: AnthropicPreflightContext = {},
): void {
  // Validate message shapes independently: malformed raw message/attachment
  // entries still yield path-named issues after the shared preflight runs.
  const capabilities = context.capabilities ?? ANTHROPIC_CAPABILITIES;
  const messageIssues = validateAnthropicMessages(request.messages);
  const result = validateProviderRequest(request, {
    adapter: context.adapterName ?? ANTHROPIC_ADAPTER_ID,
    capabilities,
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
  issues.push(...messageIssues);
  issues.push(...validateAnthropicTools(request.tools));
  issues.push(...validateAnthropicToolChoice(request));
  issues.push(...validateAnthropicStructuredOutput(request.responseFormat));
  if (
    capabilities.citations &&
    isJsonRecord(request.responseFormat) &&
    request.responseFormat.type === "json_schema" &&
    messagesContainDocumentParts(request.messages)
  ) {
    issues.push({
      path: "responseFormat",
      message:
        "Anthropic structured outputs cannot be combined with document citations; omit document inputs or narrow capabilities.citations.",
      code: "unsupported_capability",
    });
  }
  issues.push(
    ...validateAnthropicThinking(
      request,
      context.adapterName ?? ANTHROPIC_ADAPTER_ID,
    ),
  );
  const cacheIssues = validateAnthropicCacheOptions(request, {
    adapterName: context.adapterName ?? ANTHROPIC_ADAPTER_ID,
    model: request.model,
  });
  for (const issue of cacheIssues) {
    if (
      issue.path === "cache" &&
      issue.code === "unsupported_capability" &&
      issues.some(
        (existing) =>
          existing.path === "cache" &&
          existing.code === "unsupported_capability",
      )
    ) {
      continue;
    }
    issues.push(issue);
  }

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

export { mapAnthropicMessages };

export function mapAnthropicTools(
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
      name: rawTool.name,
      description: rawTool.description,
      input_schema: rawTool.parameters,
    });
  }
  return tools;
}

function toAnthropicToolChoice(
  request: ProviderRequest,
  hasTools: boolean,
): Record<string, unknown> | undefined {
  const parallelDisabled = request.parallelToolCalls === false;
  const withParallelControl = (
    choice: Record<string, unknown>,
  ): Record<string, unknown> =>
    parallelDisabled ? { ...choice, disable_parallel_tool_use: true } : choice;

  const toolChoice = request.toolChoice;
  if (toolChoice === "none") {
    return { type: "none" };
  }
  if (toolChoice === undefined) {
    // Without tools there is no valid auto choice to synthesize, so
    // parallelToolCalls: false is harmless and simply omits tool_choice.
    if (!hasTools || !parallelDisabled) {
      return undefined;
    }
    return withParallelControl({ type: "auto" });
  }
  if (!hasTools) {
    // Preflight rejects this; direct body builders still avoid emitting an
    // invalid tool_choice without tools.
    return undefined;
  }
  if (toolChoice === "auto") {
    return withParallelControl({ type: "auto" });
  }
  if (toolChoice === "required") {
    return withParallelControl({ type: "any" });
  }
  return withParallelControl({ type: "tool", name: toolChoice.name });
}

export function buildAnthropicRequestBody(
  request: ProviderRequest,
  context: AnthropicPreflightContext = {},
  buildOptions: BuildAnthropicRequestBodyOptions = {},
): Record<string, unknown> {
  const adapterName = context.adapterName ?? ANTHROPIC_ADAPTER_ID;
  const capabilities = context.capabilities ?? ANTHROPIC_CAPABILITIES;
  const rawTools = (request as { readonly tools?: unknown }).tools;
  const mappedTools = mapAnthropicTools(rawTools);
  const mappedMessages = mapAnthropicMessagesWithLocations({
    messages: request.messages,
    adapterName,
    model: request.model,
    connection: context.connection ?? adapterName,
    citationsEnabled: capabilities.citations,
  });
  const cacheApplied = applyAnthropicCacheBreakpoints(request, {
    messages: mappedMessages.messages,
    sourceLocations: mappedMessages.sourceLocations,
    ...(request.system !== undefined ? { system: request.system } : {}),
    tools: mappedTools,
  });
  const tools = cacheApplied.tools;
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxOutputTokens,
    messages: cacheApplied.messages,
  };
  if (buildOptions.includeStreamFields !== false) {
    body.stream = true;
  }
  if (
    cacheApplied.system !== undefined &&
    cacheApplied.system !== "" &&
    !(Array.isArray(cacheApplied.system) && cacheApplied.system.length === 0)
  ) {
    body.system = cacheApplied.system;
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  const toolChoice = toAnthropicToolChoice(request, tools.length > 0);
  if (toolChoice !== undefined) {
    body.tool_choice = toolChoice;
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
  const outputConfig = toAnthropicOutputConfig(
    request.responseFormat,
    request.generation,
  );
  if (outputConfig !== undefined) {
    body.output_config = outputConfig;
  }
  const thinking = toAnthropicThinking(request, adapterName);
  if (thinking !== undefined) {
    body.thinking = thinking;
  }
  return body;
}
