import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
  type LLMProvider,
  type ProviderEvent,
  type ProviderRequest,
  type Usage,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  createProviderCredentialService,
  defineProviderAdapter,
  type ProviderAdapterRegistry,
  type ProviderCredentialService,
  resolveProviderAuthStrategy,
} from "@mini-agent/providers";
import { FakeProviderKeychainBackend } from "@mini-agent/providers/testing";

export const EVAL_GATEWAY_ADAPTER_ID = "eval.gateway";
export const EVAL_GATEWAY_KEY_ENV = "EVAL_GATEWAY_KEY";

export interface EvalGatewayCallInfo {
  readonly connectionName: string;
  readonly model: string;
  /** 1-based call number for this connection and model. */
  readonly call: number;
}

export type EvalGatewayBehavior = (
  request: ProviderRequest,
  info: EvalGatewayCallInfo,
) => AsyncIterable<ProviderEvent>;

export interface EvalGatewayCall {
  readonly connectionName: string;
  readonly model: string;
  readonly request: ProviderRequest;
  readonly call: number;
}

export interface EvalGatewayHarness {
  readonly registry: ProviderAdapterRegistry;
  readonly calls: readonly EvalGatewayCall[];
  readonly credentialService: ProviderCredentialService;
  requestsFor(model: string): ProviderRequest[];
}

export interface EvalGatewayHarnessOptions {
  readonly behaviors?: Readonly<Record<string, EvalGatewayBehavior>>;
  readonly defaultBehavior?: EvalGatewayBehavior;
}

function evalGatewayCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.structuredOutput = true;
  capabilities.inputModalities = {
    text: true,
    image: true,
    document: true,
    audio: true,
  };
  capabilities.citations = false;
  capabilities.tokenCounting = { provider: false, estimated: true };
  capabilities.usageDetails = {
    cacheRead: true,
    cacheWrite: true,
    reasoningTokens: true,
  };
  return capabilities;
}

const EMPTY_EVENTS: readonly ProviderEvent[] = [];

async function* failingStream(error: unknown): AsyncGenerator<ProviderEvent> {
  yield* EMPTY_EVENTS;
  throw error;
}

class ScriptedEvalProvider implements LLMProvider {
  readonly name = EVAL_GATEWAY_ADAPTER_ID;
  readonly capabilities: CapabilityDescriptor;
  private readonly connectionName: string;
  private readonly behaviors: Readonly<Record<string, EvalGatewayBehavior>>;
  private readonly defaultBehavior: EvalGatewayBehavior | undefined;
  private readonly calls: EvalGatewayCall[];
  private readonly callCounts: Map<string, number>;

  constructor(
    connectionName: string,
    capabilities: CapabilityDescriptor,
    behaviors: Readonly<Record<string, EvalGatewayBehavior>>,
    defaultBehavior: EvalGatewayBehavior | undefined,
    calls: EvalGatewayCall[],
    callCounts: Map<string, number>,
  ) {
    this.connectionName = connectionName;
    this.capabilities = capabilities;
    this.behaviors = behaviors;
    this.defaultBehavior = defaultBehavior;
    this.calls = calls;
    this.callCounts = callCounts;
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
    const behavior =
      this.behaviors[`${this.connectionName}/${request.model}`] ??
      this.behaviors[request.model] ??
      this.defaultBehavior;
    if (behavior === undefined) {
      return failingStream(
        new Error(
          `Missing eval gateway behavior for model "${request.model}" on connection "${this.connectionName}".`,
        ),
      );
    }
    return behavior(request, {
      connectionName: this.connectionName,
      model: request.model,
      call,
    });
  }
}

/** Provider connection entry for the scripted eval adapter. */
export function evalGatewayProvider(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    adapter: EVAL_GATEWAY_ADAPTER_ID,
    baseURL: "https://gateway.eval.test/v1",
    apiKeyEnv: EVAL_GATEWAY_KEY_ENV,
    ...extra,
  };
}

/**
 * Registers the scripted single-attempt adapter through the public
 * `defineProviderAdapter` API and returns an explicitly injected registry plus
 * credential service. No environment variables or credentials are required.
 */
export function createEvalGatewayHarness(
  options: EvalGatewayHarnessOptions = {},
): EvalGatewayHarness {
  const registry = createDefaultProviderRegistry();
  const calls: EvalGatewayCall[] = [];
  const callCounts = new Map<string, number>();
  const defaultCapabilities = evalGatewayCapabilities();
  const behaviors = options.behaviors ?? {};
  const bearer = resolveProviderAuthStrategy("bearer");
  if (bearer === undefined) {
    throw new Error("Expected bearer auth strategy.");
  }
  registry.register(
    defineProviderAdapter<Record<string, never>>({
      id: EVAL_GATEWAY_ADAPTER_ID,
      defaultCredentialEnv: EVAL_GATEWAY_KEY_ENV,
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
        return new ScriptedEvalProvider(
          input.connectionName,
          input.capabilities ?? defaultCapabilities,
          behaviors,
          options.defaultBehavior,
          calls,
          callCounts,
        );
      },
    }),
  );
  const credentialService = createProviderCredentialService({
    env: { [EVAL_GATEWAY_KEY_ENV]: "eval-gateway-secret" },
    keychainBackend: new FakeProviderKeychainBackend(),
  });
  return {
    registry,
    calls,
    credentialService,
    requestsFor: (model) =>
      calls.filter((call) => call.model === model).map((call) => call.request),
  };
}

/** Streams one text delta, optional usage, then a stop finish. */
export function gatewayText(
  text: string,
  options: { readonly usage?: Usage } = {},
): EvalGatewayBehavior {
  return async function* () {
    yield { type: "text_delta", text };
    if (options.usage !== undefined) {
      yield { type: "usage", usage: options.usage };
    }
    yield { type: "done", finishReason: "stop" };
  };
}

/** Throws before emitting any event. */
export function gatewayError(error: unknown): EvalGatewayBehavior {
  return () => failingStream(error);
}

/** Emits reported usage, then throws before semantic output. */
export function gatewayUsageThenError(
  usage: Usage,
  error: unknown,
): EvalGatewayBehavior {
  return async function* () {
    yield { type: "usage", usage };
    throw error;
  };
}

/** Emits semantic text, then throws a terminal post-output failure. */
export function gatewayTextThenError(
  text: string,
  error: unknown,
): EvalGatewayBehavior {
  return async function* () {
    yield { type: "text_delta", text };
    throw error;
  };
}
