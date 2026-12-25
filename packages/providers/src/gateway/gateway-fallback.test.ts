import {
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  type Message,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  ProviderRequestError,
  type Usage,
} from "@mini-agent/core";
import { createManualProviderClock } from "@mini-agent/providers/testing";
import { describe, expect, it } from "vitest";
import { ProviderExecutionRuntime } from "../execution/index.js";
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

const usage = (totalTokens: number): Usage => ({
  inputTokens: totalTokens - 1,
  outputTokens: 1,
  totalTokens,
});

function imageMessage(): Message {
  return {
    role: "user",
    parts: [
      { type: "text", text: "look" },
      {
        type: "image",
        source: {
          type: "inline",
          base64: Buffer.from("image-bytes").toString("base64"),
          mediaType: "image/png",
          bytes: 11,
        },
      },
    ],
  };
}

describe("ModelGateway fallback policies", () => {
  it("off does not fall back after a fallback-eligible failure", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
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
            retryAfterMs: 1_234,
            requestId: "req-a",
          }),
        ),
        "model-b": textStream("b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("rate_limit");
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(1_234);
    expect(error.requestId).toBe("req-a");
    expect(error.provider).toBe(GATEWAY_TEST_ADAPTER_ID);
    expect(error.connection).toBe("primary");
    expect(error.model).toBe("model-a");
    expect(error.retryable).toBe(false);
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
  });

  it("before-pin falls back while unpinned and pins the first success", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("down", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "model-b": sequence(textStream("b-1"), textStream("b-2")),
      },
    });
    const run = harness.gateway.createRun();
    const role = run.role("main");
    const first = await collectProviderStream(role, gatewayRequest());
    expect(first.text).toBe("b-1");
    const second = await collectProviderStream(role, gatewayRequest());
    expect(second.text).toBe("b-2");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
      "model-b",
    ]);
  });

  it("before-pin does not switch away from an attempted pinned candidate", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "before-pin" } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("a down", {
            category: "server",
            retryable: false,
          }),
        ),
        "model-b": sequence(
          textStream("b-1"),
          throwError(
            new ProviderError("b down", {
              category: "rate_limit",
              retryable: false,
              status: 429,
            }),
          ),
          textStream("b-3"),
        ),
      },
    });
    const run = harness.gateway.createRun();
    const role = run.role("main");
    const first = await collectProviderStream(role, gatewayRequest());
    expect(first.text).toBe("b-1");

    const second = await collectProviderStream(role, gatewayRequest());
    expect(second.failed).toBe(true);
    const error = second.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("rate_limit");
    expect(error.connection).toBe("secondary");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
      "model-b",
    ]);
  });

  it("skips a filtered pinned candidate and re-pins a success even under before-pin", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: {
          connection: "secondary",
          model: "model-b",
          capabilityOverrides: { inputModalities: { image: false } },
        },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "before-pin" } },
      behaviors: {
        "model-a": sequence(
          throwError(
            new ProviderError("a down", {
              category: "server",
              retryable: false,
            }),
          ),
          textStream("a-2"),
          textStream("a-3"),
        ),
        "model-b": textStream("b-1"),
      },
    });
    const run = harness.gateway.createRun();
    const role = run.role("main");

    const first = await collectProviderStream(role, gatewayRequest());
    expect(first.text).toBe("b-1");

    const second = await collectProviderStream(
      role,
      gatewayRequest({ messages: [imageMessage()] }),
    );
    expect(second.text).toBe("a-2");

    const third = await collectProviderStream(role, gatewayRequest());
    expect(third.text).toBe("a-3");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
      "model-a",
      "model-a",
    ]);
  });

  it("always falls back from an attempted pin and re-pins the successful candidate", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": sequence(
          textStream("a-1"),
          throwError(
            new ProviderError("a down", {
              category: "server",
              retryable: false,
            }),
          ),
          textStream("a-3"),
        ),
        "model-b": sequence(textStream("b-2"), textStream("b-3")),
      },
    });
    const run = harness.gateway.createRun();
    const role = run.role("main");

    const first = await collectProviderStream(role, gatewayRequest());
    expect(first.text).toBe("a-1");

    const second = await collectProviderStream(role, gatewayRequest());
    expect(second.text).toBe("b-2");

    const third = await collectProviderStream(role, gatewayRequest());
    expect(third.text).toBe("b-3");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-a",
      "model-b",
      "model-b",
    ]);
  });
});

