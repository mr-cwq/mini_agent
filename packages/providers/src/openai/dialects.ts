import type {
  CapabilityDescriptor,
  JsonObject,
  Message,
  ProviderError,
  ProviderEvent,
  ProviderMetadata,
  ProviderOptionsValidationIssue,
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import { ConfigError, createEmptyCapabilityDescriptor } from "@mini-agent/core";
import {
  applyOpenRouterCacheBreakpoints,
  applyStandardCacheBreakpoints,
  validateOpenRouterCacheOptions,
  validateStandardCacheOptions,
} from "./caching.js";
import {
  OPENAI_COMPATIBLE_CAPABILITIES,
  OPENAI_COMPATIBLE_DEEPSEEK_CAPABILITIES,
  OPENAI_COMPATIBLE_OPENROUTER_CAPABILITIES,
} from "./capabilities.js";
import {
  applyDeepSeekReasoningOptions,
  createDeepSeekStreamReasoningHandler,
  DEEPSEEK_MULTIMODAL_OPTIONS,
  mapDeepSeekAssistantReasoning,
  validateDeepSeekProviderOptions,
  validateDeepSeekRequest,
} from "./deepseek.js";
import type { OpenAIMessage } from "./messages.js";
import type { OpenAIMultimodalValidationOptions } from "./multimodal.js";
import {
  applyOpenRouterReasoningOptions,
  createOpenRouterStreamReasoningHandler,
  mapOpenRouterAssistantReasoning,
  OPENROUTER_MULTIMODAL_OPTIONS,
} from "./openrouter.js";
import type { ResolvedOpenAICompatibleProviderOptions } from "./provider-options.js";
import type { DialectMetadataTarget } from "./reasoning.js";
import type { JsonRecord } from "./usage.js";

export const OPENAI_COMPATIBLE_VARIANTS = ["openai", "azure"] as const;
export type OpenAICompatibleVariant =
  (typeof OPENAI_COMPATIBLE_VARIANTS)[number];

export const OPENAI_COMPATIBLE_DEFAULT_VARIANT: OpenAICompatibleVariant =
  "openai";

export const OPENAI_COMPATIBLE_DIALECT_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
export const OPENAI_COMPATIBLE_DEFAULT_DIALECT = "standard";
export const OPENAI_COMPATIBLE_DEEPSEEK_DIALECT = "deepseek";
export const OPENAI_COMPATIBLE_OPENROUTER_DIALECT = "openrouter";

export type OpenAICompatibleMaxTokensField =
  "max_completion_tokens" | "max_tokens";

export function isOpenAICompatibleVariant(
  value: unknown,
): value is OpenAICompatibleVariant {
  return (
    typeof value === "string" &&
    (OPENAI_COMPATIBLE_VARIANTS as readonly string[]).includes(value)
  );
}

export function isValidOpenAICompatibleDialectId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    OPENAI_COMPATIBLE_DIALECT_ID_PATTERN.test(value)
  );
}

/** One dialect's hook for normalizing streamed reasoning fields. */
export interface OpenAICompatibleStreamReasoningHandler {
  /** Maps one delta object to reasoning events and updates dialect state. */
  processDelta(delta: JsonRecord): ProviderEvent[];
  /** Maps a final `choice.message` object, when present. */
  processMessage?(message: JsonRecord): ProviderEvent[];
  /** True when an active reasoning block should be flushed before other events. */
  isActive(): boolean;
  /** Ends the active reasoning block and returns reasoning_end fields. */
  flush():
    | {
        readonly summary?: string;
        readonly providerMetadata?: ProviderMetadata;
      }
    | undefined;
}

export interface OpenAICompatibleCacheApplicationResult {
  readonly messages: readonly OpenAIMessage[];
  readonly tools?: readonly Record<string, unknown>[];
  readonly requestCacheOptions?: { readonly mode: "explicit" };
}

export interface OpenAICompatibleCacheHookInput {
  readonly request: ProviderRequest;
  readonly messages: readonly OpenAIMessage[];
  readonly sourceToWireIndex: readonly number[];
  readonly tools: readonly Record<string, unknown>[];
}

export interface OpenAICompatibleAssistantReasoning {
  readonly reasoning_content?: string;
  readonly reasoning_details?: readonly unknown[];
}

/**
 * Code-level dialect preset hook. Wire differences (validation, cache,
 * multimodal, reasoning request/stream mapping) live behind these hooks so new
 * dialects extend the registry without forking the adapter.
 */
