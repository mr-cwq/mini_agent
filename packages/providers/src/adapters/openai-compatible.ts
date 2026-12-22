import { ConfigError } from "@mini-agent/core";
import {
  cancelOpenAIBatch,
  downloadOpenAIBatchResults,
  getOpenAIBatch,
  listOpenAIBatches,
  submitOpenAIBatch,
} from "../openai/batch.js";
import {
  OPENAI_COMPATIBLE_ADAPTER_ID,
  OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV,
} from "../openai/constants.js";
import { embedOpenAICompatible } from "../openai/embeddings.js";
import {
  createOpenAICompatibleRoutes,
  validateAzureResourceRoot,
  variantAuthPolicy,
} from "../openai/routes.js";
import { countProviderInputTokens } from "../openai/token-count.js";
import {
  OPENAI_COMPATIBLE_CAPABILITIES,
  type OpenAICompatibleFields,
  OpenAICompatibleProvider,
  resolveOpenAICompatibleConfig,
  validateOpenAICompatibleFields,
} from "../openai-compatible.js";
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
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderAdapterDefinition,
  type ProviderAdapterDiagnosticContext,
  type ProviderDiscoveredModelCandidate,
} from "./types.js";
import { validationFail, validationOk } from "./validation.js";

export {
  OPENAI_COMPATIBLE_ADAPTER_ID,
  OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV,
};

function diagnosticKnownSecrets(
  context: ProviderAdapterDiagnosticContext<OpenAICompatibleFields>,
  authHeaders: Readonly<Record<string, string>>,
): readonly string[] {
  return [
    context.credential,
    ...Object.values(authHeaders),
    ...Object.values(context.headers),
  ].filter((value) => value.length > 0);
}

function createModelListTransport(
  context: ProviderAdapterDiagnosticContext<OpenAICompatibleFields>,
  knownSecrets: readonly string[],
): ProviderHttpTransport {
  return new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: OPENAI_COMPATIBLE_ADAPTER_ID,
    connection: context.connectionName,
    knownSecrets,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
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
    if (Object.hasOwn(entry, "displayName")) {
      candidate.displayName = entry.displayName;
    }
    if (Object.hasOwn(entry, "contextWindow")) {
      candidate.contextWindow = entry.contextWindow;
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
  context: ProviderAdapterDiagnosticContext<OpenAICompatibleFields>,
): Promise<readonly ProviderDiscoveredModelCandidate[]> {
  const credential = requireValidProviderCredential(context.credential);
  const connectionHeaders = requireValidProviderHeaders(
    context.headers,
    context.auth.reservedHeaders,
  );
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = diagnosticKnownSecrets(context, authHeaders);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    accept: "application/json",
  });
  const transport = createModelListTransport(context, knownSecrets);
  const config = resolveOpenAICompatibleConfig(context.fields);
  const routes = createOpenAICompatibleRoutes(config, context.baseURL);
  const response = await transport.send(
    {
      url: routes.models(),
      method: "GET",
      headers,
    },
    context.attempt,
  );
  const payload = await transport.readJson<unknown>(response, context.attempt);
  const metadata: ProviderTransportErrorMetadata = {
    provider: OPENAI_COMPATIBLE_ADAPTER_ID,
    connection: context.connectionName,
    attempt: context.attempt.attempt,
    ...(response.requestId !== undefined
      ? { requestId: response.requestId }
      : {}),
    knownSecrets,
  };
  return parseModelList(payload, metadata);
}

/** Built-in adapter definition for the OpenAI Chat Completions protocol. */
export const openAICompatibleAdapterDefinition: ProviderAdapterDefinition<OpenAICompatibleFields> =
  {
    id: OPENAI_COMPATIBLE_ADAPTER_ID,
    defaultCredentialEnv: OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: OPENAI_COMPATIBLE_CAPABILITIES,
    resolveCapabilities(fields) {
      const config = resolveOpenAICompatibleConfig(fields);
      return config.dialect.createCapabilities(config.variant);
    },
    validateFields: validateOpenAICompatibleFields,
    resolveAuth(auth, context) {
      const variant = context.fields?.variant === "azure" ? "azure" : "openai";
      const policy = variantAuthPolicy(variant);
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: policy.allowed,
        defaultStrategy: policy.defaultStrategy,
      });
    },
    validateEndpoint(baseURL, context) {
      if (context.fields?.variant === "azure") {
        const error = validateAzureResourceRoot(baseURL.normalized);
        if (error !== undefined) {
          return validationFail(`${context.path}.baseURL`, error);
        }
      }
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      const config = resolveOpenAICompatibleConfig(input.fields);
      const policy = variantAuthPolicy(config.variant);
      if (!policy.allowed.includes(input.auth.id)) {
        throw new ConfigError(
          `Adapter "${OPENAI_COMPATIBLE_ADAPTER_ID}" supports only ${policy.allowed.join(" or ")} auth for the "${config.variant}" variant.`,
        );
      }
      return new OpenAICompatibleProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        headers: requireValidProviderHeaders(
          input.headers,
          input.auth.reservedHeaders,
        ),
        connection: input.connectionName,
        variant: config.variant,
        dialect: config.dialect.id,
        ...(config.apiVersion !== undefined
          ? { apiVersion: config.apiVersion }
          : {}),
        auth: input.auth,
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
      return embedOpenAICompatible(context, request);
    },
    async submitBatch(context, request) {
      return submitOpenAIBatch(context, request);
    },
    async getBatch(context, batchId) {
      return getOpenAIBatch(context, batchId);
    },
    async listBatches(context, request) {
      return listOpenAIBatches(context, request);
    },
    async cancelBatch(context, batchId) {
      return cancelOpenAIBatch(context, batchId);
    },
    async downloadBatchResults(context, resultRef) {
      return downloadOpenAIBatchResults(context, resultRef);
    },
    countTokens(context, request) {
      return countProviderInputTokens({
        ...request,
        model: context.model,
      });
    },
  };
