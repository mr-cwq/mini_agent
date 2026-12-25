import {
  MAX_PROVIDER_ERROR_METADATA_LENGTH,
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
} from "./limits.js";

export class MiniAgentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ConfigError extends MiniAgentError {}

export const PROVIDER_ERROR_CATEGORIES = [
  "credential",
  "authentication",
  "rate_limit",
  "quota",
  "invalid_request",
  "context_length",
  "content_filter",
  "unsupported_capability",
  "network",
  "timeout",
  "server",
  "overloaded",
  "protocol",
  "batch",
  "cancelled",
] as const;

export type ProviderErrorCategory = (typeof PROVIDER_ERROR_CATEGORIES)[number];

const PROVIDER_ERROR_CATEGORY_SET = new Set<string>(PROVIDER_ERROR_CATEGORIES);

/**
 * Category for legacy constructions that do not supply one. `protocol` is a
 * safe, non-classifying fallback: it never implies retryability.
 */
export const DEFAULT_PROVIDER_ERROR_CATEGORY: ProviderErrorCategory =
  "protocol";

export const REDACTED_VALUE = "[REDACTED]";

export interface RedactionOptions {
  /** Exact secret values supplied by the caller, redacted before truncation. */
  knownSecrets?: readonly string[];
}

export interface ProviderErrorOptions {
  /**
   * Provider-neutral classification. Legacy callers that omit it receive
   * {@link DEFAULT_PROVIDER_ERROR_CATEGORY}.
   */
  category?: ProviderErrorCategory;
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  provider?: string;
  connection?: string;
  model?: string;
  /** Upstream request identifier; sanitized and bounded to 128 characters. */
  requestId?: string;
  /** 1-based attempt number; malformed values are ignored. */
  attempt?: number;
  detail?: string;
  /** Exact secret values to redact from message, detail, metadata, and cause. */
  knownSecrets?: readonly string[];
  cause?: unknown;
}

export function isProviderErrorCategory(
  value: unknown,
): value is ProviderErrorCategory {
  return typeof value === "string" && PROVIDER_ERROR_CATEGORY_SET.has(value);
}

/**
 * Maps an upstream HTTP status and optional error text to a provider-neutral
 * category. The text is only inspected for classification and is never echoed.
 */
export function providerErrorCategoryFromStatus(
  status: number,
  context = "",
): ProviderErrorCategory {
  const hint = coerceString(context).slice(0, 16_384).toLowerCase();

  if (status === 401 || status === 403 || status === 407) {
    return "authentication";
  }
  if (status === 402) {
    return "quota";
  }
  if (status === 408 || status === 504) {
    return "timeout";
  }
  if (status === 413) {
    return "context_length";
  }
  if (status === 429) {
    return /quota|billing|credit|insufficient[_\s-]?quota/.test(hint)
      ? "quota"
      : "rate_limit";
  }
  if (status === 503 || status === 529) {
    return "overloaded";
  }
  if (status >= 500) {
    return /overload/.test(hint) ? "overloaded" : "server";
  }
  if (status === 400 || status === 422) {
    if (
      /invalid[_\s-]?api[_\s-]?key|incorrect api key|invalid[_\s-]?token|invalid credential/.test(
        hint,
      )
    ) {
      return "authentication";
    }
    if (
      /context[_\s-]?length|maximum context|too many tokens|too long|token limit|context window/.test(
        hint,
      )
    ) {
      return "context_length";
    }
    if (
      /content[_\s-]?filter|content[_\s-]?policy|content management policy|filtered due to|safety|moderation|blocked/.test(
        hint,
      )
    ) {
      return "content_filter";
    }
    return "invalid_request";
  }
  if (status >= 400 && status < 500) {
    if (/invalid[_\s-]?api[_\s-]?key|invalid[_\s-]?token/.test(hint)) {
      return "authentication";
    }
    return "invalid_request";
  }
  return "protocol";
}

export class ProviderError extends MiniAgentError {
  readonly category: ProviderErrorCategory;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly provider?: string;
  readonly connection?: string;
  readonly model?: string;
  readonly requestId?: string;
  readonly attempt?: number;
  readonly detail?: string;

