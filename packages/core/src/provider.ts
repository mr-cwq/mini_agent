import { createHash } from "node:crypto";
import { z } from "zod";
import { ConfigError, errorMessage, MiniAgentError } from "./errors.js";
import type { ProviderEvent } from "./events.js";
import {
  CAPABILITY_FINGERPRINT_PATTERN,
  type CacheOptions,
  type CapabilityDescriptor,
  type CapabilityOverrides,
  capabilityDescriptorSchema,
  capabilityOverridesSchema,
  findInvalidJsonValue,
  formatZodIssues,
  type GenerationOptions,
  type JsonObject,
  type ProviderIdentity,
  type ProviderOptions,
  providerIdentitySchema,
  providerRequestOptionsSchema,
  type ResponseFormat,
  type ToolChoice,
} from "./provider-schemas.js";

export { CAPABILITY_FINGERPRINT_PATTERN };

import type { Message, ToolDefinition } from "./types.js";

export interface ProviderRequest {
  model: string;
  system?: string;
  messages: Message[];
  tools: ToolDefinition[];
  /** Existing flat sampling temperature. */
  temperature?: number;
  /** Existing flat output-token limit. */
  maxOutputTokens?: number;
  /** Optional single-choice count. Values greater than 1 fail preflight. */
  n?: number;
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  responseFormat?: ResponseFormat;
  /** Adapter-keyed JSON options; foreign adapter keys are ignored. */
  providerOptions?: ProviderOptions;
  generation?: GenerationOptions;
  cache?: CacheOptions;
  signal?: AbortSignal;
}

/** Optional hook that prepares a request before it reaches a provider adapter. */
export type ProviderRequestPreparer = (
  request: ProviderRequest,
) => ProviderRequest | Promise<ProviderRequest>;

export interface LLMProvider {
  readonly name: string;
  /**
   * Optional connection scope used when core projects opaque metadata for a
   * provider without a request-preparation hook; defaults to `name`.
   */
  readonly connection?: string;
  /** Effective capability descriptor when the provider declares one. */
  readonly capabilities?: CapabilityDescriptor;
  /**
   * Optional request-preparation hook. Providers without it keep the core's
   * default foreign-metadata projection. A wrapper that implements it receives
   * the request with unprojected conversation messages and returns the final
   * request, typically rewriting `model` and projecting messages for the
   * selected adapter and model.
   */
  prepareRequest?: ProviderRequestPreparer;
  stream(request: ProviderRequest): AsyncIterable<ProviderEvent>;
}

/**
 * Invokes a provider's optional request-preparation hook. Providers without a
 * hook receive the request unchanged.
 */
export async function prepareProviderRequest(
  provider: LLMProvider,
  request: ProviderRequest,
): Promise<ProviderRequest> {
  if (provider.prepareRequest === undefined) {
    return request;
  }
  return provider.prepareRequest(request);
}

/** One request preflight failure. */
export interface ProviderValidationIssue {
  /** Dot-separated path into the request, capability descriptor, or options. */
  path: string;
  message: string;
  /** Stable machine-readable reason: `invalid_request`, `invalid_cache`, etc. */
  code: string;
}

export type ProviderRequestValidationResult =
  | { ok: true; request: ProviderRequest }
  | { ok: false; issues: ProviderValidationIssue[] };

export type CapabilityDescriptorValidationResult =
  | { ok: true; descriptor: CapabilityDescriptor }
  | { ok: false; issues: ProviderValidationIssue[] };

/** One adapter-specific providerOptions issue with a path relative to its adapter entry. */
export interface ProviderOptionsValidationIssue {
  /** Dot-separated path relative to `providerOptions.<adapter>`, when known. */
  readonly path?: string;
  readonly message: string;
}

export type ProviderOptionsValidationResult =
  | undefined
  | string
  | ProviderOptionsValidationIssue
  | readonly (string | ProviderOptionsValidationIssue)[];

