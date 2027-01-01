import {
  type CapabilityDescriptor,
  type JsonSchema,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import { validateGoogleGeminiCacheOptions } from "./caching.js";
import { GOOGLE_GEMINI_CAPABILITIES } from "./capabilities.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_DEFAULT_API_VERSION,
  MAX_GOOGLE_GEMINI_STOP_SEQUENCES,
} from "./constants.js";
import {
  type GoogleGeminiContent,
  mapGoogleGeminiMessages,
  validateGoogleGeminiMessages,
} from "./messages.js";
import { validateGoogleGeminiModelId } from "./models.js";
import {
  type GoogleGeminiSafetySetting,
  resolveGoogleGeminiProviderOptions,
  validateGoogleGeminiProviderOptions,
} from "./provider-options.js";
import {
  mapGoogleGeminiResponseFormat,
  validateGoogleGeminiResponseFormat,
} from "./structured.js";
import {
  type GoogleGeminiThinkingConfig,
  mapGoogleGeminiThinkingConfig,
  validateGoogleGeminiThinking,
} from "./thinking.js";
import {
  type GoogleGeminiTool,
  type GoogleGeminiToolConfig,
  mapGoogleGeminiToolConfig,
  mapGoogleGeminiTools,
  validateGoogleGeminiToolChoice,
  validateGoogleGeminiTools,
} from "./tools.js";

export interface GoogleGeminiPreflightContext {
  readonly capabilities?: CapabilityDescriptor;
  readonly adapterName?: string;
  readonly connection?: string;
  readonly apiVersion?: string;
  readonly baseURL?: string;
}

export interface GoogleGeminiGenerationConfig {
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly stopSequences?: readonly string[];
  readonly seed?: number;
  readonly responseMimeType?: "application/json";
  readonly responseJsonSchema?: JsonSchema;
  readonly thinkingConfig?: GoogleGeminiThinkingConfig;
}

export interface GoogleGeminiGenerateContentRequest {
  readonly contents: readonly GoogleGeminiContent[];
  readonly systemInstruction?: {
    readonly parts: readonly { readonly text: string }[];
  };
  readonly tools?: readonly GoogleGeminiTool[];
  readonly toolConfig?: GoogleGeminiToolConfig;
  readonly cachedContent?: string;
  readonly generationConfig?: GoogleGeminiGenerationConfig;
  readonly safetySettings?: readonly GoogleGeminiSafetySetting[];
  readonly [field: string]: unknown;
}

/**
 * Validates a normalized provider request against the Gemini request
 * boundary and fails with path-named issues before any I/O.
 */
