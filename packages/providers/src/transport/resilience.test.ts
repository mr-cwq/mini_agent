import {
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import type {
  AttemptAwareLLMProvider,
  ProviderAttemptContext,
} from "../attempt.js";
import {
  ProviderExecutionRuntime,
  ResilientProvider,
} from "../execution/index.js";
import { createManualProviderClock } from "../testing/manual-clock.js";
import { ProviderHttpTransport } from "./http.js";
import { bytesStream, delay, type FixtureStream } from "./test-helpers.js";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function createFetchStub(
  respond: (call: FetchCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const call: FetchCall = { url, init: init ?? {} };
    calls.push(call);
    return respond(call);
  };
  return { fetchImpl, calls };
}

interface ProviderHooks {
  onResponseStart?: () => void;
  onActivity?: () => void;
}

class TransportSseProvider implements AttemptAwareLLMProvider {
  readonly name = "transport-test";

  constructor(
    private readonly transport: ProviderHttpTransport,
    private readonly hooks: ProviderHooks = {},
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    return this.streamAttempt(request, {
      attempt: 1,
      signal: request.signal ?? new AbortController().signal,
      reportResponseStart: () => undefined,
      reportActivity: () => undefined,
    });
  }

  async *streamAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncGenerator<ProviderEvent> {
    const response = await this.transport.send(
      {
        url: "https://api.example.com/v1/chat",
        method: "POST",
        body: JSON.stringify({ model: request.model, stream: true }),
        model: request.model,
      },
      context,
    );
    this.hooks.onResponseStart?.();
    for await (const event of this.transport.streamSse(response, context)) {
      this.hooks.onActivity?.();
      if (event.data === "[DONE]") {
        break;
      }
      const parsed = JSON.parse(event.data) as { text?: string };
      if (typeof parsed.text === "string") {
        yield { type: "text_delta", text: parsed.text };
      }
    }
    yield { type: "done", finishReason: "stop" };
  }
}

function request(signal?: AbortSignal): ProviderRequest {
  return {
    model: "request-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...(signal === undefined ? {} : { signal }),
  };
}

function makeResilient(
  fixture: FixtureStream,
  timeouts: {
    headersTimeoutMs: number;
    idleTimeoutMs: number;
    totalTimeoutMs: number;
  },
  hooks: ProviderHooks = {},
  connection = "conn",
): {
  provider: ResilientProvider;
  clock: ReturnType<typeof createManualProviderClock>;
  calls: ReturnType<typeof createFetchStub>["calls"];
} {
  const clock = createManualProviderClock();
  const stub = createFetchStub(
    () => new Response(fixture.stream, { status: 200 }),
  );
  const transport = new ProviderHttpTransport({
    fetchImpl: stub.fetchImpl,
    provider: "transport-test",
    connection,
  });
  const inner = new TransportSseProvider(transport, hooks);
  const runtime = new ProviderExecutionRuntime({
    ports: clock,
    policy: {
      timeouts,
      retry: { maxAttempts: 1 },
    },
  });
  const provider = new ResilientProvider(inner, { connection, runtime });
  return { provider, clock, calls: stub.calls };
}

describe("shared transport under ResilientProvider timing", () => {
  it("idle timeout aborts a pending SSE read, cancels the reader, and clears timers", async () => {
    const fixture = bytesStream([], { holdOpen: true });
    let releaseResponseStart: (() => void) | undefined;
    const responseStarted = new Promise<void>((resolve) => {
      releaseResponseStart = resolve;
    });
    const { provider, clock } = makeResilient(
      fixture,
      {
        headersTimeoutMs: 5_000,
        idleTimeoutMs: 1_000,
        totalTimeoutMs: 10_000,
      },
      {
        onResponseStart: () => releaseResponseStart?.(),
      },
    );

    const iterator = provider.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    await responseStarted;
    await delay(0);
    clock.advanceBy(1_000);

    const outcome = await pending.then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ProviderError);
      expect(outcome.error).toMatchObject({
        category: "timeout",
        retryable: true,
        provider: "transport-test",
        connection: "conn",
        model: "request-model",
        attempt: 1,
      });
      expect((outcome.error as ProviderError).message).toContain("timed out");
    }
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("total timeout fires while a stream is active despite activity, cancels the reader, and clears timers", async () => {
    const fixture = bytesStream(['data: {"text":"hi"}\n\n'], {
      holdOpen: true,
    });
    const { provider, clock } = makeResilient(fixture, {
      headersTimeoutMs: 5_000,
      idleTimeoutMs: 10_000,
      totalTimeoutMs: 1_000,
    });

    const iterator = provider.stream(request())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first).toEqual({
      done: false,
      value: { type: "text_delta", text: "hi" },
    });

    const pending = iterator.next();
    await delay(0);
    clock.advanceBy(1_000);

    const outcome = await pending.then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ProviderError);
      expect(outcome.error).toMatchObject({
        category: "timeout",
        retryable: false,
        provider: "transport-test",
        connection: "conn",
        model: "request-model",
        attempt: 1,
      });
      expect((outcome.error as ProviderError).message).toContain(
        "total timeout",
      );
    }
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("caller abort while streaming preserves the abort reason, cancels the reader, and clears timers", async () => {
    const fixture = bytesStream(['data: {"text":"hi"}\n\n'], {
      holdOpen: true,
    });
    const { provider, clock } = makeResilient(fixture, {
      headersTimeoutMs: 30_000,
      idleTimeoutMs: 60_000,
      totalTimeoutMs: 600_000,
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled request");

    const iterator = provider
      .stream(request(controller.signal))
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual({ type: "text_delta", text: "hi" });

    const pending = iterator.next();
    await delay(0);
    controller.abort(reason);

    const outcome = await pending.then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    expect(outcome).toEqual({ ok: false, error: reason });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe(reason);
      expect(outcome.error).not.toBeInstanceOf(ProviderError);
    }
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("headers timeout aborts a stalled fetch and maps to a retryable timeout error", async () => {
    const clock = createManualProviderClock();
    const fetchImpl: typeof fetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    const transport = new ProviderHttpTransport({
      fetchImpl,
      provider: "transport-test",
      connection: "conn",
    });
    const inner = new TransportSseProvider(transport);
    const runtime = new ProviderExecutionRuntime({
      ports: clock,
      policy: {
        timeouts: {
          headersTimeoutMs: 2_000,
          idleTimeoutMs: 10_000,
          totalTimeoutMs: 20_000,
        },
        retry: { maxAttempts: 1 },
      },
    });
    const provider = new ResilientProvider(inner, {
      connection: "conn",
      runtime,
    });

    const iterator = provider.stream(request())[Symbol.asyncIterator]();
    const pending = iterator.next();
    await delay(0);
    clock.advanceBy(2_000);

    const outcome = await pending.then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ProviderError);
      expect(outcome.error).toMatchObject({
        category: "timeout",
        retryable: true,
        provider: "transport-test",
        connection: "conn",
        model: "request-model",
        attempt: 1,
      });
      expect((outcome.error as ProviderError).message).toContain(
        "response headers",
      );
    }
    expect(clock.pendingTimerCount()).toBe(0);
  });
});