export interface OpenAICompatibleDialectDefinition {
  readonly id: string;
  /** Effective capabilities for one variant+dialect combination. */
  createCapabilities(variant: OpenAICompatibleVariant): CapabilityDescriptor;
  /** Default Chat Completions `stream_options.include_usage` request value. */
  readonly defaultStreamUsage: boolean;
  /** Whether the dialect accepts `stream_options.include_usage` on requests. */
  readonly sendsStreamOptions?: boolean;
  /** Default request field used for `ProviderRequest.maxOutputTokens`. */
  readonly defaultMaxTokensField: OpenAICompatibleMaxTokensField;
  /** Additional adapter-keyed providerOptions validation for this dialect. */
  validateProviderOptions?(
    options: JsonObject,
  ): readonly ProviderOptionsValidationIssue[];
  /** Additional request preflight rules for this dialect. */
  validateRequest?(
    request: ProviderRequest,
  ): readonly ProviderValidationIssue[];
  /** Validation for explicit cache breakpoints. */
  validateCache?(request: ProviderRequest): readonly ProviderValidationIssue[];
  /** Applies explicit cache breakpoints to mapped wire messages/tools. */
  applyCache?(
    input: OpenAICompatibleCacheHookInput,
  ): OpenAICompatibleCacheApplicationResult;
  /** Multimodal preflight rules (tool-result attachments, dialect label). */
  readonly multimodal?: OpenAIMultimodalValidationOptions;
  /** Maps request reasoning generation options into the wire body. */
  applyReasoningOptions?(
    request: ProviderRequest,
    options: ResolvedOpenAICompatibleProviderOptions,
    body: Record<string, unknown>,
  ): void;
  /** Selects assistant history reasoning fields bound to the target metadata. */
  mapAssistantReasoning?(
    message: Message,
    target: DialectMetadataTarget,
    request: ProviderRequest,
  ): OpenAICompatibleAssistantReasoning;
  /** Creates a per-response streamed reasoning handler. */
  createStreamReasoningHandler?(input: {
    readonly target: DialectMetadataTarget;
    readonly fail: (message: string) => ProviderError;
  }): OpenAICompatibleStreamReasoningHandler;
}

export class OpenAICompatibleDialectRegistry {
  private readonly dialects = new Map<
    string,
    OpenAICompatibleDialectDefinition
  >();

  constructor(builtIns: readonly OpenAICompatibleDialectDefinition[] = []) {
    for (const dialect of builtIns) {
      this.register(dialect);
    }
  }

  register(definition: OpenAICompatibleDialectDefinition): void {
    const id = definition.id;
    if (!isValidOpenAICompatibleDialectId(id)) {
      throw new ConfigError(
        `Invalid OpenAI-compatible dialect id "${String(id)}". Expected a lower-case identifier like "standard".`,
      );
    }
    if (
      typeof definition.createCapabilities !== "function" ||
      typeof definition.defaultStreamUsage !== "boolean" ||
      (definition.sendsStreamOptions !== undefined &&
        typeof definition.sendsStreamOptions !== "boolean") ||
      (definition.defaultMaxTokensField !== "max_completion_tokens" &&
        definition.defaultMaxTokensField !== "max_tokens")
    ) {
      throw new ConfigError(
        `OpenAI-compatible dialect "${id}" is missing required definition members.`,
      );
    }
    if (this.dialects.has(id)) {
      throw new ConfigError(
        `OpenAI-compatible dialect "${id}" is already registered.`,
      );
    }
    this.dialects.set(id, definition);
  }

  get(id: string): OpenAICompatibleDialectDefinition | undefined {
    return this.dialects.get(id);
  }

  require(
    id: string,
    options: { path?: string } = {},
  ): OpenAICompatibleDialectDefinition {
    const dialect = this.dialects.get(id);
    if (dialect !== undefined) {
      return dialect;
    }
    const location = options.path === undefined ? "" : ` at ${options.path}`;
    const known = this.ids();
    throw new ConfigError(
      `Unknown OpenAI-compatible dialect "${id}"${location}. Available dialects: ${
        known.length > 0 ? known.join(", ") : "(none)"
      }.`,
    );
  }

  ids(): readonly string[] {
    return Object.freeze([...this.dialects.keys()].sort());
  }
}

let defaultRegistry: OpenAICompatibleDialectRegistry | undefined;

/**
 * Shared built-in dialect registry, initialized lazily with the standard,
 * DeepSeek, and OpenRouter dialects.
 */
