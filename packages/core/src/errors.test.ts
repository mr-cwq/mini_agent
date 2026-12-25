import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVIDER_ERROR_CATEGORY,
  PROVIDER_ERROR_CATEGORIES,
  ProviderError,
  type ProviderErrorCategory,
  providerErrorCategoryFromStatus,
  redactSecrets,
  sanitizeProviderErrorText,
  sanitizeProviderErrorUrl,
  sanitizeProviderRequestId,
} from "./errors.js";
import {
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
} from "./limits.js";

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0x2028 && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069)
    );
  });
}

describe("ProviderError taxonomy", () => {
  it("supports the fixed category union", () => {
    expect(PROVIDER_ERROR_CATEGORIES).toEqual([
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
    ]);

    for (const category of PROVIDER_ERROR_CATEGORIES) {
      const error = new ProviderError("provider failed", { category });
      expect(error.category).toBe(category);
    }
  });

  it("defaults legacy constructions to a safe documented category", () => {
    expect(DEFAULT_PROVIDER_ERROR_CATEGORY).toBe("protocol");
    const error = new ProviderError("legacy failure");
    expect(error.category).toBe(DEFAULT_PROVIDER_ERROR_CATEGORY);
    expect(error.retryable).toBe(false);
    expect(error.status).toBeUndefined();
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.provider).toBeUndefined();
    expect(error.connection).toBeUndefined();
    expect(error.model).toBeUndefined();
    expect(error.requestId).toBeUndefined();
    expect(error.attempt).toBeUndefined();
    expect(error.detail).toBeUndefined();
  });

  it("preserves existing retry and status behavior", () => {
    const error = new ProviderError("slow down", {
      retryable: true,
      status: 429,
      retryAfterMs: 1_500,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ProviderError");
    expect(error.message).toBe("slow down");
    expect(error.retryable).toBe(true);
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(1_500);
  });

  it("carries provider, connection, model, requestId, and attempt metadata", () => {
    const error = new ProviderError("request failed", {
      category: "rate_limit",
      provider: "openai-compatible",
      connection: "main",
      model: "gpt-test",
      requestId: "req_abc123",
      attempt: 2,
    });
    expect(error).toMatchObject({
      category: "rate_limit",
      provider: "openai-compatible",
      connection: "main",
      model: "gpt-test",
      requestId: "req_abc123",
      attempt: 2,
    });
  });

  it("sanitizes and bounds metadata and ignores malformed options", () => {
    const error = new ProviderError("bad", {
      category: "not-a-category" as ProviderErrorCategory,
      status: Number.NaN,
      retryAfterMs: Number.POSITIVE_INFINITY,
      provider: "openai\ncompatible",
      requestId: `req\u0000\u001b[31m${"x".repeat(300)}`,
      attempt: 1.5,
    });

    expect(error.category).toBe("protocol");
    expect(error.status).toBeUndefined();
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.attempt).toBeUndefined();
    expect(error.provider).toBe("openai compatible");
    expect(error.requestId).toHaveLength(MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH);
    expect(hasControlCharacters(error.requestId ?? "")).toBe(false);
    expect(error.requestId).toContain("req");
  });

  it("keeps messages actionable when control-only input is supplied", () => {
    const error = new ProviderError("\u0000\r\n\u001b[31m");
    expect(error.message).toBe("Provider error (protocol)");
    expect(hasControlCharacters(error.message)).toBe(false);
  });

  it("sanitizes detail", () => {
    const error = new ProviderError("failed", {
      category: "invalid_request",
      detail: "bad\nrequest\t\u0000",
    });
    expect(error.detail).toBe("bad request");
  });

  it("sanitizes message and detail with known secrets and built-in patterns", () => {
    const knownSecret = "known-secret-value-42";
    const bearer = "live-bearer-token-xyz";
    const error = new ProviderError(
      `Auth failed for ${knownSecret}; Authorization: Bearer ${bearer}`,
      {
        category: "authentication",
        knownSecrets: [knownSecret],
        detail: `upstream key ${knownSecret}; see https://user:pass@api.example.com/v1/chat?api_key=query-secret#frag`,
      },
    );

    expect(error.message).not.toContain(knownSecret);
    expect(error.message).not.toContain(bearer);
    expect(error.message).toContain("[REDACTED]");
    expect(error.message).toContain("Bearer [REDACTED]");
    expect(error.detail).not.toContain(knownSecret);
    expect(error.detail).not.toContain("user:pass");
    expect(error.detail).not.toContain("query-secret");
    expect(error.detail).not.toContain("api_key=");
    expect(error.detail).not.toContain("#frag");
    expect(error.detail).toContain("https://api.example.com/v1/chat");
  });

  it("never leaks a legacy cause value", () => {
    const secret = "cause-secret-value-99";
    const error = new ProviderError("request failed", {
      category: "network",
      cause: new Error(`upstream Authorization: Bearer ${secret}`),
      knownSecrets: [secret],
    });

    expect(error.message).not.toContain(secret);
    expect(error.detail).toBeUndefined();
    expect(String(error.cause)).not.toContain(secret);
    expect(inspect(error)).not.toContain(secret);
  });

  it("sanitizes string and malformed causes without throwing", () => {
    const secret = "plain-cause-secret-77";
    const stringCause = new ProviderError("failed", {
      cause: `raw ${secret}`,
      knownSecrets: [secret],
    });
    expect(String(stringCause.cause)).not.toContain(secret);

    const throwingCause = {
      toString() {
        throw new Error("cannot stringify");
      },
    };
    expect(
      () => new ProviderError("failed", { cause: throwingCause }),
    ).not.toThrow();
  });

  it("bounds long messages and details", () => {
    const message = "m".repeat(2_500);
    const detail = "d".repeat(2_500);
    const error = new ProviderError(message, { detail });

    expect(error.message).toHaveLength(MAX_PROVIDER_ERROR_TEXT_LENGTH);
    expect(error.message.endsWith("…")).toBe(true);
    expect(error.detail).toHaveLength(MAX_PROVIDER_ERROR_TEXT_LENGTH);
    expect(error.detail?.endsWith("…")).toBe(true);
  });
});

