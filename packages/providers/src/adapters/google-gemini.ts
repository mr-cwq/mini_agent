import { ProviderError } from "@mini-agent/core";
import {
  cancelGoogleGeminiBatch,
  downloadGoogleGeminiBatchResults,
  getGoogleGeminiBatch,
  listGoogleGeminiBatches,
  submitGoogleGeminiBatch,
} from "../google-gemini/batch.js";
import { GOOGLE_GEMINI_CAPABILITIES } from "../google-gemini/capabilities.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV,
  GOOGLE_GEMINI_MODELS_MAX_ENTRIES,
  GOOGLE_GEMINI_MODELS_PAGE_SIZE,
  GOOGLE_GEMINI_RESERVED_HEADERS,
  MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH,
} from "../google-gemini/constants.js";
import {
  embedGoogleGemini,
  preflightGoogleGeminiEmbeddingRequest,
} from "../google-gemini/embeddings.js";
import {
  type GoogleGeminiFields,
  resolveGoogleGeminiConfig,
  validateGoogleGeminiFields,
} from "../google-gemini/fields.js";
import { normalizeGoogleGeminiModelId } from "../google-gemini/models.js";
import {
  assertGoogleGeminiAuthStrategy,
  createGoogleGeminiHttpClient,
  createGoogleGeminiTransportMetadata,
  GOOGLE_GEMINI_AUTH_STRATEGIES,
} from "../google-gemini/operation-client.js";
import { GoogleGeminiProvider } from "../google-gemini/provider.js";
import {
  countGoogleGeminiTokens,
  preflightGoogleGeminiTokenCountRequest,
} from "../google-gemini/token-count.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import {
  normalizeProviderDiscoveredModels,
  ProviderDiscoveryError,
} from "./discovery.js";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "./resolution.js";
import { isPlainRecord, resolveSingleStrategyAuthConfig } from "./security.js";
import type {
  ProviderAdapterDefinition,
  ProviderAdapterDiagnosticContext,
  ProviderDiscoveredModelCandidate,
} from "./types.js";
import { isProviderBackedTokenCountContext } from "./types.js";
import { validationOk } from "./validation.js";

export { GOOGLE_GEMINI_ADAPTER_ID, GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV };

const MODEL_RESOURCE_PREFIX = "models/";
const UNSAFE_PAGE_TOKEN_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/u;

interface ParsedGoogleGeminiModelsPage {
  readonly models: readonly ProviderDiscoveredModelCandidate[];
  readonly nextPageToken?: string;
}

function parseGoogleGeminiPageToken(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH ||
    value.trim() === "" ||
    UNSAFE_PAGE_TOKEN_CHARACTERS.test(value)
  ) {
    throw createProtocolError(
      "Google Gemini models response contained an invalid nextPageToken.",
      metadata,
    );
  }
  return value;
}

function parseGoogleGeminiModelName(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
): string {
  if (typeof value !== "string" || !value.startsWith(MODEL_RESOURCE_PREFIX)) {
    throw createProtocolError(
      "Google Gemini models response contained an invalid model name.",
      metadata,
    );
  }
  const id = normalizeGoogleGeminiModelId(value);
  if (id === undefined) {
    throw createProtocolError(
      "Google Gemini models response contained an invalid model name.",
      metadata,
    );
  }
  return id;
}