  constructor(message: string, options: ProviderErrorOptions = {}) {
    const knownSecrets = normalizeKnownSecrets(options.knownSecrets);
    const category = isProviderErrorCategory(options.category)
      ? options.category
      : DEFAULT_PROVIDER_ERROR_CATEGORY;
    const sanitizedMessage = sanitizeProviderErrorText(message, {
      knownSecrets,
    });
    const messageText =
      sanitizedMessage === ""
        ? `Provider error (${category})`
        : sanitizedMessage;
    const detail =
      options.detail === undefined
        ? undefined
        : sanitizeProviderErrorText(options.detail, { knownSecrets });
    const provider = sanitizeMetadataValue(
      options.provider,
      knownSecrets,
      MAX_PROVIDER_ERROR_METADATA_LENGTH,
    );
    const connection = sanitizeMetadataValue(
      options.connection,
      knownSecrets,
      MAX_PROVIDER_ERROR_METADATA_LENGTH,
    );
    const model = sanitizeMetadataValue(
      options.model,
      knownSecrets,
      MAX_PROVIDER_ERROR_METADATA_LENGTH,
    );
    const requestId = sanitizeMetadataValue(
      options.requestId,
      knownSecrets,
      MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
    );
    const cause =
      options.cause === undefined
        ? undefined
        : sanitizeCause(options.cause, knownSecrets);

    super(messageText, cause === undefined ? undefined : { cause });

    this.category = category;
    this.retryable = options.retryable ?? false;
    if (typeof options.status === "number" && Number.isFinite(options.status)) {
      this.status = options.status;
    }
    if (
      typeof options.retryAfterMs === "number" &&
      Number.isFinite(options.retryAfterMs)
    ) {
      this.retryAfterMs = options.retryAfterMs;
    }
    if (provider !== undefined) {
      this.provider = provider;
    }
    if (connection !== undefined) {
      this.connection = connection;
    }
    if (model !== undefined) {
      this.model = model;
    }
    if (requestId !== undefined) {
      this.requestId = requestId;
    }
    if (
      typeof options.attempt === "number" &&
      Number.isSafeInteger(options.attempt) &&
      options.attempt >= 1
    ) {
      this.attempt = options.attempt;
    }
    if (detail !== undefined) {
      this.detail = detail;
    }
  }
}

export class ToolError extends MiniAgentError {}