describe("providerErrorCategoryFromStatus", () => {
  it("maps HTTP statuses and provider hints to categories", () => {
    expect(providerErrorCategoryFromStatus(401)).toBe("authentication");
    expect(providerErrorCategoryFromStatus(403)).toBe("authentication");
    expect(providerErrorCategoryFromStatus(402)).toBe("quota");
    expect(providerErrorCategoryFromStatus(408)).toBe("timeout");
    expect(providerErrorCategoryFromStatus(504)).toBe("timeout");
    expect(providerErrorCategoryFromStatus(413)).toBe("context_length");
    expect(providerErrorCategoryFromStatus(429)).toBe("rate_limit");
    expect(providerErrorCategoryFromStatus(429, "insufficient_quota")).toBe(
      "quota",
    );
    expect(providerErrorCategoryFromStatus(400)).toBe("invalid_request");
    expect(
      providerErrorCategoryFromStatus(400, "maximum context length exceeded"),
    ).toBe("context_length");
    expect(
      providerErrorCategoryFromStatus(400, "content_policy_violation"),
    ).toBe("content_filter");
    expect(providerErrorCategoryFromStatus(400, "invalid_api_key")).toBe(
      "authentication",
    );
    expect(providerErrorCategoryFromStatus(500)).toBe("server");
    expect(providerErrorCategoryFromStatus(503)).toBe("overloaded");
    expect(providerErrorCategoryFromStatus(529)).toBe("overloaded");
    expect(providerErrorCategoryFromStatus(500, "server overloaded")).toBe(
      "overloaded",
    );
    expect(providerErrorCategoryFromStatus(404)).toBe("invalid_request");
    expect(providerErrorCategoryFromStatus(302)).toBe("protocol");
  });
});

