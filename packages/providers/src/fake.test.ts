import {
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { FakeProvider } from "./fake.js";

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

async function collect(
  provider: FakeProvider,
  providerRequest: ProviderRequest = request(),
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream(providerRequest)) {
    events.push(event);
  }
  return events;
}

async function catchError(
  provider: FakeProvider,
  providerRequest: ProviderRequest = request(),
): Promise<unknown> {
  try {
    await collect(provider, providerRequest);
  } catch (error) {
    return error;
  }
  throw new Error("Expected the provider to throw.");
}

describe("FakeProvider errors", () => {
  it("scripts every provider error category and metadata field", async () => {
    const provider = new FakeProvider([
      {
        error: {
          message: "rate limited",
          category: "rate_limit",
          retryable: true,
          status: 429,
          retryAfterMs: 1_500,
          provider: "scripted-provider",
          connection: "primary",
          model: "scripted-model",
          requestId: "req_123",
          attempt: 3,
          detail: "retry later",
        },
      },
    ]);

    const error = await catchError(provider);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "rate_limit",
      retryable: true,
      status: 429,
      retryAfterMs: 1_500,
      provider: "scripted-provider",
      connection: "primary",
      model: "scripted-model",
      requestId: "req_123",
      attempt: 3,
      detail: "retry later",
      message: "rate limited",
    });
  });

  it("keeps legacy error turns working with a safe default category", async () => {
    const provider = new FakeProvider([{ error: { message: "boom" } }]);
    const error = await catchError(provider);

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      category: "protocol",
      retryable: false,
      provider: "fake",
      model: "test-model",
      message: "boom",
    });
  });

  it("infers meaningful categories from status when none is scripted", async () => {
    const cases: Array<[number, string, string]> = [
      [429, "rate limited", "rate_limit"],
      [429, '{"error":{"code":"insufficient_quota"}}', "quota"],
      [401, "invalid credentials", "authentication"],
      [400, "maximum context length exceeded", "context_length"],
      [400, "content_policy_violation", "content_filter"],
      [503, "service unavailable", "overloaded"],
      [500, "internal error", "server"],
    ];

    for (const [status, message, category] of cases) {
      const provider = new FakeProvider([{ error: { message, status } }]);
      const error = await catchError(provider);
      expect(error, String(status)).toMatchObject({ category, status });
    }
  });

  it("redacts secrets in scripted messages, details, and causes", async () => {
    const secret = "scripted-known-secret-123";
    const bearer = "scripted-bearer-token-xyz";
    const provider = new FakeProvider([
      {
        error: {
          message: `failed with ${secret}`,
          detail: `Authorization: Bearer ${bearer}`,
          knownSecrets: [secret],
          cause: `upstream echoed ${secret}`,
        },
      },
    ]);

    const error = (await catchError(provider)) as ProviderError;
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain("[REDACTED]");
    expect(error.detail).not.toContain(bearer);
    expect(error.detail).toContain("[REDACTED]");
    expect(String(error.cause)).not.toContain(secret);
  });

  it("bounds request ids carried by scripted errors", async () => {
    const provider = new FakeProvider([
      {
        error: {
          message: "failed",
          requestId: `req_${"x".repeat(500)}`,
        },
      },
    ]);
    const error = (await catchError(provider)) as ProviderError;
    expect(error.requestId).toHaveLength(MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH);
  });

  it("propagates local abort signals as AbortError without wrapping", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new FakeProvider([{ text: "never" }]);

    let caught: unknown;
    try {
      await collect(provider, request({ signal: controller.signal }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ProviderError);
    expect((caught as Error).name).toBe("AbortError");
  });
});
