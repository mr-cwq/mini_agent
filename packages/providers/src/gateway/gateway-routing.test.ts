import {
  estimateProviderRequestInputTokens,
  type LLMProvider,
  type Message,
  ProviderError,
  type ProviderRequest,
  ProviderRequestError,
  prepareProviderRequest,
  type ToolDefinition,
} from "@mini-agent/core";
import { ModelGateway } from "@mini-agent/providers";
import { createManualProviderClock } from "@mini-agent/providers/testing";
import { describe, expect, it } from "vitest";
import { ProviderExecutionRuntime } from "../execution/index.js";
import { collectProviderStream } from "../testing/collect.js";
import {
  createGatewayHarness,
  GATEWAY_TEST_ADAPTER_ID,
  gatewayRequest,
  textStream,
  throwError,
} from "./test-harness.js";

function imageMessage(): Message {
  return {
    role: "user",
    parts: [
      { type: "text", text: "describe" },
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

const readFileTool: ToolDefinition = {
  name: "read_file",
  description: "Read a file from the workspace.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  readOnly: true,
};

describe("ModelGateway candidate filtering", () => {
  it("filters by role.require capabilities and keeps configuration order", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          capabilityOverrides: { tools: false },
        },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"], require: ["tools"] } },
      behaviors: {
        "model-a": textStream("a"),
        "model-b": textStream("b"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("b");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-b"]);
  });

  it("filters by request-derived capabilities without role.require", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          capabilityOverrides: { tools: false },
        },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": textStream("a"),
        "model-b": textStream("b"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ tools: [readFileTool] }),
    );
    expect(result.text).toBe("b");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-b"]);
    expect(harness.calls[0]?.request.tools).toEqual([readFileTool]);
  });

  it("filters by request-derived input modalities", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          capabilityOverrides: { inputModalities: { image: false } },
        },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": textStream("a"),
        "model-b": textStream("b"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages: [imageMessage()] }),
    );
    expect(result.text).toBe("b");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-b"]);
  });

  it("selects the first eligible candidate in config order even when another is cheaper", async () => {
    const harness = createGatewayHarness({
      providers: { first: {}, second: {} },
      models: {
        a: {
          connection: "first",
          model: "model-a",
          pricing: {
            inputPerMillion: 99,
            outputPerMillion: 99,
            currency: "USD",
          },
        },
        b: {
          connection: "second",
          model: "model-b",
          pricing: { inputPerMillion: 1, outputPerMillion: 1, currency: "USD" },
        },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": textStream("first"),
        "model-b": textStream("second"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("first");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-a"]);
  });
});

describe("ModelGateway context-window fit", () => {
  it("excludes candidates whose estimated input plus output reserve exceeds the window", async () => {
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "x".repeat(400) }] },
    ];
    const inputTokens = estimateProviderRequestInputTokens({
      messages,
      tools: [],
    });
    expect(inputTokens).toBe(100);
    const harness = createGatewayHarness({
      providers: { small: {}, large: {} },
      models: {
        small: {
          connection: "small",
          model: "model-small",
          contextWindow: 149,
        },
        large: {
          connection: "large",
          model: "model-large",
          contextWindow: 500,
        },
      },
      roles: { main: { candidates: ["small", "large"] } },
      behaviors: {
        "model-small": textStream("small"),
        "model-large": textStream("large"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages, maxOutputTokens: 50 }),
    );
    expect(result.text).toBe("large");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-large"]);
  });

  it("fits exactly when reserve equals the remaining window", async () => {
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "x".repeat(400) }] },
    ];
    const harness = createGatewayHarness({
      providers: { small: {} },
      models: {
        small: {
          connection: "small",
          model: "model-small",
          contextWindow: 150,
        },
      },
      roles: { main: { candidates: ["small"] } },
      behaviors: { "model-small": textStream("small") },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages, maxOutputTokens: 50 }),
    );
    expect(result.text).toBe("small");
    expect(harness.calls).toHaveLength(1);
  });

  it("uses the candidate profile maxOutputTokens as the reserve when the request omits it", async () => {
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "x".repeat(400) }] },
    ];
    const harness = createGatewayHarness({
      providers: { small: {}, large: {} },
      models: {
        small: {
          connection: "small",
          model: "model-small",
          contextWindow: 150,
          maxOutputTokens: 100,
        },
        large: {
          connection: "large",
          model: "model-large",
          contextWindow: 500,
          maxOutputTokens: 100,
        },
      },
      roles: { main: { candidates: ["small", "large"] } },
      behaviors: {
        "model-small": textStream("small"),
        "model-large": textStream("large"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages }),
    );
    expect(result.text).toBe("large");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-large"]);
  });

  it("lets an explicit request maxOutputTokens win over the profile default for fit", async () => {
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "x".repeat(400) }] },
    ];
    const harness = createGatewayHarness({
      providers: { small: {} },
      models: {
        small: {
          connection: "small",
          model: "model-small",
          contextWindow: 150,
          maxOutputTokens: 100,
        },
      },
      roles: { main: { candidates: ["small"] } },
      behaviors: { "model-small": textStream("small") },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages, maxOutputTokens: 50 }),
    );
    expect(result.text).toBe("small");
    expect(harness.calls).toHaveLength(1);
  });

  it("includes tool definitions in the input estimate", async () => {
    const longTool: ToolDefinition = {
      name: "long_tool",
      description: "d".repeat(2_000),
      parameters: {
        type: "object",
        properties: { payload: { type: "string" } },
      },
      readOnly: true,
    };
    const request = gatewayRequest({ tools: [longTool], maxOutputTokens: 10 });
    const inputTokens = estimateProviderRequestInputTokens(request);
    expect(inputTokens).toBeGreaterThan(500);
    const harness = createGatewayHarness({
      providers: { small: {}, large: {} },
      models: {
        small: {
          connection: "small",
          model: "model-small",
          contextWindow: inputTokens + 9,
        },
        large: {
          connection: "large",
          model: "model-large",
          contextWindow: inputTokens + 10,
        },
      },
      roles: { main: { candidates: ["small", "large"] } },
      behaviors: {
        "model-small": textStream("small"),
        "model-large": textStream("large"),
      },
    });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      request,
    );
    expect(result.text).toBe("large");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-large"]);
  });
});

