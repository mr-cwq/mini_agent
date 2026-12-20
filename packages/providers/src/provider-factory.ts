import {
  type CapabilityDescriptor,
  ConfigError,
  type LLMProvider,
  type ProviderEvent,
  type ProviderRequest,
  preflightProviderRequest,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterDefinition,
  type ProviderAdapterRegistry,
} from "./adapters/index.js";
import { validateProviderCredential } from "./adapters/security.js";
import {
  type AttemptAwareLLMProvider,
  isAttemptAwareProvider,
  type ProviderAttemptContext,
} from "./attempt.js";
import {
  type ResolvedProviderProfile,
  resolveProviderProfile,
} from "./config/resolve.js";
import type {
  ProviderConfig,
  ProviderConnectionConfig,
} from "./config/schema.js";
import {
  createResilientProvider,
  type ProviderExecutionPolicyInput,
  ProviderExecutionRuntime,
  type ResilientProvider,
} from "./execution/index.js";

/** Resolves the credential for one canonical provider connection. */
export interface ProviderCredentialResolver {
  resolve(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<string>;
}

/** Environment-only credential seam used until the credential service lands. */
export function createEnvironmentCredentialResolver(
  env: Record<string, string | undefined> = process.env,
): ProviderCredentialResolver {
  return {
    async resolve(
      _connectionName: string,
      connection: ProviderConnectionConfig,
    ): Promise<string> {
      const value = env[connection.apiKeyEnv];
      if (value === undefined || value === "") {
        throw new ConfigError(
          `Environment variable "${connection.apiKeyEnv}" is not set.`,
        );
      }
      const validated = validateProviderCredential(value, {
        path: `credential (${connection.apiKeyEnv})`,
      });
      if (!validated.ok) {
        throw new ConfigError(
          `Invalid credential from environment variable "${connection.apiKeyEnv}": ${validated.issues
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join("; ")}`,
        );
      }
      return validated.value;
    },
  };
}

export interface ProviderFactoryOptions {
  readonly config: ProviderConfig;
  readonly registry?: ProviderAdapterRegistry;
  readonly executionRuntime?: ProviderExecutionRuntime;
  readonly credentialResolver?: ProviderCredentialResolver;
  /** Environment used by the default environment credential resolver. */
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
}

function connectionPolicy(
  connection: ProviderConnectionConfig,
): ProviderExecutionPolicyInput {
  return {
    timeouts: connection.timeouts,
    retry: connection.retry,
    limits: connection.limits,
    circuitBreaker: connection.circuitBreaker,
  };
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
  constructor(
    private readonly attemptAware: AttemptAwareLLMProvider,
    adapterId: string,
    capabilities: CapabilityDescriptor,
  ) {
    super(attemptAware, adapterId, capabilities);
  }

  streamAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncIterable<ProviderEvent> {
    this.assertCapabilities(request);
    return this.attemptAware.streamAttempt(request, context);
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
      createEnvironmentCredentialResolver(options.env ?? process.env);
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
      policy: connectionPolicy(resolved.connection),
    });
    this.providers.set(profileName, provider);
    return provider;
  }

  private async connectionAdapter(
    resolved: ResolvedProviderProfile,
  ): Promise<LLMProvider> {
    const existing = this.connectionAdapters.get(resolved.connectionName);
    if (existing !== undefined) {
      return existing;
    }
    const adapterDef: ProviderAdapterDefinition<object> = resolved.adapter;
    const authResult = adapterDef.resolveAuth(resolved.connection.auth, {
      connectionName: resolved.connectionName,
      path: `providers.${resolved.connectionName}`,
    });
    if (!authResult.ok) {
      throw new ConfigError(
        `Invalid auth configuration for provider connection "${resolved.connectionName}": ${authResult.issues
          .map((issue) => `${issue.path}: ${issue.message}`)
          .join("; ")}`,
      );
    }
    const credential = await this.credentialResolver.resolve(
      resolved.connectionName,
      resolved.connection,
    );
    const inner = adapterDef.createProvider({
      connectionName: resolved.connectionName,
      baseURL: resolved.connection.baseURL,
      fields: resolved.connection.fields,
      headers: resolved.connection.headers,
      auth: authResult.value,
      credential,
      ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
    });
    this.connectionAdapters.set(resolved.connectionName, inner);
    return inner;
  }
}