/** Adapter-specific validation for the receiving adapter's providerOptions entry. */
export type ProviderOptionsValidator = (
  options: JsonObject,
  adapter: string,
) => ProviderOptionsValidationResult;

export interface ProviderRequestPreflightOptions {
  /**
   * Adapter that will receive the request. When set, only this adapter's
   * `providerOptions` entry is validated and foreign adapter keys are ignored.
   */
  adapter?: string;
  /**
   * Effective capability descriptor. When set, request options that require
   * unsupported capabilities fail preflight instead of being dropped.
   */
  capabilities?: CapabilityDescriptor;
  /**
   * Optional adapter validator for its own `providerOptions` entry. Return a
   * message/list of messages or throw to reject unknown/invalid adapter keys.
   */
  validateProviderOptions?: ProviderOptionsValidator;
}

export class ProviderRequestError extends MiniAgentError {
  readonly issues: readonly ProviderValidationIssue[];

  constructor(issues: readonly ProviderValidationIssue[]) {
    super(
      `Provider request failed preflight: ${issues
        .map((issue) => `${issue.path || "(request)"}: ${issue.message}`)
        .join("; ")}`,
    );
    this.issues = [...issues];
  }
}

// Keep providerOptions raw during shape validation so foreign adapter keys can
// be ignored before own-entry JSON validation runs.
const providerRequestShapeSchema = z.strictObject({
  ...providerRequestOptionsSchema.shape,
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
  signal: z.unknown().optional(),
});

/**
 * Validates request options and preflight requirements without performing I/O.
 *
 * Checks runtime option shapes, single-choice `n`, cache breakpoint rules,
 * adapter-keyed providerOptions JSON (foreign keys ignored), and required
 * capabilities when a descriptor is supplied.
 */
export function validateProviderRequest(
  request: ProviderRequest,
  options: ProviderRequestPreflightOptions = {},
): ProviderRequestValidationResult {
  const issues: ProviderValidationIssue[] = [];
  const parsed = providerRequestShapeSchema.safeParse(request);
  if (!parsed.success) {
    issues.push(...zodIssues(parsed.error.issues, "invalid_request"));
    return { ok: false, issues };
  }

  const raw = request as unknown as Record<string, unknown>;
  if (raw.providerOptions !== undefined) {
    validateProviderOptionsEntry(raw.providerOptions, options, issues);
  }

  validateCacheOptions(request, issues);

  if (options.capabilities) {
    validateRequestCapabilities(request, options.capabilities, issues);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, request };
}

/** Validates a request and throws `ProviderRequestError` on preflight failure. */
export function preflightProviderRequest(
  request: ProviderRequest,
  options: ProviderRequestPreflightOptions = {},
): ProviderRequest {
  const result = validateProviderRequest(request, options);
  if (!result.ok) {
    throw new ProviderRequestError(result.issues);
  }
  return result.request;
}

function validateCacheOptions(
  request: ProviderRequest,
  issues: ProviderValidationIssue[],
): void {
  const cache = request.cache;
  if (!cache) {
    return;
  }

  const breakpoints = cache.breakpoints;
  if (cache.mode === "explicit") {
    if (!breakpoints || breakpoints.length === 0) {
      issues.push({
        path: "cache.breakpoints",
        message: 'Cache mode "explicit" requires at least one breakpoint.',
        code: "invalid_cache",
      });
    }
  } else if (breakpoints !== undefined) {
    issues.push({
      path: "cache.breakpoints",
      message: `Cache breakpoints are only valid with mode "explicit", not "${cache.mode}".`,
      code: "invalid_cache",
    });
  }

  for (const [index, breakpoint] of (breakpoints ?? []).entries()) {
    const path = `cache.breakpoints.${index}`;

    if (breakpoint.target === "system") {
      if (breakpoint.index !== undefined) {
        issues.push({
          path: `${path}.index`,
          message: "System cache breakpoints must not specify an index.",
          code: "invalid_cache",
        });
      }
      continue;
    }

    if (breakpoint.index === undefined) {
      issues.push({
        path: `${path}.index`,
        message: `${breakpoint.target === "message" ? "Message" : "Tool"} cache breakpoints require an index.`,
        code: "invalid_cache",
      });
      continue;
    }

    const limit =
      breakpoint.target === "message"
        ? request.messages.length
        : request.tools.length;
    if (breakpoint.index < 0 || breakpoint.index >= limit) {
      issues.push({
        path: `${path}.index`,
        message: `${breakpoint.target === "message" ? "Message" : "Tool"} breakpoint index ${breakpoint.index} is out of range (available: ${limit}).`,
        code: "invalid_cache",
      });
    }
  }
}

