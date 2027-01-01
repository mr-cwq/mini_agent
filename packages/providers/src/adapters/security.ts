import type {
  ProviderAdapterIssue,
  ProviderAdapterValidationResult,
  ProviderAuthStrategy,
  ProviderAuthStrategyId,
  ValidatedProviderBaseURL,
} from "./types.js";
import { PROVIDER_AUTH_STRATEGY_IDS } from "./types.js";
import {
  validationFail,
  validationIssues,
  validationOk,
} from "./validation.js";

export const MAX_PROVIDER_HEADERS = 64;
export const MAX_PROVIDER_HEADER_NAME_LENGTH = 128;
export const MAX_PROVIDER_HEADER_VALUE_BYTES = 8_192;
export const MAX_PROVIDER_CREDENTIAL_BYTES = 16 * 1024;

/** Redirects are never followed by provider transport or diagnostics. */
export const PROVIDER_REDIRECT_POLICY = "manual" as const;

const UTF8_ENCODER = new TextEncoder();
const RFC_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PORT_PATTERN = /^[0-9]+$/;
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SCHEME_PREFIX_PATTERN = /^(https?):\/\//i;

/** Lower-case names that connection `headers` may never set. */
export const RESERVED_PROVIDER_HEADERS: readonly string[] = Object.freeze([
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "ocp-apim-subscription-key",
  "x-auth-token",
  "x-amz-security-token",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
  "te",
  "trailer",
  "expect",
  "accept-encoding",
]);

