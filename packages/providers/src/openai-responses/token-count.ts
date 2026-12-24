import {
  type CapabilityDescriptor,
  ConfigError,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "../adapters/resolution.js";
import {
  isPlainRecord,
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
} from "../adapters/security.js";
import type {
  ProviderAdapterTokenCountProviderContext,
  ProviderAuthStrategyId,
} from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import { OPENAI_RESPONSES_CAPABILITIES } from "./capabilities.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_RESERVED_HEADERS,
} from "./constants.js";
import type { OpenAIResponsesFields } from "./fields.js";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";
import {
  mapOpenAIResponsesMessages,
  validateOpenAIResponsesMessages,
} from "./messages.js";
import {
  mapOpenAIResponsesTools,
  validateOpenAIResponsesTools,
} from "./request.js";
import { createOpenAIResponsesRoutes } from "./routes.js";

const OPENAI_RESPONSES_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "bearer",
];

const TOKEN_COUNT_REQUEST_KEYS = new Set([
  "model",
  "system",
  "messages",
  "tools",
  "signal",
]);

export interface OpenAIResponsesTokenCountContext {
  readonly capabilities?: CapabilityDescriptor;
  readonly adapterName?: string;
}

function collectOpenAIResponsesTokenCountIssues(
  request: ProviderTokenCountRequest,
  context: OpenAIResponsesTokenCountContext,
): ProviderValidationIssue[] {
  if (!isPlainRecord(request)) {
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

  const candidate: Record<string, unknown> = {};
  if (Object.hasOwn(request, "model")) {
    candidate.model = request.model;
  }
  if (Object.hasOwn(request, "system")) {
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
      adapter: context.adapterName ?? OPENAI_RESPONSES_ADAPTER_ID,
      capabilities: context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES,
    },
  );
  if (!result.ok) {
    issues.push(...result.issues);
  }

  issues.push(...validateOpenAIResponsesMessages(request.messages));
  issues.push(...validateOpenAIResponsesTools(request.tools));
  return issues;
}

/**
 * Validates a provider-neutral token-count request against the Responses
 * `/responses/input_tokens` contract, including messages, media, and tools,
 * without generation-only requirements. Reports path-named issues before any
 * credential or network I/O.
 */
export function preflightOpenAIResponsesTokenCountRequest(
  request: ProviderTokenCountRequest,
  context: OpenAIResponsesTokenCountContext = {},
): void {
  const issues = collectOpenAIResponsesTokenCountIssues(request, context);
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
}

/**
 * Builds the Responses `POST /responses/input_tokens` body from the shared
 * input and tools mapper. Count requests carry only the mapped input and tools
 * with optional instructions, never stream, store, or include fields.
 */
export function buildOpenAIResponsesTokenCountRequestBody(
  request: ProviderTokenCountRequest,
  context: OpenAIResponsesTokenCountContext = {},
): Record<string, unknown> {
  const adapterName = context.adapterName ?? OPENAI_RESPONSES_ADAPTER_ID;
  const body: Record<string, unknown> = {
    model: request.model,
    input: mapOpenAIResponsesMessages(request.messages, {
      adapterName,
      model: request.model,
    }),
  };
  if (request.system !== undefined && request.system !== "") {
    body.instructions = request.system;
  }
  const tools = mapOpenAIResponsesTools(request.tools);
  if (tools.length > 0) {
    body.tools = tools;
  }
  return body;
}

/**
 * Parses a Responses input_tokens response. Unknown additive fields are
 * ignored; missing or malformed `input_tokens` fails closed as a sanitized
 * non-retryable protocol error without echoing response data.
 */
export function parseOpenAIResponsesTokenCountResponse(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderTokenCountResult {
  if (!isJsonRecord(payload)) {
    throw createProtocolError(
      "Provider token count response must be a JSON object.",
      metadata,
    );
  }
  const inputTokens = payload.input_tokens;
  if (!isNonNegativeSafeInteger(inputTokens)) {
    throw createProtocolError(
      "Provider token count response contained an invalid input_tokens field.",
      metadata,
    );
  }
  return { inputTokens, source: "provider" };
}

/**
 * Counts tokens through `POST /responses/input_tokens` after request and
 * capability preflight. Credential, auth, and connection header validation
 * happen only after preflight succeeds.
 */
export async function countOpenAIResponsesTokens(
  context: ProviderAdapterTokenCountProviderContext<OpenAIResponsesFields>,
  request: ProviderTokenCountRequest,
): Promise<ProviderTokenCountResult> {
  const preflightContext: OpenAIResponsesTokenCountContext = {
    capabilities: context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES,
    adapterName: OPENAI_RESPONSES_ADAPTER_ID,
  };
  preflightOpenAIResponsesTokenCountRequest(request, preflightContext);
  if (!OPENAI_RESPONSES_AUTH_STRATEGIES.includes(context.auth.id)) {
    throw new ConfigError(
      `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
  const credential = requireValidProviderCredential(context.credential);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...OPENAI_RESPONSES_RESERVED_HEADERS,
    ...context.auth.reservedHeaders,
  ]);
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = [
    credential,
    ...Object.values(authHeaders),
    ...Object.values(connectionHeaders),
  ].filter((value) => value.length > 0);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    accept: "application/json",
    "content-type": "application/json",
  });
  const baseURL = requireValidProviderBaseURL(context.baseURL);
  const routes = createOpenAIResponsesRoutes(baseURL);
  const transport = new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: OPENAI_RESPONSES_ADAPTER_ID,
    connection: context.connectionName,
    knownSecrets,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });

  const response = await transport.send(
    {
      url: routes.inputTokens(),
      method: "POST",
      headers,
      body: JSON.stringify(
        buildOpenAIResponsesTokenCountRequestBody(request, preflightContext),
      ),
      model: request.model,
    },
    context.attempt,
  );
  const metadata: ProviderTransportErrorMetadata = {
    provider: OPENAI_RESPONSES_ADAPTER_ID,
    connection: context.connectionName,
    model: request.model,
    attempt: context.attempt.attempt,
    ...(response.requestId !== undefined
      ? { requestId: response.requestId }
      : {}),
    knownSecrets,
  };
  if (response.body === null) {
    throw createProtocolError(
      "Provider returned an empty response body.",
      metadata,
    );
  }
  const payload = await transport.readJson<unknown>(response, context.attempt);
  return parseOpenAIResponsesTokenCountResponse(payload, metadata);
}
