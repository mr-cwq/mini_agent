import type {
  CapabilityDescriptor,
  CapabilityOverrides,
  LLMProvider,
  ProviderBatchJob,
  ProviderBatchListRequest,
  ProviderBatchListResponse,
  ProviderBatchRequest,
  ProviderBatchResultRef,
  ProviderBatchResults,
  ProviderEmbeddingRequest,
  ProviderEmbeddingResponse,
  ProviderTokenCountRequest,
  ProviderTokenCountResult,
} from "@mini-agent/core";
import type { ProviderAttemptContext } from "../attempt.js";

/** One path-named validation problem in a provider connection or adapter input. */
export interface ProviderAdapterIssue {
  /** Dot-separated path into the configuration or input. */
  readonly path: string;
  readonly message: string;
}

/** Result of validating provider adapter input without performing I/O. */
export type ProviderAdapterValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ProviderAdapterIssue[] };

/** Context shared by adapter validation hooks. */
export interface ProviderAdapterValidationContext {
  /** Canonical connection name. */
  readonly connectionName: string;
  /** Dot-separated path to the connection configuration, e.g. `providers.primary`. */
  readonly path: string;
  /**
   * Raw adapter-specific connection fields, available to hooks that need to
   * adapt endpoint or auth behavior to fields such as `variant`.
   */
  readonly fields?: Readonly<Record<string, unknown>>;
}

/** Validated base URL with its normalized serialized form. */
export interface ValidatedProviderBaseURL {
  readonly url: URL;
  /** Serialized URL with host lower-cased and trailing path slashes removed. */
  readonly normalized: string;
  /** True when the host is `localhost`, `127.0.0.0/8`, or `::1`. */
  readonly loopback: boolean;
}

export const PROVIDER_AUTH_STRATEGY_IDS = [
  "bearer",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
] as const;

export type ProviderAuthStrategyId =
  (typeof PROVIDER_AUTH_STRATEGY_IDS)[number];

/** Adapter-owned way to attach a credential to an outbound request. */
export interface ProviderAuthStrategy {
  readonly id: ProviderAuthStrategyId;
  /** Primary header name; included in {@link reservedHeaders}. */
  readonly headerName: string;
  /** Header names that connection-level headers may never set. */
  readonly reservedHeaders: readonly string[];
  /** Builds auth headers. The credential must already be validated. */
  createHeaders(credential: string): Record<string, string>;
}

/** Static model metadata exposed by an adapter, when known. */
export interface ProviderModelMetadata {
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly capabilities?: CapabilityOverrides;
}

export const PROVIDER_PROBE_CHECK_STATUSES = ["pass", "fail", "skip"] as const;

export type ProviderProbeCheckStatus =
  (typeof PROVIDER_PROBE_CHECK_STATUSES)[number];

/** One bounded diagnostic result returned by an adapter live probe. */
export interface ProviderProbeCheck {
  readonly id: string;
  readonly status: ProviderProbeCheckStatus;
  readonly detail?: string;
}

/** Structured adapter live-probe report; must contain at least one check. */
export interface ProviderProbeReport {
  readonly checks: readonly ProviderProbeCheck[];
}

/** A bounded model candidate mapped from provider discovery data. */
export interface ProviderDiscoveredModelCandidate {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
}

export const MAX_PROVIDER_PROBE_CHECKS = 32;
export const MAX_PROVIDER_PROBE_ID_LENGTH = 128;
export const MAX_PROVIDER_PROBE_DETAIL_LENGTH = 512;
export const MAX_PROVIDER_DISCOVERED_MODELS = 1_000;
export const MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH = 256;
export const MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH = 256;

/** Resolved, non-secret connection inputs shared by provider construction and diagnostics. */
export interface ProviderAdapterResolution<TFields extends object> {
  readonly connectionName: string;
  readonly baseURL: string;
  readonly fields: TFields;
  /** Validated non-auth connection headers. */
  readonly headers: Readonly<Record<string, string>>;
  readonly auth: ProviderAuthStrategy;
  readonly credential: string;
  readonly fetchImpl?: typeof fetch;
  /** Clock used for Retry-After HTTP-date parsing by diagnostic requests. */
  readonly now?: () => number;
  /** Effective profile capabilities when the adapter was constructed for one profile. */
  readonly capabilities?: CapabilityDescriptor;
}

/** Inputs for an adapter live diagnostic operation. */
export interface ProviderAdapterDiagnosticContext<TFields extends object>
  extends ProviderAdapterResolution<TFields> {
  readonly attempt: ProviderAttemptContext;
}

/** Inputs for a non-streaming adapter operation executed by the shared engine. */
export interface ProviderAdapterOperationContext<TFields extends object>
  extends ProviderAdapterDiagnosticContext<TFields> {
  readonly model: string;
  /** Effective profile capabilities for request-level adapter preflight. */
  readonly capabilities?: CapabilityDescriptor;
}

/** Offline token-counting context; credentials are not resolved. */
export interface ProviderAdapterTokenCountOfflineContext<
  TFields extends object,
> {
  /** Absent values are treated as offline for legacy adapter contexts. */
  readonly execution?: "offline";
  readonly connectionName: string;
  readonly baseURL: string;
  readonly fields: TFields;
  readonly headers: Readonly<Record<string, string>>;
  readonly model: string;
}

/** Full operation context for provider-backed token counting. */
export interface ProviderAdapterTokenCountProviderContext<
  TFields extends object,
> extends ProviderAdapterOperationContext<TFields> {
  readonly execution: "provider";
}