describe("ModelGateway fallback eligibility", () => {
  it.each<ProviderErrorCategory>([
    "rate_limit",
    "network",
    "timeout",
    "server",
    "overloaded",
    "context_length",
    "quota",
  ])("falls back on %s", async (category) => {
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
        },
        secondary: {},
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("failed", {
            category,
            // Quota is fallback-eligible at the gateway but never retried by
            // the provider pipeline, even when an adapter marks it retryable.
            retryable: category === "quota",
            status: category === "quota" ? 402 : 500,
          }),
        ),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("from b");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("falls back on adapter preflight unsupported_capability", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": throwError(
          new ProviderRequestError([
            {
              path: "responseFormat",
              message: "This schema shape is unsupported.",
              code: "unsupported_capability",
            },
          ]),
        ),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("from b");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it.each<ProviderErrorCategory>([
    "credential",
    "authentication",
    "invalid_request",
    "content_filter",
    "protocol",
    "cancelled",
  ])(
    "does not fall back on %s even when marked retryable",
    async (category) => {
      const harness = createGatewayHarness({
        providers: { primary: {}, secondary: {} },
        models: {
          a: { connection: "primary", model: "model-a" },
          b: { connection: "secondary", model: "model-b" },
        },
        roles: { main: { candidates: ["a", "b"], fallback: "always" } },
        behaviors: {
          "model-a": throwError(
            new ProviderError("terminal", {
              category,
              retryable: true,
              status: 400,
              requestId: `req-${category}`,
            }),
          ),
          "model-b": textStream("from b"),
        },
      });
      const result = await collectProviderStream(
        harness.gateway.createRun().role("main"),
        gatewayRequest(),
      );
      expect(result.failed).toBe(true);
      const error = result.error as ProviderError;
      expect(error).toBeInstanceOf(ProviderError);
      expect(error.category).toBe(category);
      expect(error.retryable).toBe(false);
      expect(error.status).toBe(400);
      expect(error.requestId).toBe(`req-${category}`);
      expect(error.provider).toBe(GATEWAY_TEST_ADAPTER_ID);
      expect(error.connection).toBe("primary");
      expect(error.model).toBe("model-a");
      expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
    },
  );

  it("treats adapter preflight invalid_request as terminal", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": throwError(
          new ProviderRequestError([
            {
              path: "messages",
              message: "Malformed message shape.",
              code: "invalid_request",
            },
          ]),
        ),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).not.toBeInstanceOf(ProviderRequestError);
    expect(error.category).toBe("invalid_request");
    expect(error.retryable).toBe(false);
    expect(error.connection).toBe("primary");
    expect(error.message).toContain("Malformed message shape.");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
  });

  it("treats mixed adapter preflight issues as terminal non-capability failures", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": throwError(
          new ProviderRequestError([
            {
              path: "a",
              message: "unsupported",
              code: "unsupported_capability",
            },
            { path: "b", message: "invalid", code: "invalid_request" },
          ]),
        ),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(true);
    expect((result.error as ProviderError).category).toBe("invalid_request");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
  });

  it("treats missing credentials as terminal non-fallback failures", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      credentialResolver: {
        resolve: async (connectionName) => {
          if (connectionName === "primary") {
            throw new ProviderError("missing credential", {
              category: "credential",
              retryable: false,
              connection: connectionName,
            });
          }
          return "secondary-key";
        },
      },
      behaviors: {
        "model-a": textStream("from a"),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("credential");
    expect(error.retryable).toBe(false);
    expect(error.connection).toBe("primary");
    expect(error.model).toBe("model-a");
    expect(harness.calls).toHaveLength(0);
  });
});