function validateRequestCapabilities(
  request: ProviderRequest,
  capabilities: CapabilityDescriptor,
  issues: ProviderValidationIssue[],
): void {
  if (request.tools.length > 0 && !capabilities.tools) {
    issues.push({
      path: "tools",
      message: 'Request includes tools, but capability "tools" is unsupported.',
      code: "unsupported_capability",
    });
  }

  if (request.toolChoice !== undefined && !capabilities.toolChoice) {
    issues.push({
      path: "toolChoice",
      message:
        'Request sets toolChoice, but capability "toolChoice" is unsupported.',
      code: "unsupported_capability",
    });
  }

  if (request.parallelToolCalls === true && !capabilities.parallelToolCalls) {
    issues.push({
      path: "parallelToolCalls",
      message:
        'Request enables parallelToolCalls, but capability "parallelToolCalls" is unsupported.',
      code: "unsupported_capability",
    });
  }

  if (
    request.responseFormat !== undefined &&
    request.responseFormat !== "text" &&
    !capabilities.structuredOutput
  ) {
    issues.push({
      path: "responseFormat",
      message:
        'Request asks for structured output, but capability "structuredOutput" is unsupported.',
      code: "unsupported_capability",
    });
  }

  if (
    request.generation?.reasoning !== undefined &&
    !isCapabilitySupported(capabilities, "reasoning")
  ) {
    issues.push({
      path: "generation.reasoning",
      message:
        'Request asks for reasoning generation options, but capability "reasoning" is unsupported.',
      code: "unsupported_capability",
    });
  }

  if (request.cache?.mode === "auto" && !capabilities.promptCaching.auto) {
    issues.push({
      path: "cache",
      message:
        'Request asks for automatic prompt caching, but capability "promptCaching.auto" is unsupported.',
      code: "unsupported_capability",
    });
  }

  if (
    request.cache?.mode === "explicit" &&
    !capabilities.promptCaching.explicitBreakpoints
  ) {
    issues.push({
      path: "cache",
      message:
        'Request asks for explicit prompt caching, but capability "promptCaching.explicitBreakpoints" is unsupported.',
      code: "unsupported_capability",
    });
  }

  const requiredModalities = collectRequiredInputModalities(request.messages);
  for (const modality of requiredModalities) {
    if (!capabilities.inputModalities[modality]) {
      issues.push({
        path: `inputModalities.${modality}`,
        message: `Request includes ${modality} input, but capability "inputModalities.${modality}" is unsupported.`,
        code: "unsupported_capability",
      });
    }
  }
}

export const REQUEST_INPUT_MODALITIES = ["image", "document", "audio"] as const;

export type RequestInputModality = (typeof REQUEST_INPUT_MODALITIES)[number];

/**
 * Collects media input modalities referenced by message parts and tool-result
 * attachments, ignoring malformed raw shapes and deduplicating in encounter
 * order.
 */
