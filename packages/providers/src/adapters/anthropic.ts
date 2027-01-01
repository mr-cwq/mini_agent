import {
  ConfigError,
  ProviderError,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
} from "@mini-agent/core";
import {
  cancelAnthropicBatch,
  downloadAnthropicBatchResults,
  getAnthropicBatch,
  listAnthropicBatches,
  submitAnthropicBatch,
} from "../anthropic/batch.js";
import { ANTHROPIC_CAPABILITIES } from "../anthropic/capabilities.js";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_DEFAULT_CREDENTIAL_ENV,
  ANTHROPIC_MODELS_MAX_ENTRIES,
  ANTHROPIC_MODELS_PAGE_LIMIT,
  ANTHROPIC_RESERVED_HEADERS,
} from "../anthropic/constants.js";
import {
  type AnthropicFields,
  resolveAnthropicConfig,
  validateAnthropicFields,
} from "../anthropic/fields.js";
import { AnthropicProvider } from "../anthropic/provider.js";
import { createAnthropicRoutes } from "../anthropic/routes.js";
import {
  buildAnthropicTokenCountRequestBody,
  parseAnthropicTokenCountResponse,
  preflightAnthropicTokenCountRequest,
} from "../anthropic/token-count.js";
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
  type ProviderAdapterDefinition,
  type ProviderAdapterDiagnosticContext,
  type ProviderAdapterTokenCountProviderContext,
  type ProviderAuthStrategyId,
  type ProviderDiscoveredModelCandidate,
} from "./types.js";
import { validationOk } from "./validation.js";

export {
  ANTHROPIC_DEFAULT_API_VERSION,
  MAX_ANTHROPIC_API_VERSION_LENGTH,
} from "../anthropic/constants.js";
export { ANTHROPIC_ADAPTER_ID, ANTHROPIC_DEFAULT_CREDENTIAL_ENV };

const ANTHROPIC_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "x-api-key",
  "bearer",
];

interface ParsedAnthropicModelPage {
  readonly models: readonly ProviderDiscoveredModelCandidate[];
  readonly hasMore: boolean;
  readonly lastId?: string;
}

function adapterKnownSecrets(
  context: ProviderAdapterDiagnosticContext<AnthropicFields>,
  authHeaders: Readonly<Record<string, string>>,
): readonly string[] {
  return [
    context.credential,
    ...Object.values(authHeaders),
    ...Object.values(context.headers),
  ].filter((value) => value.length > 0);
}

function createAdapterTransport(
  context: ProviderAdapterDiagnosticContext<AnthropicFields>,
  knownSecrets: readonly string[],
): ProviderHttpTransport {
  return new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: ANTHROPIC_ADAPTER_ID,
    connection: context.connectionName,
    knownSecrets,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
}

function adapterTransportMetadata(
  context: ProviderAdapterDiagnosticContext<AnthropicFields>,
  knownSecrets: readonly string[],
  requestId: string | undefined,
  model?: string,
): ProviderTransportErrorMetadata {
  return {
    provider: ANTHROPIC_ADAPTER_ID,
    connection: context.connectionName,
    ...(model !== undefined ? { model } : {}),
    attempt: context.attempt.attempt,
    ...(requestId !== undefined ? { requestId } : {}),
    knownSecrets,
  };
}

function isRetiredAnthropicModel(
  entry: Readonly<Record<string, unknown>>,
): boolean {
  if (entry.retired === true) {
    return true;
  }
  return (
    typeof entry.status === "string" &&
    entry.status.trim().toLowerCase() === "retired"
  );
}

function parseAnthropicModelCursor(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
): string {
  try {
    const cursor = normalizeProviderDiscoveredModels([{ id: value }])[0]?.id;
    if (cursor !== undefined) {
      return cursor;
    }
  } catch (error) {
    if (!(error instanceof ProviderDiscoveryError)) {
      throw error;
    }
  }
  throw createProtocolError(
    "Provider models response indicated more pages without a valid last_id cursor.",
    metadata,
  );
}

