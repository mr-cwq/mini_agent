import {
  type CapabilityDescriptor,
  ConfigError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { resolveProviderAuthStrategy } from "../adapters/security.js";
import type { ProviderAuthStrategy } from "../adapters/types.js";
import type {
  AttemptAwareLLMProvider,
  ProviderAttemptContext,
} from "../attempt.js";
import { createProtocolError } from "../transport/errors.js";
import { GOOGLE_GEMINI_CAPABILITIES } from "./capabilities.js";
import { GOOGLE_GEMINI_ADAPTER_ID } from "./constants.js";
import { resolveGoogleGeminiConfig } from "./fields.js";
import { normalizeGoogleGeminiModelId } from "./models.js";
import {
  assertGoogleGeminiAuthStrategy,
  createGoogleGeminiHttpClient,
  createGoogleGeminiTransportMetadata,
  GOOGLE_GEMINI_AUTH_STRATEGIES,
} from "./operation-client.js";
import {
  buildGoogleGeminiRequestBody,
  type GoogleGeminiPreflightContext,
  preflightGoogleGeminiRequest,
} from "./request.js";
import type { GoogleGeminiRoutes } from "./routes.js";
import { streamGoogleGeminiContent } from "./stream.js";

export interface GoogleGeminiProviderOptions {
  baseURL: string;
  apiKey: string;
  apiVersion?: string;
  headers?: Readonly<Record<string, string>>;
  capabilities?: CapabilityDescriptor;
  fetchImpl?: typeof fetch;
  now?: () => number;
  name?: string;
  connection?: string;
  auth?: ProviderAuthStrategy;
}

const NEVER_ABORTED_SIGNAL = new AbortController().signal;

function createBareAttemptContext(
  signal: AbortSignal | undefined,
): ProviderAttemptContext {
  return {
    attempt: 1,
    signal: signal ?? NEVER_ABORTED_SIGNAL,
    reportResponseStart() {
      // Bare single attempts have no execution timers to observe.
    },
    reportActivity() {
      // Bare single attempts have no execution timers to observe.
    },
  };
}

export class GoogleGeminiProvider implements AttemptAwareLLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;
  private readonly routes: GoogleGeminiRoutes;
  private readonly headers: Record<string, string>;
  private readonly knownSecrets: readonly string[];
  private readonly transport: ReturnType<
    typeof createGoogleGeminiHttpClient
  >["transport"];
  private readonly connectionName: string;
  readonly connection: string;
  private readonly preflightContext: GoogleGeminiPreflightContext;

  constructor(options: GoogleGeminiProviderOptions) {
    const config = resolveGoogleGeminiConfig(
      options.apiVersion !== undefined
        ? { apiVersion: options.apiVersion }
        : {},
    );
    const auth =
      options.auth ??
      resolveProviderAuthStrategy(GOOGLE_GEMINI_AUTH_STRATEGIES[0] ?? "");
    if (auth === undefined) {
      throw new ConfigError(
        `Adapter "${GOOGLE_GEMINI_ADAPTER_ID}" has no auth strategy.`,
      );
    }
    assertGoogleGeminiAuthStrategy(auth.id);
    this.name = options.name ?? GOOGLE_GEMINI_ADAPTER_ID;
    this.capabilities = options.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
    const client = createGoogleGeminiHttpClient(
      {
        connectionName: options.connection ?? this.name,
        baseURL: options.baseURL,
        headers: options.headers ?? {},
        auth,
        credential: options.apiKey,
        apiVersion: config.apiVersion,
        provider: this.name,
        ...(options.fetchImpl !== undefined
          ? { fetchImpl: options.fetchImpl }
          : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      },
      {
        contentType: "application/json",
        accept: "text/event-stream",
      },
    );
    this.preflightContext = {
      capabilities: this.capabilities,
      adapterName: this.name,
      connection: options.connection ?? this.name,
      apiVersion: config.apiVersion,
      baseURL: client.baseURL,
    };
    this.routes = client.routes;
    this.headers = client.headers;
    this.knownSecrets = client.knownSecrets;
    this.transport = client.transport;
    this.connectionName = options.connection ?? this.name;
    this.connection = this.connectionName;
  }

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    return this.streamAttempt(
      request,
      createBareAttemptContext(request.signal),
    );
  }

  async *streamAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncGenerator<ProviderEvent> {
    preflightGoogleGeminiRequest(request, this.preflightContext);
    const model = normalizeGoogleGeminiModelId(request.model);
    if (model === undefined) {
      throw new ConfigError(
        "Google Gemini provider requires a valid model id.",
      );
    }

    const response = await this.transport.send(
      {
        url: this.routes.streamGenerateContent(model),
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(
          buildGoogleGeminiRequestBody(request, this.preflightContext),
        ),
        model: request.model,
      },
      context,
    );
    const errorMetadata = createGoogleGeminiTransportMetadata({
      provider: this.name,
      connectionName: this.connectionName,
      attempt: context.attempt,
      knownSecrets: this.knownSecrets,
      model: request.model,
      ...(response.requestId !== undefined
        ? { requestId: response.requestId }
        : {}),
    });
    if (response.body === null) {
      throw createProtocolError(
        "Provider returned an empty response body.",
        errorMetadata,
      );
    }

    yield* streamGoogleGeminiContent({
      transport: this.transport,
      response,
      context,
      errorMetadata,
      adapterName: this.name,
      connection: this.connectionName,
      model: request.model,
      ...(this.preflightContext.apiVersion !== undefined
        ? { apiVersion: this.preflightContext.apiVersion }
        : {}),
    });
  }
}