export function collectRequiredInputModalities(
  messages: unknown,
): readonly RequestInputModality[] {
  if (!Array.isArray(messages)) {
    return [];
  }
  const found = new Set<RequestInputModality>();
  for (const message of messages) {
    if (!isPlainRecord(message) || !Array.isArray(message.parts)) {
      continue;
    }
    for (const part of message.parts) {
      if (!isPlainRecord(part) || typeof part.type !== "string") {
        continue;
      }
      if (isMediaPartType(part.type)) {
        found.add(part.type);
      }
      if (part.type === "tool_result" && Array.isArray(part.attachments)) {
        for (const attachment of part.attachments) {
          if (
            isPlainRecord(attachment) &&
            typeof attachment.type === "string" &&
            isMediaPartType(attachment.type)
          ) {
            found.add(attachment.type);
          }
        }
      }
    }
  }
  return [...found];
}

function isMediaPartType(value: string): value is RequestInputModality {
  return value === "image" || value === "document" || value === "audio";
}

function validateProviderOptionsEntry(
  raw: unknown,
  options: ProviderRequestPreflightOptions,
  issues: ProviderValidationIssue[],
): void {
  if (!isPlainRecord(raw)) {
    issues.push({
      path: "providerOptions",
      message: "providerOptions must be an object keyed by adapter id.",
      code: "invalid_provider_options",
    });
    return;
  }

  if (options.adapter !== undefined) {
    if (Object.hasOwn(raw, options.adapter)) {
      validateOwnProviderOptions(
        options.adapter,
        raw[options.adapter],
        options,
        issues,
      );
    }
    return;
  }

  for (const [adapter, value] of Object.entries(raw)) {
    validateOwnProviderOptions(adapter, value, options, issues);
  }
}

function validateOwnProviderOptions(
  adapter: string,
  value: unknown,
  options: ProviderRequestPreflightOptions,
  issues: ProviderValidationIssue[],
): void {
  const path = `providerOptions.${adapter}`;

  if (!isPlainRecord(value)) {
    issues.push({
      path,
      message: `Provider options for "${adapter}" must be a JSON object.`,
      code: "invalid_provider_options",
    });
    return;
  }

  const jsonError = findInvalidJsonValue(value);
  if (jsonError !== undefined) {
    issues.push({
      path,
      message: `Provider options for "${adapter}" are not valid JSON: ${jsonError}.`,
      code: "invalid_provider_options",
    });
    return;
  }

  if (!options.validateProviderOptions) {
    return;
  }

  try {
    const result = options.validateProviderOptions(
      value as JsonObject,
      adapter,
    );
    if (result === undefined) {
      return;
    }
    const entries = Array.isArray(result) ? result : [result];
    for (const entry of entries) {
      if (typeof entry === "string") {
        if (entry.length > 0) {
          issues.push({
            path,
            message: entry,
            code: "invalid_provider_options",
          });
        }
        continue;
      }
      if (entry === undefined || entry === null) {
        continue;
      }
      const relativePath = entry.path?.trim();
      issues.push({
        path:
          relativePath !== undefined && relativePath !== ""
            ? `${path}.${relativePath}`
            : path,
        message: entry.message,
        code: "invalid_provider_options",
      });
    }
  } catch (error) {
    issues.push({
      path,
      message: errorMessage(error),
      code: "invalid_provider_options",
    });
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function zodIssues(
  issues: readonly z.ZodIssue[],
  code: string,
): ProviderValidationIssue[] {
  const output: ProviderValidationIssue[] = [];
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        output.push({
          path: String(key),
          message: `Unrecognized request option "${String(key)}".`,
          code,
        });
      }
      continue;
    }
    output.push({
      path: issue.path.map((part) => String(part)).join("."),
      message: issue.message,
      code,
    });
  }
  return output;
}

export interface CapabilityLayers {
  adapterDefaults?: CapabilityOverrides;
  modelMetadata?: CapabilityOverrides;
  profileOverrides?: CapabilityOverrides;
}

/** Which layer determined an effective capability value. */
export type CapabilitySource = "adapter" | "model" | "profile";

export interface ResolvedCapabilityDescriptor {
  capabilities: CapabilityDescriptor;
  /** Leaf path (for example `tools`, `reasoning.blocks`) to its source layer. */
  sources: Record<string, CapabilitySource>;
}