/** Adapter token-count context selected by the profile's counting path. */
export type ProviderAdapterTokenCountContext<TFields extends object> =
  | ProviderAdapterTokenCountOfflineContext<TFields>
  | ProviderAdapterTokenCountProviderContext<TFields>;

/** True when a token-count hook was invoked through the provider pipeline. */
export function isProviderBackedTokenCountContext<TFields extends object>(
  context: ProviderAdapterTokenCountContext<TFields>,
): context is ProviderAdapterTokenCountProviderContext<TFields> {
  return context.execution === "provider";
}

/**
 * Pure TypeScript SPI implemented by built-in and custom provider adapters.
 * Configuration never loads JavaScript; adapters are registered explicitly.
 */
export interface ProviderAdapterDefinition<
  TFields extends object = Record<string, unknown>,
> {
  /** Lower-case identifier matching `^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$`. */
  readonly id: string;
  /** Environment variable consulted when `apiKeyEnv` is omitted. */
  readonly defaultCredentialEnv?: string;
  /** Adapter defaults before model metadata and profile overrides. */
  readonly defaultCapabilities: CapabilityDescriptor;
  /**
   * Optional connection-field-aware capability preset. When present, this
   * replaces `defaultCapabilities` as the base layer for profiles using the
   * connection.
   */
  resolveCapabilities?(fields: TFields): CapabilityDescriptor;
  /** Additional adapter-owned headers that connection headers may not set. */
  readonly reservedHeaders?: readonly string[];
  /**
   * Validates adapter-specific fields after central/common connection fields
   * have been removed. Unknown keys must be rejected with path-named issues.
   */
  validateFields(
    raw: Readonly<Record<string, unknown>>,
    context: ProviderAdapterValidationContext,
  ): ProviderAdapterValidationResult<TFields>;
  /** Resolves the adapter-owned auth strategy from raw connection `auth`. */
  resolveAuth(
    auth: unknown,
    context: ProviderAdapterValidationContext,
  ): ProviderAdapterValidationResult<ProviderAuthStrategy>;
  /**
   * Optional adapter-specific endpoint validation after the common URL policy.
   * Returns the final normalized base URL string.
   */
  validateEndpoint?(
    baseURL: ValidatedProviderBaseURL,
    context: ProviderAdapterValidationContext,
  ): ProviderAdapterValidationResult<string>;
  /** Builds the single-attempt adapter; resilience stays in the shared wrapper. */
  createProvider(input: ProviderAdapterResolution<TFields>): LLMProvider;
  /** Optional static metadata for a known model id. */
  getModelMetadata?(model: string): ProviderModelMetadata | undefined;
  /** Optional model discovery operation; results are later normalized by diagnostics. */
  listModels?(
    context: ProviderAdapterDiagnosticContext<TFields>,
  ): Promise<readonly ProviderDiscoveredModelCandidate[]>;
  /** Optional live connectivity/auth probe. */
  probe?(
    context: ProviderAdapterDiagnosticContext<TFields>,
  ): Promise<ProviderProbeReport>;
  /** Optional adapter embedding preflight before credential resolution. */
  preflightEmbeddingRequest?(
    request: ProviderEmbeddingRequest,
    options: { readonly capabilities?: CapabilityDescriptor },
  ): void;
  /** Optional embeddings operation. */
  embed?(
    context: ProviderAdapterOperationContext<TFields>,
    request: ProviderEmbeddingRequest,
  ): Promise<ProviderEmbeddingResponse>;
  /** Optional batch submit operation (upload JSONL + create job). */
  submitBatch?(
    context: ProviderAdapterOperationContext<TFields>,
    request: ProviderBatchRequest,
  ): Promise<ProviderBatchJob>;
  /** Optional batch status/retrieve operation. */
  getBatch?(
    context: ProviderAdapterOperationContext<TFields>,
    batchId: string,
  ): Promise<ProviderBatchJob>;
  /** Optional batch list operation. */
  listBatches?(
    context: ProviderAdapterOperationContext<TFields>,
    request: ProviderBatchListRequest,
  ): Promise<ProviderBatchListResponse>;
  /** Optional batch cancel operation. */
  cancelBatch?(
    context: ProviderAdapterOperationContext<TFields>,
    batchId: string,
  ): Promise<ProviderBatchJob>;
  /** Optional batch result download/parse operation addressed by file or batch ref. */
  downloadBatchResults?(
    context: ProviderAdapterOperationContext<TFields>,
    resultRef: ProviderBatchResultRef,
  ): Promise<ProviderBatchResults>;
  /** Optional adapter token-count preflight before credential resolution. */
  preflightTokenCountRequest?(
    request: ProviderTokenCountRequest,
    options: { readonly capabilities?: CapabilityDescriptor },
  ): void;
  /**
   * Optional token-counting operation. Estimated-only profiles receive an
   * offline context without credentials; provider-backed profiles execute
   * through the shared pipeline with a full operation context.
   */
  countTokens?(
    context: ProviderAdapterTokenCountContext<TFields>,
    request: ProviderTokenCountRequest,
  ): ProviderTokenCountResult | Promise<ProviderTokenCountResult>;
}

/**
 * Defines a custom provider adapter while preserving
 * {@link ProviderAdapterDefinition} as the single adapter shape. The helper is
 * an identity function that infers the adapter's validated connection fields.
 * Definitions are still validated when registered in a registry.
 */
export function defineProviderAdapter<TFields extends object>(
  definition: ProviderAdapterDefinition<TFields>,
): ProviderAdapterDefinition<TFields> {
  return definition;
}