export function getDefaultOpenAICompatibleDialectRegistry(): OpenAICompatibleDialectRegistry {
  if (defaultRegistry === undefined) {
    defaultRegistry = new OpenAICompatibleDialectRegistry([
      createStandardDialectDefinition(),
      createDeepSeekDialectDefinition(),
      createOpenRouterDialectDefinition(),
    ]);
  }
  return defaultRegistry;
}

export function createOpenAICompatibleDialectRegistry(
  builtIns?: readonly OpenAICompatibleDialectDefinition[],
): OpenAICompatibleDialectRegistry {
  return new OpenAICompatibleDialectRegistry(builtIns);
}

const AZURE_UNIMPLEMENTED_CAPABILITIES: CapabilityDescriptor = Object.freeze(
  createEmptyCapabilityDescriptor(),
);

function applyStandardReasoningOptions(
  _request: ProviderRequest,
  options: ResolvedOpenAICompatibleProviderOptions,
  body: Record<string, unknown>,
): void {
  if (options.reasoningEffort !== undefined) {
    body.reasoning_effort = options.reasoningEffort;
  }
}

const STANDARD_MULTIMODAL_OPTIONS: OpenAIMultimodalValidationOptions = {
  allowToolResultAttachments: false,
  dialectLabel: "standard",
};

function createStandardDialectDefinition(): OpenAICompatibleDialectDefinition {
  return {
    id: OPENAI_COMPATIBLE_DEFAULT_DIALECT,
    createCapabilities(variant: OpenAICompatibleVariant): CapabilityDescriptor {
      return variant === "azure"
        ? AZURE_UNIMPLEMENTED_CAPABILITIES
        : OPENAI_COMPATIBLE_CAPABILITIES;
    },
    defaultStreamUsage: true,
    sendsStreamOptions: true,
    defaultMaxTokensField: "max_completion_tokens",
    validateCache: validateStandardCacheOptions,
    applyCache: ({ request, messages, sourceToWireIndex }) =>
      applyStandardCacheBreakpoints(request, messages, sourceToWireIndex),
    multimodal: STANDARD_MULTIMODAL_OPTIONS,
    applyReasoningOptions: applyStandardReasoningOptions,
  };
}

function createDeepSeekDialectDefinition(): OpenAICompatibleDialectDefinition {
  return {
    id: OPENAI_COMPATIBLE_DEEPSEEK_DIALECT,
    createCapabilities(variant: OpenAICompatibleVariant): CapabilityDescriptor {
      return variant === "azure"
        ? AZURE_UNIMPLEMENTED_CAPABILITIES
        : OPENAI_COMPATIBLE_DEEPSEEK_CAPABILITIES;
    },
    defaultStreamUsage: true,
    sendsStreamOptions: true,
    defaultMaxTokensField: "max_tokens",
    validateProviderOptions: validateDeepSeekProviderOptions,
    validateRequest: validateDeepSeekRequest,
    validateCache: validateStandardCacheOptions,
    applyCache: ({ request, messages, sourceToWireIndex }) =>
      applyStandardCacheBreakpoints(request, messages, sourceToWireIndex),
    multimodal: DEEPSEEK_MULTIMODAL_OPTIONS,
    applyReasoningOptions: applyDeepSeekReasoningOptions,
    mapAssistantReasoning: mapDeepSeekAssistantReasoning,
    createStreamReasoningHandler: createDeepSeekStreamReasoningHandler,
  };
}

function createOpenRouterDialectDefinition(): OpenAICompatibleDialectDefinition {
  return {
    id: OPENAI_COMPATIBLE_OPENROUTER_DIALECT,
    createCapabilities(variant: OpenAICompatibleVariant): CapabilityDescriptor {
      return variant === "azure"
        ? AZURE_UNIMPLEMENTED_CAPABILITIES
        : OPENAI_COMPATIBLE_OPENROUTER_CAPABILITIES;
    },
    defaultStreamUsage: true,
    sendsStreamOptions: false,
    defaultMaxTokensField: "max_completion_tokens",
    validateCache: validateOpenRouterCacheOptions,
    applyCache: ({ request, messages, sourceToWireIndex, tools }) =>
      applyOpenRouterCacheBreakpoints(
        request,
        messages,
        sourceToWireIndex,
        tools,
      ),
    multimodal: OPENROUTER_MULTIMODAL_OPTIONS,
    applyReasoningOptions: applyOpenRouterReasoningOptions,
    mapAssistantReasoning: mapOpenRouterAssistantReasoning,
    createStreamReasoningHandler: createOpenRouterStreamReasoningHandler,
  };
}
