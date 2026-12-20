import { ConfigError, type LLMProvider } from "@mini-agent/core";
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
  hasControlCharacters,
  isPlainRecord,
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
  resolveSingleStrategyAuthConfig,
  validateProviderCredential,
} from "./security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderAdapterDefinition,
  type ProviderAdapterDiagnosticContext,
  type ProviderAdapterValidationContext,
  type ProviderAdapterValidationResult,
  type ProviderDiscoveredModelCandidate,
} from "./types.js";

export const OPENAI_COMPATIBLE_ADAPTER_ID = "openai-compatible";
export const OPENAI_COMPATIBLE_DEFAULT_CREDENTIAL_ENV = "MINI_AGENT_API_KEY";

type OpenAICompatibleFields = Record<string, never>;

function ok<T>(value: T): ProviderAdapterValidationResult<T> {
  return { ok: true, value };
}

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
  return ok(Object.freeze({}) as OpenAICompatibleFields);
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

  const seen = new Set<string>();
  const models: ProviderDiscoveredModelCandidate[] = [];
  for (const entry of data) {
    if (!isPlainRecord(entry)) {
      throw protocolError(
        "Provider models response contained a malformed model entry.",
      );
    }
    const id = entry.id;
    if (
      typeof id !== "string" ||
      id.trim() === "" ||
      id.length > MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH ||
      hasControlCharacters(id)
    ) {
      throw protocolError(
        "Provider models response contained an invalid model id.",
      );
    }
    if (seen.has(id)) {
      throw protocolError(
        "Provider models response contained duplicate model ids.",
      );
    }
    seen.add(id);
    models.push({ id });
  }
  return models;
}

async function fetchModels(
  context: ProviderAdapterDiagnosticContext<OpenAICompatibleFields>,
): Promise<readonly ProviderDiscoveredModelCandidate[]> {
  const authHeaders = context.auth.createHeaders(context.credential);
  const knownSecrets = diagnosticKnownSecrets(context, authHeaders);
  const headers = mergeProviderRequestHeaders(context.headers, {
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

function createOpenAICompatibleProvider(input: {
  readonly baseURL: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly credential: string;
  readonly fetchImpl?: typeof fetch;
}): LLMProvider {
  const credential = validateProviderCredential(input.credential, {
    path: "credential",
  });
  if (!credential.ok) {
    throw new ConfigError(
      `Invalid provider credential: ${credential.issues
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return new OpenAICompatibleProvider({
    baseURL: input.baseURL,
    apiKey: credential.value,
    headers: { ...input.headers },
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });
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
      return ok(baseURL.normalized);
    },
    createProvider(input) {
      return createOpenAICompatibleProvider({
        baseURL: input.baseURL,
        headers: input.headers,
        credential: input.credential,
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