function parseAnthropicModelPage(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
  seenIds: Set<string>,
): ParsedAnthropicModelPage {
  const protocolError = (message: string) =>
    createProtocolError(message, metadata);
  if (!isPlainRecord(payload)) {
    throw protocolError("Provider models response must be a JSON object.");
  }
  const data = payload.data;
  if (!Array.isArray(data)) {
    throw protocolError("Provider models response is missing a data array.");
  }
  const rawHasMore = payload.has_more;
  if (rawHasMore !== undefined && typeof rawHasMore !== "boolean") {
    throw protocolError(
      "Provider models response contained an invalid has_more field.",
    );
  }
  const hasMore = rawHasMore ?? false;
  if (seenIds.size + data.length > ANTHROPIC_MODELS_MAX_ENTRIES) {
    throw protocolError(
      `Provider models response exceeded the maximum of ${ANTHROPIC_MODELS_MAX_ENTRIES} entries.`,
    );
  }
  if (hasMore && data.length === 0) {
    throw protocolError(
      "Provider models response indicated more pages on an empty page.",
    );
  }
  const lastId = hasMore
    ? parseAnthropicModelCursor(payload.last_id, metadata)
    : undefined;

  const models: ProviderDiscoveredModelCandidate[] = [];
  for (const entry of data) {
    if (!isPlainRecord(entry)) {
      throw protocolError(
        "Provider models response contained a malformed model entry.",
      );
    }
    const retired = isRetiredAnthropicModel(entry);
    const rawCandidate: Record<string, unknown> = {};
    if (Object.hasOwn(entry, "id")) {
      rawCandidate.id = entry.id;
    }
    if (!retired) {
      if (Object.hasOwn(entry, "display_name")) {
        rawCandidate.displayName = entry.display_name;
      }
      if (Object.hasOwn(entry, "max_input_tokens")) {
        rawCandidate.contextWindow = entry.max_input_tokens;
      }
    }
    let candidate: ProviderDiscoveredModelCandidate | undefined;
    try {
      candidate = normalizeProviderDiscoveredModels([rawCandidate])[0];
    } catch (error) {
      if (error instanceof ProviderDiscoveryError) {
        throw protocolError(error.message);
      }
      throw error;
    }
    if (candidate === undefined) {
      throw protocolError(
        "Provider models response contained a malformed model entry.",
      );
    }
    if (seenIds.has(candidate.id)) {
      throw protocolError(
        "Provider models response contained duplicate model ids.",
      );
    }
    seenIds.add(candidate.id);
    if (!retired) {
      models.push(candidate);
    }
  }

  if (hasMore && seenIds.size >= ANTHROPIC_MODELS_MAX_ENTRIES) {
    throw protocolError(
      `Provider models response indicated more pages remain beyond the maximum of ${ANTHROPIC_MODELS_MAX_ENTRIES} entries.`,
    );
  }

  return {
    models,
    hasMore,
    ...(lastId !== undefined ? { lastId } : {}),
  };
}

