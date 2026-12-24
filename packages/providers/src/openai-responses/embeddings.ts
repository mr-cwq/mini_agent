import {
  ConfigError,
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  preflightProviderEmbeddingRequest,
} from "@mini-agent/core";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "../adapters/resolution.js";
import {
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
} from "../adapters/security.js";
import type {
  ProviderAdapterOperationContext,
  ProviderAuthStrategyId,
} from "../adapters/types.js";
import {
  parseEmbeddingResponse,
  resolveEmbeddingRequestInputCount,
} from "../openai/embeddings.js";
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
import { createOpenAIResponsesRoutes } from "./routes.js";

const OPENAI_RESPONSES_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "bearer",
];

/**
 * Embeds string or string-array inputs through the shared OpenAI `/embeddings`
 * request/response semantics. Request and capability preflight run before any
 * credential, header, or network handling; malformed responses fail closed as
 * sanitized non-retryable protocol errors.
 */
export async function embedOpenAIResponses(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
  request: ProviderEmbeddingRequest,
): Promise<ProviderEmbeddingResponse> {
  preflightProviderEmbeddingRequest(request, {
    capabilities: context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES,
  });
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

  const input = request.input;
  const body: Record<string, unknown> = {
    model: context.model,
    input: Array.isArray(input) ? [...input] : input,
    encoding_format: "float",
  };
  if (request.dimensions !== undefined) {
    body.dimensions = request.dimensions;
  }
  if (request.user !== undefined) {
    body.user = request.user;
  }

  const response = await transport.send(
    {
      url: routes.embeddings(),
      method: "POST",
      headers,
      body: JSON.stringify(body),
      model: context.model,
    },
    context.attempt,
  );
  const metadata: ProviderTransportErrorMetadata = {
    provider: OPENAI_RESPONSES_ADAPTER_ID,
    connection: context.connectionName,
    model: context.model,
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
  return parseEmbeddingResponse(payload, {
    expectedCount: resolveEmbeddingRequestInputCount(request.input),
    model: context.model,
    ...(request.dimensions !== undefined
      ? { dimensions: request.dimensions }
      : {}),
    metadata,
  });
}