export interface ValidateProviderHeadersOptions {
  path?: string;
  /** Extra adapter-specific reserved header names. */
  reservedHeaders?: readonly string[];
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function byteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function normalizeName(name: string): string {
  return name.toLowerCase();
}

/**
 * Validates non-auth connection headers. Undefined is treated as an empty
 * object; any other value must be a plain object with strictly valid names
 * and values.
 */
export function validateProviderHeaders(
  value: unknown,
  options: ValidateProviderHeadersOptions = {},
): ProviderAdapterValidationResult<Record<string, string>> {
  const path = options.path ?? "headers";
  if (value === undefined) {
    return validationOk({});
  }
  if (!isPlainRecord(value)) {
    return validationFail(
      path,
      "Headers must be a JSON object of string values.",
    );
  }

  const entries = Object.entries(value);
  if (entries.length > MAX_PROVIDER_HEADERS) {
    return validationFail(
      path,
      `At most ${MAX_PROVIDER_HEADERS} headers may be configured.`,
    );
  }

  const reserved = new Set(RESERVED_PROVIDER_HEADERS);
  for (const name of options.reservedHeaders ?? []) {
    reserved.add(normalizeName(name));
  }

  const seenNames = new Set<string>();
  const issues: ProviderAdapterIssue[] = [];
  const validatedEntries: Array<[string, string]> = [];

  for (const [name, headerValue] of entries) {
    const issuePath = `${path}.${name}`;
    if (
      name.length === 0 ||
      name.length > MAX_PROVIDER_HEADER_NAME_LENGTH ||
      !RFC_TOKEN_PATTERN.test(name)
    ) {
      issues.push({
        path: issuePath,
        message: `Header name must be 1-${MAX_PROVIDER_HEADER_NAME_LENGTH} RFC token characters.`,
      });
      continue;
    }
    const normalized = normalizeName(name);
    if (reserved.has(normalized)) {
      issues.push({
        path: issuePath,
        message: `Header "${name}" is reserved and cannot be set in connection headers.`,
      });
      continue;
    }
    if (seenNames.has(normalized)) {
      issues.push({
        path: issuePath,
        message: `Header "${name}" is a duplicate header name (names are case-insensitive).`,
      });
      continue;
    }
    seenNames.add(normalized);

    if (typeof headerValue !== "string") {
      issues.push({
        path: issuePath,
        message: "Header values must be strings.",
      });
      continue;
    }
    if (hasControlCharacters(headerValue)) {
      issues.push({
        path: issuePath,
        message: "Header values must not contain control characters.",
      });
      continue;
    }
    if (byteLength(headerValue) > MAX_PROVIDER_HEADER_VALUE_BYTES) {
      issues.push({
        path: issuePath,
        message: `Header values must not exceed ${MAX_PROVIDER_HEADER_VALUE_BYTES} bytes.`,
      });
      continue;
    }
    validatedEntries.push([name, headerValue]);
  }

  if (issues.length > 0) {
    return validationIssues(issues);
  }
  return validationOk(Object.fromEntries(validatedEntries));
}

function createAuthStrategy(
  id: ProviderAuthStrategyId,
  headerName: string,
  format: (credential: string) => string,
): ProviderAuthStrategy {
  return Object.freeze({
    id,
    headerName,
    reservedHeaders: Object.freeze([headerName]),
    createHeaders(credential: string): Record<string, string> {
      return { [headerName]: format(credential) };
    },
  });
}

const AUTH_STRATEGIES: Readonly<
  Record<ProviderAuthStrategyId, ProviderAuthStrategy>
> = {
  bearer: createAuthStrategy(
    "bearer",
    "authorization",
    (credential) => `Bearer ${credential}`,
  ),
  "x-api-key": createAuthStrategy(
    "x-api-key",
    "x-api-key",
    (credential) => credential,
  ),
  "api-key": createAuthStrategy(
    "api-key",
    "api-key",
    (credential) => credential,
  ),
  "x-goog-api-key": createAuthStrategy(
    "x-goog-api-key",
    "x-goog-api-key",
    (credential) => credential,
  ),
};

const AUTH_STRATEGY_ID_SET = new Set<string>(PROVIDER_AUTH_STRATEGY_IDS);

export function isProviderAuthStrategyId(
  value: unknown,
): value is ProviderAuthStrategyId {
  return typeof value === "string" && AUTH_STRATEGY_ID_SET.has(value);
}

/** Returns the shared auth strategy for an id, or undefined when unknown. */
export function resolveProviderAuthStrategy(
  id: unknown,
): ProviderAuthStrategy | undefined {
  return isProviderAuthStrategyId(id) ? AUTH_STRATEGIES[id] : undefined;
}

export interface ResolveSingleStrategyAuthOptions {
  path?: string;
  /** Strategies the adapter accepts; defaults to all canonical strategies. */
  allowed?: readonly ProviderAuthStrategyId[];
  /** Strategy used when `auth` is omitted. When absent, `auth` is required. */
  defaultStrategy?: ProviderAuthStrategyId;
}

/**
 * Parses strict adapter auth config: `{ strategy: <id> }` with no extra keys.
 * When `auth` is undefined, `defaultStrategy` (if configured) is resolved.
 */
export function resolveSingleStrategyAuthConfig(
  value: unknown,
  options: ResolveSingleStrategyAuthOptions = {},
): ProviderAdapterValidationResult<ProviderAuthStrategy> {
  const path = options.path ?? "auth";
  const allowed = options.allowed ?? PROVIDER_AUTH_STRATEGY_IDS;

  if (value === undefined) {
    if (options.defaultStrategy !== undefined) {
      const fallback = resolveProviderAuthStrategy(options.defaultStrategy);
      if (fallback !== undefined) {
        return validationOk(fallback);
      }
    }
    return validationFail(path, "Auth configuration is required.");
  }
  if (!isPlainRecord(value)) {
    return validationFail(
      path,
      'Auth configuration must be an object like { "strategy": "bearer" }.',
    );
  }

  const issues: ProviderAdapterIssue[] = [];
  for (const key of Object.keys(value)) {
    if (key !== "strategy") {
      issues.push({
        path: `${path}.${key}`,
        message: `Unknown auth configuration key "${key}".`,
      });
    }
  }

  const strategyId = value.strategy;
  if (strategyId === undefined) {
    issues.push({
      path: `${path}.strategy`,
      message: "Auth configuration requires a strategy.",
    });
  } else if (!isProviderAuthStrategyId(strategyId)) {
    issues.push({
      path: `${path}.strategy`,
      message: `Unknown auth strategy. Expected one of: ${PROVIDER_AUTH_STRATEGY_IDS.join(", ")}.`,
    });
  } else if (!allowed.includes(strategyId)) {
    issues.push({
      path: `${path}.strategy`,
      message: `Auth strategy "${strategyId}" is not supported here. Expected one of: ${allowed.join(", ")}.`,
    });
  }

  if (issues.length > 0) {
    return validationIssues(issues);
  }
  const strategy = resolveProviderAuthStrategy(strategyId);
  if (strategy === undefined) {
    return validationFail(`${path}.strategy`, "Unknown auth strategy.");
  }
  return validationOk(strategy);
}

/**
 * Merges user headers with adapter/auth headers, guaranteeing adapter headers
 * win case-insensitively and no duplicate header names reach fetch.
 */
export function mergeProviderRequestHeaders(
  userHeaders: Readonly<Record<string, string>>,
  adapterHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const adapterNames = new Set(
    Object.keys(adapterHeaders).map((name) => normalizeName(name)),
  );
  const merged = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(userHeaders)) {
    const normalized = normalizeName(name);
    if (!adapterNames.has(normalized)) {
      merged.set(normalized, [name, value]);
    }
  }
  for (const [name, value] of Object.entries(adapterHeaders)) {
    merged.set(normalizeName(name), [name, value]);
  }
  return Object.fromEntries(merged.values());
}