export function preflightGoogleGeminiRequest(
  request: ProviderRequest,
  context: GoogleGeminiPreflightContext = {},
): void {
  const adapterName = context.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID;
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  const result = validateProviderRequest(request, {
    adapter: adapterName,
    capabilities,
    validateProviderOptions: validateGoogleGeminiProviderOptions,
  });
  const issues: ProviderValidationIssue[] = result.ok ? [] : [...result.issues];

  issues.push(...validateGoogleGeminiModelId(request.model));
  issues.push(...validateGoogleGeminiMessages(request.messages));
  issues.push(...validateGoogleGeminiTools(request.tools));
  issues.push(...validateGoogleGeminiToolChoice(request));

  if (request.parallelToolCalls === false) {
    issues.push({
      path: "parallelToolCalls",
      message:
        "Google Gemini cannot disable parallel function calls; omit parallelToolCalls or set it to true.",
      code: "unsupported_capability",
    });
  }

  issues.push(...validateGoogleGeminiThinking(request, adapterName));
  issues.push(...validateGoogleGeminiCacheOptions(request, adapterName));
  const stopSequences = request.generation?.stop;
  if (
    Array.isArray(stopSequences) &&
    stopSequences.length > MAX_GOOGLE_GEMINI_STOP_SEQUENCES
  ) {
    issues.push({
      path: "generation.stop",
      message: `Google Gemini supports at most ${MAX_GOOGLE_GEMINI_STOP_SEQUENCES} stop sequences.`,
      code: "invalid_request",
    });
  }
  if (request.n !== undefined) {
    issues.push({
      path: "n",
      message:
        "Google Gemini adapter does not support n; it generates exactly one candidate.",
      code: "unsupported_capability",
    });
  }
  issues.push(...validateGoogleGeminiResponseFormat(request.responseFormat));

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

function buildGoogleGeminiGenerationConfig(
  request: ProviderRequest,
  adapterName: string,
): GoogleGeminiGenerationConfig | undefined {
  const config: {
    temperature?: number;
    topP?: number;
    topK?: number;
    maxOutputTokens?: number;
    stopSequences?: readonly string[];
    seed?: number;
    responseMimeType?: "application/json";
    responseJsonSchema?: JsonSchema;
    thinkingConfig?: GoogleGeminiThinkingConfig;
  } = {};

  if (request.maxOutputTokens !== undefined) {
    config.maxOutputTokens = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    config.temperature = request.temperature;
  }
  if (request.generation?.topP !== undefined) {
    config.topP = request.generation.topP;
  }
  if (request.generation?.topK !== undefined) {
    config.topK = request.generation.topK;
  }
  if (request.generation?.stop !== undefined) {
    config.stopSequences = [...request.generation.stop];
  }
  if (request.generation?.seed !== undefined) {
    config.seed = request.generation.seed;
  }
  const responseFormat = mapGoogleGeminiResponseFormat(request.responseFormat);
  if (responseFormat.responseMimeType !== undefined) {
    config.responseMimeType = responseFormat.responseMimeType;
  }
  if (responseFormat.responseJsonSchema !== undefined) {
    config.responseJsonSchema = responseFormat.responseJsonSchema;
  }
  const thinkingConfig = mapGoogleGeminiThinkingConfig(request, adapterName);
  if (thinkingConfig !== undefined) {
    config.thinkingConfig = thinkingConfig;
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Builds a Gemini GenerateContent request body: validate/map history, system
 * instruction, deterministic generation config, structured output (caller
 * schema verbatim), top-level safety settings, and validated vendor fields.
 * The model is carried by the route, not the body.
 */
export function buildGoogleGeminiRequestBody(
  request: ProviderRequest,
  context: GoogleGeminiPreflightContext = {},
): GoogleGeminiGenerateContentRequest {
  const adapterName = context.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID;
  const options = resolveGoogleGeminiProviderOptions(
    request.providerOptions,
    adapterName,
  );
  const body: Record<string, unknown> = {
    contents: mapGoogleGeminiMessages(request.messages, {
      target: {
        adapter: adapterName,
        model: request.model,
        connection: context.connection ?? adapterName,
        apiVersion: context.apiVersion ?? GOOGLE_GEMINI_DEFAULT_API_VERSION,
      },
      ...(context.baseURL !== undefined ? { baseURL: context.baseURL } : {}),
    }),
  };
  if (options.cachedContent !== undefined) {
    body.cachedContent = options.cachedContent;
  } else {
    if (request.system !== undefined && request.system !== "") {
      body.systemInstruction = { parts: [{ text: request.system }] };
    }
    const mappedTools = mapGoogleGeminiTools(request.tools);
    if (mappedTools.length > 0) {
      body.tools = mappedTools;
    }
    const toolConfig = mapGoogleGeminiToolConfig(
      request,
      mappedTools.length > 0,
    );
    if (toolConfig !== undefined) {
      body.toolConfig = toolConfig;
    }
  }
  const generationConfig = buildGoogleGeminiGenerationConfig(
    request,
    adapterName,
  );
  if (generationConfig !== undefined) {
    body.generationConfig = generationConfig;
  }
  if (options.safetySettings !== undefined) {
    body.safetySettings = options.safetySettings;
  }
  if (options.vendorFields !== undefined) {
    Object.assign(body, options.vendorFields);
  }
  return body as GoogleGeminiGenerateContentRequest;
}