describe("redactSecrets", () => {
  it("redacts bearer, header, body, and key-value secrets", () => {
    const cases: Array<[string, string]> = [
      ["Authorization: Bearer live-bearer-token-xyz", "live-bearer-token-xyz"],
      ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["Token live-token-123", "live-token-123"],
      ["x-api-key: header-secret-123", "header-secret-123"],
      ["X-Goog-Api-Key: google-header-secret", "google-header-secret"],
      ['{"api_key": "json-secret-123"}', "json-secret-123"],
      ['{"token":"json-token-123","model":"m"}', "json-token-123"],
      ["token=query-secret-123&model=m", "query-secret-123"],
      ["password=super-password-123", "super-password-123"],
      ["client_secret=client-secret-456", "client-secret-456"],
      ["Cookie: session=abc123; theme=dark", "abc123"],
    ];

    for (const [input, secret] of cases) {
      const output = redactSecrets(input);
      expect(output, input).not.toContain(secret);
      expect(output, input).toContain("[REDACTED]");
    }
  });

  it("redacts provider token formats", () => {
    const cases: Array<[string, string]> = [
      ["key sk-live-1234567890abcdef", "sk-live-1234567890abcdef"],
      ["key AIzaSyA1234567890abcdefghijk", "AIzaSyA1234567890abcdefghijk"],
      [
        "token ghp_1234567890abcdef1234567890abcdef1234",
        "ghp_1234567890abcdef1234567890abcdef1234",
      ],
      [
        "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
      ],
      [
        "-----BEGIN PRIVATE KEY-----\nMIIEvsecretkeybody\n-----END PRIVATE KEY-----",
        "MIIEvsecretkeybody",
      ],
    ];

    for (const [input, secret] of cases) {
      expect(redactSecrets(input), input).not.toContain(secret);
    }
  });

  it("redacts caller-supplied known secrets longest first", () => {
    const output = redactSecrets("value secret-long and secret", {
      knownSecrets: ["secret", "secret-long", ""],
    });
    expect(output).toBe("value [REDACTED] and [REDACTED]");
  });

  it("redacts headers and bodies without exposing raw values", () => {
    const input = [
      "POST /v1/chat/completions",
      "Authorization: Bearer tok_abc.def-123",
      "X-Api-Key: key_987654",
      "Content-Type: application/json",
      "",
      '{"model":"gpt","password":"hunter2","messages":[{"role":"user","content":"secret body"}]}',
    ].join("\n");
    const output = redactSecrets(input, { knownSecrets: ["secret body"] });
    expect(output).not.toContain("tok_abc.def-123");
    expect(output).not.toContain("key_987654");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("secret body");
  });

  it("sanitizes embedded URLs without leaking userinfo or query values", () => {
    const output = sanitizeProviderErrorText(
      "failed at https://user:pass@api.example.com/v1/chat?api_key=secret&x=1#frag after retry",
    );
    expect(output).not.toContain("user:pass");
    expect(output).not.toContain("api_key");
    expect(output).not.toContain("secret");
    expect(output).not.toContain("#frag");
    expect(output).toContain("https://api.example.com/v1/chat");
    expect(output).toContain("after retry");
  });
});

