import {
  type Citation,
  createEmptyCapabilityDescriptor,
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  MAX_RAW_FINISH_REASON_LENGTH,
  ProviderError,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderRequest,
  type Usage,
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

  it("checks abort before throwing a scripted error", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new FakeProvider([
      { error: { message: "never thrown", status: 500 } },
    ]);

    let caught: unknown;
    try {
      await collect(provider, request({ signal: controller.signal }));
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeInstanceOf(ProviderError);
    expect((caught as Error).name).toBe("AbortError");
  });

  it("throws scripted errors before emitting reasoning, text, or citations", async () => {
    const provider = new FakeProvider([
      {
        reasoning: { deltas: ["hidden"], summary: "hidden" },
        text: "never",
        citations: [{ url: "https://example.com" }],
        toolCalls: [{ id: "call_1", name: "read_file", arguments: {} }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        error: { message: "boom", category: "server" },
      },
    ]);

    const events: ProviderEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of provider.stream(request())) {
        events.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(events).toEqual([]);
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      category: "server",
      message: "boom",
      provider: "fake",
      model: "test-model",
    });
    expect(provider.requests).toHaveLength(1);
  });
});

describe("FakeProvider options and capabilities", () => {
  it("defaults name and capabilities while preserving request capture", async () => {
    const provider = new FakeProvider([{ text: "ok" }]);
    expect(provider.name).toBe("fake");
    expect(provider.capabilities).toMatchObject({
      streaming: true,
      tools: true,
      inputModalities: { text: true },
      reasoning: { blocks: true, summaries: true },
      citations: true,
      tokenCounting: { estimated: true },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
    });

    const providerRequest = request();
    await collect(provider, providerRequest);
    expect(provider.requests).toEqual([providerRequest]);
  });

  it("accepts a custom name and capability descriptor", async () => {
    const capabilities = createEmptyCapabilityDescriptor();
    capabilities.streaming = true;
    capabilities.citations = true;
    const provider = new FakeProvider(
      [{ error: { message: "denied", status: 401 } }],
      { name: "custom-fake", capabilities },
    );

    expect(provider.name).toBe("custom-fake");
    expect(provider.capabilities).toBe(capabilities);
    expect(provider.capabilities.reasoning.blocks).toBe(false);
    const error = await catchError(provider);
    expect(error).toMatchObject({ provider: "custom-fake" });
  });
});