describe("ModelGateway breaker health filtering", () => {
  it("skips open candidates and allows half-open candidates", async () => {
    const clock = createManualProviderClock();
    let aCalls = 0;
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
      roles: { main: { candidates: ["a", "b"] } },
      runtime: new ProviderExecutionRuntime({ ports: clock }),
      behaviors: {
        "model-a": async function* () {
          aCalls += 1;
          if (aCalls === 1) {
            throw new ProviderError("overloaded", {
              category: "rate_limit",
              retryable: true,
              status: 429,
            });
          }
          yield { type: "text_delta", text: "recovered" };
          yield { type: "done", finishReason: "stop" };
        },
        "model-b": textStream("b"),
      },
    });

    const run = harness.gateway.createRun();
    const explicitA = run.profile("a");

    const first = await collectEvents(explicitA, gatewayRequest());
    expect(first.error).toBeInstanceOf(ProviderError);
    expect((first.error as ProviderError).category).toBe("rate_limit");
    expect(harness.runtime.circuitState("primary")).toBe("open");

    const second = await collectEvents(explicitA, gatewayRequest());
    expect(second.error).toBeInstanceOf(ProviderError);
    expect((second.error as ProviderError).category).toBe("overloaded");
    expect(aCalls).toBe(1);

    const roleWhileOpen = await runStream(run.role("main"), gatewayRequest());
    expect(roleWhileOpen.text).toBe("b");
    expect(harness.callsFor("model-a")).toHaveLength(1);

    clock.advanceBy(1_000);
    expect(harness.runtime.circuitState("primary")).toBe("half-open");
    const recovered = await runStream(explicitA, gatewayRequest());
    expect(recovered.text).toBe("recovered");
    expect(aCalls).toBe(2);
  });
});

