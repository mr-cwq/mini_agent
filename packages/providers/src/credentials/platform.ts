import process from "node:process";
import { createLinuxKeychainBackend } from "./backends/linux.js";
import { createMacOSKeychainBackend } from "./backends/macos.js";
import { createWindowsKeychainBackend } from "./backends/windows.js";
import {
  nodeProviderCredentialProcessRunner,
  type ProviderCredentialProcessRunner,
} from "./process-runner.js";
import {
  type ProviderKeychainBackend,
  ProviderKeychainError,
} from "./types.js";

export interface CreatePlatformKeychainBackendOptions {
  /** Platform to select; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Process runner; defaults to the Node child-process runner. */
  readonly runner?: ProviderCredentialProcessRunner;
  /** Source environment for the allowlisted child environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function unsupportedPlatformBackend(platform: string): ProviderKeychainBackend {
  const unavailable = (): Promise<never> =>
    Promise.reject(
      new ProviderKeychainError(
        "unavailable",
        `OS keychain is not supported on platform "${platform}".`,
      ),
    );
  return {
    id: "unsupported",
    get: unavailable,
    set: unavailable,
    delete: unavailable,
  };
}

/** Selects the keychain backend for a platform without spawning anything. */
export function createPlatformKeychainBackend(
  options: CreatePlatformKeychainBackendOptions = {},
): ProviderKeychainBackend {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? nodeProviderCredentialProcessRunner;
  const env = options.env ?? process.env;
  switch (platform) {
    case "win32":
      return createWindowsKeychainBackend({ runner, env });
    case "linux":
      return createLinuxKeychainBackend({ runner, env });
    case "darwin":
      return createMacOSKeychainBackend({ runner, env });
    default:
      return unsupportedPlatformBackend(platform);
  }
}