async function fetchModels(
  context: ProviderAdapterDiagnosticContext<AnthropicFields>,
): Promise<readonly ProviderDiscoveredModelCandidate[]> {
  const credential = requireValidProviderCredential(context.credential);
  if (!ANTHROPIC_AUTH_STRATEGIES.includes(context.auth.id)) {
    throw new ConfigError(
      `Adapter "${ANTHROPIC_ADAPTER_ID}" supports only ${ANTHROPIC_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
  const config = resolveAnthropicConfig(context.fields);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...ANTHROPIC_RESERVED_HEADERS,
    ...context.auth.reservedHeaders,
  ]);
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = adapterKnownSecrets(context, authHeaders);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    "anthropic-version": config.apiVersion,
    accept: "application/json",
  });
  const transport = createAdapterTransport(context, knownSecrets);
  const routes = createAnthropicRoutes(context.baseURL);
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  const activeModels: ProviderDiscoveredModelCandidate[] = [];
  let afterId: string | undefined;

  for (;;) {
    const response = await transport.send(
      {
        url: routes.models({
          limit: ANTHROPIC_MODELS_PAGE_LIMIT,
          ...(afterId !== undefined ? { afterId } : {}),
        }),
        method: "GET",
        headers,
      },
      context.attempt,
    );
    const payload = await transport.readJson<unknown>(
      response,
      context.attempt,
    );
    const metadata = adapterTransportMetadata(
      context,
      knownSecrets,
      response.requestId,
    );
    const page = parseAnthropicModelPage(payload, metadata, seenIds);
    activeModels.push(...page.models);
    if (!page.hasMore) {
      break;
    }
    if (page.lastId === undefined) {
      throw createProtocolError(
        "Provider models response indicated more pages without a valid last_id cursor.",
        metadata,
      );
    }
    if (seenCursors.has(page.lastId)) {
      throw createProtocolError(
        "Provider models response repeated a pagination cursor.",
        metadata,
      );
    }
    seenCursors.add(page.lastId);
    afterId = page.lastId;
  }

  try {
    return normalizeProviderDiscoveredModels(activeModels);
  } catch (error) {
    if (error instanceof ProviderDiscoveryError) {
      throw createProtocolError(
        error.message,
        adapterTransportMetadata(context, knownSecrets, undefined),
      );
    }
    throw error;
  }
}

async function countAnthropicTokens(
  context: ProviderAdapterTokenCountProviderContext<AnthropicFields>,
  request: ProviderTokenCountRequest,
): Promise<ProviderTokenCountResult> {
  const credential = requireValidProviderCredential(context.credential);
  if (!ANTHROPIC_AUTH_STRATEGIES.includes(context.auth.id)) {
    throw new ConfigError(
      `Adapter "${ANTHROPIC_ADAPTER_ID}" supports only ${ANTHROPIC_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
  const config = resolveAnthropicConfig(context.fields);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...ANTHROPIC_RESERVED_HEADERS,
    ...context.auth.reservedHeaders,
  ]);
  const preflightContext = {
    capabilities: context.capabilities ?? ANTHROPIC_CAPABILITIES,
    adapterName: ANTHROPIC_ADAPTER_ID,
    connection: context.connectionName,
    apiVersion: config.apiVersion,
  };
  preflightAnthropicTokenCountRequest(request, preflightContext);
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = adapterKnownSecrets(context, authHeaders);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    "anthropic-version": config.apiVersion,
    "content-type": "application/json",
    accept: "application/json",
  });
  const transport = createAdapterTransport(context, knownSecrets);
  const routes = createAnthropicRoutes(context.baseURL);
  const response = await transport.send(
    {
      url: routes.countTokens(),
      method: "POST",
      headers,
      body: JSON.stringify(
        buildAnthropicTokenCountRequestBody(request, preflightContext),
      ),
      model: request.model,
    },
    context.attempt,
  );
  const payload = await transport.readJson<unknown>(response, context.attempt);
  return parseAnthropicTokenCountResponse(
    payload,
    adapterTransportMetadata(
      context,
      knownSecrets,
      response.requestId,
      request.model,
    ),
  );
}

/** Built-in adapter definition for the Anthropic Messages protocol. */
export const anthropicAdapterDefinition: ProviderAdapterDefinition<AnthropicFields> =
  {
    id: ANTHROPIC_ADAPTER_ID,
    defaultCredentialEnv: ANTHROPIC_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: ANTHROPIC_CAPABILITIES,
    reservedHeaders: ANTHROPIC_RESERVED_HEADERS,
    validateFields: validateAnthropicFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: ANTHROPIC_AUTH_STRATEGIES,
        defaultStrategy: "x-api-key",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      const config = resolveAnthropicConfig(input.fields);
      if (!ANTHROPIC_AUTH_STRATEGIES.includes(input.auth.id)) {
        throw new ConfigError(
          `Adapter "${ANTHROPIC_ADAPTER_ID}" supports only ${ANTHROPIC_AUTH_STRATEGIES.join(" or ")} auth.`,
        );
      }
      return new AnthropicProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        headers: requireValidProviderHeaders(input.headers, [
          ...ANTHROPIC_RESERVED_HEADERS,
          ...input.auth.reservedHeaders,
        ]),
        connection: input.connectionName,
        apiVersion: config.apiVersion,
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
    async countTokens(context, request) {
      if (!isProviderBackedTokenCountContext(context)) {
        throw new ProviderError(
          `Adapter "${ANTHROPIC_ADAPTER_ID}" requires provider-backed token counting; estimated token counting is not supported.`,
          {
            category: "unsupported_capability",
            retryable: false,
            provider: ANTHROPIC_ADAPTER_ID,
            connection: context.connectionName,
            model: context.model,
          },
        );
      }
      return countAnthropicTokens(context, request);
    },
    async submitBatch(context, request) {
      return submitAnthropicBatch(context, request);
    },
    async getBatch(context, batchId) {
      return getAnthropicBatch(context, batchId);
    },
    async listBatches(context, request) {
      return listAnthropicBatches(context, request);
    },
    async cancelBatch(context, batchId) {
      return cancelAnthropicBatch(context, batchId);
    },
    async downloadBatchResults(context, resultRef) {
      return downloadAnthropicBatchResults(context, resultRef);
    },
  };
