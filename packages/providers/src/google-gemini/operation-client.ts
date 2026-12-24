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
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_RESERVED_HEADERS,
} from "./constants.js";
import { parseGoogleGeminiErrorHint } from "./errors.js";
import { resolveGoogleGeminiConfig } from "./fields.js";
import { createGoogleGeminiRoutes, type GoogleGeminiRoutes } from "./routes.js";

export const GOOGLE_GEMINI_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] =
  Object.freeze(["x-goog-api-key"]);

/** Validates the adapter's x-goog-api-key-only auth strategy. */
export function assertGoogleGeminiAuthStrategy(
  authId: ProviderAuthStrategyId,
): void {
  if (!GOOGLE_GEMINI_AUTH_STRATEGIES.includes(authId)) {
    throw new ConfigError(
      `Adapter "${GOOGLE_GEMINI_ADAPTER_ID}" supports only ${GOOGLE_GEMINI_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
}

export interface GoogleGeminiHttpClientContext {
  readonly connectionName: string;
  readonly baseURL: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly auth: ProviderAuthStrategy;
  readonly credential: string;
  readonly apiVersion?: string;
  /** Provider id attached to sanitized transport errors; defaults to adapter id. */
  readonly provider?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export interface CreateGoogleGeminiHttpClientOptions {
  /** Optional content-type header merged after auth headers. */
  readonly contentType?: string;
  /** Accept header; defaults to `application/json`. */
  readonly accept?: string;
}

export interface GoogleGeminiHttpClient {
  readonly routes: GoogleGeminiRoutes;
  readonly headers: Record<string, string>;
  readonly knownSecrets: readonly string[];
  readonly transport: ProviderHttpTransport;
  readonly connectionName: string;
  readonly apiVersion: string;
  readonly baseURL: string;
}

/**
 * Builds the shared validated HTTP client for Gemini operations: auth,
 * credential, connection headers, base URL, versioned routes, redirect policy,
 * secret redaction, and the Google RPC error-hint hook. No network I/O occurs.
 */
export function createGoogleGeminiHttpClient(
  context: GoogleGeminiHttpClientContext,
  options: CreateGoogleGeminiHttpClientOptions = {},
): GoogleGeminiHttpClient {
  assertGoogleGeminiAuthStrategy(context.auth.id);
  const credential = requireValidProviderCredential(context.credential);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...GOOGLE_GEMINI_RESERVED_HEADERS,
    ...context.auth.reservedHeaders,
  ]);
  const config = resolveGoogleGeminiConfig(
    context.apiVersion !== undefined ? { apiVersion: context.apiVersion } : {},
  );
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = [
    ...new Set([
      credential,
      ...Object.values(authHeaders),
      ...Object.values(connectionHeaders),
    ]),
  ].filter((value) => value.length > 0);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    accept: options.accept ?? "application/json",
    ...(options.contentType !== undefined
      ? { "content-type": options.contentType }
      : {}),
  });
  const baseURL = requireValidProviderBaseURL(context.baseURL);
  const routes = createGoogleGeminiRoutes(baseURL, config.apiVersion);
  const transport = new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: context.provider ?? GOOGLE_GEMINI_ADAPTER_ID,
    connection: context.connectionName,
    knownSecrets,
    errorHint: parseGoogleGeminiErrorHint,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
  return {
    routes,
    headers,
    knownSecrets,
    transport,
    connectionName: context.connectionName,
    apiVersion: config.apiVersion,
    baseURL,
  };
}

export interface GoogleGeminiTransportMetadataInput {
  readonly provider?: string;
  readonly connectionName: string;
  readonly attempt: number;
  readonly knownSecrets: readonly string[];
  readonly requestId?: string;
  readonly model?: string;
}

/** Builds shared sanitized transport metadata for Gemini operations. */
export function createGoogleGeminiTransportMetadata(
  input: GoogleGeminiTransportMetadataInput,
): ProviderTransportErrorMetadata {
  return {
    provider: input.provider ?? GOOGLE_GEMINI_ADAPTER_ID,
    connection: input.connectionName,
    ...(input.model !== undefined ? { model: input.model } : {}),
    attempt: input.attempt,
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    knownSecrets: input.knownSecrets,
  };
}