describe("ModelGateway provider retry ownership", () => {
  it("lets the candidate complete its own retries before succeeding without fallback", async () => {
    let aCalls = 0;
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
        },
        secondary: {},
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": async function* () {
          aCalls += 1;
          if (aCalls < 3) {
            throw new ProviderError("transient", {
              category: "server",
              retryable: true,
              status: 503,
            });
          }
          yield { type: "text_delta", text: "a-retried" };
          yield { type: "done", finishReason: "stop" };
        },
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("a-retried");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-a",
      "model-a",
    ]);
  });

  it("falls back only after the candidate exhausts its own retries", async () => {
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
        },
        secondary: {},
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("transient", {
            category: "server",
            retryable: true,
            status: 503,
          }),
        ),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("from b");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-a",
      "model-b",
    ]);
  });

  it("falls back on a Retry-After cap failure", async () => {
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: {
            maxAttempts: 3,
            baseDelayMs: 0,
            maxDelayMs: 0,
            maxRetryAfterMs: 100,
          },
        },
        secondary: {},
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("slow down", {
            category: "rate_limit",
            retryable: true,
            status: 429,
            retryAfterMs: 5_000,
          }),
        ),
        "model-b": textStream("from b"),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("from b");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("falls back on a queue-full candidate admission failure", async () => {
    const gate = deferred();
    const started = deferred();
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: { maxAttempts: 1 },
          limits: { maxConcurrent: 1, maxQueued: 0 },
        },
        secondary: {},
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "before-pin" } },
      behaviors: {
        "model-a": (_request) => {
          started.resolve();
          return (async function* () {
            await gate.promise;
            yield { type: "text_delta", text: "from a" };
            yield { type: "done", finishReason: "stop" };
          })();
        },
        "model-b": textStream("from b"),
      },
    });
    const run = harness.gateway.createRun();
    const role = run.role("main");
    const first = collectProviderStream(role, gatewayRequest());
    await started.promise;
    const second = await collectProviderStream(role, gatewayRequest());
    expect(second.text).toBe("from b");
    gate.resolve();
    const firstResult = await first;
    expect(firstResult.text).toBe("from a");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("falls back on a breaker-open failure in half-open when probes are exhausted", async () => {
    const clock = createManualProviderClock();
    const gate = deferred();
    const probeStarted = deferred();
    const harness = createGatewayHarness({
      providers: {
        primary: {
          retry: { maxAttempts: 1 },
          circuitBreaker: {
            failureThreshold: 1,
            cooldownMs: 1_000,
            halfOpenMaxProbes: 1,
          },
        },
        secondary: {},
      },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "before-pin" } },
      runtime: new ProviderExecutionRuntime({ ports: clock }),
      behaviors: {
        "model-a": sequence(
          throwError(
            new ProviderError("open breaker", {
              category: "rate_limit",
              retryable: true,
              status: 429,
            }),
          ),
          (_request) => {
            probeStarted.resolve();
            return (async function* () {
              await gate.promise;
              yield { type: "text_delta", text: "a-probe" };
              yield { type: "done", finishReason: "stop" };
            })();
          },
        ),
        "model-b": textStream("from b"),
      },
    });
    const run = harness.gateway.createRun();
    const openResult = await collectProviderStream(
      run.profile("a"),
      gatewayRequest(),
    );
    expect(openResult.failed).toBe(true);
    clock.advanceBy(1_000);
    expect(harness.runtime.circuitState("primary")).toBe("half-open");

    const probe = collectProviderStream(run.profile("a"), gatewayRequest());
    await probeStarted.promise;

    const roleResult = await collectProviderStream(
      run.role("main"),
      gatewayRequest(),
    );
    const roleError = roleResult.error;
    expect(roleResult.text).toBe("from b");
    expect(roleError).toBeUndefined();
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-a",
      "model-b",
    ]);

    gate.resolve();
    const probeResult = await probe;
    expect(probeResult.text).toBe("a-probe");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-a",
      "model-b",
    ]);
  });
});

