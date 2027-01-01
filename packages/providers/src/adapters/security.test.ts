import { describe, expect, it } from "vitest";
import {
  MAX_PROVIDER_CREDENTIAL_BYTES,
  MAX_PROVIDER_HEADER_NAME_LENGTH,
  MAX_PROVIDER_HEADER_VALUE_BYTES,
  MAX_PROVIDER_HEADERS,
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
  RESERVED_PROVIDER_HEADERS,
  resolveProviderAuthStrategy,
  resolveSingleStrategyAuthConfig,
  validateProviderBaseURL,
  validateProviderCredential,
  validateProviderHeaders,
} from "./security.js";
import { PROVIDER_AUTH_STRATEGY_IDS } from "./types.js";

function issuesOf<T>(
  result:
    | { ok: true; value: T }
    | { ok: false; issues: readonly { path: string; message: string }[] },
) {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.issues;
}

describe("validateProviderHeaders", () => {
  it("accepts non-reserved headers, preserves values, and treats undefined as empty", () => {
    expect(validateProviderHeaders(undefined)).toEqual({ ok: true, value: {} });
    const headers = {
      "X-Request-Tag": "alpha beta",
      "x-custom_header": "value-1",
      "x-token~!#$%&'*+-.^_`|": "value-2",
    };
    expect(validateProviderHeaders(headers)).toEqual({
      ok: true,
      value: headers,
    });
  });

  it("accepts exactly 64 headers and rejects more", () => {
    const input: Record<string, string> = {};
    for (let index = 0; index < MAX_PROVIDER_HEADERS; index += 1) {
      input[`x-header-${index}`] = `value-${index}`;
    }
    expect(validateProviderHeaders(input).ok).toBe(true);
    const issues = issuesOf(
      validateProviderHeaders({ ...input, "x-overflow": "no" }, { path: "h" }),
    );
    expect(issues[0]?.path).toBe("h");
    expect(issues[0]?.message).toMatch(/64/);
  });

  it("rejects non-object containers", () => {
    for (const value of [null, [], "headers", 42]) {
      const issues = issuesOf(validateProviderHeaders(value, { path: "h" }));
      expect(issues[0]?.path).toBe("h");
    }
  });

  it("rejects invalid header names and oversized names", () => {
    const invalidNames = [
      "",
      "bad name",
      "bad:name",
      "bad\nname",
      "bad/name",
      "x".repeat(MAX_PROVIDER_HEADER_NAME_LENGTH + 1),
    ];
    for (const name of invalidNames) {
      const issues = issuesOf(
        validateProviderHeaders({ [name]: "value" }, { path: "h" }),
      );
      expect(issues.length, JSON.stringify(name)).toBeGreaterThan(0);
      expect(issues[0]?.path).toMatch(/^h\./);
    }
  });

  it("rejects reserved auth and protocol headers case-insensitively", () => {
    const samples = [
      "Authorization",
      "PROXY-AUTHORIZATION",
      "x-api-key",
      "Api-Key",
      "X-Goog-Api-Key",
      "Ocp-Apim-Subscription-Key",
      "x-auth-token",
      "x-amz-security-token",
      "Cookie",
      "Set-Cookie",
      "Host",
      "Content-Length",
      "Content-Type",
      "Transfer-Encoding",
      "Connection",
      "Expect",
      "Accept-Encoding",
    ];
    for (const name of samples) {
      expect(RESERVED_PROVIDER_HEADERS).toContain(name.toLowerCase());
      const issues = issuesOf(
        validateProviderHeaders({ [name]: "value" }, { path: "h" }),
      );
      expect(issues[0]?.path, name).toBe(`h.${name}`);
      expect(issues[0]?.message, name).toMatch(/reserved/i);
    }
  });

  it("rejects adapter-specific reserved headers", () => {
    const issues = issuesOf(
      validateProviderHeaders(
        { "Anthropic-Version": "2023-06-01" },
        { path: "h", reservedHeaders: ["anthropic-version"] },
      ),
    );
    expect(issues[0]?.path).toBe("h.Anthropic-Version");
    expect(issues[0]?.message).toMatch(/reserved/i);
  });

  it("rejects case-insensitive duplicate header names", () => {
    const issues = issuesOf(
      validateProviderHeaders({
        "X-Trace-Id": "one",
        "x-trace-id": "two",
      }),
    );
    expect(issues.some((issue) => issue.message.match(/duplicate/i))).toBe(
      true,
    );
  });

  it("rejects non-string values, control characters, and oversized values", () => {
    for (const value of [1, null, true, { nested: "x" }]) {
      expect(
        validateProviderHeaders({ "x-test": value as unknown as string }).ok,
      ).toBe(false);
    }
    for (const control of [
      "\r",
      "\n",
      "\t",
      "\u0000",
      "\u001f",
      "\u007f",
      "\u0085",
      "\u009f",
      "\u2028",
      "\u2029",
    ]) {
      const issues = issuesOf(
        validateProviderHeaders({ "x-test": `before${control}after` }),
      );
      expect(issues[0]?.path, JSON.stringify(control)).toBe("headers.x-test");
    }
    const exact = "a".repeat(MAX_PROVIDER_HEADER_VALUE_BYTES);
    expect(validateProviderHeaders({ "x-test": exact }).ok).toBe(true);
    const oversized = `${exact}b`;
    expect(validateProviderHeaders({ "x-test": oversized }).ok).toBe(false);
    const multibyte = "你".repeat(
      Math.floor(MAX_PROVIDER_HEADER_VALUE_BYTES / 3) + 1,
    );
    expect(validateProviderHeaders({ "x-test": multibyte }).ok).toBe(false);
  });
});

