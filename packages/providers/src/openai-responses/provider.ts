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
import { OPENAI_RESPONSES_CAPABILITIES } from "./capabilities.js";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import {
  buildOpenAIResponsesRequestBody,
  type OpenAIResponsesPreflightContext,
  preflightOpenAIResponsesRequest,
} from "./request.js";
import {
  createOpenAIResponsesRoutes,
  type OpenAIResponsesRoutes,
} from "./routes.js";
import { streamOpenAIResponses } from "./stream.js";

const OPENAI_RESPONSES_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "bearer",
];
const DEFAULT_OPENAI_RESPONSES_AUTH_STRATEGY: ProviderAuthStrategyId = "bearer";

export interface OpenAIResponsesProviderOptions {
  baseURL: string;
  apiKey: string;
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

export class OpenAIResponsesProvider implements AttemptAwareLLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;
  private readonly routes: OpenAIResponsesRoutes;
  private readonly headers: Record<string, string>;
  private readonly knownSecrets: readonly string[];
  private readonly transport: ProviderHttpTransport;
  private readonly connection: string | undefined;
  private readonly preflightContext: OpenAIResponsesPreflightContext;

  constructor(options: OpenAIResponsesProviderOptions) {
    const auth =
      options.auth ??
      resolveProviderAuthStrategy(DEFAULT_OPENAI_RESPONSES_AUTH_STRATEGY);
    if (auth === undefined) {
      throw new ConfigError(
        `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" has no auth strategy.`,
      );
    }
    if (!OPENAI_RESPONSES_AUTH_STRATEGIES.includes(auth.id)) {
      throw new ConfigError(
        `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_AUTH_STRATEGIES.join(" or ")} auth.`,
      );
    }
    this.name = options.name ?? OPENAI_RESPONSES_ADAPTER_ID;
    this.connection = options.connection;
    this.capabilities = options.capabilities ?? OPENAI_RESPONSES_CAPABILITIES;
    this.preflightContext = {
      capabilities: this.capabilities,
      adapterName: this.name,
    };
    this.routes = createOpenAIResponsesRoutes(options.baseURL);
    const authHeaders = auth.createHeaders(options.apiKey);
    this.headers = mergeProviderRequestHeaders(options.headers ?? {}, {
      ...authHeaders,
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
    preflightOpenAIResponsesRequest(request, this.preflightContext);

    const response = await this.transport.send(
      {
        url: this.routes.responses(),
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(
          buildOpenAIResponsesRequestBody(request, {
            adapterName: this.name,
          }),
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

    yield* streamOpenAIResponses({
      transport: this.transport,
      response,
      context,
      errorMetadata,
      enableCitations: this.capabilities.citations,
      adapterName: this.name,
      model: request.model,
    });
  }
}
