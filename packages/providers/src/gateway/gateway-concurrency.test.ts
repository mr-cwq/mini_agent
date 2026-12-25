import {
  type Message,
  ProviderError,
  type ToolDefinition,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { collectProviderStream } from "../testing/collect.js";
import {
  createGatewayHarness,
  deferred,
  type GatewayDeferred,
  type GatewayStreamBehavior,
  gatewayRequest,
  sequence,
  textStream,
  throwError,
} from "./test-harness.js";

const readFileTool: ToolDefinition = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
  },
  readOnly: true,
};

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

function serverError(): ProviderError {
  return new ProviderError("down", {
    category: "server",
    retryable: false,
    status: 500,
  });
}

function gatedText(
  started: GatewayDeferred<void>,
  gate: { readonly promise: Promise<void> },
  text: string,
): GatewayStreamBehavior {
  return () => {
    started.resolve();
    return (async function* () {
      await gate.promise;
      yield { type: "text_delta", text };
      yield { type: "done", finishReason: "stop" } as const;
    })();
  };
}

describe("GatewayRun pin concurrency", () => {
  it("sets the pin from the first success when calls start unpinned concurrently", async () => {
    const gateA = deferred();
    const gateB = deferred();
    const startedA = deferred();
    const startedB = deferred();
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          capabilityOverrides: { inputModalities: { image: false } },
        },
        b: {
          connection: "secondary",
          model: "model-b",
          capabilityOverrides: { tools: false },
        },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": sequence(
          gatedText(startedA, gateA, "from a"),
          textStream("a-pinned"),
        ),
        "model-b": sequence(
          gatedText(startedB, gateB, "from b"),
          textStream("b-unused"),
        ),
      },
    });
    const role = harness.gateway.createRun().role("main");
    const callA = collectProviderStream(
      role,
      gatewayRequest({ tools: [readFileTool] }),
    );
    const callB = collectProviderStream(
      role,
      gatewayRequest({ messages: [imageMessage()] }),
    );
    await Promise.all([startedA.promise, startedB.promise]);

    gateA.resolve();
    const resultA = await callA;
    expect(resultA.text).toBe("from a");
    gateB.resolve();
    const resultB = await callB;
    expect(resultB.text).toBe("from b");

    const third = await collectProviderStream(role, gatewayRequest());
    expect(third.text).toBe("a-pinned");
    expect(harness.callsFor("model-a")).toHaveLength(2);
    expect(harness.callsFor("model-b")).toHaveLength(1);
    expect(harness.calls.at(-1)?.model).toBe("model-a");
  });

  it("prevents a stale in-flight always call from overwriting a newer pin", async () => {
    const gateB = deferred();
    const gateC = deferred();
    const startedB = deferred();
    const startedC = deferred();
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {}, tertiary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: {
          connection: "secondary",
          model: "model-b",
          capabilityOverrides: { inputModalities: { image: false } },
        },
        c: {
          connection: "tertiary",
          model: "model-c",
          capabilityOverrides: { tools: false },
        },
      },
      roles: { main: { candidates: ["a", "b", "c"], fallback: "always" } },
      behaviors: {
        "model-a": sequence(
          textStream("a-setup"),
          throwError(serverError()),
          throwError(serverError()),
          textStream("a-unused"),
        ),
        "model-b": sequence(
          gatedText(startedB, gateB, "from b"),
          textStream("b-unused"),
        ),
        "model-c": sequence(
          gatedText(startedC, gateC, "from c"),
          textStream("c-pinned"),
        ),
      },
    });
    const run = harness.gateway.createRun();
    const role = run.role("main");
    const setup = await collectProviderStream(role, gatewayRequest());
    expect(setup.text).toBe("a-setup");

    const callTools = collectProviderStream(
      role,
      gatewayRequest({ tools: [readFileTool] }),
    );
    const callImage = collectProviderStream(
      role,
      gatewayRequest({ messages: [imageMessage()] }),
    );
    await Promise.all([startedB.promise, startedC.promise]);

    // The image call's fallback candidate succeeds first and pins C.
    gateC.resolve();
    const imageResult = await callImage;
    expect(imageResult.text).toBe("from c");
    // The older tools call then succeeds on B; its pin snapshot is stale.
    gateB.resolve();
    const toolsResult = await callTools;
    expect(toolsResult.text).toBe("from b");

    const third = await collectProviderStream(role, gatewayRequest());
    expect(third.text).toBe("c-pinned");
    expect(harness.callsFor("model-a")).toHaveLength(3);
    expect(harness.callsFor("model-b")).toHaveLength(1);
    expect(harness.callsFor("model-c")).toHaveLength(2);
    expect(harness.calls.at(-1)?.model).toBe("model-c");
  });

  it("keeps pin state separate per role", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: {
        main: { candidates: ["a", "b"] },
        other: { candidates: ["b", "a"] },
      },
      behaviors: {
        "model-a": textStream("from a"),
        "model-b": textStream("from b"),
      },
    });
    const run = harness.gateway.createRun();
    const mainResult = await collectProviderStream(
      run.role("main"),
      gatewayRequest(),
    );
    expect(mainResult.text).toBe("from a");
    const otherResult = await collectProviderStream(
      run.role("other"),
      gatewayRequest(),
    );
    expect(otherResult.text).toBe("from b");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
  });

  it("creates fresh pin state for each run", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {}, secondary: {} },
      models: {
        a: { connection: "primary", model: "model-a" },
        b: { connection: "secondary", model: "model-b" },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": sequence(throwError(serverError()), textStream("a-fresh")),
        "model-b": textStream("from b"),
      },
    });
    const firstRun = harness.gateway.createRun();
    const first = await collectProviderStream(
      firstRun.role("main"),
      gatewayRequest(),
    );
    expect(first.text).toBe("from b");

    const secondRun = harness.gateway.createRun();
    const second = await collectProviderStream(
      secondRun.role("main"),
      gatewayRequest(),
    );
    expect(second.text).toBe("a-fresh");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
      "model-a",
    ]);
  });
});