/** Creates a capability descriptor with every well-known capability false. */
export function createEmptyCapabilityDescriptor(): CapabilityDescriptor {
  return {
    streaming: false,
    tools: false,
    toolChoice: false,
    parallelToolCalls: false,
    structuredOutput: false,
    reasoning: { blocks: false, signatures: false, summaries: false },
    inputModalities: {
      text: false,
      image: false,
      document: false,
      audio: false,
    },
    citations: false,
    promptCaching: { auto: false, explicitBreakpoints: false },
    embeddings: false,
    batch: false,
    modelListing: false,
    tokenCounting: { provider: false, estimated: false },
    usageDetails: {
      cacheRead: false,
      cacheWrite: false,
      reasoningTokens: false,
    },
  };
}

/**
 * Resolves adapter defaults < model metadata < profile overrides.
 *
 * Model metadata may enable or disable adapter capabilities. Profile overrides
 * only narrow or confirm the result of earlier layers: `false` disables a
 * capability and `true` keeps an already-enabled capability enabled, but
 * `true` never enables a capability that earlier layers did not declare.
 * Unknown capabilities default to false.
 */
export function resolveCapabilities(
  layers: CapabilityLayers = {},
): CapabilityDescriptor {
  return resolveCapabilitiesWithSources(layers).capabilities;
}

/** Resolves capabilities and reports the layer that determined each value. */
export function resolveCapabilitiesWithSources(
  layers: CapabilityLayers = {},
): ResolvedCapabilityDescriptor {
  const target = createEmptyCapabilityDescriptor();
  const sources: Record<string, CapabilitySource> = {};

  applyCapabilityLayer(
    target,
    sources,
    parseCapabilityOverrides(layers.adapterDefaults),
    "adapter",
    false,
  );
  applyCapabilityLayer(
    target,
    sources,
    parseCapabilityOverrides(layers.modelMetadata),
    "model",
    false,
  );
  applyCapabilityLayer(
    target,
    sources,
    parseCapabilityOverrides(layers.profileOverrides),
    "profile",
    true,
  );

  if (target.extras && Object.keys(target.extras).length === 0) {
    delete target.extras;
  }

  return { capabilities: target, sources };
}

function parseCapabilityOverrides(
  layer: CapabilityOverrides | undefined,
): CapabilityOverrides {
  if (layer === undefined) {
    return {};
  }
  const parsed = capabilityOverridesSchema.safeParse(layer);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const path = issue.path.map((part) => String(part)).join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    throw new ConfigError(`Invalid capability overrides: ${details}`);
  }
  return parsed.data;
}