describe("ModelGateway semantic-event boundary", () => {
  const semanticEvents: readonly ProviderEvent[] = [
    { type: "text_delta", text: "partial" },
    { type: "reasoning_delta", text: "thinking" },
    { type: "reasoning_end", summary: "summary" },
    { type: "citations", citations: [{ url: "https://example.com" }] },
    {
      type: "tool_call_delta",
      index: 0,
      id: "call-1",
      name: "read_file",
      argumentsDelta: "{}",
    },
    {
      type: "tool_call_end",
      index: 0,
      id: "call-1",
      name: "read_file",
      arguments: "{}",
    },
  ];

  it.each(semanticEvents.map((event) => [event.type, event] as const))(
    "stops fallback after a %s semantic event",
    async (_type, event) => {
      const harness = createGatewayHarness({
        providers: { primary: {}, secondary: {} },
        models: {
          a: { connection: "primary", model: "model-a" },
          b: { connection: "secondary", model: "model-b" },
        },
        roles: { main: { candidates: ["a", "b"], fallback: "always" } },
        behaviors: {
          "model-a": streamThenError(
            [event],
            new ProviderError("post-output failure", {
              category: "server",
              retryable: true,
              status: 500,
            }),
          ),
          "model-b": textStream("from b"),
        },
      });
      const result = await collectProviderStream(
        harness.gateway.createRun().role("main"),
        gatewayRequest(),
      );
      expect(result.failed).toBe(true);
      expect(result.events).toContainEqual(event);
      expect(result.error).toBeInstanceOf(ProviderError);
      expect((result.error as ProviderError).category).toBe("server");
      expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
    },
  );

  it("pins the candidate on semantic output even when the stream later fails", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "before-pin" } },
      behaviors: {
        "model-a": sequence(
          streamThenError(
            [{ type: "text_delta", text: "partial" }],
            new ProviderError("post-output failure", {
              category: "server",
              retryable: false,
            }),
          ),
          textStream("a-second"),
        ),
        "model-b": textStream("from b"),
      },
    });
    const role = harness.gateway.createRun().role("main");
    const first = await collectProviderStream(role, gatewayRequest());
    expect(first.failed).toBe(true);
    expect(first.text).toBe("partial");

    const second = await collectProviderStream(role, gatewayRequest());
    expect(second.text).toBe("a-second");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-a",
    ]);
  });

  it("discards buffered non-semantic events from a failed candidate before fallback", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": streamThenError(
          [{ type: "usage", usage: usage(2) }],
          new ProviderError("failed before output", {
            category: "server",
            retryable: false,
          }),
        ),
        "model-b": textStream("from b", { usage: usage(7) }),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("from b");
    expect(result.usageEvents).toEqual([usage(7)]);
    expect(
      result.events.some(
        (event) => event.type === "usage" && event.usage.totalTokens === 2,
      ),
    ).toBe(false);
  });
});

describe("ModelGateway cancellation", () => {
  it("propagates an already-aborted signal unchanged before any attempt", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { a: { connection: "primary", model: "model-a" } },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok") },
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ signal: controller.signal }),
    );
    expect(result.failed).toBe(true);
    expect(result.error).toBe(reason);
    expect(harness.calls).toHaveLength(0);
  });

  it("propagates a caller abort during a pre-output stream without fallback", async () => {
    const started = deferred();
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": (request) => {
          started.resolve();
          return waitForAbortStream(request.signal);
        },
        "model-b": textStream("from b"),
      },
    });
    const controller = new AbortController();
    const reason = new Error("stop now");
    const pending = collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ signal: controller.signal }),
    );
    await started.promise;
    controller.abort(reason);
    const result = await pending;
    expect(result.failed).toBe(true);
    expect(result.error).toBe(reason);
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
  });

  it("propagates a caller abort after semantic output unchanged", async () => {
    const yielded = deferred();
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], fallback: "always" } },
      behaviors: {
        "model-a": (request) =>
          (async function* () {
            yield { type: "text_delta", text: "partial" };
            yielded.resolve();
            await waitForAbort(request.signal);
          })(),
        "model-b": textStream("from b"),
      },
    });
    const controller = new AbortController();
    const reason = new Error("stop after output");
    const pending = collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ signal: controller.signal }),
    );
    await yielded.promise;
    controller.abort(reason);
    const result = await pending;
    expect(result.failed).toBe(true);
    expect(result.error).toBe(reason);
    expect(result.text).toBe("partial");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
  });
});

