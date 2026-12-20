import process from "node:process";
import {
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  mergeProviderExecutionPolicy,
  normalizeProviderConfig,
  type ProviderExecutionPolicyInput,
  ProviderExecutionRuntime,
  ProviderFactory,
  type ResilientProvider,
  resolveProviderExecutionPolicy,
} from "@mini-agent/providers";

/** Default environment variable that holds the provider credential. */
export const DEFAULT_LIVE_API_KEY_ENV = "MINI_AGENT_API_KEY";
/** Default OpenAI-compatible endpoint used by the live suite. */
export const DEFAULT_LIVE_BASE_URL = "https://api.deepseek.com";
/** Default model used by the live suite. */
export const DEFAULT_LIVE_MODEL = "deepseek-chat";

export interface LiveEnvironment {
  /** Name of the environment variable the key was read from. */
  apiKeyEnv: string;
  /** The credential itself. Never print this value. */
  apiKey: string;
  baseURL: string;
  model: string;
}

export type LiveEnvironmentResolution =
  | { available: true; environment: LiveEnvironment }
  | { available: false; apiKeyEnv: string };

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Resolves the live provider configuration from the environment. The key
 * variable is indirect so a project can point the suite at any credential
 * without copying it into the repository.
 */
export function resolveLiveEnvironment(
  env: Record<string, string | undefined> = process.env,
): LiveEnvironmentResolution {
  const apiKeyEnv =
    nonEmpty(env.MINI_AGENT_API_KEY_ENV) ?? DEFAULT_LIVE_API_KEY_ENV;
  const apiKey = nonEmpty(env[apiKeyEnv]);

  if (apiKey === undefined) {
    return { available: false, apiKeyEnv };
  }

  return {
    available: true,
    environment: {
      apiKeyEnv,
      apiKey,
      baseURL: nonEmpty(env.MINI_AGENT_BASE_URL) ?? DEFAULT_LIVE_BASE_URL,
      model: nonEmpty(env.MINI_AGENT_MODEL) ?? DEFAULT_LIVE_MODEL,
    },
  };
}

/** The single message printed when a live run has no credential. */
export function liveSkipMessage(apiKeyEnv: string): string {
  return `Live eval skipped: environment variable "${apiKeyEnv}" is not set. Set it and rerun pnpm eval:live.`;
}

/**
 * Returns the resolved live environment or throws a credential error. Live
 * scenarios call this only after the CLI gate has admitted the run.
 */
export function requireLiveEnvironment(
  env: Record<string, string | undefined> = process.env,
): LiveEnvironment {
  const resolution = resolveLiveEnvironment(env);
  if (!resolution.available) {
    throw new Error(
      `Live eval requires environment variable "${resolution.apiKeyEnv}" to be set.`,
    );
  }
  return resolution.environment;
}

/** Explicit base policy for wrapped live eval providers. */
export const LIVE_EVAL_EXECUTION_POLICY: ProviderExecutionPolicyInput = {
  retry: { ...DEFAULT_PROVIDER_EXECUTION_POLICY.retry },
};

export interface LiveProviderOptions {
  fetchImpl?: typeof fetch;
  /** Policy overrides for this live provider. */
  policy?: ProviderExecutionPolicyInput;
  /** Shared execution runtime; omitted creates isolated live-provider state. */
  runtime?: ProviderExecutionRuntime;
  connection?: string;
}

/**
 * Builds the wrapped real provider for a resolved live environment through the
 * canonical provider configuration and ProviderFactory (connection policy,
 * capability scoping, and connection-keyed execution state). Live scenarios can
 * override the policy, connection name, or execution runtime explicitly.
 */
export async function createLiveProvider(
  environment: LiveEnvironment,
  options: LiveProviderOptions = {},
): Promise<ResilientProvider> {
  const connectionName = options.connection ?? "live-eval";
  const policy = mergeProviderExecutionPolicy(
    resolveProviderExecutionPolicy(LIVE_EVAL_EXECUTION_POLICY),
    options.policy ?? {},
  );
  const config = normalizeProviderConfig({
    providers: {
      [connectionName]: {
        adapter: "openai-compatible",
        baseURL: environment.baseURL,
        apiKeyEnv: environment.apiKeyEnv,
        timeouts: policy.timeouts,
        retry: policy.retry,
        limits: policy.limits,
        circuitBreaker: policy.circuitBreaker,
      },
    },
    models: {
      main: { connection: connectionName, model: environment.model },
    },
    roles: { orchestrator: { candidates: ["main"] } },
  }).config;
  const executionRuntime =
    options.runtime ??
    new ProviderExecutionRuntime({ policy: LIVE_EVAL_EXECUTION_POLICY });
  const factory = new ProviderFactory({
    config,
    executionRuntime,
    credentialResolver: {
      resolve: async () => environment.apiKey,
    },
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
  return factory.createProvider("main");
}
