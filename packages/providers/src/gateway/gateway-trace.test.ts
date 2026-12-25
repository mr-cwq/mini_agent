import {
  type ProviderAttemptTrace,
  ProviderError,
  ProviderRequestError,
  prepareProviderRequest,
  type Usage,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { collectProviderStream } from "../testing/collect.js";
import {
  createGatewayHarness,
  deferred,
  GATEWAY_TEST_ADAPTER_ID,
  gatewayRequest,
  sequence,
  streamThenError,
  textStream,
  throwError,
} from "./test-harness.js";

const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const FIRST_USAGE: Usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
const SECOND_USAGE: Usage = {
  inputTokens: 10,
  outputTokens: 3,
  totalTokens: 13,
};

function traceSink(): {
  traces: ProviderAttemptTrace[];
  onTrace: (trace: ProviderAttemptTrace) => void;
} {
  const traces: ProviderAttemptTrace[] = [];
  return {
    traces,
    onTrace: (trace) => {
      traces.push(trace);
    },
  };
}

describe("ModelGateway attempt traces", () => {
  it("emits one normalized success trace across prepareRequest and stream", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { orchestrator: { candidates: ["main"] } },
      behaviors: {
        "model-main": textStream("ok", { usage: USAGE }),
      },
    });
    const provider = harness.gateway
      .createRun({ onTrace: sink.onTrace })
      .role("orchestrator");

    const request = await prepareProviderRequest(provider, gatewayRequest());
    expect(sink.traces).toHaveLength(0);

    const result = await collectProviderStream(provider, request);
    expect(result.failed).toBe(false);
    expect(result.text).toBe("ok");
    expect(sink.traces).toHaveLength(1);

    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace.callId).toMatch(/^call_/);
    expect(trace).toMatchObject({
      role: "orchestrator",
      operation: "stream",
      outcome: "success",
      usage: USAGE,
      costs: [],
      attemptCount: 1,
      truncated: false,
    });
    expect(trace.durationMs).toBeGreaterThanOrEqual(0);
    expect(trace.filtered).toEqual([]);
    expect(trace.attempts).toEqual([
      expect.objectContaining({
        profile: "main",
        connection: "primary",
        adapter: GATEWAY_TEST_ADAPTER_ID,
        model: "model-main",
        attempt: 1,
        outcome: "success",
        decision: "completed",
      }),
    ]);
    expect(trace.attempts[0]?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("omits role and supports prepareRequest/stream for explicit profiles", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: {},
      behaviors: { "model-main": textStream("profile") },
    });
    const provider = harness.gateway
      .createRun({ onTrace: sink.onTrace })
      .profile("main");

    const request = await prepareProviderRequest(provider, gatewayRequest());
    await collectProviderStream(provider, request);

    expect(sink.traces).toHaveLength(1);
    expect(sink.traces[0]?.role).toBeUndefined();
    expect(sink.traces[0]?.attempts[0]?.profile).toBe("main");
    expect(sink.traces[0]?.outcome).toBe("success");
  });

  it("records retries with request ids and wait decisions in one trace", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        },
      },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: {
        "model-main": sequence(
          throwError(
            new ProviderError("busy", {
              category: "rate_limit",
              retryable: true,
              status: 429,
              retryAfterMs: 1,
              requestId: "req_first",
            }),
          ),
          textStream("ok", { usage: USAGE }),
        ),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(false);
    expect(result.text).toBe("ok");
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace).toMatchObject({
      role: "main",
      outcome: "success",
      usage: USAGE,
      attemptCount: 2,
    });
    expect(trace.attempts).toHaveLength(2);
    expect(trace.attempts[0]).toMatchObject({
      profile: "main",
      attempt: 1,
      outcome: "error",
      category: "rate_limit",
      status: 429,
      retryable: true,
      decision: "retry",
      waitMs: 1,
      requestId: "req_first",
    });
    expect(trace.attempts[1]).toMatchObject({
      profile: "main",
      attempt: 2,
      outcome: "success",
      decision: "completed",
    });
    expect(harness.calls).toHaveLength(2);
  });

  it("marks the failed candidate's final attempt as fallback and sums reported usage", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: {
        primary: { retry: { maxAttempts: 1 } },
        secondary: { retry: { maxAttempts: 1 } },
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": async function* () {
          yield { type: "usage", usage: FIRST_USAGE };
          throw new ProviderError("down", {
            category: "server",
            status: 503,
            retryable: false,
            requestId: "req-a",
          });
        },
        "model-b": textStream("from b", { usage: SECOND_USAGE }),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(false);
    expect(result.text).toBe("from b");
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace).toMatchObject({
      outcome: "success",
      usage: {
        inputTokens: 15,
        outputTokens: 5,
        totalTokens: 20,
      },
      attemptCount: 2,
    });
    expect(trace.attempts[0]).toMatchObject({
      profile: "a",
      connection: "primary",
      model: "model-a",
      outcome: "error",
      category: "server",
      status: 503,
      retryable: false,
      decision: "fallback",
      requestId: "req-a",
      usage: FIRST_USAGE,
    });
    expect(trace.attempts[1]).toMatchObject({
      profile: "b",
      connection: "secondary",
      model: "model-b",
      outcome: "success",
      decision: "completed",
      usage: SECOND_USAGE,
    });
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("includes filtered candidates on a successful trace", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        vision: {
          connection: "primary",
          model: "model-vision",
          capabilityOverrides: { tools: false },
        },
        main: { connection: "secondary", model: "model-main" },
      },
      roles: {
        main: { candidates: ["vision", "main"], require: ["tools"] },
      },
      behaviors: { "model-main": textStream("ok") },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(false);
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace.outcome).toBe("success");
    expect(trace.attempts).toHaveLength(1);
    expect(trace.filtered).toEqual([
      {
        profile: "vision",
        reason: "capability",
        missingCapabilities: ["tools"],
      },
    ]);
    expect(trace.filteredCount).toBe(1);
    expect(harness.calls.map((call) => call.model)).toEqual(["model-main"]);
  });

  it("emits a filtered-only error trace with zero attempts when no candidate is eligible", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        vision: {
          connection: "primary",
          model: "model-vision",
          capabilityOverrides: { tools: false },
        },
      },
      roles: {
        main: { candidates: ["vision"], require: ["tools"] },
      },
      behaviors: {},
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(true);
    expect(harness.calls).toHaveLength(0);
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace).toMatchObject({
      role: "main",
      outcome: "error",
      attempts: [],
      attemptCount: 0,
      filteredCount: 1,
      truncated: false,
    });
    expect(trace.filtered).toEqual([
      {
        profile: "vision",
        reason: "capability",
        missingCapabilities: ["tools"],
      },
    ]);
  });

  it("emits an exhausted error trace once and keeps the original error", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: {
        primary: { retry: { maxAttempts: 1 } },
        secondary: { retry: { maxAttempts: 1 } },
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("primary down", {
            category: "server",
            status: 502,
            retryable: false,
            requestId: "req-a",
          }),
        ),
        "model-b": throwError(
          new ProviderError("bad key", {
            category: "authentication",
            status: 401,
            retryable: false,
            requestId: "req-b",
          }),
        ),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("authentication");
    expect(error.requestId).toBe("req-b");
    expect(error.message).toContain("All attempted model candidates failed");
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace).toMatchObject({
      outcome: "error",
      attemptCount: 2,
    });
    expect(trace.attempts[0]).toMatchObject({
      profile: "a",
      decision: "fallback",
      requestId: "req-a",
    });
    expect(trace.attempts[1]).toMatchObject({
      profile: "b",
      outcome: "error",
      category: "authentication",
      status: 401,
      decision: "fail",
      requestId: "req-b",
    });
  });

  it("keeps a failed decision when fallback is disabled", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: {
        primary: { retry: { maxAttempts: 1 } },
        secondary: { retry: { maxAttempts: 1 } },
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "off" } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("busy", {
            category: "rate_limit",
            retryable: false,
            status: 429,
          }),
        ),
        "model-b": textStream("should not run"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(true);
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace.outcome).toBe("error");
    expect(trace.attempts).toHaveLength(1);
    expect(trace.attempts[0]?.decision).toBe("fail");
  });

  it("emits an empty-attempt error trace when provider creation fails before transport", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      credentialResolver: {
        resolve: async () => {
          throw new Error("missing credential");
        },
      },
      behaviors: {},
    });
    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(true);
    expect(harness.calls).toHaveLength(0);
    expect(sink.traces).toHaveLength(1);
    expect(sink.traces[0]).toMatchObject({
      role: "main",
      outcome: "error",
      attempts: [],
      attemptCount: 0,
      truncated: false,
    });
  });

  it("emits an aborted trace when the caller aborts before any candidate runs", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: { "model-main": textStream("never") },
    });
    const provider = harness.gateway
      .createRun({ onTrace: sink.onTrace })
      .role("main");
    const controller = new AbortController();
    const request = await prepareProviderRequest(
      provider,
      gatewayRequest({ signal: controller.signal }),
    );
    controller.abort(new Error("stop before candidate"));

    const result = await collectProviderStream(provider, request);

    expect(result.failed).toBe(true);
    expect(harness.calls).toHaveLength(0);
    expect(sink.traces).toHaveLength(1);
    expect(sink.traces[0]).toMatchObject({
      role: "main",
      outcome: "aborted",
      attempts: [],
      attemptCount: 0,
      truncated: false,
    });
  });

  it("emits an aborted trace with the aborted attempt when cancelled mid-attempt", async () => {
    const sink = traceSink();
    const started = deferred();
    const harness = createGatewayHarness({
      providers: {
        primary: { retry: { maxAttempts: 1 } },
      },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: {
        "model-main": (request) =>
          (async function* () {
            started.resolve();
            await waitForAbort(request.signal);
            yield { type: "done", finishReason: "stop" };
          })(),
      },
    });
    const controller = new AbortController();
    const pending = collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest({ signal: controller.signal }),
    );
    await started.promise;
    controller.abort(new Error("stop mid-attempt"));

    const result = await pending;

    expect(result.failed).toBe(true);
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace.outcome).toBe("aborted");
    expect(trace.attemptCount).toBe(1);
    expect(trace.attempts[0]).toMatchObject({
      profile: "main",
      outcome: "error",
      decision: "aborted",
    });
  });

  it("does not emit a trace for request-shape preflight failures", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: { "model-main": textStream("never") },
    });
    const provider = harness.gateway
      .createRun({ onTrace: sink.onTrace })
      .role("main");

    const result = await collectProviderStream(
      provider,
      gatewayRequest({ n: 2 }),
    );

    expect(result.failed).toBe(true);
    expect(result.error).toBeInstanceOf(ProviderRequestError);
    expect(sink.traces).toEqual([]);
    expect(harness.calls).toHaveLength(0);
  });

  it("isolates trace sink failures from the provider call", async () => {
    let sinkCalls = 0;
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: { "model-main": textStream("still ok") },
    });
    const result = await collectProviderStream(
      harness.gateway
        .createRun({
          onTrace() {
            sinkCalls += 1;
            throw new Error("sink failed");
          },
        })
        .role("main"),
      gatewayRequest(),
    );

    expect(result.failed).toBe(false);
    expect(result.text).toBe("still ok");
    expect(sinkCalls).toBe(1);
  });

  it("generates a distinct call id per logical call", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: { "model-main": textStream("ok") },
    });
    const run = harness.gateway.createRun({ onTrace: sink.onTrace });
    await collectProviderStream(run.role("main"), gatewayRequest());
    await collectProviderStream(run.role("main"), gatewayRequest());

    expect(sink.traces).toHaveLength(2);
    expect(sink.traces[0]?.callId).not.toBe(sink.traces[1]?.callId);
  });

  it("emits one aborted trace when a consumer stops iterating early", async () => {
    const sink = traceSink();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { main: { connection: "primary", model: "model-main" } },
      roles: { main: { candidates: ["main"] } },
      behaviors: { "model-main": textStream("ok") },
    });
    const provider = harness.gateway
      .createRun({ onTrace: sink.onTrace })
      .role("main");

    for await (const event of provider.stream(gatewayRequest())) {
      if (event.type === "text_delta") {
        break;
      }
    }

    expect(sink.traces).toHaveLength(1);
    expect(sink.traces[0]?.outcome).toBe("aborted");
  });

  it("records per-attempt cost and grouped costs from pricing without fabricating them", async () => {
    const sink = traceSink();
    const failedUsage: Usage = {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    };
    const successUsage: Usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    };
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          pricing: {
            inputPerMillion: 2,
            outputPerMillion: 4,
            currency: "USD",
          },
        },
        b: {
          connection: "primary",
          model: "model-b",
          pricing: {
            inputPerMillion: 1,
            outputPerMillion: 2,
            currency: "EUR",
          },
        },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": streamThenError(
          [{ type: "usage", usage: failedUsage }],
          new ProviderError("down", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "model-b": textStream("ok", { usage: successUsage }),
      },
    });

    const result = await collectProviderStream(
      harness.gateway.createRun({ onTrace: sink.onTrace }).role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(false);
    expect(sink.traces).toHaveLength(1);
    const trace = sink.traces[0] as ProviderAttemptTrace;
    expect(trace.usage).toEqual({
      inputTokens: 110,
      outputTokens: 55,
      totalTokens: 165,
    });
    expect(trace.attempts[0]?.usage).toEqual(failedUsage);
    expect(trace.attempts[0]?.cost).toEqual({
      currency: "USD",
      inputMicros: 200,
      outputMicros: 200,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 400,
    });
    expect(trace.attempts[1]?.usage).toEqual(successUsage);
    expect(trace.attempts[1]?.cost).toEqual({
      currency: "EUR",
      inputMicros: 10,
      outputMicros: 10,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 20,
    });
    expect(trace.costs).toEqual([
      {
        currency: "USD",
        inputMicros: 200,
        outputMicros: 200,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 400,
      },
      {
        currency: "EUR",
        inputMicros: 10,
        outputMicros: 10,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 20,
      },
    ]);
  });
});

async function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const abort = (): void => {
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    if (signal === undefined) {
      reject(new Error("Missing request signal."));
      return;
    }
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
