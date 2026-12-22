import {
  type CapabilityDescriptor,
  type LLMProvider,
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  preflightProviderEmbeddingRequest,
  preflightProviderRequest,
} from "@mini-agent/core";
import { resolveProviderConnectionAuth } from "./adapters/connection.js";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterDefinition,
  type ProviderAdapterRegistry,
} from "./adapters/index.js";
import {
  type AttemptAwareLLMProvider,
  isAttemptAwareProvider,
  type ProviderAttemptContext,
} from "./attempt.js";
import {
  type ResolvedProviderProfile,
  resolveProviderProfile,
} from "./config/resolve.js";
import type { ProviderConfig } from "./config/schema.js";
import {
  createProviderCredentialService,
  type ProviderCredentialResolver,
} from "./credentials/index.js";
import {
  createResilientProvider,
  executeProviderOperation,
  ProviderExecutionRuntime,
  providerConnectionExecutionPolicyInput,
  type ResilientProvider,
} from "./execution/index.js";

export interface ProviderFactoryOptions {
  readonly config: ProviderConfig;
  readonly registry?: ProviderAdapterRegistry;
  readonly executionRuntime?: ProviderExecutionRuntime;
  /** Explicit resolver/service; defaults to the full env -> keychain service. */
  readonly credentialResolver?: ProviderCredentialResolver;
  /** Environment used by the default credential service. */
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
}

class CapabilityScopedProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;

  constructor(
    protected readonly inner: LLMProvider,
    protected readonly adapterId: string,
    capabilities: CapabilityDescriptor,
  ) {
    this.name = inner.name;
    this.capabilities = capabilities;
  }

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.assertCapabilities(request);
    return this.inner.stream(request);
  }

  protected assertCapabilities(request: ProviderRequest): void {
    preflightProviderRequest(request, {
      adapter: this.adapterId,
      capabilities: this.capabilities,
    });
  }
}

class AttemptAwareCapabilityScopedProvider
  extends CapabilityScopedProvider
  implements AttemptAwareLLMProvider
{
  streamAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncIterable<ProviderEvent> {
    this.assertCapabilities(request);
    return (this.inner as AttemptAwareLLMProvider).streamAttempt(
      request,
      context,
    );
  }
}

function scopeProviderCapabilities(
  inner: LLMProvider,
  adapterId: string,
  capabilities: CapabilityDescriptor,
): LLMProvider {
  return isAttemptAwareProvider(inner)
    ? new AttemptAwareCapabilityScopedProvider(inner, adapterId, capabilities)
    : new CapabilityScopedProvider(inner, adapterId, capabilities);
}

function unsupportedCapabilityError(
  message: string,
  resolved: ResolvedProviderProfile,
): ProviderError {
  return new ProviderError(message, {
    category: "unsupported_capability",
    retryable: false,
    provider: resolved.adapter.id,
    connection: resolved.connectionName,
    model: resolved.profile.model,
  });
}

/**
 * Builds resilient providers from canonical provider configuration. Shares one
 * execution runtime across connections, caches the inner adapter per
 * connection, and returns one cached provider per profile.
 */
export class ProviderFactory {
  readonly config: ProviderConfig;
  readonly registry: ProviderAdapterRegistry;
  readonly executionRuntime: ProviderExecutionRuntime;
  readonly credentialResolver: ProviderCredentialResolver;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly connectionAdapters = new Map<string, LLMProvider>();
  private readonly providers = new Map<string, ResilientProvider>();

  constructor(options: ProviderFactoryOptions) {
    this.config = options.config;
    this.registry = options.registry ?? createDefaultProviderRegistry();
    this.executionRuntime =
      options.executionRuntime ?? new ProviderExecutionRuntime();
    this.credentialResolver =
      options.credentialResolver ??
      createProviderCredentialService({ env: options.env ?? process.env });
    this.fetchImpl = options.fetchImpl;
  }

  /** Resolves profile, connection, adapter, capabilities, and context window. */
  resolveProfile(profileName: string): ResolvedProviderProfile {
    return resolveProviderProfile(this.config, profileName, this.registry);
  }

