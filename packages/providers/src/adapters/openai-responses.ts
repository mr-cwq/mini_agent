import { ConfigError, ProviderError } from "@mini-agent/core";
import {
  cancelOpenAIResponsesBatch,
  downloadOpenAIResponsesBatchResults,
  getOpenAIResponsesBatch,
  listOpenAIResponsesBatches,
  submitOpenAIResponsesBatch,
} from "../openai-responses/batch.js";
import { OPENAI_RESPONSES_CAPABILITIES } from "../openai-responses/capabilities.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV,
  OPENAI_RESPONSES_RESERVED_HEADERS,
} from "../openai-responses/constants.js";
import { embedOpenAIResponses } from "../openai-responses/embeddings.js";
import {
  type OpenAIResponsesFields,
  validateOpenAIResponsesFields,
} from "../openai-responses/fields.js";
import { OpenAIResponsesProvider } from "../openai-responses/provider.js";
import { createOpenAIResponsesRoutes } from "../openai-responses/routes.js";
import { countOpenAIResponsesTokens } from "../openai-responses/token-count.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import {
  normalizeProviderDiscoveredModels,
  ProviderDiscoveryError,
} from "./discovery.js";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "./resolution.js";
import {
  isPlainRecord,
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
  resolveSingleStrategyAuthConfig,
} from "./security.js";
import {
  isProviderBackedTokenCountContext,
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderAdapterDefinition,
  type ProviderAdapterDiagnosticContext,
  type ProviderAuthStrategyId,
  type ProviderDiscoveredModelCandidate,
} from "./types.js";
import { validationOk } from "./validation.js";

export { OPENAI_RESPONSES_ADAPTER_ID, OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV };

const OPENAI_RESPONSES_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "bearer",
];

function adapterKnownSecrets(
  context: ProviderAdapterDiagnosticContext<OpenAIResponsesFields>,
  authHeaders: Readonly<Record<string, string>>,
): readonly string[] {
  return [
    context.credential,
    ...Object.values(authHeaders),
    ...Object.values(context.headers),
  ].filter((value) => value.length > 0);
}

function createAdapterTransport(
  context: ProviderAdapterDiagnosticContext<OpenAIResponsesFields>,
  knownSecrets: readonly string[],
): ProviderHttpTransport {
  return new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: OPENAI_RESPONSES_ADAPTER_ID,
    connection: context.connectionName,
    knownSecrets,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
}

function adapterTransportMetadata(
  context: ProviderAdapterDiagnosticContext<OpenAIResponsesFields>,
  knownSecrets: readonly string[],
  requestId: string | undefined,
): ProviderTransportErrorMetadata {
  return {
    provider: OPENAI_RESPONSES_ADAPTER_ID,
    connection: context.connectionName,
    attempt: context.attempt.attempt,
    ...(requestId !== undefined ? { requestId } : {}),
    knownSecrets,
  };
}

function parseModelList(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): readonly ProviderDiscoveredModelCandidate[] {
  const protocolError = (message: string) =>
    createProtocolError(message, metadata);
  if (!isPlainRecord(payload)) {
    throw protocolError("Provider models response must be a JSON object.");
  }
  const data = payload.data;
  if (!Array.isArray(data)) {
    throw protocolError("Provider models response is missing a data array.");
  }
  if (data.length > MAX_PROVIDER_DISCOVERED_MODELS) {
    throw protocolError(
      `Provider models response exceeded the maximum of ${MAX_PROVIDER_DISCOVERED_MODELS} entries.`,
    );
  }

  const candidates = data.map((entry): Record<string, unknown> => {
    if (!isPlainRecord(entry)) {
      throw protocolError(
        "Provider models response contained a malformed model entry.",
      );
    }
    const candidate: Record<string, unknown> = {};
    if (Object.hasOwn(entry, "id")) {
      candidate.id = entry.id;
    }
    return candidate;
  });
  try {
    return normalizeProviderDiscoveredModels(candidates);
  } catch (error) {
    if (error instanceof ProviderDiscoveryError) {
      throw protocolError(error.message);
    }
    throw error;
  }
}