/** Validates a credential value before it is attached to any request header. */
export function validateProviderCredential(
  value: unknown,
  options: { path?: string } = {},
): ProviderAdapterValidationResult<string> {
  const path = options.path ?? "credential";
  if (typeof value !== "string" || value.trim() === "") {
    return validationFail(
      path,
      "Credential must be a non-empty, non-blank string.",
    );
  }
  if (hasControlCharacters(value)) {
    return validationFail(
      path,
      "Credential must not contain control characters.",
    );
  }
  if (byteLength(value) > MAX_PROVIDER_CREDENTIAL_BYTES) {
    return validationFail(
      path,
      `Credential must not exceed ${MAX_PROVIDER_CREDENTIAL_BYTES} bytes.`,
    );
  }
  return validationOk(value);
}

export interface ValidateProviderBaseURLOptions {
  path?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost") {
    return true;
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1) === "::1";
  }
  const match = IPV4_PATTERN.exec(host);
  if (match === null) {
    return false;
  }
  const octets = match.slice(1).map((part) => Number(part));
  return octets.every((part) => part >= 0 && part <= 255) && octets[0] === 127;
}

function parsePort(authority: string): string | undefined {
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) {
      return undefined;
    }
    const rest = authority.slice(close + 1);
    if (rest === "") {
      return undefined;
    }
    if (!rest.startsWith(":")) {
      return "__invalid__";
    }
    return rest.slice(1);
  }
  const colon = authority.lastIndexOf(":");
  return colon < 0 ? undefined : authority.slice(colon + 1);
}

/**
 * Validates a provider base URL: HTTPS only except explicit loopback HTTP,
 * no userinfo (including an empty `@`), no query/fragment/backslash/whitespace
 * or control characters, valid port, and normalized trailing path slash.
 */
export function validateProviderBaseURL(
  value: unknown,
  options: ValidateProviderBaseURLOptions = {},
): ProviderAdapterValidationResult<ValidatedProviderBaseURL> {
  const path = options.path ?? "baseURL";
  if (typeof value !== "string" || value === "") {
    return validationFail(path, "Base URL must be a non-empty URL string.");
  }
  if (hasControlCharacters(value) || /\s/.test(value)) {
    return validationFail(
      path,
      "Base URL must not contain whitespace or control characters.",
    );
  }
  if (value.includes("\\")) {
    return validationFail(path, "Base URL must not contain backslashes.");
  }
  if (value.includes("?") || value.includes("#")) {
    return validationFail(
      path,
      "Base URL must not include a query string or fragment.",
    );
  }
  const schemeMatch = SCHEME_PREFIX_PATTERN.exec(value);
  if (schemeMatch === null) {
    return validationFail(
      path,
      "Base URL must use https:// (or http:// only for explicit loopback hosts).",
    );
  }
  const rest = value.slice(schemeMatch[0].length);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd);
  if (authority === "") {
    return validationFail(path, "Base URL must include a host.");
  }
  if (authority.includes("@")) {
    return validationFail(path, "Base URL must not include userinfo.");
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return validationFail(path, "Base URL is not a valid URL.");
  }
  if (url.username !== "" || url.password !== "") {
    return validationFail(path, "Base URL must not include userinfo.");
  }
  if (url.hostname === "") {
    return validationFail(path, "Base URL must include a host.");
  }

  const rawPort = parsePort(authority);
  if (rawPort === "__invalid__") {
    return validationFail(path, "Base URL has an invalid port.");
  }
  if (rawPort !== undefined) {
    const port = Number(rawPort);
    if (
      !PORT_PATTERN.test(rawPort) ||
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65_535
    ) {
      return validationFail(path, "Base URL has an invalid port.");
    }
  }

  const hostname = url.hostname.toLowerCase();
  const loopback = isLoopbackHost(hostname);
  if (url.protocol === "http:" && !loopback) {
    return validationFail(
      path,
      "Base URL must use https:// except for explicit loopback HTTP hosts.",
    );
  }

  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  const normalized = `${url.protocol}//${url.host}${pathname}`;
  return validationOk({ url, normalized, loopback });
}