describe("provider auth strategies", () => {
  it("exposes the four canonical strategies and their auth headers", () => {
    expect([...PROVIDER_AUTH_STRATEGY_IDS]).toEqual([
      "bearer",
      "x-api-key",
      "api-key",
      "x-goog-api-key",
    ]);
    const cases = [
      ["bearer", "authorization", "Bearer secret-value"],
      ["x-api-key", "x-api-key", "secret-value"],
      ["api-key", "api-key", "secret-value"],
      ["x-goog-api-key", "x-goog-api-key", "secret-value"],
    ] as const;
    for (const [id, header, expected] of cases) {
      const strategy = resolveProviderAuthStrategy(id);
      expect(strategy?.id).toBe(id);
      expect(strategy?.headerName).toBe(header);
      expect(strategy?.reservedHeaders).toEqual([header]);
      expect(strategy?.createHeaders("secret-value")).toEqual({
        [header]: expected,
      });
    }
    expect(resolveProviderAuthStrategy("unknown")).toBeUndefined();
  });

  it("parses strict single-strategy auth config with default and allowed ids", () => {
    const defaulted = resolveSingleStrategyAuthConfig(undefined, {
      path: "providers.main.auth",
      allowed: ["bearer"],
      defaultStrategy: "bearer",
    });
    expect(defaulted.ok && defaulted.value.id).toBe("bearer");

    const explicit = resolveSingleStrategyAuthConfig(
      { strategy: "bearer" },
      { path: "auth" },
    );
    expect(explicit.ok && explicit.value.id).toBe("bearer");

    const issues = issuesOf(
      resolveSingleStrategyAuthConfig(
        { strategy: "x-api-key" },
        { path: "auth", allowed: ["bearer"] },
      ),
    );
    expect(issues[0]?.path).toBe("auth.strategy");

    expect(
      issuesOf(
        resolveSingleStrategyAuthConfig(
          { strategy: "bearer", extra: true },
          { path: "auth" },
        ),
      ).some((issue) => issue.path === "auth.extra"),
    ).toBe(true);
    expect(resolveSingleStrategyAuthConfig({}, { path: "auth" }).ok).toBe(
      false,
    );
    expect(resolveSingleStrategyAuthConfig("bearer", { path: "auth" }).ok).toBe(
      false,
    );
    expect(
      resolveSingleStrategyAuthConfig(undefined, { path: "auth" }).ok,
    ).toBe(false);
  });

  it("merges adapter headers last without case-insensitive duplicates", () => {
    const merged = mergeProviderRequestHeaders(
      {
        Authorization: "Bearer attacker",
        Accept: "text/plain",
        "X-Trace": "trace-1",
      },
      {
        authorization: "Bearer real",
        accept: "application/json",
      },
    );
    expect(merged).toEqual({
      "X-Trace": "trace-1",
      authorization: "Bearer real",
      accept: "application/json",
    });
    expect(Object.keys(merged)).toHaveLength(3);
    expect(PROVIDER_REDIRECT_POLICY).toBe("manual");
  });
});

