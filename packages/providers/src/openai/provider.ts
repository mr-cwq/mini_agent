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
import type { ProviderAuthStrategy } from "../adapters/types.js";
import type {
  AttemptAwareLLMProvider,
  ProviderAttemptContext,
} from "../attempt.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import {
  getDefaultOpenAICompatibleDialectRegistry,
  type OpenAICompatibleDialectDefinition,
  type OpenAICompatibleDialectRegistry,
  type OpenAICompatibleVariant,
} from "./dialects.js";
import {
  type OpenAICompatibleFields,
  resolveOpenAICompatibleConfig,
} from "./fields.js";
import {
  buildOpenAICompatibleRequestBody,
  type OpenAICompatiblePreflightContext,
  preflightOpenAICompatibleRequest,
} from "./request.js";
import {
  createOpenAICompatibleRoutes,
  type OpenAICompatibleRoutes,
  variantAuthPolicy,
} from "./routes.js";
import { streamOpenAICompatibleChat } from "./stream.js";

export interface OpenAICompatibleProviderOptions {
  baseURL: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  name?: string;
  connection?: string;
  variant?: OpenAICompatibleVariant;
  dialect?: string;
  apiVersion?: string;
  auth?: ProviderAuthStrategy;
  dialectRegistry?: OpenAICompatibleDialectRegistry;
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

export class OpenAICompatibleProvider implements AttemptAwareLLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;
  private readonly routes: OpenAICompatibleRoutes;
  private readonly headers: Record<string, string>;
  private readonly knownSecrets: readonly string[];
  private readonly transport: ProviderHttpTransport;
  readonly connection: string | undefined;
  private readonly metadataConnection: string;
  private readonly preflightContext: OpenAICompatiblePreflightContext;
  private readonly dialect: OpenAICompatibleDialectDefinition;

  constructor(options: OpenAICompatibleProviderOptions) {
    const fields: OpenAICompatibleFields = {
      ...(options.variant !== undefined ? { variant: options.variant } : {}),
      ...(options.dialect !== undefined ? { dialect: options.dialect } : {}),
      ...(options.apiVersion !== undefined
        ? { apiVersion: options.apiVersion }
        : {}),
    };
    const config = resolveOpenAICompatibleConfig(
      fields,
      options.dialectRegistry ?? getDefaultOpenAICompatibleDialectRegistry(),
    );
    const policy = variantAuthPolicy(config.variant);
    const auth =
      options.auth ?? resolveProviderAuthStrategy(policy.defaultStrategy);
    if (auth === undefined) {
      throw new ConfigError(
        `OpenAI-compatible variant "${config.variant}" has no auth strategy.`,
      );
    }
    if (!policy.allowed.includes(auth.id)) {
      throw new ConfigError(
        `OpenAI-compatible variant "${config.variant}" supports only ${policy.allowed.join(" or ")} auth.`,
      );
    }
    this.name = options.name ?? "openai-compatible";
    this.connection = options.connection;
    this.metadataConnection = options.connection ?? this.name;
    this.capabilities = config.dialect.createCapabilities(config.variant);
    this.preflightContext = {
      capabilities: this.capabilities,
      dialect: config.dialect,
      variant: config.variant,
      adapterName: this.name,
      connection: this.metadataConnection,
    };
    this.dialect = config.dialect;
    this.routes = createOpenAICompatibleRoutes(config, options.baseURL);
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
    preflightOpenAICompatibleRequest(request, this.preflightContext);

    const response = await this.transport.send(
      {
        url: this.routes.chat(request.model),
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(
          buildOpenAICompatibleRequestBody(request, this.preflightContext),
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

    yield* streamOpenAICompatibleChat({
      transport: this.transport,
      response,
      context,
      errorMetadata,
      connection: this.metadataConnection,
      dialect: this.dialect,
      adapterName: this.name,
      model: request.model,
      enableCitations: this.capabilities.citations,
    });
  }
}