export class CompactionError extends MiniAgentError {}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const INLINE_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const COOKIE_HEADER_PATTERN =
  /(["']?)(cookie|set-cookie)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\r\n]+)/gi;

const SENSITIVE_HEADER_PATTERN =
  /(["']?)(authorization|proxy-authorization|x-api-key|x-goog-api-key|ocp-apim-subscription-key|x-auth-token|x-amz-security-token|access-token|api[_-]?key|apikey|cookie|set-cookie)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[REDACTED\]|(?:(?:Bearer|Basic|Token|Digest|Negotiate)\s+)?(?:\[REDACTED\]|[^\s,;}\]]+))/gi;

const AUTH_SCHEME_PATTERN = /\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*/gi;

const TOKEN_SCHEME_PATTERN =
  /\b(Token)\s+(?=[A-Za-z0-9._~+/-]*[0-9._~+/=-])[A-Za-z0-9._~+/-]{6,}=*/gi;

const SENSITIVE_KEY_NAMES =
  "api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|token|secret|client[_-]?secret|password|passwd|credential|private[_-]?key";

const JSON_SECRET_PATTERN = new RegExp(
  `(["']?)(${SENSITIVE_KEY_NAMES})\\1(\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\[REDACTED\\]|(?:(?:Bearer|Basic|Token)\\s+)?(?:\\[REDACTED\\]|[^\\s,;}\\]]+))`,
  "gi",
);

const KEY_VALUE_SECRET_PATTERN = new RegExp(
  `(["']?)(${SENSITIVE_KEY_NAMES})\\1(\\s*=\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\[REDACTED\\]|(?:(?:Bearer|Basic|Token)\\s+)?(?:\\[REDACTED\\]|[^\\s&,;'"}\\]]+))`,
  "gi",
);

const PROVIDER_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{4,}/g,
  /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{10,}/g,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{8,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{8,}/g,
  /(?<![A-Za-z0-9_])AKIA[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9_])xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];

/**
 * Pure text redaction for the provider boundary: applies built-in credential
 * patterns, removes URL userinfo/query/fragment, replaces caller-supplied
 * known secrets, strips ANSI/control characters, and bounds the result.
 */
export function redactSecrets(
  text: string,
  options: RedactionOptions = {},
): string {
  const raw = coerceString(text);
  const knownSecrets = normalizeKnownSecrets(options.knownSecrets);
  const withUrlsSanitized = raw.replace(INLINE_URL_PATTERN, (match) =>
    sanitizeProviderErrorUrl(match, { knownSecrets }),
  );
  const withPatterns = applyBuiltInSecretPatterns(withUrlsSanitized);
  const withKnownSecrets = redactKnownSecrets(withPatterns, knownSecrets);
  return truncateBounded(
    normalizeControlWhitespace(withKnownSecrets),
    MAX_PROVIDER_ERROR_TEXT_LENGTH,
  );
}

/**
 * Sanitizes provider error text with the same boundary rules as
 * {@link redactSecrets}.
 */
export function sanitizeProviderErrorText(
  text: string,
  options: RedactionOptions = {},
): string {
  return redactSecrets(text, options);
}

/**
 * Sanitizes an upstream request identifier for diagnostics and attempt
 * traces: strips secrets and control characters, and bounds it to 128
 * characters without splitting surrogate pairs. Returns undefined when no
 * printable text remains.
 */
export function sanitizeProviderRequestId(
  value: unknown,
  options: RedactionOptions = {},
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const sanitized = sanitizeProviderErrorText(value, options);
  if (sanitized === "") {
    return undefined;
  }
  return truncateBounded(sanitized, MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH);
}

/**
 * Sanitizes an upstream URL for diagnostics: removes userinfo, query, and
 * fragment while preserving scheme, host, port, and path. Malformed URLs are
 * handled without throwing and still lose their query and userinfo.
 */
export function sanitizeProviderErrorUrl(
  url: string,
  options: RedactionOptions = {},
): string {
  const cleaned = stripControlCharacters(
    stripAnsiEscapes(coerceString(url)),
    "",
  ).trim();
  if (cleaned === "") {
    return "";
  }

  let sanitized: string;
  try {
    const hadAuthorityPath = urlHadAuthorityPath(cleaned);
    const parsed = new URL(cleaned);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    sanitized = parsed.toString();
    if (
      !hadAuthorityPath &&
      parsed.pathname === "/" &&
      parsed.host !== "" &&
      sanitized.endsWith("/")
    ) {
      sanitized = sanitized.slice(0, -1);
    }
  } catch {
    sanitized = stripMalformedUrl(cleaned);
  }

  const knownSecrets = normalizeKnownSecrets(options.knownSecrets);
  const redacted = redactKnownSecrets(
    applyBuiltInSecretPatterns(sanitized),
    knownSecrets,
  );
  return truncateBounded(
    stripControlCharacters(redacted, "").trim(),
    MAX_PROVIDER_ERROR_TEXT_LENGTH,
  );
}

function applyBuiltInSecretPatterns(value: string): string {
  let result = value;
  result = result.replace(PEM_PRIVATE_KEY_PATTERN, REDACTED_VALUE);

  result = result.replace(COOKIE_HEADER_PATTERN, (match, ...groups) => {
    const [quote, name, separator, headerValue] = groups as [
      string,
      string,
      string,
      string,
    ];
    const redacted = redactHeaderValue(headerValue);
    if (redacted === headerValue) {
      return match;
    }
    return `${quote}${name}${quote}${separator}${redacted}`;
  });

  result = result.replace(SENSITIVE_HEADER_PATTERN, (match, ...groups) => {
    const [quote, name, separator, headerValue] = groups as [
      string,
      string,
      string,
      string,
    ];
    const redacted = redactHeaderValue(headerValue);
    if (redacted === headerValue) {
      return match;
    }
    return `${quote}${name}${quote}${separator}${redacted}`;
  });

  result = result.replace(
    AUTH_SCHEME_PATTERN,
    (_match: string, scheme: string) => `${scheme} ${REDACTED_VALUE}`,
  );

  result = result.replace(
    TOKEN_SCHEME_PATTERN,
    (_match: string, scheme: string) => `${scheme} ${REDACTED_VALUE}`,
  );

  result = result.replace(JSON_SECRET_PATTERN, (match, ...groups) => {
    const [quote, key, separator, secretValue] = groups as [
      string,
      string,
      string,
      string,
    ];
    const redacted = redactHeaderValue(secretValue);
    if (redacted === secretValue) {
      return match;
    }
    return `${quote}${key}${quote}${separator}${redacted}`;
  });

  result = result.replace(KEY_VALUE_SECRET_PATTERN, (match, ...groups) => {
    const [quote, key, separator, secretValue] = groups as [
      string,
      string,
      string,
      string,
    ];
    const redacted = redactHeaderValue(secretValue);
    if (redacted === secretValue) {
      return match;
    }
    return `${quote}${key}${quote}${separator}${redacted}`;
  });

  for (const pattern of PROVIDER_TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED_VALUE);
  }
  return result;
}

function redactHeaderValue(value: string): string {
  const quote =
    value.length >= 2 &&
    (value[0] === '"' || value[0] === "'") &&
    value.endsWith(value[0])
      ? value[0]
      : "";
  const inner = quote === "" ? value : value.slice(1, -1);
  const trimmed = inner.trim();
  if (trimmed === REDACTED_VALUE) {
    return value;
  }
  const schemeMatch = /^((?:Bearer|Basic|Token|Digest|Negotiate)\s+)/i.exec(
    trimmed,
  );
  const scheme = schemeMatch?.[1] ?? "";
  const rest = trimmed.slice(scheme.length);
  if (scheme !== "" && rest === REDACTED_VALUE) {
    return value;
  }
  const replacement =
    scheme === "" ? REDACTED_VALUE : `${scheme}${REDACTED_VALUE}`;
  return quote === "" ? replacement : `${quote}${replacement}${quote}`;
}

function redactKnownSecrets(
  value: string,
  knownSecrets: readonly string[],
): string {
  let result = value;
  for (const secret of knownSecrets) {
    result = result.split(secret).join(REDACTED_VALUE);
  }
  return result;
}

function normalizeKnownSecrets(
  knownSecrets: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(knownSecrets)) {
    return [];
  }
  return [
    ...new Set(
      knownSecrets.filter(
        (secret): secret is string =>
          typeof secret === "string" && secret.length > 0,
      ),
    ),
  ].sort((left, right) => right.length - left.length);
}

function sanitizeMetadataValue(
  value: unknown,
  knownSecrets: readonly string[],
  limit: number,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const sanitized = truncateBounded(
    sanitizeProviderErrorText(value, { knownSecrets }),
    limit,
  );
  return sanitized === "" ? undefined : sanitized;
}

function sanitizeCause(
  cause: unknown,
  knownSecrets: readonly string[],
): string {
  let text: string;
  if (cause instanceof Error) {
    text =
      cause.message === "" ? cause.name : `${cause.name}: ${cause.message}`;
  } else if (typeof cause === "string") {
    text = cause;
  } else if (
    typeof cause === "number" ||
    typeof cause === "boolean" ||
    typeof cause === "bigint"
  ) {
    text = String(cause);
  } else {
    text = REDACTED_VALUE;
  }
  const sanitized = sanitizeProviderErrorText(text, { knownSecrets });
  return sanitized === "" ? REDACTED_VALUE : sanitized;
}

function stripMalformedUrl(value: string): string {
  let result = value;
  const hashIndex = result.indexOf("#");
  if (hashIndex !== -1) {
    result = result.slice(0, hashIndex);
  }
  const queryIndex = result.indexOf("?");
  if (queryIndex !== -1) {
    result = result.slice(0, queryIndex);
  }
  const userinfoMatch = /^([a-z][a-z0-9+.-]*:\/\/)?[^/?#]*@/i.exec(result);
  if (userinfoMatch) {
    const scheme = userinfoMatch[1] ?? "";
    result = `${scheme}${result.slice(userinfoMatch[0].length)}`;
  }
  return result;
}

function urlHadAuthorityPath(value: string): boolean {
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(value);
  if (!match) {
    return true;
  }
  return value.slice(match[0].length).startsWith("/");
}

function stripAnsiEscapes(value: string): string {
  let output = "";
  let index = 0;
  while (index < value.length) {
    if (value.charCodeAt(index) !== 0x1b) {
      output += value[index];
      index += 1;
      continue;
    }
    const next = value.charCodeAt(index + 1);
    if (next === 0x5b) {
      let cursor = index + 2;
      while (cursor < value.length) {
        const current = value.charCodeAt(cursor);
        cursor += 1;
        if (current >= 0x40 && current <= 0x7e) {
          break;
        }
      }
      index = cursor;
      continue;
    }
    if (next === 0x5d) {
      let cursor = index + 2;
      while (cursor < value.length) {
        const current = value.charCodeAt(cursor);
        if (current === 0x07) {
          cursor += 1;
          break;
        }
        if (current === 0x1b && value.charCodeAt(cursor + 1) === 0x5c) {
          cursor += 2;
          break;
        }
        cursor += 1;
      }
      index = cursor;
      continue;
    }
    index += 1;
  }
  return output;
}

function isControlOrFormatCodePoint(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x200b ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2069) ||
    codePoint === 0xfeff
  );
}

function stripControlCharacters(value: string, replacement: string): string {
  let output = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    output += isControlOrFormatCodePoint(codePoint) ? replacement : character;
  }
  return output;
}

function normalizeControlWhitespace(value: string): string {
  return stripControlCharacters(stripAnsiEscapes(value), " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

function truncateBounded(value: string, limit: number): string {
  if (limit <= 0) {
    return "";
  }
  if (value.length <= limit) {
    return value;
  }
  let end = limit - 1;
  const previous = value.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}…`;
}

function coerceString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "";
  }
  try {
    return String(value);
  } catch {
    return "";
  }
}
