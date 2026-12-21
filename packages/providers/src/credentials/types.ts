import type { ProviderConnectionConfig } from "../config/schema.js";
import type { ProviderCredentialProcessRunner } from "./process-runner.js";

/** Resolves the credential value for one canonical provider connection. */
export interface ProviderCredentialResolver {
  resolve(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<string>;
}

export type ProviderKeychainErrorCode = "not_found" | "unavailable" | "failed";

/** Typed keychain backend failure; messages never contain credential values. */
export class ProviderKeychainError extends Error {
  readonly code: ProviderKeychainErrorCode;

  constructor(
    code: ProviderKeychainErrorCode,
    message: string,
    options: { cause?: unknown } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ProviderKeychainError";
    this.code = code;
  }
}

/** OS keychain backend keyed by canonical connection name. */
export interface ProviderKeychainBackend {
  readonly id: string;
  /** Returns the stored secret; throws `ProviderKeychainError("not_found")`. */
  get(account: string): Promise<string>;
  /** Upserts the secret for an account. */
  set(account: string, secret: string): Promise<void>;
  /** Deletes an account; returns true when removed, false when absent. */
  delete(account: string): Promise<boolean>;
}

export type ProviderCredentialSource =
  | {
      readonly kind: "env";
      readonly envVar: string;
    }
  | {
      readonly kind: "keychain";
    };

export interface ResolvedProviderCredential {
  readonly value: string;
  readonly source: ProviderCredentialSource;
}

export type ProviderCredentialStatus =
  | {
      readonly source: "env";
      readonly envVar: string;
    }
  | {
      readonly source: "keychain";
      readonly keychain: "present";
    }
  | {
      readonly source: "none";
      readonly keychain: "missing" | "unavailable";
    };

export type ProviderCredentialDeleteResult = "deleted" | "absent";

/** Per-connection credential resolution, diagnostics, and keychain storage. */
export interface ProviderCredentialService extends ProviderCredentialResolver {
  resolveWithSource(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<ResolvedProviderCredential>;
  status(
    connectionName: string,
    connection: ProviderConnectionConfig,
  ): Promise<ProviderCredentialStatus>;
  set(connectionName: string, credential: string): Promise<void>;
  delete(connectionName: string): Promise<ProviderCredentialDeleteResult>;
}

export interface ProviderCredentialServiceOptions {
  /** Environment consulted before the keychain on every resolution. */
  readonly env?: Record<string, string | undefined>;
  /** Injectable backend; defaults to the platform keychain backend. */
  readonly keychainBackend?: ProviderKeychainBackend;
  /** Platform used by the default backend; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Process runner used by the default backend. */
  readonly runner?: ProviderCredentialProcessRunner;
}