function parseGoogleGeminiModelEntry(
  entry: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderDiscoveredModelCandidate {
  if (!isPlainRecord(entry)) {
    throw createProtocolError(
      "Google Gemini models response contained a malformed model entry.",
      metadata,
    );
  }
  const id = parseGoogleGeminiModelName(entry.name, metadata);
  const rawCandidate: Record<string, unknown> = { id };
  if (Object.hasOwn(entry, "displayName")) {
    rawCandidate.displayName = entry.displayName;
  }
  if (Object.hasOwn(entry, "inputTokenLimit")) {
    rawCandidate.contextWindow = entry.inputTokenLimit;
  }
  try {
    const candidate = normalizeProviderDiscoveredModels([rawCandidate])[0];
    if (candidate === undefined) {
      throw createProtocolError(
        "Google Gemini models response contained a malformed model entry.",
        metadata,
      );
    }
    return candidate;
  } catch (error) {
    if (error instanceof ProviderDiscoveryError) {
      throw createProtocolError(error.message, metadata);
    }
    throw error;
  }
}

function parseGoogleGeminiModelsPage(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
  seenIds: Set<string>,
): ParsedGoogleGeminiModelsPage {
  const protocolError = (message: string) =>
    createProtocolError(message, metadata);
  if (!isPlainRecord(payload)) {
    throw protocolError("Google Gemini models response must be a JSON object.");
  }
  const rawModels = payload.models;
  if (!Array.isArray(rawModels)) {
    throw protocolError(
      "Google Gemini models response is missing a models array.",
    );
  }
  if (seenIds.size + rawModels.length > GOOGLE_GEMINI_MODELS_MAX_ENTRIES) {
    throw protocolError(
      `Google Gemini models response exceeded the maximum of ${GOOGLE_GEMINI_MODELS_MAX_ENTRIES} entries.`,
    );
  }
  const nextPageToken = Object.hasOwn(payload, "nextPageToken")
    ? parseGoogleGeminiPageToken(payload.nextPageToken, metadata)
    : undefined;
  if (nextPageToken !== undefined && rawModels.length === 0) {
    throw protocolError(
      "Google Gemini models response indicated more pages on an empty page.",
    );
  }

  const models: ProviderDiscoveredModelCandidate[] = [];
  for (const entry of rawModels) {
    const candidate = parseGoogleGeminiModelEntry(entry, metadata);
    if (seenIds.has(candidate.id)) {
      throw protocolError(
        "Google Gemini models response contained duplicate model ids.",
      );
    }
    seenIds.add(candidate.id);
    models.push(candidate);
  }

  if (
    nextPageToken !== undefined &&
    seenIds.size >= GOOGLE_GEMINI_MODELS_MAX_ENTRIES
  ) {
    throw protocolError(
      `Google Gemini models response indicated more pages remain beyond the maximum of ${GOOGLE_GEMINI_MODELS_MAX_ENTRIES} entries.`,
    );
  }

  return {
    models,
    ...(nextPageToken !== undefined ? { nextPageToken } : {}),
  };
}

async function fetchModels(
  context: ProviderAdapterDiagnosticContext<GoogleGeminiFields>,
): Promise<readonly ProviderDiscoveredModelCandidate[]> {
  const client = createGoogleGeminiHttpClient({
    connectionName: context.connectionName,
    baseURL: context.baseURL,
    headers: context.headers,
    auth: context.auth,
    credential: context.credential,
    ...(context.fields.apiVersion !== undefined
      ? { apiVersion: context.fields.apiVersion }
      : {}),
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
  const models: ProviderDiscoveredModelCandidate[] = [];
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  let lastMetadata: ProviderTransportErrorMetadata | undefined;

  for (;;) {
    const response = await client.transport.send(
      {
        url: client.routes.models({
          pageSize: GOOGLE_GEMINI_MODELS_PAGE_SIZE,
          ...(pageToken !== undefined ? { pageToken } : {}),
        }),
        method: "GET",
        headers: client.headers,
      },
      context.attempt,
    );
    const payload = await client.transport.readJson<unknown>(
      response,
      context.attempt,
    );
    const metadata = createGoogleGeminiTransportMetadata({
      connectionName: client.connectionName,
      attempt: context.attempt.attempt,
      knownSecrets: client.knownSecrets,
      ...(response.requestId !== undefined
        ? { requestId: response.requestId }
        : {}),
    });
    lastMetadata = metadata;
    const page = parseGoogleGeminiModelsPage(payload, metadata, seenIds);
    models.push(...page.models);
    if (page.nextPageToken === undefined) {
      break;
    }
    if (seenTokens.has(page.nextPageToken)) {
      throw createProtocolError(
        "Google Gemini models response repeated a pagination token.",
        metadata,
      );
    }
    seenTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }

  try {
    return normalizeProviderDiscoveredModels(models);
  } catch (error) {
    if (error instanceof ProviderDiscoveryError) {
      throw createProtocolError(
        error.message,
        lastMetadata ??
          createGoogleGeminiTransportMetadata({
            connectionName: client.connectionName,
            attempt: context.attempt.attempt,
            knownSecrets: client.knownSecrets,
          }),
      );
    }
    throw error;
  }
}

/** Built-in adapter definition for the Google Gemini Developer API. */
export const googleGeminiAdapterDefinition: ProviderAdapterDefinition<GoogleGeminiFields> =
  {
    id: GOOGLE_GEMINI_ADAPTER_ID,
    defaultCredentialEnv: GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: GOOGLE_GEMINI_CAPABILITIES,
    reservedHeaders: GOOGLE_GEMINI_RESERVED_HEADERS,
    validateFields: validateGoogleGeminiFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: GOOGLE_GEMINI_AUTH_STRATEGIES,
        defaultStrategy: "x-goog-api-key",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      const config = resolveGoogleGeminiConfig(input.fields);
      assertGoogleGeminiAuthStrategy(input.auth.id);
      return new GoogleGeminiProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        apiVersion: config.apiVersion,
        headers: requireValidProviderHeaders(input.headers, [
          ...GOOGLE_GEMINI_RESERVED_HEADERS,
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
    preflightEmbeddingRequest(request, options) {
      preflightGoogleGeminiEmbeddingRequest(request, options);
    },
    async embed(context, request) {
      return embedGoogleGemini(context, request);
    },
    async submitBatch(context, request) {
      return submitGoogleGeminiBatch(context, request);
    },
    async getBatch(context, batchId) {
      return getGoogleGeminiBatch(context, batchId);
    },
    async listBatches(context, request) {
      return listGoogleGeminiBatches(context, request);
    },
    async cancelBatch(context, batchId) {
      return cancelGoogleGeminiBatch(context, batchId);
    },
    async downloadBatchResults(context, resultRef) {
      return downloadGoogleGeminiBatchResults(context, resultRef);
    },
    preflightTokenCountRequest(request, options) {
      preflightGoogleGeminiTokenCountRequest(request, {
        capabilities: options.capabilities,
        adapterName: GOOGLE_GEMINI_ADAPTER_ID,
      });
    },
    async countTokens(context, request) {
      if (!isProviderBackedTokenCountContext(context)) {
        throw new ProviderError(
          `Adapter "${GOOGLE_GEMINI_ADAPTER_ID}" requires provider-backed token counting; estimated token counting is not supported.`,
          {
            category: "unsupported_capability",
            retryable: false,
            provider: GOOGLE_GEMINI_ADAPTER_ID,
            connection: context.connectionName,
            model: context.model,
          },
        );
      }
      return countGoogleGeminiTokens(context, request);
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
  };