async function fetchModels(
  context: ProviderAdapterDiagnosticContext<OpenAIResponsesFields>,
): Promise<readonly ProviderDiscoveredModelCandidate[]> {
  const credential = requireValidProviderCredential(context.credential);
  if (!OPENAI_RESPONSES_AUTH_STRATEGIES.includes(context.auth.id)) {
    throw new ConfigError(
      `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
  const baseURL = requireValidProviderBaseURL(context.baseURL);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...OPENAI_RESPONSES_RESERVED_HEADERS,
    ...context.auth.reservedHeaders,
  ]);
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = adapterKnownSecrets(context, authHeaders);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    accept: "application/json",
  });
  const transport = createAdapterTransport(context, knownSecrets);
  const routes = createOpenAIResponsesRoutes(baseURL);
  const response = await transport.send(
    {
      url: routes.models(),
      method: "GET",
      headers,
    },
    context.attempt,
  );
  const payload = await transport.readJson<unknown>(response, context.attempt);
  return parseModelList(
    payload,
    adapterTransportMetadata(context, knownSecrets, response.requestId),
  );
}

/** Built-in adapter definition for the OpenAI Responses protocol. */
export const openAIResponsesAdapterDefinition: ProviderAdapterDefinition<OpenAIResponsesFields> =
  {
    id: OPENAI_RESPONSES_ADAPTER_ID,
    defaultCredentialEnv: OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: OPENAI_RESPONSES_CAPABILITIES,
    reservedHeaders: OPENAI_RESPONSES_RESERVED_HEADERS,
    validateFields: validateOpenAIResponsesFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: OPENAI_RESPONSES_AUTH_STRATEGIES,
        defaultStrategy: "bearer",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      if (!OPENAI_RESPONSES_AUTH_STRATEGIES.includes(input.auth.id)) {
        throw new ConfigError(
          `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_AUTH_STRATEGIES.join(" or ")} auth.`,
        );
      }
      return new OpenAIResponsesProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        headers: requireValidProviderHeaders(input.headers, [
          ...OPENAI_RESPONSES_RESERVED_HEADERS,
          ...input.auth.reservedHeaders,
        ]),
        connection: input.connectionName,
        auth: input.auth,
        ...(input.capabilities !== undefined
          ? { capabilities: input.capabilities }
          : {}),
        ...(input.fetchImpl !== undefined
          ? { fetchImpl: input.fetchImpl }
          : {}),
      });
    },
    async listModels(context) {
      return fetchModels(context);
    },
    async probe(context) {
      const models = await fetchModels(context);
      const noun = models.length === 1 ? "model" : "models";
      return {
        checks: [
          {
            id: "models",
            status: "pass",
            detail: `Model listing reachable (${models.length} ${noun}).`,
          },
        ],
      };
    },
    async embed(context, request) {
      return embedOpenAIResponses(context, request);
    },
    async submitBatch(context, request) {
      return submitOpenAIResponsesBatch(context, request);
    },
    async getBatch(context, batchId) {
      return getOpenAIResponsesBatch(context, batchId);
    },
    async listBatches(context, request) {
      return listOpenAIResponsesBatches(context, request);
    },
    async cancelBatch(context, batchId) {
      return cancelOpenAIResponsesBatch(context, batchId);
    },
    async downloadBatchResults(context, resultRef) {
      return downloadOpenAIResponsesBatchResults(context, resultRef);
    },
    async countTokens(context, request) {
      if (!isProviderBackedTokenCountContext(context)) {
        throw new ProviderError(
          `${OPENAI_RESPONSES_ADAPTER_ID} requires provider-backed token counting; estimated token counting is not supported.`,
          {
            category: "unsupported_capability",
            retryable: false,
            provider: OPENAI_RESPONSES_ADAPTER_ID,
            connection: context.connectionName,
            model: context.model,
          },
        );
      }
      return countOpenAIResponsesTokens(context, request);
    },
  };
