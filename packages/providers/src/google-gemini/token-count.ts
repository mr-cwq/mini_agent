import {
  type ProviderRequest,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import type { ProviderAdapterTokenCountProviderContext } from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { GOOGLE_GEMINI_CAPABILITIES } from "./capabilities.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_DEFAULT_API_VERSION,
} from "./constants.js";
import type { GoogleGeminiFields } from "./fields.js";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";
import {
  mapGoogleGeminiMessages,
  validateGoogleGeminiMessages,
} from "./messages.js";
import {
  normalizeGoogleGeminiModelId,
  validateGoogleGeminiModelId,
} from "./models.js";
import {
  createGoogleGeminiHttpClient,
  createGoogleGeminiTransportMetadata,
} from "./operation-client.js";
import type { GoogleGeminiPreflightContext } from "./request.js";
import { mapGoogleGeminiTools, validateGoogleGeminiTools } from "./tools.js";

const TOKEN_COUNT_REQUEST_KEYS = new Set([
  "model",
  "system",
  "messages",
  "tools",
  "signal",
]);

function collectGoogleGeminiTokenCountIssues(
  request: ProviderTokenCountRequest,
  context: GoogleGeminiPreflightContext,
): ProviderValidationIssue[] {
  if (!isJsonRecord(request)) {
    return [
      {
        path: "request",
        message: "Token count request must be a JSON object.",
        code: "invalid_request",
      },
    ];
  }
  const issues: ProviderValidationIssue[] = [];
  for (const key of Object.keys(request)) {
    if (!TOKEN_COUNT_REQUEST_KEYS.has(key)) {
      issues.push({
        path: key,
        message: `Unrecognized token count request option "${key}".`,
        code: "invalid_request",
      });
    }
  }
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  if (!capabilities.tokenCounting.provider) {
    issues.push({
      path: "tokenCounting.provider",
      message: 'Token counting requires capability "tokenCounting.provider".',
      code: "unsupported_capability",
    });
  }

  const candidate: Record<string, unknown> = {};
  if (Object.hasOwn(request, "model")) {
    candidate.model = request.model;
  }
  if (request.system !== undefined) {
    candidate.system = request.system;
  }
  if (Object.hasOwn(request, "messages")) {
    candidate.messages = request.messages;
  }
  if (Object.hasOwn(request, "tools")) {
    candidate.tools = request.tools;
  }
  const result = validateProviderRequest(
    candidate as unknown as ProviderRequest,
    {
      adapter: context.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID,
      capabilities,
    },
  );
  if (!result.ok) {
    issues.push(...result.issues);
  }
  issues.push(...validateGoogleGeminiModelId(request.model));
  issues.push(...validateGoogleGeminiMessages(request.messages));
  issues.push(...validateGoogleGeminiTools(request.tools));
  return issues;
}

/**
 * Validates a provider-neutral token-count request against Gemini's
 * countTokens contract, including media and signature history, before any
 * credential or network I/O. Effective capability gating is applied first.
 */
export function preflightGoogleGeminiTokenCountRequest(
  request: ProviderTokenCountRequest,
  context: GoogleGeminiPreflightContext = {},
): void {
  const issues = collectGoogleGeminiTokenCountIssues(request, context);
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

/**
 * Builds the minimal Gemini CountTokens body using the shared content, media,
 * reasoning/signature, system, and tool request mapping. No generation,
 * streaming, cache, safety, or provider options are emitted.
 */
export function buildGoogleGeminiTokenCountRequestBody(
  request: ProviderTokenCountRequest,
  context: GoogleGeminiPreflightContext = {},
): Record<string, unknown> {
  const adapterName = context.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID;
  const apiVersion = context.apiVersion ?? GOOGLE_GEMINI_DEFAULT_API_VERSION;
  const generateContentRequest: Record<string, unknown> = {
    contents: mapGoogleGeminiMessages(request.messages, {
      target: {
        adapter: adapterName,
        model: request.model,
        connection: context.connection ?? adapterName,
        apiVersion,
      },
      ...(context.baseURL !== undefined ? { baseURL: context.baseURL } : {}),
    }),
  };
  if (request.system !== undefined && request.system !== "") {
    generateContentRequest.systemInstruction = {
      parts: [{ text: request.system }],
    };
  }
  const tools = mapGoogleGeminiTools(request.tools);
  if (tools.length > 0) {
    generateContentRequest.tools = tools;
  }
  return { generateContentRequest };
}

/**
 * Parses a Gemini countTokens response. Unknown additive fields are ignored;
 * missing or malformed `totalTokens` fails closed as a sanitized non-retryable
 * protocol error without echoing response data.
 */
export function parseGoogleGeminiTokenCountResponse(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderTokenCountResult {
  if (!isJsonRecord(payload)) {
    throw createProtocolError(
      "Provider token count response must be a JSON object.",
      metadata,
    );
  }
  const totalTokens = payload.totalTokens;
  if (!isNonNegativeSafeInteger(totalTokens)) {
    throw createProtocolError(
      "Provider token count response contained an invalid totalTokens field.",
      metadata,
    );
  }
  return { inputTokens: totalTokens, source: "provider" };
}

/**
 * Counts tokens through `POST /{apiVersion}/models/{model}:countTokens` after
 * request and effective capability preflight. Credential, auth, and connection
 * header validation happen only after preflight succeeds.
 */
export async function countGoogleGeminiTokens(
  context: ProviderAdapterTokenCountProviderContext<GoogleGeminiFields>,
  request: ProviderTokenCountRequest,
): Promise<ProviderTokenCountResult> {
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  const preflightContext: GoogleGeminiPreflightContext = {
    capabilities,
    adapterName: GOOGLE_GEMINI_ADAPTER_ID,
    connection: context.connectionName,
    baseURL: context.baseURL,
  };
  preflightGoogleGeminiTokenCountRequest(request, preflightContext);
  const normalizedModel = normalizeGoogleGeminiModelId(request.model);
  if (normalizedModel === undefined) {
    throw new ProviderRequestError(validateGoogleGeminiModelId(request.model));
  }
  const client = createGoogleGeminiHttpClient(
    {
      connectionName: context.connectionName,
      baseURL: context.baseURL,
      headers: context.headers,
      auth: context.auth,
      credential: context.credential,
      ...(context.fields.apiVersion !== undefined
        ? { apiVersion: context.fields.apiVersion }
        : {}),
      provider: GOOGLE_GEMINI_ADAPTER_ID,
      ...(context.fetchImpl !== undefined
        ? { fetchImpl: context.fetchImpl }
        : {}),
      ...(context.now !== undefined ? { now: context.now } : {}),
    },
    { contentType: "application/json", accept: "application/json" },
  );
  const bodyContext: GoogleGeminiPreflightContext = {
    ...preflightContext,
    apiVersion: client.apiVersion,
  };
  const response = await client.transport.send(
    {
      url: client.routes.countTokens(normalizedModel),
      method: "POST",
      headers: client.headers,
      body: JSON.stringify(
        buildGoogleGeminiTokenCountRequestBody(request, bodyContext),
      ),
      model: request.model,
    },
    context.attempt,
  );
  const metadata = createGoogleGeminiTransportMetadata({
    connectionName: client.connectionName,
    attempt: context.attempt.attempt,
    knownSecrets: client.knownSecrets,
    model: request.model,
    ...(response.requestId !== undefined
      ? { requestId: response.requestId }
      : {}),
  });
  if (response.body === null) {
    throw createProtocolError(
      "Provider returned an empty response body.",
      metadata,
    );
  }
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  return parseGoogleGeminiTokenCountResponse(payload, metadata);
}
