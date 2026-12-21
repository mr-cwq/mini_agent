import { ConfigError } from "@mini-agent/core";

export type ProviderDiagnosticTargetErrorCode =
  "malformed_target" | "target_not_found";

/** Typed offline check target failure; always a local configuration error. */
export class ProviderDiagnosticTargetError extends ConfigError {
  readonly code: ProviderDiagnosticTargetErrorCode;

  constructor(code: ProviderDiagnosticTargetErrorCode, message: string) {
    super(message);
    this.name = "ProviderDiagnosticTargetError";
    this.code = code;
  }
}