describe("validateProviderCredential", () => {
  it("accepts bounded non-blank values without controls", () => {
    expect(validateProviderCredential("sk-example-123")).toEqual({
      ok: true,
      value: "sk-example-123",
    });
    expect(validateProviderCredential("a b")).toEqual({
      ok: true,
      value: "a b",
    });
    const exact = "k".repeat(MAX_PROVIDER_CREDENTIAL_BYTES);
    expect(validateProviderCredential(exact).ok).toBe(true);
  });

  it("rejects empty, blank, non-string, control-containing, and oversized values", () => {
    for (const value of [undefined, null, 1, "", "   "]) {
      const issues = issuesOf(
        validateProviderCredential(value, { path: "cred" }),
      );
      expect(issues[0]?.path).toBe("cred");
    }
    for (const control of [
      "\r",
      "\n",
      "\t",
      "\u0000",
      "\u007f",
      "\u0085",
      "\u009f",
      "\u2028",
      "\u2029",
    ]) {
      expect(
        validateProviderCredential(`abc${control}def`, { path: "cred" }).ok,
      ).toBe(false);
    }
    expect(
      validateProviderCredential("k".repeat(MAX_PROVIDER_CREDENTIAL_BYTES + 1))
        .ok,
    ).toBe(false);
  });
});

describe("validateProviderBaseURL", () => {
  it("accepts and normalizes HTTPS URLs and explicit loopback HTTP", () => {
    const cases: ReadonlyArray<[string, string, boolean]> = [
      ["https://api.example.com", "https://api.example.com", false],
      ["https://Example.COM:443/v1/", "https://example.com/v1", false],
      [
        "https://192.168.1.20:8443/openai/v1",
        "https://192.168.1.20:8443/openai/v1",
        false,
      ],
      ["http://localhost:11434/v1/", "http://localhost:11434/v1", true],
      ["http://LOCALHOST", "http://localhost", true],
      ["http://127.0.0.1:8080", "http://127.0.0.1:8080", true],
      ["http://127.255.10.20/v1", "http://127.255.10.20/v1", true],
      ["http://[::1]:9000/v1/", "http://[::1]:9000/v1", true],
      ["https://[::1]/v1", "https://[::1]/v1", true],
    ];
    for (const [input, normalized, loopback] of cases) {
      const result = validateProviderBaseURL(input);
      expect(result.ok, input).toBe(true);
      if (result.ok) {
        expect(result.value.normalized, input).toBe(normalized);
        expect(result.value.loopback, input).toBe(loopback);
      }
    }
  });

  it("rejects non-HTTPS non-loopback URLs", () => {
    for (const input of [
      "http://api.example.com/v1",
      "http://0.0.0.0:8080",
      "http://192.168.1.2/v1",
      "http://10.0.0.1",
      "http://[::2]/v1",
      "http://foo.localhost/v1",
      "http://localhost./v1",
      "http://127.0.0.1.evil.example/v1",
      "ftp://api.example.com/v1",
      "file:///etc/passwd",
      "ws://localhost:8080",
    ]) {
      const issues = issuesOf(validateProviderBaseURL(input, { path: "url" }));
      expect(issues[0]?.path, input).toBe("url");
    }
  });

  it("rejects userinfo, query, fragment, whitespace, controls, backslashes, and invalid ports", () => {
    for (const input of [
      "https://user:pass@api.example.com/v1",
      "https://@api.example.com/v1",
      "http://user@localhost/v1",
      "https://api.example.com/v1?api_key=secret",
      "https://api.example.com/v1?",
      "https://api.example.com/v1#frag",
      "https://api.example.com/v1#",
      " https://api.example.com/v1",
      "https://api.example.com/v1 ",
      "https://api.example.com/v1\n",
      "https://api.example.com/v1\u0085",
      "https://api.example.com/v1\u2028",
      "https://api.example.com/v1\u2029",
      "https://api.example.com\\v1",
      "https://api.example.com:0/v1",
      "https://api.example.com:/v1",
      "https://api.example.com:99999/v1",
      "https:///missing-host",
      "not a url",
      "",
      null,
      42,
    ]) {
      const issues = issuesOf(
        validateProviderBaseURL(input, { path: "providers.main.baseURL" }),
      );
      expect(issues.length, String(input)).toBeGreaterThan(0);
      expect(issues[0]?.path, String(input)).toBe("providers.main.baseURL");
    }
  });
});

describe("prototype-key safety", () => {
  it("preserves a valid RFC token header named __proto__ without mutating prototypes", () => {
    const headers = JSON.parse(
      '{"__proto__":"safe-value","X-Trace":"t-1"}',
    ) as Record<string, string>;
    const validated = validateProviderHeaders(headers);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    expect(Object.getPrototypeOf(validated.value)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(validated.value, "__proto__")?.value,
    ).toBe("safe-value");
    expect(validated.value["X-Trace"]).toBe("t-1");

    const adapterHeaders = JSON.parse(
      '{"__proto__":"adapter","x-trace":"t-2"}',
    ) as Record<string, string>;
    const merged = mergeProviderRequestHeaders(headers, adapterHeaders);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(merged, "__proto__")?.value).toBe(
      "adapter",
    );
    expect(merged["x-trace"]).toBe("t-2");
  });
});