describe("ModelGateway request preparation", () => {
  it("rewrites model and applies profile defaults when the request omits them", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          temperature: 0.2,
          maxOutputTokens: 500,
          generation: { topP: 0.9 },
        },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok") },
    });
    const original = gatewayRequest({ model: "baseline-model" });
    const result = await runStream(
      harness.gateway.createRun().role("main"),
      original,
    );
    expect(result.text).toBe("ok");
    const sent = harness.requestsFor("model-a")[0];
    expect(sent?.model).toBe("model-a");
    expect(sent?.temperature).toBe(0.2);
    expect(sent?.maxOutputTokens).toBe(500);
    expect(sent?.generation).toEqual({ topP: 0.9 });
    expect(original.model).toBe("baseline-model");
    expect(original).not.toHaveProperty("temperature");
    expect(original).not.toHaveProperty("maxOutputTokens");
    expect(original).not.toHaveProperty("generation");
  });

  it("lets explicit request values win over profile defaults", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          temperature: 0.2,
          maxOutputTokens: 500,
          generation: { topP: 0.9, seed: 7 },
        },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok") },
    });
    await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({
        temperature: 0.7,
        maxOutputTokens: 120,
        generation: { seed: 42 },
      }),
    );
    const sent = harness.requestsFor("model-a")[0];
    expect(sent?.model).toBe("model-a");
    expect(sent?.temperature).toBe(0.7);
    expect(sent?.maxOutputTokens).toBe(120);
    expect(sent?.generation).toEqual({ seed: 42 });
  });

  it("exposes candidate preparation through the core request-preparation hook", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          temperature: 0.1,
          maxOutputTokens: 250,
        },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("prepared") },
    });
    const provider = harness.gateway.createRun().role("main");
    expect(provider.prepareRequest).toBeTypeOf("function");
    const prepared = await prepareProviderRequest(provider, gatewayRequest());
    expect(prepared.model).toBe("model-a");
    expect(prepared.temperature).toBe(0.1);
    expect(prepared.maxOutputTokens).toBe(250);
    const result = await runStream(provider, prepared);
    expect(result.text).toBe("prepared");
    expect(harness.requestsFor("model-a")).toHaveLength(1);
  });

  it("projects opaque metadata per candidate and never carries foreign metadata across fallback", async () => {
    const entryA = {
      adapter: GATEWAY_TEST_ADAPTER_ID,
      model: "model-a",
      connection: "primary",
      data: { from: "a" },
    };
    const entryB = {
      adapter: GATEWAY_TEST_ADAPTER_ID,
      model: "model-b",
      connection: "secondary",
      data: { from: "b" },
    };
    const foreign = {
      adapter: "other.adapter",
      model: "model-a",
      connection: "primary",
      data: { from: "foreign" },
    };
    const messages: Message[] = [
      {
        role: "user",
        parts: [{ type: "text", text: "hello" }],
        providerMetadata: [entryA, entryB, foreign],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "a reasoning",
            providerMetadata: [entryA],
          },
          {
            type: "reasoning",
            text: "b reasoning",
            providerMetadata: [entryB],
          },
          { type: "text", text: "visible" },
        ],
      },
    ];
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": throwError(
          new ProviderError("a overloaded", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "model-b": textStream("from b"),
      },
    });

    const result = await runStream(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages }),
    );
    expect(result.text).toBe("from b");

    const requestA = harness.requestsFor("model-a")[0];
    const requestB = harness.requestsFor("model-b")[0];
    expect(requestA?.model).toBe("model-a");
    expect(requestB?.model).toBe("model-b");

    expect(requestA?.messages[0]?.providerMetadata).toEqual([entryA]);
    expect(requestB?.messages[0]?.providerMetadata).toEqual([entryB]);
    expect(requestA?.messages[1]?.parts).toEqual([
      {
        type: "reasoning",
        text: "a reasoning",
        providerMetadata: [entryA],
      },
      { type: "text", text: "visible" },
    ]);
    expect(requestB?.messages[1]?.parts).toEqual([
      {
        type: "reasoning",
        text: "b reasoning",
        providerMetadata: [entryB],
      },
      { type: "text", text: "visible" },
    ]);
    expect(messages[0]?.providerMetadata).toEqual([entryA, entryB, foreign]);

    const preparedA = await prepareProviderRequest(
      harness.gateway.createRun().role("main"),
      gatewayRequest({ messages }),
    );
    expect(preparedA.model).toBe("model-a");
    expect(preparedA.messages[0]?.providerMetadata).toEqual([entryA]);
    expect(preparedA.messages[1]?.parts).toEqual([
      {
        type: "reasoning",
        text: "a reasoning",
        providerMetadata: [entryA],
      },
      { type: "text", text: "visible" },
    ]);
  });
});

