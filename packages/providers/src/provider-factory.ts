import {
  type CapabilityDescriptor,
  computeCapabilityFingerprint,
  type LLMProvider,
  type ProviderBatchJob,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
  type ProviderBatchRequest,
  type ProviderBatchResultRef,
  type ProviderBatchResults,
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  preflightProviderBatchId,
  preflightProviderBatchListRequest,
  preflightProviderBatchRequest,
  preflightProviderBatchResultRef,
  preflightProviderEmbeddingRequest,
  preflightProviderRequest,
} from "@mini-agent/core";
import { resolveProviderConnectionAuth } from "./adapters/connection.js";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterDefinition,
  type ProviderAdapterOperationContext,
  type ProviderAdapterRegistry,
} from "./adapters/index.js";
import {
  type AttemptAwareLLMProvider,
  isAttemptAwareProvider,
  type ProviderAttemptContext,
} from "./attempt.js";
import {
  type ProviderBatchPollOptions,
  pollProviderBatchJob,
} from "./batch-poll.js";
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
  type ProviderAttemptOperation,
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
    adapterDef.preflightEmbeddingRequest?.(request, {
      capabilities: resolved.capabilities,
    });
    const embed = adapterDef.embed;
    if (embed === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${adapterDef.id}" does not implement embeddings.`,
        resolved,
      );
    }
    return this.executeAdapterOperation(
      resolved,
      "embed",
      request.signal,
      (context) => embed(context, request),
    );
  }

  /**
   * Submits a profile-scoped batch through the shared execution pipeline:
   * adapter preflight/JSONL build happens before upload, create, and job
   * normalization.
   */
  async submitBatch(
    profileName: string,
    request: ProviderBatchRequest,
  ): Promise<ProviderBatchJob> {
    const resolved = this.resolveProfile(profileName);
    const validated = preflightProviderBatchRequest(request, {
      capabilities: resolved.capabilities,
    });
    const submitBatch = resolved.adapter.submitBatch;
    if (submitBatch === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${resolved.adapter.id}" does not implement batch submission.`,
        resolved,
      );
    }
    return this.executeAdapterOperation(
      resolved,
      "batch_submit",
      validated.signal,
      (context) => submitBatch(context, validated),
    );
  }

  /** Retrieves one normalized batch job by id. */
  async getBatch(
    profileName: string,
    batchId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ProviderBatchJob> {
    const resolved = this.resolveBatchProfile(profileName);
    const id = preflightProviderBatchId(batchId, {
      path: "batchId",
      label: "batch id",
    });
    const getBatch = resolved.adapter.getBatch;
    if (getBatch === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${resolved.adapter.id}" does not implement batch status retrieval.`,
        resolved,
      );
    }
    return this.executeAdapterOperation(
      resolved,
      "batch_status",
      options.signal,
      (context) => getBatch(context, id),
    );
  }

  /** Lists profile-connection batch jobs with bounded paging options. */
  async listBatches(
    profileName: string,
    request: ProviderBatchListRequest = {},
  ): Promise<ProviderBatchListResponse> {
    const resolved = this.resolveBatchProfile(profileName);
    const validated = preflightProviderBatchListRequest(request);
    const listBatches = resolved.adapter.listBatches;
    if (listBatches === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${resolved.adapter.id}" does not implement batch listing.`,
        resolved,
      );
    }
    return this.executeAdapterOperation(
      resolved,
      "batch_list",
      validated.signal,
      (context) => listBatches(context, validated),
    );
  }

  /** Cancels one batch job by id. */
  async cancelBatch(
    profileName: string,
    batchId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ProviderBatchJob> {
    const resolved = this.resolveBatchProfile(profileName);
    const id = preflightProviderBatchId(batchId, {
      path: "batchId",
      label: "batch id",
    });
    const cancelBatch = resolved.adapter.cancelBatch;
    if (cancelBatch === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${resolved.adapter.id}" does not implement batch cancellation.`,
        resolved,
      );
    }
    return this.executeAdapterOperation(
      resolved,
      "batch_cancel",
      options.signal,
      (context) => cancelBatch(context, id),
    );
  }

  /** Downloads and parses one bounded batch result set from a file or batch ref. */
  async downloadBatchResults(
    profileName: string,
    resultRef: ProviderBatchResultRef,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ProviderBatchResults> {
    const resolved = this.resolveBatchProfile(profileName);
    const ref = preflightProviderBatchResultRef(resultRef, {
      path: "resultRef",
    });
    const downloadBatchResults = resolved.adapter.downloadBatchResults;
    if (downloadBatchResults === undefined) {
      throw unsupportedCapabilityError(
        `Adapter "${resolved.adapter.id}" does not implement batch result downloads.`,
        resolved,
      );
    }
    return this.executeAdapterOperation(
      resolved,
      "batch_file_download",
      options.signal,
      (context) => downloadBatchResults(context, ref),
    );
  }

  /**
   * Polls a batch job to completion with shared runtime timers, cancellation,
   * connection policy through status operations, and attempt observations.
   */
  async waitForBatch(
    profileName: string,
    batchId: string,
    options: ProviderBatchPollOptions = {},
  ): Promise<ProviderBatchJob> {
    const resolved = this.resolveBatchProfile(profileName);
    preflightProviderBatchId(batchId, {
      path: "batchId",
      label: "batch id",
    });
    return pollProviderBatchJob({
      ...options,
      runtime: this.executionRuntime,
      adapter: resolved.adapter.id,
      connection: resolved.connectionName,
      model: resolved.profile.model,
      fetchStatus: (signal) =>
        this.getBatch(profileName, batchId, {
          ...(signal !== undefined ? { signal } : {}),
        }),
    });
  }

  /**
   * Counts profile-scoped input tokens. Provider-backed profiles execute the
   * adapter hook through the shared pipeline with resolved credentials and
   * connection policy; estimated-only profiles remain offline with no
   * credential, keychain, or network I/O.
   */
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
    preflightProviderRequest(
      {
        model: request.model,
        ...(request.system !== undefined ? { system: request.system } : {}),
        messages: request.messages,
        tools: request.tools,
      },
      { adapter: adapterDef.id, capabilities: resolved.capabilities },
    );
    if (resolved.capabilities.tokenCounting.provider) {
      adapterDef.preflightTokenCountRequest?.(request, {
        capabilities: resolved.capabilities,
      });
      return this.executeAdapterOperation(
        resolved,
        "count_tokens",
        request.signal,
        (context) =>
          countTokens(
            {
              ...context,
              execution: "provider",
            },
            request,
          ),
        request.model,
      );
    }
    const context = {
      execution: "offline" as const,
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
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      operation: () => countTokens(context, request),
    });
  }

  private async resolveOperationResolution(resolved: ResolvedProviderProfile) {
    const { auth, credential } = await this.resolveConnectionAuth(resolved);
    return {
      connectionName: resolved.connectionName,
      baseURL: resolved.connection.baseURL,
      fields: resolved.connection.fields,
      headers: resolved.connection.headers,
      auth,
      credential,
      ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
    };
  }

  private async executeAdapterOperation<TResult>(
    resolved: ResolvedProviderProfile,
    operationKind: ProviderAttemptOperation,
    signal: AbortSignal | undefined,
    operation: (
      context: ProviderAdapterOperationContext<object>,
    ) => TResult | Promise<TResult>,
    model: string = resolved.profile.model,
  ): Promise<TResult> {
    const resolution = await this.resolveOperationResolution(resolved);
    return executeProviderOperation({
      adapter: resolved.adapter.id,
      connection: resolved.connectionName,
      model,
      runtime: this.executionRuntime,
      policy: providerConnectionExecutionPolicyInput(resolved.connection),
      operationKind,
      ...(signal !== undefined ? { signal } : {}),
      operation: (attempt) =>
        operation({
          ...resolution,
          attempt,
          model,
          capabilities: resolved.capabilities,
        }),
    });
  }

  private resolveBatchProfile(profileName: string): ResolvedProviderProfile {
    const resolved = this.resolveProfile(profileName);
    if (!resolved.capabilities.batch) {
      throw unsupportedCapabilityError(
        `Profile "${profileName}" does not support batch operations.`,
        resolved,
      );
    }
    return resolved;
  }

  private async connectionAdapter(
    resolved: ResolvedProviderProfile,
  ): Promise<LLMProvider> {
    const capabilityFingerprint = computeCapabilityFingerprint({
      adapter: resolved.adapter.id,
      model: resolved.profile.model,
      capabilities: resolved.capabilities,
    });
    const cacheKey = `${resolved.connectionName}\u0000${capabilityFingerprint}`;
    const existing = this.connectionAdapters.get(cacheKey);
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
      capabilities: resolved.capabilities,
      ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
    });
    this.connectionAdapters.set(cacheKey, inner);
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
      resolved.connection.fields,
    );
    const credential = await this.credentialResolver.resolve(
      resolved.connectionName,
      resolved.connection,
    );
    return { auth, credential };
  }
}
