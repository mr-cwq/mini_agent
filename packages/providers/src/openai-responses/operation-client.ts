import { ConfigError } from "@mini-agent/core";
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
  ProviderAuthStrategy,
  ProviderAuthStrategyId,
} from "../adapters/types.js";
import type { ProviderTransportErrorMetadata } from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_RESERVED_HEADERS,
} from "./constants.js";
import {
  createOpenAIResponsesRoutes,
  type OpenAIResponsesRoutes,
} from "./routes.js";

export const OPENAI_RESPONSES_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] =
  Object.freeze(["bearer"]);

/** Validates the adapter's bearer-only auth strategy with a shared message. */
export function assertOpenAIResponsesAuthStrategy(
  authId: ProviderAuthStrategyId,
): void {
  if (!OPENAI_RESPONSES_AUTH_STRATEGIES.includes(authId)) {
    throw new ConfigError(
      `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
}

export interface OpenAIResponsesHttpClientContext {
  readonly connectionName: string;
  readonly baseURL: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly auth: ProviderAuthStrategy;
  readonly credential: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export interface CreateOpenAIResponsesHttpClientOptions {
  /** Optional content-type header merged after auth headers. */
  readonly contentType?: string;
}

export interface OpenAIResponsesHttpClient {
  readonly routes: OpenAIResponsesRoutes;
  readonly headers: Record<string, string>;
  readonly knownSecrets: readonly string[];
  readonly transport: ProviderHttpTransport;
  readonly connectionName: string;
}

/**
 * Builds the shared validated HTTP client for Responses operations: bearer auth,
 * credential, connection headers, base URL, routes, redirect policy, and
 * secret redaction. No network I/O occurs here.
 */
export function createOpenAIResponsesHttpClient(
  context: OpenAIResponsesHttpClientContext,
  options: CreateOpenAIResponsesHttpClientOptions = {},
): OpenAIResponsesHttpClient {
  assertOpenAIResponsesAuthStrategy(context.auth.id);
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
    ...(options.contentType !== undefined
      ? { "content-type": options.contentType }
      : {}),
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
  return {
    routes,
    headers,
    knownSecrets,
    transport,
    connectionName: context.connectionName,
  };
}

export interface OpenAIResponsesTransportMetadataInput {
  readonly connectionName: string;
  readonly attempt: number;
  readonly knownSecrets: readonly string[];
  readonly requestId?: string;
  readonly model?: string;
}

/** Builds shared sanitized transport metadata for Responses operations. */
export function createOpenAIResponsesTransportMetadata(
  input: OpenAIResponsesTransportMetadataInput,
): ProviderTransportErrorMetadata {
  return {
    provider: OPENAI_RESPONSES_ADAPTER_ID,
    connection: input.connectionName,
    ...(input.model !== undefined ? { model: input.model } : {}),
    attempt: input.attempt,
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    knownSecrets: input.knownSecrets,
  };
}