function applyCapabilityLayer(
  target: CapabilityDescriptor,
  sources: Record<string, CapabilitySource>,
  layer: CapabilityOverrides,
  source: CapabilitySource,
  narrowOnly: boolean,
): void {
  const setBoolean = (
    path: string,
    current: boolean,
    next: boolean | undefined,
  ): boolean => {
    if (next === undefined) {
      return current;
    }
    if (narrowOnly) {
      if (!next) {
        sources[path] = source;
        return false;
      }
      if (current) {
        sources[path] = source;
        return true;
      }
      return current;
    }
    sources[path] = source;
    return next;
  };

  target.streaming = setBoolean("streaming", target.streaming, layer.streaming);
  target.tools = setBoolean("tools", target.tools, layer.tools);
  target.toolChoice = setBoolean(
    "toolChoice",
    target.toolChoice,
    layer.toolChoice,
  );
  target.parallelToolCalls = setBoolean(
    "parallelToolCalls",
    target.parallelToolCalls,
    layer.parallelToolCalls,
  );
  target.structuredOutput = setBoolean(
    "structuredOutput",
    target.structuredOutput,
    layer.structuredOutput,
  );

  if (layer.reasoning) {
    target.reasoning.blocks = setBoolean(
      "reasoning.blocks",
      target.reasoning.blocks,
      layer.reasoning.blocks,
    );
    target.reasoning.signatures = setBoolean(
      "reasoning.signatures",
      target.reasoning.signatures,
      layer.reasoning.signatures,
    );
    target.reasoning.summaries = setBoolean(
      "reasoning.summaries",
      target.reasoning.summaries,
      layer.reasoning.summaries,
    );
  }

  if (layer.inputModalities) {
    target.inputModalities.text = setBoolean(
      "inputModalities.text",
      target.inputModalities.text,
      layer.inputModalities.text,
    );
    target.inputModalities.image = setBoolean(
      "inputModalities.image",
      target.inputModalities.image,
      layer.inputModalities.image,
    );
    target.inputModalities.document = setBoolean(
      "inputModalities.document",
      target.inputModalities.document,
      layer.inputModalities.document,
    );
    target.inputModalities.audio = setBoolean(
      "inputModalities.audio",
      target.inputModalities.audio,
      layer.inputModalities.audio,
    );
  }

  target.citations = setBoolean("citations", target.citations, layer.citations);

  if (layer.promptCaching) {
    target.promptCaching.auto = setBoolean(
      "promptCaching.auto",
      target.promptCaching.auto,
      layer.promptCaching.auto,
    );
    target.promptCaching.explicitBreakpoints = setBoolean(
      "promptCaching.explicitBreakpoints",
      target.promptCaching.explicitBreakpoints,
      layer.promptCaching.explicitBreakpoints,
    );
  }

  target.embeddings = setBoolean(
    "embeddings",
    target.embeddings,
    layer.embeddings,
  );
  target.batch = setBoolean("batch", target.batch, layer.batch);
  target.modelListing = setBoolean(
    "modelListing",
    target.modelListing,
    layer.modelListing,
  );

  if (layer.tokenCounting) {
    target.tokenCounting.provider = setBoolean(
      "tokenCounting.provider",
      target.tokenCounting.provider,
      layer.tokenCounting.provider,
    );
    target.tokenCounting.estimated = setBoolean(
      "tokenCounting.estimated",
      target.tokenCounting.estimated,
      layer.tokenCounting.estimated,
    );
  }

  if (layer.usageDetails) {
    target.usageDetails.cacheRead = setBoolean(
      "usageDetails.cacheRead",
      target.usageDetails.cacheRead,
      layer.usageDetails.cacheRead,
    );
    target.usageDetails.cacheWrite = setBoolean(
      "usageDetails.cacheWrite",
      target.usageDetails.cacheWrite,
      layer.usageDetails.cacheWrite,
    );
    target.usageDetails.reasoningTokens = setBoolean(
      "usageDetails.reasoningTokens",
      target.usageDetails.reasoningTokens,
      layer.usageDetails.reasoningTokens,
    );
  }

  if (layer.extras) {
    for (const [key, value] of Object.entries(layer.extras)) {
      const path = `extras.${key}`;
      if (narrowOnly) {
        if (!value) {
          if (!target.extras) {
            target.extras = {};
          }
          target.extras[key] = false;
          sources[path] = source;
        } else if (target.extras?.[key] === true) {
          target.extras[key] = true;
          sources[path] = source;
        }
      } else {
        if (!target.extras) {
          target.extras = {};
        }
        target.extras[key] = value;
        sources[path] = source;
      }
    }
  }
}

/** Names recognized by generic required-capability checks. */
export const WELL_KNOWN_CAPABILITIES = [
  "streaming",
  "tools",
  "toolChoice",
  "parallelToolCalls",
  "structuredOutput",
  "reasoning",
  "reasoning.blocks",
  "reasoning.signatures",
  "reasoning.summaries",
  "input.text",
  "input.image",
  "input.document",
  "input.audio",
  "citations",
  "promptCaching",
  "promptCaching.auto",
  "promptCaching.explicitBreakpoints",
  "embeddings",
  "batch",
  "modelListing",
  "tokenCounting",
  "tokenCounting.provider",
  "tokenCounting.estimated",
  "usage.cacheRead",
  "usage.cacheWrite",
  "usage.reasoningTokens",
] as const;