describe("ModelGateway explicit profiles", () => {
  it("uses profile defaults and preparation without fallback or pinning", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          temperature: 0.1,
        },
        b: {
          connection: "secondary",
          model: "model-b",
          temperature: 0.8,
          maxOutputTokens: 777,
        },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": textStream("from a"),
        "model-b": textStream("from b"),
      },
    });
    const run = harness.gateway.createRun();
    const explicit = run.profile("b");
    expect(explicit.profileName).toBe("b");
    const prepared = await prepareProviderRequest(explicit, gatewayRequest());
    expect(prepared.model).toBe("model-b");
    expect(prepared.temperature).toBe(0.8);
    expect(prepared.maxOutputTokens).toBe(777);
    await runStream(explicit, gatewayRequest());
    const sent = harness.requestsFor("model-b")[0];
    expect(sent?.model).toBe("model-b");
    expect(sent?.temperature).toBe(0.8);
    expect(sent?.maxOutputTokens).toBe(777);
    expect(harness.calls.map((call) => call.model)).toEqual(["model-b"]);

    // Explicit success does not pin the role; the role still starts at config order.
    const roleResult = await runStream(run.role("main"), gatewayRequest());
    expect(roleResult.text).toBe("from a");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-b",
      "model-a",
    ]);
  });

  it("does not fall back from an explicit profile failure", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": textStream("from a"),
        "model-b": throwError(
          new ProviderError("busy", {
            category: "rate_limit",
            retryable: false,
            status: 429,
          }),
        ),
      },
    });
    const run = harness.gateway.createRun();
    const result = await collectEvents(run.profile("b"), gatewayRequest());
    expect(result.error).toBeInstanceOf(ProviderError);
    expect((result.error as ProviderError).category).toBe("rate_limit");
    expect(harness.calls.map((call) => call.model)).toEqual(["model-b"]);
    // The failure did not pin the role.
    const roleResult = await runStream(run.role("main"), gatewayRequest());
    expect(roleResult.text).toBe("from a");
  });
});

describe("ModelGateway shared request preflight", () => {
  it("rejects invalid request shapes with ProviderRequestError before routing", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { a: { connection: "primary", model: "model-a" } },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok") },
    });
    const provider = harness.gateway.createRun().role("main");

    const nResult = await collectEvents(provider, gatewayRequest({ n: 2 }));
    expect(nResult.error).toBeInstanceOf(ProviderRequestError);
    expect(harness.calls).toHaveLength(0);

    const cacheResult = await collectEvents(
      provider,
      gatewayRequest({ cache: { mode: "explicit" } }),
    );
    expect(cacheResult.error).toBeInstanceOf(ProviderRequestError);
    expect(harness.calls).toHaveLength(0);

    await expect(
      prepareProviderRequest(provider, gatewayRequest({ n: 2 })),
    ).rejects.toBeInstanceOf(ProviderRequestError);
    expect(harness.calls).toHaveLength(0);
  });
});

describe("ModelGateway construction", () => {
  it("accepts an existing ProviderFactory or a direct factory", () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: { a: { connection: "primary", model: "model-a" } },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok") },
    });
    expect(new ModelGateway({ factory: harness.factory })).toBeInstanceOf(
      ModelGateway,
    );
    expect(new ModelGateway(harness.factory)).toBeInstanceOf(ModelGateway);
  });
});

async function runStream(provider: LLMProvider, request: ProviderRequest) {
  const result = await collectEvents(provider, request);
  if (result.failed) {
    throw result.error;
  }
  return result;
}

async function collectEvents(provider: LLMProvider, request: ProviderRequest) {
  return collectProviderStream(provider, request);
}
