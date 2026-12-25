import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
  type FinishReason,
  type LLMProvider,
  type ProviderBatchJob,
  type ProviderBatchRequest,
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  type Usage,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  defineProviderAdapter,
  type ProviderAdapterRegistry,
  resolveProviderAuthStrategy,
} from "../adapters/index.js";
import { normalizeProviderConfig } from "../config/normalize.js";
import type { ModelRole } from "../config/schema.js";
import type { ProviderCredentialResolver } from "../credentials/types.js";
import {
  ProviderExecutionRuntime,
  type ProviderExecutionRuntimeOptions,
} from "../execution/index.js";
import { ProviderFactory } from "../provider-factory.js";
import { ModelGateway } from "./model-gateway.js";

export const GATEWAY_TEST_ADAPTER_ID = "gateway.test";
export const GATEWAY_TEST_CREDENTIAL_ENV = "GATEWAY_TEST_KEY";

export interface GatewayTestCallInfo {
  readonly connectionName: string;
  readonly model: string;
  /** 1-based call number for this connection and model. */
  readonly call: number;
}

export type GatewayStreamBehavior = (
  request: ProviderRequest,
  info: GatewayTestCallInfo,
) => AsyncIterable<ProviderEvent>;

export interface GatewayTestCall {
  readonly connectionName: string;
  readonly model: string;
  readonly request: ProviderRequest;
  readonly call: number;
}

export interface GatewayHarnessOptions {
  readonly providers: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  readonly models: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly roles: Readonly<Record<string, ModelRole>>;
  readonly behaviors?: Readonly<Record<string, GatewayStreamBehavior>>;
  readonly defaultBehavior?: GatewayStreamBehavior;
  readonly runtime?: ProviderExecutionRuntime;
  readonly runtimeOptions?: ProviderExecutionRuntimeOptions;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly credentialResolver?: ProviderCredentialResolver;
  /** Optional embeddings implementation for exercising non-stream operations. */
  readonly embed?: (
    request: ProviderEmbeddingRequest,
  ) => ProviderEmbeddingResponse | Promise<ProviderEmbeddingResponse>;
  /** Optional batch submission implementation for non-stream operations. */
  readonly submitBatch?: (
    request: ProviderBatchRequest,
  ) => ProviderBatchJob | Promise<ProviderBatchJob>;
}

export interface GatewayHarness {
  readonly gateway: ModelGateway;
  readonly factory: ProviderFactory;
  readonly registry: ProviderAdapterRegistry;
  readonly runtime: ProviderExecutionRuntime;
  readonly config: ProviderFactory["config"];
  readonly calls: readonly GatewayTestCall[];
  requestsFor(model: string): ProviderRequest[];
  callsFor(model: string): readonly GatewayTestCall[];
}

/** Capabilities with every well-known feature enabled for profile narrowing. */
export function gatewayTestCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.structuredOutput = true;
  capabilities.reasoning = {
    blocks: true,
    signatures: true,
    summaries: true,
  };
  capabilities.inputModalities = {
    text: true,
    image: true,
    document: true,
    audio: true,
  };
  capabilities.citations = true;
  capabilities.promptCaching = { auto: true, explicitBreakpoints: true };
  capabilities.embeddings = true;
  capabilities.batch = true;
  capabilities.modelListing = true;
  capabilities.tokenCounting = { provider: true, estimated: true };
  capabilities.usageDetails = {
    cacheRead: true,
    cacheWrite: true,
    reasoningTokens: true,
  };
  return capabilities;
}

/** Streams a single text delta followed by a done event. */
export function textStream(
  text = "ok",
  options: {
    readonly usage?: Usage;
    readonly finishReason?: FinishReason | null;
  } = {},
): GatewayStreamBehavior {
  return async function* () {
    yield { type: "text_delta", text };
    if (options.usage !== undefined) {
      yield { type: "usage", usage: options.usage };
    }
    yield {
      type: "done",
      finishReason:
        options.finishReason !== undefined ? options.finishReason : "stop",
    };
  };
}

/** Streams the given events in order without throwing. */
export function streamEvents(
  ...events: readonly ProviderEvent[]
): GatewayStreamBehavior {
  return async function* () {
    for (const event of events) {
      yield event;
    }
  };
}

/** Streams events in order, then throws the given error. */
export function streamThenError(
  events: readonly ProviderEvent[],
  error: unknown,
): GatewayStreamBehavior {
  return async function* () {
    for (const event of events) {
      yield event;
    }
    throw error;
  };
}

const EMPTY_EVENTS: readonly ProviderEvent[] = [];

async function* failingIterable(error: unknown): AsyncGenerator<ProviderEvent> {
  yield* EMPTY_EVENTS;
  throw error;
}

/** Throws the given error before emitting any event. */
export function throwError(error: unknown): GatewayStreamBehavior {
  return () => failingIterable(error);
}

/** Plays behaviors in order; repeats the last one after the sequence ends. */
export function sequence(
  ...behaviors: readonly GatewayStreamBehavior[]
): GatewayStreamBehavior {
  let index = 0;
  return (request, info) => {
    const behavior = behaviors[index] ?? behaviors.at(-1);
    index += 1;
    if (behavior === undefined) {
      return failingIterable(
        new Error("No scripted gateway behavior was provided."),
      );
    }
    return behavior(request, info);
  };
}