  async createProvider(profileName: string): Promise<ResilientProvider> {
    const existing = this.providers.get(profileName);
    if (existing !== undefined) {
      return existing;
    }
    const resolved = this.resolveProfile(profileName);
    const inner = await this.connectionAdapter(resolved);
    const scoped = scopeProviderCapabilities(
      inner,
      resolved.adapter.id,
      resolved.capabilities,
    );
    const provider = createResilientProvider(scoped, {
      runtime: this.executionRuntime,
      connection: resolved.connectionName,
      policy: providerConnectionExecutionPolicyInput(resolved.connection),
    });
    this.providers.set(profileName, provider);
    return provider;
  }

  /**
   * Runs a profile-scoped embeddings operation through the shared execution
   * pipeline (permits, breaker, timeouts, retries, cancellation, observations).
   */
  async embed(
    profileName: string,
    request: ProviderEmbeddingRequest,
  ): Promise<ProviderEmbeddingResponse> {
    const resolved = this.resolveProfile(profileName);
    preflightProviderEmbeddingRequest(request, {
      capabilities: resolved.capabilities,
    });
    const adapterDef = resolved.adapter;
    const embed = adapterDef.embed;
    if (embed === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${adapterDef.id}" does not implement embeddings.`,
        resolved,
      );
    }
    const { auth, credential } = await this.resolveConnectionAuth(resolved);
    const resolution = {
      connectionName: resolved.connectionName,
      baseURL: resolved.connection.baseURL,
      fields: resolved.connection.fields,
      headers: resolved.connection.headers,
      auth,
      credential,
      ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
    };
    return executeProviderOperation({
      adapter: adapterDef.id,
      connection: resolved.connectionName,
      model: resolved.profile.model,
      runtime: this.executionRuntime,
      policy: providerConnectionExecutionPolicyInput(resolved.connection),
      operationKind: "embed",
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      operation: (attempt) =>
        embed(
          { ...resolution, attempt, model: resolved.profile.model },
          request,
        ),
    });
  }

  /** Offline profile-scoped token counting; performs no network or keychain I/O. */
  async countTokens(
    profileName: string,
    request: ProviderTokenCountRequest,
  ): Promise<ProviderTokenCountResult> {
    const resolved = this.resolveProfile(profileName);
    if (
      !resolved.capabilities.tokenCounting.estimated &&
      !resolved.capabilities.tokenCounting.provider
    ) {
      throw unsupportedCapabilityError(
        `Profile "${profileName}" does not support token counting.`,
        resolved,
      );
    }
    const adapterDef = resolved.adapter;
    const countTokens = adapterDef.countTokens;
    if (countTokens === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${adapterDef.id}" does not implement token counting.`,
        resolved,
      );
    }
    const context = {
      connectionName: resolved.connectionName,
      baseURL: resolved.connection.baseURL,
      fields: resolved.connection.fields,
      headers: resolved.connection.headers,
      model: request.model,
    };
    return executeProviderOperation({
      adapter: adapterDef.id,
      connection: resolved.connectionName,
      model: request.model,
      runtime: this.executionRuntime,
      policy: providerConnectionExecutionPolicyInput(resolved.connection),
      operationKind: "count_tokens",
      operation: () => countTokens(context, request),
    });
  }

  private async connectionAdapter(
    resolved: ResolvedProviderProfile,
  ): Promise<LLMProvider> {
    const existing = this.connectionAdapters.get(resolved.connectionName);
    if (existing !== undefined) {
      return existing;
    }
    const adapterDef: ProviderAdapterDefinition<object> = resolved.adapter;
    const { auth, credential } = await this.resolveConnectionAuth(resolved);
    const inner = adapterDef.createProvider({
      connectionName: resolved.connectionName,
      baseURL: resolved.connection.baseURL,
      fields: resolved.connection.fields,
      headers: resolved.connection.headers,
      auth,
      credential,
      ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
    });
    this.connectionAdapters.set(resolved.connectionName, inner);
    return inner;
  }

  private async resolveConnectionAuth(
    resolved: ResolvedProviderProfile,
  ): Promise<{
    auth: ReturnType<typeof resolveProviderConnectionAuth>;
    credential: string;
  }> {
    const adapterDef: ProviderAdapterDefinition<object> = resolved.adapter;
    const auth = resolveProviderConnectionAuth(
      adapterDef,
      resolved.connectionName,
      resolved.connection.auth,
    );
    const credential = await this.credentialResolver.resolve(
      resolved.connectionName,
      resolved.connection,
    );
    return { auth, credential };
  }
}
