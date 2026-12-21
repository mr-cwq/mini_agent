import {
  createProviderCredentialProcessEnv,
  MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES,
  PROVIDER_KEYCHAIN_PROCESS_TIMEOUT_MS,
  type ProviderCredentialProcessInvocation,
  type ProviderCredentialProcessResult,
  type ProviderCredentialProcessRunner,
  providerCredentialProcessErrorCode,
} from "../process-runner.js";
import { ProviderKeychainError } from "../types.js";

export const PROVIDER_KEYCHAIN_SERVICE = "mini-agent";

export interface KeychainInvocationInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function buildKeychainInvocation(
  input: KeychainInvocationInput,
): ProviderCredentialProcessInvocation {
  return {
    command: input.command,
    args: input.args,
    stdin: input.stdin,
    env: createProviderCredentialProcessEnv(input.platform, input.env),
    timeoutMs: PROVIDER_KEYCHAIN_PROCESS_TIMEOUT_MS,
    maxStdoutBytes: MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES,
    maxStderrBytes: MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES,
  };
}

export async function runKeychainProcess(
  runner: ProviderCredentialProcessRunner,
  invocation: ProviderCredentialProcessInvocation,
  label: string,
): Promise<ProviderCredentialProcessResult> {
  let result: ProviderCredentialProcessResult;
  try {
    result = await runner.run(invocation);
  } catch (error) {
    if (providerCredentialProcessErrorCode(error) === "ENOENT") {
      throw new ProviderKeychainError(
        "unavailable",
        `${label} is unavailable.`,
        { cause: error },
      );
    }
    throw new ProviderKeychainError(
      "failed",
      `${label} could not be executed.`,
      { cause: error },
    );
  }
  if (result.spawnErrorCode === "ENOENT") {
    throw new ProviderKeychainError("unavailable", `${label} is unavailable.`);
  }
  if (result.spawnErrorCode !== undefined) {
    throw new ProviderKeychainError("failed", `${label} could not be started.`);
  }
  if (result.timedOut) {
    throw new ProviderKeychainError("failed", `${label} timed out.`);
  }
  if (result.stdoutOverflow || result.stderrOverflow) {
    throw new ProviderKeychainError(
      "failed",
      `${label} output exceeded bounds.`,
    );
  }
  return result;
}