export interface GatewayDeferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
}

export function deferred<T = void>(): GatewayDeferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

class HarnessProvider implements LLMProvider {
  readonly name = GATEWAY_TEST_ADAPTER_ID;
  readonly capabilities: CapabilityDescriptor;

  constructor(
    private readonly connectionName: string,
    capabilities: CapabilityDescriptor,
    private readonly behaviors: Readonly<Record<string, GatewayStreamBehavior>>,
    private readonly defaultBehavior: GatewayStreamBehavior | undefined,
    private readonly calls: GatewayTestCall[],
    private readonly callCounts: Map<string, number>,
  ) {
    this.capabilities = capabilities;
  }

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const key = `${this.connectionName}\u0000${request.model}`;
    const call = (this.callCounts.get(key) ?? 0) + 1;
    this.callCounts.set(key, call);
    this.calls.push({
      connectionName: this.connectionName,
      model: request.model,
      request,
      call,
    });
    const info: GatewayTestCallInfo = {
      connectionName: this.connectionName,
      model: request.model,
      call,
    };
    const behavior =
      this.behaviors[`${this.connectionName}/${request.model}`] ??
      this.behaviors[request.model] ??
      this.defaultBehavior;
    if (behavior === undefined) {
      const connectionName = this.connectionName;
      return failingIterable(
        new Error(
          `Missing gateway test behavior for model "${request.model}" on connection "${connectionName}".`,
        ),
      );
    }
    return behavior(request, info);
  }
}

/**
 * Builds a ProviderFactory and harness around a custom single-attempt adapter.
 * Connections default to `https://<name>.example/v1`; env credentials default
 * to the adapter's test key so no OS keychain is consulted.
 */
export function createGatewayHarness(
  options: GatewayHarnessOptions,
): GatewayHarness {
  const registry = createDefaultProviderRegistry();
  const calls: GatewayTestCall[] = [];
  const callCounts = new Map<string, number>();
  const behaviors = options.behaviors ?? {};
  const defaultCapabilities = gatewayTestCapabilities();
  const bearer = resolveProviderAuthStrategy("bearer");
  if (bearer === undefined) {
    throw new Error("Expected bearer auth strategy.");
  }
  const embed = options.embed;
  const submitBatch = options.submitBatch;
  registry.register(
    defineProviderAdapter<Record<string, never>>({
      id: GATEWAY_TEST_ADAPTER_ID,
      defaultCredentialEnv: GATEWAY_TEST_CREDENTIAL_ENV,
      defaultCapabilities,
      validateFields(raw, context) {
        const issues = Object.keys(raw).map((key) => ({
          path: `${context.path}.${key}`,
          message: `Unknown field "${key}".`,
        }));
        return issues.length > 0
          ? { ok: false, issues }
          : { ok: true, value: {} };
      },
      resolveAuth() {
        return { ok: true, value: bearer };
      },
      createProvider(input) {
        return new HarnessProvider(
          input.connectionName,
          input.capabilities ?? defaultCapabilities,
          behaviors,
          options.defaultBehavior,
          calls,
          callCounts,
        );
      },
      ...(embed === undefined
        ? {}
        : {
            async embed(_context, request) {
              return embed(request);
            },
          }),
      ...(submitBatch === undefined
        ? {}
        : {
            async submitBatch(_context, request) {
              return submitBatch(request);
            },
          }),
    }),
  );

  const rawProviders = Object.fromEntries(
    Object.entries(options.providers).map(([name, raw]) => [
      name,
      {
        adapter: GATEWAY_TEST_ADAPTER_ID,
        baseURL: `https://${name}.example/v1`,
        ...raw,
      },
    ]),
  );
  const normalized = normalizeProviderConfig(
    {
      providers: rawProviders,
      models: options.models,
      roles: options.roles,
    },
    { registry, env: {} },
  ).config;

  const env: Record<string, string | undefined> = {
    [GATEWAY_TEST_CREDENTIAL_ENV]: "gateway-test-secret",
    ...(options.env ?? {}),
  };
  const credentialResolver: ProviderCredentialResolver =
    options.credentialResolver ?? {
      resolve: async (connectionName, connection) => {
        const value = env[connection.apiKeyEnv];
        if (value === undefined || value === "") {
          throw new ProviderError(
            `Missing credential for provider connection "${connectionName}".`,
            {
              category: "credential",
              retryable: false,
              connection: connectionName,
            },
          );
        }
        return value;
      },
    };

  const runtime =
    options.runtime ??
    new ProviderExecutionRuntime(options.runtimeOptions ?? {});
  const factory = new ProviderFactory({
    config: normalized,
    registry,
    executionRuntime: runtime,
    credentialResolver,
  });

  return {
    gateway: new ModelGateway({ factory }),
    factory,
    registry,
    runtime,
    config: normalized,
    calls,
    requestsFor: (model) =>
      calls.filter((call) => call.model === model).map((call) => call.request),
    callsFor: (model) => calls.filter((call) => call.model === model),
  };
}

/** Convenience helper for a request with one text message. */
export function gatewayRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "baseline-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}
