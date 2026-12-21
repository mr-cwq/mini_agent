import type { ProviderCredentialProcessRunner } from "../process-runner.js";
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

export const LINUX_KEYCHAIN_COMMAND = "secret-tool";

const LINUX_UNAVAILABLE_PATTERN =
  /dbus|autolaunch|secret service|keyring|unavailable|not available|connection refused|no such file|failed to connect|\blocked\b|islocked/i;
const LINUX_NOT_FOUND_PATTERN =
  /could not find|not found|no matching|no such secret|does not exist/i;

export interface LinuxKeychainBackendOptions {
  readonly runner: ProviderCredentialProcessRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function label(): string {
  return "Linux Secret Service";
}

function unavailable(stderr: string): boolean {
  return LINUX_UNAVAILABLE_PATTERN.test(stderr);
}

function notFound(stderr: string): boolean {
  return stderr.trim() === "" || LINUX_NOT_FOUND_PATTERN.test(stderr);
}

function failureFor(
  exitCode: number | null,
  stderr: string,
  operation: string,
): ProviderKeychainError {
  if (exitCode === 127 || unavailable(stderr)) {
    return new ProviderKeychainError(
      "unavailable",
      "Linux Secret Service is unavailable.",
    );
  }
  return new ProviderKeychainError(
    "failed",
    `Linux Secret Service ${operation} failed (exit code ${exitCode ?? "none"}).`,
  );
}

export function createLinuxKeychainBackend(
  options: LinuxKeychainBackendOptions,
): ProviderKeychainBackend {
  const invoke = (args: readonly string[], stdin = "") =>
    buildKeychainInvocation({
      command: LINUX_KEYCHAIN_COMMAND,
      args,
      stdin,
      platform: "linux",
      env: options.env,
    });

  return {
    id: "linux",
    async get(account: string): Promise<string> {
      const result = await runKeychainProcess(
        options.runner,
        invoke([
          "lookup",
          "service",
          PROVIDER_KEYCHAIN_SERVICE,
          "account",
          account,
        ]),
        label(),
      );
      if (result.exitCode !== 0) {
        if (
          result.exitCode === 1 &&
          !unavailable(result.stderr) &&
          notFound(result.stderr)
        ) {
          throw new ProviderKeychainError(
            "not_found",
            "No credential found in Linux Secret Service.",
          );
        }
        throw failureFor(result.exitCode, result.stderr, "lookup");
      }
      const secret = stripOneTrailingNewline(result.stdout);
      if (secret === "") {
        throw new ProviderKeychainError(
          "not_found",
          "No credential found in Linux Secret Service.",
        );
      }
      return secret;
    },
    async set(account: string, secret: string): Promise<void> {
      const result = await runKeychainProcess(
        options.runner,
        invoke(
          [
            "store",
            `--label=${PROVIDER_KEYCHAIN_SERVICE}:${account}`,
            "service",
            PROVIDER_KEYCHAIN_SERVICE,
            "account",
            account,
          ],
          secret,
        ),
        label(),
      );
      if (result.exitCode !== 0) {
        throw failureFor(result.exitCode, result.stderr, "store");
      }
    },
    async delete(account: string): Promise<boolean> {
      const result = await runKeychainProcess(
        options.runner,
        invoke([
          "clear",
          "service",
          PROVIDER_KEYCHAIN_SERVICE,
          "account",
          account,
        ]),
        label(),
      );
      if (result.exitCode === 0) {
        return true;
      }
      if (
        result.exitCode === 1 &&
        !unavailable(result.stderr) &&
        notFound(result.stderr)
      ) {
        return false;
      }
      throw failureFor(result.exitCode, result.stderr, "clear");
    },
  };
}
