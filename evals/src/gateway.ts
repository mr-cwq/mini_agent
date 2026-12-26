import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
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

export type EvalGatewayBehavior = (
  request: ProviderRequest,
) => AsyncIterable<ProviderEvent>;

export interface EvalGatewayCall {
  readonly model: string;
  readonly request: ProviderRequest;
}

export interface EvalGatewayHarness {
  readonly registry: ProviderAdapterRegistry;
  readonly calls: readonly EvalGatewayCall[];
  readonly credentialService: ProviderCredentialService;
}

export interface EvalGatewayHarnessOptions {
  readonly behaviors?: Readonly<Record<string, EvalGatewayBehavior>>;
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

interface ScriptedEvalProviderOptions {
  readonly connectionName: string;
  readonly capabilities: CapabilityDescriptor;
  readonly behaviors: Readonly<Record<string, EvalGatewayBehavior>>;
  readonly calls: EvalGatewayCall[];
}

class ScriptedEvalProvider implements LLMProvider {
  readonly name = EVAL_GATEWAY_ADAPTER_ID;
  readonly capabilities: CapabilityDescriptor;
  private readonly options: ScriptedEvalProviderOptions;

  constructor(options: ScriptedEvalProviderOptions) {
    this.options = options;
    this.capabilities = options.capabilities;
  }

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const { connectionName, behaviors, calls } = this.options;
    calls.push({ model: request.model, request });
    const behavior = behaviors[request.model];
    if (behavior === undefined) {
      return failingStream(
        new Error(
          `Missing eval gateway behavior for model "${request.model}" on connection "${connectionName}".`,
        ),
      );
    }
    return behavior(request);
  }
}

/** Provider connection entry for the scripted eval adapter. */
export function evalGatewayProvider(): Record<string, unknown> {
  return {
    adapter: EVAL_GATEWAY_ADAPTER_ID,
    baseURL: "https://gateway.eval.test/v1",
    apiKeyEnv: EVAL_GATEWAY_KEY_ENV,
  };
}

/** Writes a project config used by a gateway eval fixture workspace. */
export async function writeEvalGatewayConfig(
  workspace: string,
  config: Record<string, unknown>,
): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    JSON.stringify(config, null, 2),
    "utf8",
  );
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
        return new ScriptedEvalProvider({
          connectionName: input.connectionName,
          capabilities: input.capabilities ?? defaultCapabilities,
          behaviors,
          calls,
        });
      },
    }),
  );
  const credentialService = createProviderCredentialService({
    env: { [EVAL_GATEWAY_KEY_ENV]: "eval-gateway-secret" },
    keychainBackend: new FakeProviderKeychainBackend(),
  });
  return { registry, calls, credentialService };
}

/** Streams one text delta, then a stop finish. */
export function gatewayText(text: string): EvalGatewayBehavior {
  return async function* () {
    yield { type: "text_delta", text };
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
