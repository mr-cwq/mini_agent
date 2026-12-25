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

export const RUNTIME_TEST_ADAPTER_ID = "runtime.gateway.test";
export const RUNTIME_TEST_CREDENTIAL_ENV = "RUNTIME_GATEWAY_TEST_KEY";

export interface RuntimeScriptedCallInfo {
  readonly connectionName: string;
  readonly model: string;
  /** 1-based call number for this connection and model. */
  readonly call: number;
}

export type RuntimeScriptedBehavior = (
  request: ProviderRequest,
  info: RuntimeScriptedCallInfo,
) => AsyncIterable<ProviderEvent>;

export interface RuntimeScriptedCall extends RuntimeScriptedCallInfo {
  readonly request: ProviderRequest;
}

export interface RuntimeScriptedHarness {
  readonly registry: ProviderAdapterRegistry;
  readonly calls: readonly RuntimeScriptedCall[];
  readonly credentialService: ProviderCredentialService;
  requestsFor(model: string): ProviderRequest[];
}

export interface RuntimeScriptedHarnessOptions {
  readonly behaviors?: Readonly<Record<string, RuntimeScriptedBehavior>>;
  readonly defaultBehavior?: RuntimeScriptedBehavior;
  /** Adapter id registered by the harness; defaults to the runtime test adapter. */
  readonly adapterId?: string;
  /** Adapter default capabilities; defaults to {@link runtimeTestCapabilities}. */
  readonly capabilities?: CapabilityDescriptor;
}

/** Default effective capabilities exposed by the runtime test adapter. */
export function runtimeTestCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.structuredOutput = true;
  capabilities.inputModalities.text = true;
  capabilities.tokenCounting.estimated = true;
  return capabilities;
}

const EMPTY_EVENTS: readonly ProviderEvent[] = [];

async function* failingIterable(error: unknown): AsyncGenerator<ProviderEvent> {
  yield* EMPTY_EVENTS;
  throw error;
}

interface ScriptedProviderOptions {
  readonly adapterId: string;
  readonly connectionName: string;
  readonly capabilities: CapabilityDescriptor;
  readonly behaviors: Readonly<Record<string, RuntimeScriptedBehavior>>;
  readonly defaultBehavior: RuntimeScriptedBehavior | undefined;
  readonly calls: RuntimeScriptedCall[];
  readonly callCounts: Map<string, number>;
}

class ScriptedProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;
  private readonly options: ScriptedProviderOptions;

  constructor(options: ScriptedProviderOptions) {
    this.options = options;
    this.name = options.adapterId;
    this.capabilities = options.capabilities;
  }

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const { connectionName, behaviors, defaultBehavior, calls, callCounts } =
      this.options;
    const key = `${connectionName}\u0000${request.model}`;
    const call = (callCounts.get(key) ?? 0) + 1;
    callCounts.set(key, call);
    calls.push({
      connectionName,
      model: request.model,
      request,
      call,
    });
    const behavior =
      behaviors[`${connectionName}/${request.model}`] ??
      behaviors[request.model] ??
      defaultBehavior;
    if (behavior === undefined) {
      return failingIterable(
        new Error(
          `Missing runtime test behavior for model "${request.model}" on connection "${connectionName}".`,
        ),
      );
    }
    return behavior(request, {
      connectionName,
      model: request.model,
      call,
    });
  }
}

/** Builds a custom adapter registry and scripted behaviors for gateway tests. */
export function createRuntimeScriptedHarness(
  options: RuntimeScriptedHarnessOptions = {},
): RuntimeScriptedHarness {
  const registry = createDefaultProviderRegistry();
  const calls: RuntimeScriptedCall[] = [];
  const callCounts = new Map<string, number>();
  const adapterId = options.adapterId ?? RUNTIME_TEST_ADAPTER_ID;
  const defaultCapabilities = options.capabilities ?? runtimeTestCapabilities();
  const behaviors = options.behaviors ?? {};
  const bearer = resolveProviderAuthStrategy("bearer");
  if (bearer === undefined) {
    throw new Error("Expected bearer auth strategy.");
  }
  registry.register(
    defineProviderAdapter<Record<string, never>>({
      id: adapterId,
      defaultCredentialEnv: RUNTIME_TEST_CREDENTIAL_ENV,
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
        return new ScriptedProvider({
          adapterId,
          connectionName: input.connectionName,
          capabilities: input.capabilities ?? defaultCapabilities,
          behaviors,
          defaultBehavior: options.defaultBehavior,
          calls,
          callCounts,
        });
      },
    }),
  );
  const credentialService = createProviderCredentialService({
    env: { [RUNTIME_TEST_CREDENTIAL_ENV]: "runtime-test-secret" },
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
export function scriptedText(
  text: string,
  options: { readonly usage?: Usage } = {},
): RuntimeScriptedBehavior {
  return async function* () {
    yield { type: "text_delta", text };
    if (options.usage !== undefined) {
      yield { type: "usage", usage: options.usage };
    }
    yield { type: "done", finishReason: "stop" };
  };
}

/** Throws before emitting any event. */
export function scriptedError(error: unknown): RuntimeScriptedBehavior {
  return () => failingIterable(error);
}