export type WellKnownCapabilityName = (typeof WELL_KNOWN_CAPABILITIES)[number];

const CAPABILITY_EVALUATORS: Record<
  string,
  (descriptor: CapabilityDescriptor) => boolean
> = {
  streaming: (descriptor) => descriptor.streaming,
  tools: (descriptor) => descriptor.tools,
  toolChoice: (descriptor) => descriptor.toolChoice,
  parallelToolCalls: (descriptor) => descriptor.parallelToolCalls,
  structuredOutput: (descriptor) => descriptor.structuredOutput,
  reasoning: (descriptor) =>
    descriptor.reasoning.blocks ||
    descriptor.reasoning.signatures ||
    descriptor.reasoning.summaries,
  "reasoning.blocks": (descriptor) => descriptor.reasoning.blocks,
  "reasoning.signatures": (descriptor) => descriptor.reasoning.signatures,
  "reasoning.summaries": (descriptor) => descriptor.reasoning.summaries,
  "input.text": (descriptor) => descriptor.inputModalities.text,
  "input.image": (descriptor) => descriptor.inputModalities.image,
  "input.document": (descriptor) => descriptor.inputModalities.document,
  "input.audio": (descriptor) => descriptor.inputModalities.audio,
  "inputModalities.text": (descriptor) => descriptor.inputModalities.text,
  "inputModalities.image": (descriptor) => descriptor.inputModalities.image,
  "inputModalities.document": (descriptor) =>
    descriptor.inputModalities.document,
  "inputModalities.audio": (descriptor) => descriptor.inputModalities.audio,
  text: (descriptor) => descriptor.inputModalities.text,
  image: (descriptor) => descriptor.inputModalities.image,
  document: (descriptor) => descriptor.inputModalities.document,
  audio: (descriptor) => descriptor.inputModalities.audio,
  citations: (descriptor) => descriptor.citations,
  promptCaching: (descriptor) =>
    descriptor.promptCaching.auto ||
    descriptor.promptCaching.explicitBreakpoints,
  "promptCaching.auto": (descriptor) => descriptor.promptCaching.auto,
  "promptCaching.explicitBreakpoints": (descriptor) =>
    descriptor.promptCaching.explicitBreakpoints,
  embeddings: (descriptor) => descriptor.embeddings,
  batch: (descriptor) => descriptor.batch,
  modelListing: (descriptor) => descriptor.modelListing,
  tokenCounting: (descriptor) =>
    descriptor.tokenCounting.provider || descriptor.tokenCounting.estimated,
  "tokenCounting.provider": (descriptor) => descriptor.tokenCounting.provider,
  "tokenCounting.estimated": (descriptor) => descriptor.tokenCounting.estimated,
  "usage.cacheRead": (descriptor) => descriptor.usageDetails.cacheRead,
  "usage.cacheWrite": (descriptor) => descriptor.usageDetails.cacheWrite,
  "usage.reasoningTokens": (descriptor) =>
    descriptor.usageDetails.reasoningTokens,
  "usageDetails.cacheRead": (descriptor) => descriptor.usageDetails.cacheRead,
  "usageDetails.cacheWrite": (descriptor) => descriptor.usageDetails.cacheWrite,
  "usageDetails.reasoningTokens": (descriptor) =>
    descriptor.usageDetails.reasoningTokens,
};

/**
 * Checks a well-known capability name against an effective descriptor.
 * Unknown names (including adapter extras) are treated as unsupported.
 */
export function isCapabilitySupported(
  descriptor: CapabilityDescriptor,
  capability: string,
): boolean {
  if (!Object.hasOwn(CAPABILITY_EVALUATORS, capability)) {
    return false;
  }
  const evaluate = CAPABILITY_EVALUATORS[capability];
  return evaluate ? evaluate(descriptor) : false;
}

