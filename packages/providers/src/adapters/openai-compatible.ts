import { ConfigError } from "@mini-agent/core";
import {
  OPENAI_COMPATIBLE_CAPABILITIES,
  OpenAICompatibleProvider,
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
  isPlainRecord,
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
  resolveSingleStrategyAuthConfig,
  validateProviderBaseURL,
  validateProviderCredential,
  validateProviderHeaders,
} from "./security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderAdapterDefinition,
  type ProviderAdapterDiagnosticContext,
  type ProviderAdapterIssue,
  type ProviderAdapterValidationContext,
  type ProviderAdapterValidationResult,
  type ProviderDiscoveredModelCandidate,
} from "./types.js";
import { validationOk } from "./validation.js";

export const OPENAI_COMPATIBLE_ADAPTER_ID = "openai-compatible";
export const OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV = "MINI_AGENT_API_KEY";

type OpenAICompatibleFields = Record<string, never>;

function validateOpenAICompatibleFields(
  raw: Readonly<Record<string, unknown>>,
  context: ProviderAdapterValidationContext,
): ProviderAdapterValidationResult<OpenAICompatibleFields> {
  const issues = Object.keys(raw).map((key) => ({
    path: `${context.path}.${key}`,
    message: `Unknown field for adapter "${OPENAI_COMPATIBLE_ADAPTER_ID}".`,
  }));
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return validationOk(Object.freeze({}) as OpenAICompatibleFields);
}

function formatIssues(
  prefix: string,
  issues: readonly ProviderAdapterIssue[],
): string {
  return `${prefix}: ${issues
    .map((issue) => `${issue.path}: ${issue.message}`)
    .join("; ")}`;
}

function requireValidCredential(value: string): string {
  const result = validateProviderCredential(value, { path: "credential" });
  if (!result.ok) {
    throw new ConfigError(
      formatIssues("Invalid provider credential", result.issues),
    );
  }
  return result.value;
}

function requireValidHeaders(
  headers: Readonly<Record<string, string>>,
  reservedHeaders: readonly string[],
): Record<string, string> {
  const result = validateProviderHeaders(headers, {
    path: "headers",
    reservedHeaders,
  });
  if (!result.ok) {
    throw new ConfigError(
      formatIssues("Invalid provider headers", result.issues),
    );
  }
  return result.value;
}

function requireValidBaseURL(value: string): string {
  const result = validateProviderBaseURL(value, { path: "baseURL" });
  if (!result.ok) {
    throw new ConfigError(
      formatIssues("Invalid provider base URL", result.issues),
    );
  }
  return result.value.normalized;
}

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
  const credential = requireValidCredential(context.credential);
  const connectionHeaders = requireValidHeaders(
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
  const response = await transport.send(
    {
      url: `${context.baseURL.replace(/\/+$/, "")}/models`,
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
    validateFields: validateOpenAICompatibleFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: ["bearer"],
        defaultStrategy: "bearer",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      if (input.auth.id !== "bearer") {
        throw new ConfigError(
          `Adapter "${OPENAI_COMPATIBLE_ADAPTER_ID}" supports only the bearer auth strategy.`,
        );
      }
      return new OpenAICompatibleProvider({
        baseURL: requireValidBaseURL(input.baseURL),
        apiKey: requireValidCredential(input.credential),
        headers: requireValidHeaders(input.headers, input.auth.reservedHeaders),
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
  };