describe("sanitizeProviderErrorText", () => {
  it("strips control characters and ANSI escapes", () => {
    const output = sanitizeProviderErrorText(
      "\u001b[31mline1\u0000\r\nline2\t\u0007 end\u001b[0m\u202e",
    );
    expect(hasControlCharacters(output)).toBe(false);
    expect(output).not.toContain("\u202e");
    expect(output).not.toContain("[31m");
    expect(output).toContain("line1");
    expect(output).toContain("line2");
    expect(output).toContain("end");
  });

  it("bounds text to 2000 characters and preserves exact-length text", () => {
    const exact = "y".repeat(MAX_PROVIDER_ERROR_TEXT_LENGTH);
    expect(sanitizeProviderErrorText(exact)).toBe(exact);

    const long = "x".repeat(2_500);
    const bounded = sanitizeProviderErrorText(long);
    expect(bounded).toHaveLength(MAX_PROVIDER_ERROR_TEXT_LENGTH);
    expect(bounded.endsWith("…")).toBe(true);

    const overByOne = "z".repeat(MAX_PROVIDER_ERROR_TEXT_LENGTH + 1);
    expect(sanitizeProviderErrorText(overByOne)).toHaveLength(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
  });

  it("does not split surrogate pairs when truncating", () => {
    const bounded = sanitizeProviderErrorText("😀".repeat(1_500));
    expect(bounded.length).toBeLessThanOrEqual(MAX_PROVIDER_ERROR_TEXT_LENGTH);
    expect(bounded.endsWith("…")).toBe(true);
    expect(bounded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(bounded).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("is pure and handles empty or malformed input", () => {
    expect(sanitizeProviderErrorText("")).toBe("");
    expect(sanitizeProviderErrorText(" \u0000 \r\n ")).toBe("");
    expect(redactSecrets("plain text")).toBe("plain text");
  });
});

describe("sanitizeProviderErrorUrl", () => {
  it("removes userinfo, query, and fragment while preserving scheme, host, port, and path", () => {
    expect(
      sanitizeProviderErrorUrl(
        "https://user:pass@api.example.com:8443/v1/chat?api_key=secret&x=1#frag",
      ),
    ).toBe("https://api.example.com:8443/v1/chat");
    expect(
      sanitizeProviderErrorUrl(
        "http://user:pass@127.0.0.1:8080/v1?token=x#part",
      ),
    ).toBe("http://127.0.0.1:8080/v1");
    expect(sanitizeProviderErrorUrl("https://api.example.com/v1/chat")).toBe(
      "https://api.example.com/v1/chat",
    );
    expect(
      sanitizeProviderErrorUrl(
        "https://user:pass@api.example.com?token=x#frag",
      ),
    ).toBe("https://api.example.com");
  });

  it("redacts known secrets and provider tokens in paths", () => {
    expect(
      sanitizeProviderErrorUrl(
        "https://api.example.com/v1/known-secret-value?x=1",
        { knownSecrets: ["known-secret-value"] },
      ),
    ).toBe("https://api.example.com/v1/[REDACTED]");
    expect(
      sanitizeProviderErrorUrl(
        "https://api.example.com/v1/sk-live-1234567890abcdef?x=1",
      ),
    ).toBe("https://api.example.com/v1/[REDACTED]");
  });

  it("strips control characters and handles malformed URLs without throwing", () => {
    expect(
      sanitizeProviderErrorUrl("https://api.example.com/v1\u0000/chat?x=1"),
    ).toBe("https://api.example.com/v1/chat");

    const malformed = sanitizeProviderErrorUrl(
      "https://user:pass@host:bad/path?token=secret#frag",
    );
    expect(malformed).not.toContain("user:pass");
    expect(malformed).not.toContain("token");
    expect(malformed).not.toContain("secret");
    expect(malformed).not.toContain("#frag");
    expect(malformed).toContain("https://host:bad/path");

    expect(sanitizeProviderErrorUrl("http://[broken?token=secret#frag")).toBe(
      "http://[broken",
    );
    expect(sanitizeProviderErrorUrl("")).toBe("");
    expect(sanitizeProviderErrorUrl(" \r\n ")).toBe("");
  });
});

describe("sanitizeProviderRequestId", () => {
  it("sanitizes, bounds, and rejects non-string or blank identifiers", () => {
    const secret = "sk-live-request-id-secret-123456";
    expect(sanitizeProviderRequestId(`Bearer ${secret}`)).toBe(
      "Bearer [REDACTED]",
    );
    expect(
      sanitizeProviderRequestId(`req_${secret}`, { knownSecrets: [secret] }),
    ).toBe("req_[REDACTED]");
    expect(sanitizeProviderRequestId(" \u0000 \r\n ")).toBeUndefined();
    expect(sanitizeProviderRequestId(undefined)).toBeUndefined();
    expect(sanitizeProviderRequestId(123)).toBeUndefined();

    const bounded = sanitizeProviderRequestId("r".repeat(400));
    expect(bounded).toBeDefined();
    expect(bounded?.length).toBe(MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH);
    expect(bounded?.endsWith("…")).toBe(true);

    const emoji = sanitizeProviderRequestId("😀".repeat(100));
    expect(emoji?.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
    );
    expect(emoji?.endsWith("…")).toBe(true);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(emoji).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