describe("FakeProvider extended events", () => {
  const reasoningMetadata: ProviderMetadata = [
    { adapter: "fake", model: "test-model", data: { signature: "sig-1" } },
  ];
  const doneMetadata: ProviderMetadata = [
    { adapter: "fake", model: "test-model", data: { finish: "opaque" } },
  ];

  it("emits string reasoning as one delta then reasoning_end before text", async () => {
    const provider = new FakeProvider([
      { reasoning: "thinking...", text: "answer" },
    ]);

    expect(await collect(provider)).toEqual([
      { type: "reasoning_delta", text: "thinking..." },
      { type: "reasoning_end" },
      { type: "text_delta", text: "answer" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("emits object reasoning text, deltas, summary, and metadata", async () => {
    const fromText = new FakeProvider([
      { reasoning: { text: "single", summary: "s1" } },
    ]);
    expect((await collect(fromText)).slice(0, 2)).toEqual([
      { type: "reasoning_delta", text: "single" },
      { type: "reasoning_end", summary: "s1" },
    ]);

    const fromDeltas = new FakeProvider([
      {
        reasoning: {
          deltas: ["first", "second"],
          summary: "combined",
          providerMetadata: reasoningMetadata,
        },
        text: "answer",
      },
    ]);
    const events = await collect(fromDeltas);
    expect(events).toEqual([
      { type: "reasoning_delta", text: "first" },
      { type: "reasoning_delta", text: "second" },
      {
        type: "reasoning_end",
        summary: "combined",
        providerMetadata: reasoningMetadata,
      },
      { type: "text_delta", text: "answer" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("prefers deltas over text when both are scripted", async () => {
    const provider = new FakeProvider([
      { reasoning: { text: "ignored", deltas: ["one", "two"] } },
    ]);

    const events = await collect(provider);
    expect(events.map((event) => event.type)).toEqual([
      "reasoning_delta",
      "reasoning_delta",
      "reasoning_end",
      "done",
    ]);
    expect(events.slice(0, 2)).toEqual([
      { type: "reasoning_delta", text: "one" },
      { type: "reasoning_delta", text: "two" },
    ]);
  });

  it("emits reasoning_end without deltas for summary-only or empty reasoning", async () => {
    const summaryOnly = new FakeProvider([
      { reasoning: { summary: "only summary" } },
    ]);
    expect(await collect(summaryOnly)).toEqual([
      { type: "reasoning_end", summary: "only summary" },
      { type: "done", finishReason: "stop" },
    ]);

    const emptyString = new FakeProvider([{ reasoning: "" }]);
    expect(await collect(emptyString)).toEqual([
      { type: "reasoning_end" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("orders reasoning, text, citations, tools, usage, and done metadata", async () => {
    const citations: Citation[] = [
      {
        url: "https://example.com/a",
        title: "Example",
        quote: "quoted",
        startIndex: 0,
        endIndex: 6,
      },
    ];
    const usage: Usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 3,
      cacheWriteInputTokens: 2,
      reasoningTokens: 4,
      source: "estimated",
    };
    const provider = new FakeProvider([
      {
        reasoning: {
          deltas: ["r1", "r2"],
          summary: "reasoned",
          providerMetadata: reasoningMetadata,
        },
        text: "answer",
        citations,
        toolCalls: [
          { id: "call_1", name: "read_file", arguments: { path: "a.txt" } },
        ],
        usage,
        finishReason: "length",
        rawFinishReason: "max_tokens",
        providerMetadata: doneMetadata,
      },
    ]);

    const events = await collect(provider);
    expect(events.map((event) => event.type)).toEqual([
      "reasoning_delta",
      "reasoning_delta",
      "reasoning_end",
      "text_delta",
      "citations",
      "tool_call_delta",
      "tool_call_end",
      "usage",
      "done",
    ]);
    expect(events[2]).toEqual({
      type: "reasoning_end",
      summary: "reasoned",
      providerMetadata: reasoningMetadata,
    });
    expect(events[3]).toEqual({ type: "text_delta", text: "answer" });
    expect(events[4]).toEqual({ type: "citations", citations });
    expect(events[5]).toMatchObject({
      type: "tool_call_delta",
      index: 0,
      id: "call_1",
      name: "read_file",
      argumentsDelta: '{"path":"a.txt"}',
    });
    expect(events[6]).toEqual({
      type: "tool_call_end",
      index: 0,
      id: "call_1",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
    });
    expect(events[7]).toEqual({ type: "usage", usage });
    const usageEvent = events[7];
    if (usageEvent?.type === "usage") {
      expect(usageEvent.usage).toBe(usage);
    }
    expect(events[8]).toEqual({
      type: "done",
      finishReason: "length",
      rawFinishReason: "max_tokens",
      providerMetadata: doneMetadata,
    });
  });

  it("preserves legacy default finish reasons and accepts explicit overrides", async () => {
    expect(
      (await collect(new FakeProvider([{ text: "plain" }]))).at(-1),
    ).toEqual({ type: "done", finishReason: "stop" });

    expect(
      (
        await collect(
          new FakeProvider([
            {
              toolCalls: [{ id: "call_1", name: "tool", arguments: {} }],
            },
          ]),
        )
      ).at(-1),
    ).toEqual({ type: "done", finishReason: "tool_calls" });

    expect(
      (
        await collect(
          new FakeProvider([{ text: "partial", finishReason: null }]),
        )
      ).at(-1),
    ).toEqual({ type: "done", finishReason: null });

    expect(
      (
        await collect(
          new FakeProvider([{ text: "stopped", finishReason: "cancelled" }]),
        )
      ).at(-1),
    ).toEqual({ type: "done", finishReason: "cancelled" });
  });

  it("bounds raw finish reasons and omits blank ones", async () => {
    const short = await collect(
      new FakeProvider([{ text: "ok", rawFinishReason: "stop" }]),
    );
    expect(short.at(-1)).toEqual({
      type: "done",
      finishReason: "stop",
      rawFinishReason: "stop",
    });

    const longRaw = "r".repeat(1_000);
    const long = await collect(
      new FakeProvider([
        {
          text: "ok",
          finishReason: "incomplete",
          rawFinishReason: longRaw,
        },
      ]),
    );
    const done = long.at(-1);
    expect(done).toMatchObject({ type: "done", finishReason: "incomplete" });
    if (done?.type === "done") {
      expect(done.rawFinishReason).toHaveLength(MAX_RAW_FINISH_REASON_LENGTH);
      expect(done.rawFinishReason?.endsWith("…")).toBe(true);
    }

    const blank = await collect(
      new FakeProvider([{ text: "ok", rawFinishReason: "   " }]),
    );
    expect(blank.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });
});
