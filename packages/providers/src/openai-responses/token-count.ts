import {
  type CapabilityDescriptor,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "@mini-agent/core";
import { isPlainRecord } from "../adapters/security.js";
import type { ProviderAdapterTokenCountProviderContext } from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { OPENAI_RESPONSES_CAPABILITIES } from "./capabilities.js";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import type { OpenAIResponsesFields } from "./fields.js";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";
import {
  mapOpenAIResponsesMessages,
  validateOpenAIResponsesMessages,
} from "./messages.js";
import {
  createOpenAIResponsesHttpClient,
  createOpenAIResponsesTransportMetadata,
} from "./operation-client.js";
import {
  mapOpenAIResponsesTools,
  validateOpenAIResponsesTools,
} from "./request.js";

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
  readonly connection?: string;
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

  const capabilities = context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES;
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
      capabilities,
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
      connection: context.connection ?? adapterName,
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
    connection: context.connectionName,
  };
  preflightOpenAIResponsesTokenCountRequest(request, preflightContext);
  const client = createOpenAIResponsesHttpClient(context, {
    contentType: "application/json",
  });
  const response = await client.transport.send(
    {
      url: client.routes.inputTokens(),
      method: "POST",
      headers: client.headers,
      body: JSON.stringify(
        buildOpenAIResponsesTokenCountRequestBody(request, preflightContext),
      ),
      model: request.model,
    },
    context.attempt,
  );
  const metadata = createOpenAIResponsesTransportMetadata({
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
  return parseOpenAIResponsesTokenCountResponse(payload, metadata);
}
