import {
  type CapabilityDescriptor,
  type JsonObject,
  type ProviderOptionsValidationIssue,
  type ProviderOptionsValidationResult,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import { GOOGLE_GEMINI_CAPABILITIES } from "./capabilities.js";
import { GOOGLE_GEMINI_ADAPTER_ID } from "./constants.js";
import {
  type GoogleGeminiContent,
  type GoogleGeminiTextPart,
  mapGoogleGeminiMessages,
  validateGoogleGeminiMessages,
} from "./messages.js";
import { validateGoogleGeminiModelId } from "./models.js";

export interface GoogleGeminiPreflightContext {
  readonly capabilities?: CapabilityDescriptor;
  readonly adapterName?: string;
  readonly apiVersion?: string;
}

export interface GoogleGeminiGenerationConfig {
  readonly maxOutputTokens?: number;
}

export interface GoogleGeminiGenerateContentRequest {
  readonly contents: readonly GoogleGeminiContent[];
  readonly systemInstruction?: {
    readonly parts: readonly GoogleGeminiTextPart[];
  };
  readonly generationConfig?: GoogleGeminiGenerationConfig;
}

function validateGoogleGeminiProviderOptions(
  options: JsonObject,
): ProviderOptionsValidationResult {
  const issues: ProviderOptionsValidationIssue[] = [];
  for (const key of Object.keys(options)) {
    issues.push({
      path: key,
      message: `Unknown google-gemini provider option "${key}".`,
    });
  }
  return issues.length > 0 ? issues : undefined;
}

/**
 * Validates a normalized provider request against the Gemini text foundation
 * contract and fails with path-named issues before any I/O.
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

  if (request.temperature !== undefined) {
    issues.push({
      path: "temperature",
      message: "Google Gemini adapter does not support temperature.",
      code: "unsupported_capability",
    });
  }
  if (request.generation !== undefined) {
    issues.push({
      path: "generation",
      message: "Google Gemini adapter does not support generation options.",
      code: "unsupported_capability",
    });
  }
  if (request.n !== undefined) {
    issues.push({
      path: "n",
      message: "Google Gemini adapter does not support n.",
      code: "unsupported_capability",
    });
  }

  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

/**
 * Builds a Gemini GenerateContent request body for the text foundation. The
 * model is carried by the route, not the body.
 */
export function buildGoogleGeminiRequestBody(
  request: ProviderRequest,
  _context: GoogleGeminiPreflightContext = {},
): GoogleGeminiGenerateContentRequest {
  const body: {
    contents: readonly GoogleGeminiContent[];
    systemInstruction?: { readonly parts: readonly GoogleGeminiTextPart[] };
    generationConfig?: GoogleGeminiGenerationConfig;
  } = {
    contents: mapGoogleGeminiMessages(request.messages),
  };
  if (request.system !== undefined && request.system !== "") {
    body.systemInstruction = { parts: [{ text: request.system }] };
  }
  if (request.maxOutputTokens !== undefined) {
    body.generationConfig = { maxOutputTokens: request.maxOutputTokens };
  }
  return body;
}
