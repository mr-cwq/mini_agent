import type {
  ProviderCredentialProcessInvocation,
  ProviderCredentialProcessResult,
  ProviderCredentialProcessRunner,
} from "../credentials/process-runner.js";
import {
  type ProviderKeychainBackend,
  ProviderKeychainError,
} from "../credentials/types.js";

export interface FakeProviderKeychainBackendOptions {
  credentials?: Record<string, string>;
  failure?:
    | ProviderKeychainError
    | ((
        operation: "get" | "set" | "delete",
        account: string,
      ) => ProviderKeychainError | undefined);
}

export interface FakeKeychainCall {
  readonly operation: "get" | "set" | "delete";
  readonly account: string;
}

/** In-memory keychain backend for tests; exported only from the testing subpath. */
export class FakeProviderKeychainBackend implements ProviderKeychainBackend {
  readonly id = "fake";
  readonly entries = new Map<string, string>();
  readonly calls: FakeKeychainCall[] = [];
  failure: FakeProviderKeychainBackendOptions["failure"];

  constructor(options: FakeProviderKeychainBackendOptions = {}) {
    for (const [account, secret] of Object.entries(options.credentials ?? {})) {
      this.entries.set(account, secret);
    }
    if (options.failure !== undefined) {
      this.failure = options.failure;
    }
  }

  async get(account: string): Promise<string> {
    this.record("get", account);
    this.throwFailure("get", account);
    const secret = this.entries.get(account);
    if (secret === undefined) {
      throw new ProviderKeychainError(
        "not_found",
        "No credential found in the fake keychain.",
      );
    }
    return secret;
  }

  async set(account: string, secret: string): Promise<void> {
    this.record("set", account);
    this.throwFailure("set", account);
    this.entries.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    this.record("delete", account);
    this.throwFailure("delete", account);
    return this.entries.delete(account);
  }

  private record(
    operation: FakeKeychainCall["operation"],
    account: string,
  ): void {
    this.calls.push({ operation, account });
  }

  private throwFailure(
    operation: FakeKeychainCall["operation"],
    account: string,
  ): void {
    if (typeof this.failure === "function") {
      const error = this.failure(operation, account);
      if (error !== undefined) {
        throw error;
      }
      return;
    }
    if (this.failure !== undefined) {
      throw this.failure;
    }
  }
}

export type MockProviderCredentialProcessResponse =
  | ProviderCredentialProcessResult
  | Error
  | ((
      invocation: ProviderCredentialProcessInvocation,
    ) =>
      | ProviderCredentialProcessResult
      | Error
      | Promise<ProviderCredentialProcessResult | Error>);

/** Scripted process runner for keychain backend tests; testing subpath only. */
export class MockProviderCredentialProcessRunner
  implements ProviderCredentialProcessRunner
{
  readonly calls: ProviderCredentialProcessInvocation[] = [];
  private readonly responses: MockProviderCredentialProcessResponse[] = [];

  enqueue(response: MockProviderCredentialProcessResponse): this {
    this.responses.push(response);
    return this;
  }

  async run(
    invocation: ProviderCredentialProcessInvocation,
  ): Promise<ProviderCredentialProcessResult> {
    this.calls.push({
      ...invocation,
      args: [...invocation.args],
      env: { ...invocation.env },
    });
    const response = this.responses.shift();
    if (response === undefined) {
      throw new Error("Mock process runner has no queued response.");
    }
    const resolved =
      typeof response === "function" ? await response(invocation) : response;
    if (resolved instanceof Error) {
      throw resolved;
    }
    return resolved;
  }
}