describe("ModelGateway aggregate errors", () => {
  it("maps zero eligible candidates with mixed filter priority unsupported_capability", async () => {
    const clock = createManualProviderClock();
    const harness = createGatewayHarness({
      providers: {
        primary: {},
        secondary: {},
        tertiary: {
          retry: { maxAttempts: 1 },
          circuitBreaker: {
            failureThreshold: 1,
            cooldownMs: 1_000,
            halfOpenMaxProbes: 1,
          },
        },
      },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          capabilityOverrides: {
            tools: false,
            inputModalities: { image: false },
          },
        },
        b: {
          connection: "secondary",
          model: "model-b",
          contextWindow: 1,
        },
        c: { connection: "tertiary", model: "model-c" },
      },
      roles: {
        mixed: { candidates: ["a", "b", "c"], require: ["tools"] },
        contextAndHealth: { candidates: ["b", "c"] },
        healthOnly: { candidates: ["c"] },
      },
      runtime: new ProviderExecutionRuntime({ ports: clock }),
      behaviors: {
        "model-a": textStream("a"),
        "model-b": textStream("b"),
        "model-c": sequence(
          throwError(
            new ProviderError("open breaker", {
              category: "rate_limit",
              retryable: true,
              status: 429,
            }),
          ),
          textStream("c"),
        ),
      },
    });
    const openResult = await collectProviderStream(
      harness.gateway.createRun().profile("c"),
      gatewayRequest(),
    );
    expect(openResult.failed).toBe(true);
    expect(harness.runtime.circuitState("tertiary")).toBe("open");
    const callsBefore = harness.calls.length;
    const run = harness.gateway.createRun();

    const mixed = await collectProviderStream(
      run.role("mixed"),
      gatewayRequest({ tools: [readFileTool] }),
    );
    expect(mixed.failed).toBe(true);
    const mixedError = mixed.error as ProviderError;
    expect(mixedError).toBeInstanceOf(ProviderError);
    expect(mixedError.category).toBe("unsupported_capability");
    expect(mixedError.retryable).toBe(false);
    expect(mixedError.message).toContain('role "mixed"');
    expect(mixedError.message).toContain('"a" (capability: tools)');
    expect(mixedError.message).toContain('"b" (context_window)');
    expect(mixedError.message).toContain('"c" (health)');
    expect(harness.calls).toHaveLength(callsBefore);

    const contextAndHealth = await collectProviderStream(
      run.role("contextAndHealth"),
      gatewayRequest(),
    );
    expect((contextAndHealth.error as ProviderError).category).toBe(
      "context_length",
    );
    expect((contextAndHealth.error as ProviderError).message).toContain(
      '"b" (context_window)',
    );
    expect((contextAndHealth.error as ProviderError).message).toContain(
      '"c" (health)',
    );

    const healthOnly = await collectProviderStream(
      run.role("healthOnly"),
      gatewayRequest(),
    );
    expect((healthOnly.error as ProviderError).category).toBe("overloaded");
    expect((healthOnly.error as ProviderError).message).toContain(
      '"c" (health)',
    );

    const modality = await collectProviderStream(
      run.profile("a"),
      gatewayRequest({ messages: [imageMessage()] }),
    );
    expect(modality.failed).toBe(true);
    expect((modality.error as ProviderError).category).toBe(
      "unsupported_capability",
    );
    expect((modality.error as ProviderError).message).toContain(
      "modality: inputModalities.image",
    );
    expect(harness.calls).toHaveLength(callsBefore);
  });

  it("builds an exhausted aggregate from the last attempted candidate", async () => {
    const prompt = "PROMPT-BODY-SHOULD-NOT-APPEAR";
    const secret = "sk-live-secret-value-123456";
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
          new ProviderError(
            `first failed for ${secret} Authorization: Bearer ${secret}`,
            {
              category: "rate_limit",
              retryable: true,
              status: 429,
              retryAfterMs: 1_000,
              requestId: "req-a",
            },
          ),
        ),
        "model-b": throwError(
          new ProviderError(`second failed ${secret}`, {
            category: "timeout",
            retryable: true,
            status: 504,
            retryAfterMs: 250,
            requestId: "req-b",
          }),
        ),
      },
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({
        messages: [{ role: "user", parts: [{ type: "text", text: prompt }] }],
      }),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("timeout");
    expect(error.status).toBe(504);
    expect(error.retryAfterMs).toBe(250);
    expect(error.requestId).toBe("req-b");
    expect(error.provider).toBe(GATEWAY_TEST_ADAPTER_ID);
    expect(error.connection).toBe("secondary");
    expect(error.model).toBe("model-b");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('role "main"');
    expect(error.message).toContain(
      '"a" (rate_limit, status 429, retryAfterMs 1000)',
    );
    expect(error.message).toContain(
      '"b" (timeout, status 504, retryAfterMs 250)',
    );
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain(prompt);
    expect(error.message).toContain("[REDACTED]");
    expect(error.message.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("bounds zero-eligible aggregate messages for many candidates", async () => {
    const names = Array.from(
      { length: 16 },
      (_, index) => `p${index}-${"x".repeat(56)}`,
    );
    const providers = Object.fromEntries(names.map((name) => [name, {}]));
    const models = Object.fromEntries(
      names.map((name) => [
        name,
        {
          connection: name,
          model: `model-${name}`,
          capabilityOverrides: {
            streaming: false,
            tools: false,
            toolChoice: false,
            parallelToolCalls: false,
            structuredOutput: false,
          },
        },
      ]),
    );
    const harness = createGatewayHarness({
      providers,
      models,
      roles: {
        main: {
          candidates: names,
          require: [
            "streaming",
            "tools",
            "toolChoice",
            "parallelToolCalls",
            "structuredOutput",
            "reasoning.blocks",
            "reasoning.signatures",
            "reasoning.summaries",
            "inputModalities.text",
            "inputModalities.image",
            "inputModalities.document",
            "inputModalities.audio",
            "citations",
            "promptCaching.auto",
            "promptCaching.explicitBreakpoints",
            "embeddings",
            "batch",
            "modelListing",
            "tokenCounting.provider",
            "tokenCounting.estimated",
            "usageDetails.cacheRead",
            "usageDetails.cacheWrite",
            "usageDetails.reasoningTokens",
          ],
        },
      },
      defaultBehavior: textStream("unused"),
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("unsupported_capability");
    expect(error.message).toContain("No eligible model candidate");
    expect(error.message).toContain(`"${names[0]}"`);
    expect(error.message).toContain(`"${names[15]}"`);
    expect(error.message.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
    expect(harness.calls).toHaveLength(0);
  });

  it("bounds exhausted aggregate messages and summarizes every attempted candidate", async () => {
    const names = Array.from(
      { length: 16 },
      (_, index) => `p${index}-${"x".repeat(56)}`,
    );
    const providers = Object.fromEntries(
      names.map((name) => [name, { retry: { maxAttempts: 1 } }]),
    );
    const models = Object.fromEntries(
      names.map((name) => [name, { connection: name, model: `model-${name}` }]),
    );
    const harness = createGatewayHarness({
      providers,
      models,
      roles: { main: { candidates: names, fallback: "always" } },
      defaultBehavior: throwError(
        new ProviderError(`failure ${"z".repeat(500)}`, {
          category: "server",
          retryable: false,
          status: 500,
        }),
      ),
    });
    const result = await collectProviderStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("server");
    expect(error.status).toBe(500);
    expect(error.connection).toBe(names[15]);
    expect(error.model).toBe(`model-${names[15]}`);
    expect(error.message).toContain(`"${names[0]}"`);
    expect(error.message).toContain(`"${names[15]}"`);
    expect(error.message.length).toBeLessThanOrEqual(
      MAX_PROVIDER_ERROR_TEXT_LENGTH,
    );
    expect(harness.calls).toHaveLength(16);
  });
});

const readFileTool = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object" as const,
    properties: { path: { type: "string" } },
  },
  readOnly: true,
};

function waitForAbortStream(
  signal: AbortSignal | undefined,
): AsyncGenerator<ProviderEvent> {
  return (async function* () {
    await waitForAbort(signal);
    yield* [] as ProviderEvent[];
  })();
}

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
