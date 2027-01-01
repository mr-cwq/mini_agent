import {
  type CapabilityDescriptor,
  ConfigError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import {
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
  resolveProviderAuthStrategy,
} from "../adapters/security.js";
import type {
  ProviderAuthStrategy,
  ProviderAuthStrategyId,
} from "../adapters/types.js";
import type {
  AttemptAwareLLMProvider,
  ProviderAttemptContext,
} from "../attempt.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import { ANTHROPIC_CAPABILITIES } from "./capabilities.js";
import { ANTHROPIC_ADAPTER_ID } from "./constants.js";
import { resolveAnthropicConfig } from "./fields.js";
import {
  type AnthropicPreflightContext,
  buildAnthropicRequestBody,
  preflightAnthropicRequest,
} from "./request.js";
import { type AnthropicRoutes, createAnthropicRoutes } from "./routes.js";
import { streamAnthropicMessages } from "./stream.js";

const ANTHROPIC_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "x-api-key",
  "bearer",
];
const DEFAULT_ANTHROPIC_AUTH_STRATEGY: ProviderAuthStrategyId = "x-api-key";

export interface AnthropicProviderOptions {
  baseURL: string;
  apiKey: string;
  apiVersion?: string;
  headers?: Record<string, string>;
  capabilities?: CapabilityDescriptor;
  fetchImpl?: typeof fetch;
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

export class AnthropicProvider implements AttemptAwareLLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;
  private readonly routes: AnthropicRoutes;
  private readonly headers: Record<string, string>;
  private readonly knownSecrets: readonly string[];
  private readonly transport: ProviderHttpTransport;
  readonly connection: string | undefined;
  private readonly metadataConnection: string;
  private readonly preflightContext: AnthropicPreflightContext;

  constructor(options: AnthropicProviderOptions) {
    const config = resolveAnthropicConfig({
      ...(options.apiVersion !== undefined
        ? { apiVersion: options.apiVersion }
        : {}),
    });
    const auth =
      options.auth ??
      resolveProviderAuthStrategy(DEFAULT_ANTHROPIC_AUTH_STRATEGY);
    if (auth === undefined) {
      throw new ConfigError(
        `Adapter "${ANTHROPIC_ADAPTER_ID}" has no auth strategy.`,
      );
    }
    if (!ANTHROPIC_AUTH_STRATEGIES.includes(auth.id)) {
      throw new ConfigError(
        `Adapter "${ANTHROPIC_ADAPTER_ID}" supports only ${ANTHROPIC_AUTH_STRATEGIES.join(" or ")} auth.`,
      );
    }
    this.name = options.name ?? ANTHROPIC_ADAPTER_ID;
    this.connection = options.connection;
    this.metadataConnection = options.connection ?? this.name;
    this.capabilities = options.capabilities ?? ANTHROPIC_CAPABILITIES;
    this.preflightContext = {
      capabilities: this.capabilities,
      adapterName: this.name,
      connection: this.metadataConnection,
      apiVersion: config.apiVersion,
    };
    this.routes = createAnthropicRoutes(options.baseURL);
    const authHeaders = auth.createHeaders(options.apiKey);
    this.headers = mergeProviderRequestHeaders(options.headers ?? {}, {
      ...authHeaders,
      "anthropic-version": config.apiVersion,
      "content-type": "application/json",
    });
    this.knownSecrets = [
      options.apiKey,
      ...Object.values(authHeaders),
      ...Object.values(options.headers ?? {}),
    ].filter((value): value is string => value.length > 0);
    this.transport = new ProviderHttpTransport({
      ...(options.fetchImpl !== undefined
        ? { fetchImpl: options.fetchImpl }
        : {}),
      redirect: PROVIDER_REDIRECT_POLICY,
      provider: this.name,
      ...(options.connection !== undefined
        ? { connection: options.connection }
        : {}),
      knownSecrets: this.knownSecrets,
    });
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
    preflightAnthropicRequest(request, this.preflightContext);

    const response = await this.transport.send(
      {
        url: this.routes.messages(),
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(
          buildAnthropicRequestBody(request, this.preflightContext),
        ),
        model: request.model,
      },
      context,
    );
    const errorMetadata: ProviderTransportErrorMetadata = {
      provider: this.name,
      ...(this.connection !== undefined ? { connection: this.connection } : {}),
      model: request.model,
      attempt: context.attempt,
      ...(response.requestId !== undefined
        ? { requestId: response.requestId }
        : {}),
      knownSecrets: this.knownSecrets,
    };
    if (response.body === null) {
      throw createProtocolError(
        "Provider returned an empty response body.",
        errorMetadata,
      );
    }

    yield* streamAnthropicMessages({
      transport: this.transport,
      response,
      context,
      errorMetadata,
      adapterName: this.name,
      connection: this.metadataConnection,
      model: request.model,
    });
  }
}
