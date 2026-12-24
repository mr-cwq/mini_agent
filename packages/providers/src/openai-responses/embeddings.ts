import {
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  preflightProviderEmbeddingRequest,
} from "@mini-agent/core";
import type { ProviderAdapterOperationContext } from "../adapters/types.js";
import { executeOpenAIEmbeddingRequest } from "../openai/embeddings.js";
import { OPENAI_RESPONSES_CAPABILITIES } from "./capabilities.js";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import type { OpenAIResponsesFields } from "./fields.js";
import { createOpenAIResponsesHttpClient } from "./operation-client.js";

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
  const client = createOpenAIResponsesHttpClient(context, {
    contentType: "application/json",
  });
  return executeOpenAIEmbeddingRequest({
    adapterId: OPENAI_RESPONSES_ADAPTER_ID,
    model: context.model,
    url: client.routes.embeddings(),
    headers: client.headers,
    knownSecrets: client.knownSecrets,
    connection: client.connectionName,
    transport: client.transport,
    attempt: context.attempt,
    request,
  });
}
