import { ConfigError } from "@mini-agent/core";
import {
  validateProviderBaseURL,
  validateProviderCredential,
  validateProviderHeaders,
} from "./security.js";

export function formatProviderIssues(
  prefix: string,
  issues: readonly { readonly path: string; readonly message: string }[],
): string {
  return `${prefix}: ${issues
    .map((issue) => `${issue.path}: ${issue.message}`)
    .join("; ")}`;
}

export function requireValidProviderCredential(value: string): string {
  const result = validateProviderCredential(value, { path: "credential" });
  if (!result.ok) {
    throw new ConfigError(
      formatProviderIssues("Invalid provider credential", result.issues),
    );
  }
  return result.value;
}

export function requireValidProviderHeaders(
  headers: Readonly<Record<string, string>>,
  reservedHeaders: readonly string[],
): Record<string, string> {
  const result = validateProviderHeaders(headers, {
    path: "headers",
    reservedHeaders,
  });
  if (!result.ok) {
    throw new ConfigError(
      formatProviderIssues("Invalid provider headers", result.issues),
    );
  }
  return result.value;
}

export function requireValidProviderBaseURL(value: string): string {
  const result = validateProviderBaseURL(value, { path: "baseURL" });
  if (!result.ok) {
    throw new ConfigError(
      formatProviderIssues("Invalid provider base URL", result.issues),
    );
  }
  return result.value.normalized;
}