/** Returns the required capability names not satisfied by the descriptor. */
export function missingCapabilities(
  descriptor: CapabilityDescriptor,
  required: readonly string[],
): string[] {
  return required.filter(
    (capability) => !isCapabilitySupported(descriptor, capability),
  );
}

/** True when every required well-known capability is supported. */
export function satisfiesCapabilities(
  descriptor: CapabilityDescriptor,
  required: readonly string[],
): boolean {
  return missingCapabilities(descriptor, required).length === 0;
}

export type CapabilityRequirementValidationResult =
  | { ok: true }
  | {
      ok: false;
      missing: string[];
      issues: ProviderValidationIssue[];
    };

/**
 * Required-capability preflight check. Unknown capability names count as
 * unsupported and are reported alongside well-known unsupported names.
 */
export function validateCapabilityRequirements(
  descriptor: CapabilityDescriptor,
  required: readonly string[],
): CapabilityRequirementValidationResult {
  const missing = missingCapabilities(descriptor, required);
  if (missing.length === 0) {
    return { ok: true };
  }
  return {
    ok: false,
    missing,
    issues: missing.map((capability) => ({
      path: capability,
      message: `Required capability "${capability}" is unsupported.`,
      code: "unsupported_capability",
    })),
  };
}

export function validateCapabilityDescriptor(
  value: unknown,
): CapabilityDescriptorValidationResult {
  const parsed = capabilityDescriptorSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      issues: zodIssues(parsed.error.issues, "invalid_capability"),
    };
  }
  return { ok: true, descriptor: parsed.data };
}

export interface CapabilityFingerprintInput {
  adapter: string;
  model: string;
  capabilities: CapabilityDescriptor;
}

export const CAPABILITY_FINGERPRINT_VERSION = 1;

export function isCapabilityFingerprint(value: unknown): value is string {
  return (
    typeof value === "string" && CAPABILITY_FINGERPRINT_PATTERN.test(value)
  );
}

/**
 * Computes the deterministic capability fingerprint used by provider identity
 * and session resume validation.
 *
 * Format: `cf1-<64 lowercase hex SHA-256>`.
 * Input: UTF-8 canonical JSON (object keys sorted lexicographically at every
 * level) of `{ version: 1, adapter, model, capabilities }`. `capabilities` is
 * the effective descriptor with missing well-known flags normalized to false
 * and extras sorted by the canonical encoder. Adapter extras are included;
 * source/provenance metadata is not.
 */
export function computeCapabilityFingerprint(
  input: CapabilityFingerprintInput,
): string {
  if (typeof input.adapter !== "string" || input.adapter.trim() === "") {
    throw new ConfigError(
      "Capability fingerprint requires a non-empty adapter id.",
    );
  }
  if (typeof input.model !== "string" || input.model.trim() === "") {
    throw new ConfigError(
      "Capability fingerprint requires a non-empty model id.",
    );
  }

  const capabilities = resolveCapabilities({
    adapterDefaults: input.capabilities,
  });
  const payload = canonicalJson({
    version: CAPABILITY_FINGERPRINT_VERSION,
    adapter: input.adapter,
    model: input.model,
    capabilities,
  });

  return `cf1-${createHash("sha256").update(payload, "utf8").digest("hex")}`;
}

export interface ProviderIdentityInput {
  connection: string;
  adapter: string;
  model: string;
  capabilities: CapabilityDescriptor;
}

/**
 * Builds a validated provider identity for persisted session records. The
 * capability fingerprint is computed from the adapter, model, and effective
 * capability descriptor.
 */
export function createProviderIdentity(
  input: ProviderIdentityInput,
): ProviderIdentity {
  const capabilityFingerprint = computeCapabilityFingerprint({
    adapter: input.adapter,
    model: input.model,
    capabilities: input.capabilities,
  });
  const parsed = providerIdentitySchema.safeParse({
    connection: input.connection,
    adapter: input.adapter,
    model: input.model,
    capabilityFingerprint,
  });
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid provider identity: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        sorted[key] = canonicalize(child);
      }
    }
    return sorted;
  }
  return value;
}
