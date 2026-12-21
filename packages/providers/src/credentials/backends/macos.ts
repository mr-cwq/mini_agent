import {
  MAX_MACOS_KEYCHAIN_CREDENTIAL_BYTES,
  type ProviderCredentialProcessRunner,
} from "../process-runner.js";
import { stripOneTrailingNewline } from "../text.js";
import {
  type ProviderKeychainBackend,
  ProviderKeychainError,
} from "../types.js";
import {
  buildKeychainInvocation,
  PROVIDER_KEYCHAIN_SERVICE,
  runKeychainProcess,
} from "./shared.js";

export const MACOS_KEYCHAIN_COMMAND = "/usr/bin/security";

const MACOS_NOT_FOUND_PATTERN =
  /could not be found|not be found|secitemnotfound|errsecitemnotfound|item not found/i;
const MACOS_NOT_FOUND_EXIT_CODE = 44;

export interface MacOSKeychainBackendOptions {
  readonly runner: ProviderCredentialProcessRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function label(): string {
  return "macOS security command";
}

function quoteInteractiveArgument(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function isNotFound(exitCode: number | null, stderr: string): boolean {
  return (
    exitCode === MACOS_NOT_FOUND_EXIT_CODE ||
    MACOS_NOT_FOUND_PATTERN.test(stderr)
  );
}

function notFoundError(): ProviderKeychainError {
  return new ProviderKeychainError(
    "not_found",
    "No credential found in the macOS keychain.",
  );
}

function failureFor(
  exitCode: number | null,
  operation: string,
): ProviderKeychainError {
  return new ProviderKeychainError(
    "failed",
    `macOS keychain ${operation} failed (exit code ${exitCode ?? "none"}).`,
  );
}

export function createMacOSKeychainBackend(
  options: MacOSKeychainBackendOptions,
): ProviderKeychainBackend {
  const invoke = (stdin: string) =>
    buildKeychainInvocation({
      command: MACOS_KEYCHAIN_COMMAND,
      args: ["-i"],
      stdin,
      platform: "darwin",
      env: options.env,
    });

  return {
    id: "macos",
    async get(account: string): Promise<string> {
      const result = await runKeychainProcess(
        options.runner,
        invoke(
          `find-generic-password -s ${PROVIDER_KEYCHAIN_SERVICE} -a ${account} -w\n`,
        ),
        label(),
      );
      if (result.exitCode !== 0) {
        if (isNotFound(result.exitCode, result.stderr)) {
          throw notFoundError();
        }
        throw failureFor(result.exitCode, "lookup");
      }
      const secret = stripOneTrailingNewline(result.stdout);
      if (secret === "") {
        throw notFoundError();
      }
      return secret;
    },
    async set(account: string, secret: string): Promise<void> {
      if (
        Buffer.byteLength(secret, "utf8") > MAX_MACOS_KEYCHAIN_CREDENTIAL_BYTES
      ) {
        throw new ProviderKeychainError(
          "failed",
          `macOS keychain backend supports credentials up to ${MAX_MACOS_KEYCHAIN_CREDENTIAL_BYTES} bytes.`,
        );
      }
      const result = await runKeychainProcess(
        options.runner,
        invoke(
          `add-generic-password -U -s ${PROVIDER_KEYCHAIN_SERVICE} -a ${account} -w ${quoteInteractiveArgument(secret)}\n`,
        ),
        label(),
      );
      if (result.exitCode !== 0) {
        throw failureFor(result.exitCode, "write");
      }
    },
    async delete(account: string): Promise<boolean> {
      const result = await runKeychainProcess(
        options.runner,
        invoke(
          `delete-generic-password -s ${PROVIDER_KEYCHAIN_SERVICE} -a ${account}\n`,
        ),
        label(),
      );
      if (result.exitCode === 0) {
        return true;
      }
      if (isNotFound(result.exitCode, result.stderr)) {
        return false;
      }
      throw failureFor(result.exitCode, "delete");
    },
  };
}
