import {
  estimateProviderRequestInputTokens,
  ProviderError,
  prepareProviderRequest,
  type ToolDefinition,
  type Usage,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { collectProviderStream } from "../testing/collect.js";
import { projectGatewayCandidateBudget } from "./budget.js";
import { gatewayOutputReserve } from "./candidates.js";
import type { GatewayRun } from "./model-gateway.js";
import {
  createGatewayHarness,
  deferred,
  gatewayRequest,
  streamThenError,
  textStream,
} from "./test-harness.js";

function usage(totalTokens: number): Usage {
  return {
    inputTokens: totalTokens - 1,
    outputTokens: 1,
    totalTokens,
  };
}

function serverError(message = "down"): ProviderError {
  return new ProviderError(message, {
    category: "server",
    retryable: false,
    status: 500,
  });
}

describe("ModelGateway run budget", () => {
  it("includes tool definitions in the projected input tokens", async () => {
    const readFileTool: ToolDefinition = {
      name: "read_file",
      description:
        "Read one file from the workspace and return its UTF-8 contents.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      readOnly: true,
    };
    const requestWithTool = gatewayRequest({ tools: [readFileTool] });
    const withoutTools = estimateProviderRequestInputTokens(gatewayRequest());
    const withTools = estimateProviderRequestInputTokens(requestWithTool);
    expect(withTools).toBeGreaterThan(withoutTools);

    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 10 },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok") },
    });
    const tooSmall = harness.gateway.createRun({
      budget: { maxTokens: withoutTools + 10 },
    });
    const blocked = await collectProviderStream(
      tooSmall.role("main"),
      requestWithTool,
    );
    expect(blocked.failed).toBe(true);
    expect((blocked.error as ProviderError).category).toBe("quota");
    expect(harness.calls).toHaveLength(0);

    const exact = harness.gateway.createRun({
      budget: { maxTokens: withTools + 10 },
    });
    const allowed = await collectProviderStream(
      exact.role("main"),
      requestWithTool,
    );
    expect(allowed.text).toBe("ok");
    expect(harness.calls).toHaveLength(1);
  });

  it("consumes role budget, allows an overshooting success, then fails quota before network", async () => {
    const request = gatewayRequest();
    const projection = estimateProviderRequestInputTokens(request) + 20;
    const actual = projection + 5;
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 20 },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("ok", { usage: usage(actual) }) },
    });
    const run = harness.gateway.createRun({
      budget: { maxTokens: projection },
    });
    const role = run.role("main");

    const first = await collectProviderStream(role, request);
    expect(first.text).toBe("ok");
    expect(run.budgetLedger.consumedTokens).toBe(actual);
    expect(run.budgetLedger.reservedTokens).toBe(0);
    expect(run.budgetLedger.remainingTokens).toBe(-5);

    const second = await collectProviderStream(role, request);
    expect(second.failed).toBe(true);
    const error = second.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("quota");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('role "main"');
    expect(error.message).toContain('"a" (budget)');
    expect(harness.calls).toHaveLength(1);
  });

  it("settles failed-attempt reported usage before reserving the next candidate", async () => {
    const request = gatewayRequest();
    const reserve = 10;
    const projection = estimateProviderRequestInputTokens(request) + reserve;
    const failedUsage = usage(projection + 15);
    const successUsage = usage(5);
    let run: GatewayRun | undefined;
    let observedAtB: { consumed: number; reserved: number } | undefined;
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          maxOutputTokens: reserve,
        },
        b: {
          connection: "primary",
          model: "model-b",
          maxOutputTokens: reserve,
        },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": streamThenError(
          [{ type: "usage", usage: failedUsage }],
          serverError("a failed"),
        ),
        "model-b": (req, info) => {
          if (run === undefined) {
            throw new Error("run unavailable");
          }
          observedAtB = {
            consumed: run.budgetLedger.consumedTokens,
            reserved: run.budgetLedger.reservedTokens,
          };
          return textStream("from b", { usage: successUsage })(req, info);
        },
      },
    });
    run = harness.gateway.createRun({
      budget: { maxTokens: failedUsage.totalTokens + projection },
    });

    const result = await collectProviderStream(run.role("main"), request);
    expect(result.text).toBe("from b");
    expect(result.usageEvents).toEqual([successUsage]);
    expect(observedAtB).toEqual({
      consumed: failedUsage.totalTokens,
      reserved: projection,
    });
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(run.budgetLedger.consumedTokens).toBe(
      failedUsage.totalTokens + successUsage.totalTokens,
    );
    expect(run.budgetLedger.reservedTokens).toBe(0);
  });

  it("releases the reservation and charges zero when a failed candidate reports no usage", async () => {
    const request = gatewayRequest();
    const projection = estimateProviderRequestInputTokens(request) + 10;
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 10 },
        b: { connection: "primary", model: "model-b", maxOutputTokens: 10 },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": streamThenError([], serverError("a failed")),
        "model-b": textStream("from b", { usage: usage(5) }),
      },
    });
    const run = harness.gateway.createRun({
      budget: { maxTokens: projection },
    });

    const result = await collectProviderStream(run.role("main"), request);
    expect(result.text).toBe("from b");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(run.budgetLedger.consumedTokens).toBe(5);
    expect(run.budgetLedger.reservedTokens).toBe(0);
    expect(run.budgetLedger.settledCandidateCount).toBe(2);
  });

  it("filters role candidates by cost pricing and currency and fails quota when none fit", async () => {
    const request = gatewayRequest();
    const inputTokens = estimateProviderRequestInputTokens(request);
    const usdPricing = {
      inputPerMillion: 10,
      outputPerMillion: 20,
      currency: "USD",
    };
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        unpriced: {
          connection: "primary",
          model: "unpriced-model",
          maxOutputTokens: 10,
        },
        eur: {
          connection: "primary",
          model: "eur-model",
          maxOutputTokens: 10,
          pricing: { ...usdPricing, currency: "EUR" },
        },
        priced: {
          connection: "primary",
          model: "priced-model",
          maxOutputTokens: 10,
          pricing: usdPricing,
        },
      },
      roles: {
        main: { candidates: ["unpriced", "eur", "priced"] },
        filtered: { candidates: ["unpriced", "eur"] },
      },
      behaviors: {
        "unpriced-model": textStream("unpriced"),
        "eur-model": textStream("eur"),
        "priced-model": textStream("priced"),
      },
    });
    const pricedProfile = harness.factory.resolveProfile("priced");
    const projection = projectGatewayCandidateBudget(
      pricedProfile,
      inputTokens,
      gatewayOutputReserve(request, pricedProfile),
    );
    const budgetMicros = projection.projectedCost?.totalMicros ?? 0;
    expect(budgetMicros).toBeGreaterThan(0);

    const run = harness.gateway.createRun({
      budget: { maxCostMicros: budgetMicros, currency: "USD" },
    });
    const result = await collectProviderStream(run.role("main"), request);
    expect(result.text).toBe("priced");
    expect(harness.calls.map((call) => call.model)).toEqual(["priced-model"]);

    const filteredRun = harness.gateway.createRun({
      budget: { maxCostMicros: budgetMicros, currency: "USD" },
    });
    const excluded = await collectProviderStream(
      filteredRun.role("filtered"),
      request,
    );
    expect(excluded.failed).toBe(true);
    const excludedError = excluded.error as ProviderError;
    expect(excludedError).toBeInstanceOf(ProviderError);
    expect(excludedError.category).toBe("quota");
    expect(excludedError.retryable).toBe(false);
    expect(excludedError.message).toContain('"unpriced" (budget)');
    expect(excludedError.message).toContain('"eur" (budget)');

    const excludedProfile = await collectProviderStream(
      filteredRun.profile("unpriced"),
      request,
    );
    expect(excludedProfile.failed).toBe(true);
    const profileError = excludedProfile.error as ProviderError;
    expect(profileError).toBeInstanceOf(ProviderError);
    expect(profileError.category).toBe("quota");
    expect(profileError.retryable).toBe(false);
    expect(harness.calls).toHaveLength(1);
  });

  it("allows a cost overshoot for the current success and then fails closed", async () => {
    const request = gatewayRequest();
    const inputTokens = estimateProviderRequestInputTokens(request);
    const pricing = {
      inputPerMillion: 1,
      outputPerMillion: 1,
      currency: "USD",
    };
    const projectedTokens = inputTokens + 10;
    const actualUsage = usage(projectedTokens + 100);
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: {
          connection: "primary",
          model: "model-a",
          maxOutputTokens: 10,
          pricing,
        },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: {
        "model-a": textStream("ok", { usage: actualUsage }),
      },
    });
    const run = harness.gateway.createRun({
      budget: { maxCostMicros: projectedTokens, currency: "USD" },
    });
    const role = run.role("main");

    const first = await collectProviderStream(role, request);
    expect(first.text).toBe("ok");
    expect(run.budgetLedger.consumedCostMicros).toBe(actualUsage.totalTokens);
    expect(run.budgetLedger.remainingCostMicros).toBe(-100);

    const second = await collectProviderStream(role, request);
    expect(second.failed).toBe(true);
    const error = second.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("quota");
    expect(error.retryable).toBe(false);
    expect(harness.calls).toHaveLength(1);
  });

  it("shares one ledger between explicit profiles and roles", async () => {
    const request = gatewayRequest();
    const projection = estimateProviderRequestInputTokens(request) + 10;
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 10 },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: {
        "model-a": textStream("ok", { usage: usage(projection) }),
      },
    });
    const run = harness.gateway.createRun({
      budget: { maxTokens: projection },
    });

    const explicit = await collectProviderStream(run.profile("a"), request);
    expect(explicit.text).toBe("ok");
    expect(run.budgetLedger.consumedTokens).toBe(projection);

    const roleResult = await collectProviderStream(run.role("main"), request);
    expect(roleResult.failed).toBe(true);
    const error = roleResult.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("quota");
    expect(error.retryable).toBe(false);
    expect(harness.calls).toHaveLength(1);
  });

  it("rejects a concurrent reservation even after both calls passed prepare-time checks", async () => {
    const requestOne = gatewayRequest();
    const requestTwo = gatewayRequest();
    const projection = estimateProviderRequestInputTokens(requestOne) + 10;
    const started = deferred();
    const gate = deferred();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 10 },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: {
        "model-a": () => {
          started.resolve();
          return (async function* () {
            await gate.promise;
            yield { type: "text_delta", text: "ok" };
            yield { type: "usage", usage: usage(5) };
            yield { type: "done", finishReason: "stop" };
          })();
        },
      },
    });
    const run = harness.gateway.createRun({
      budget: { maxTokens: projection },
    });
    const role = run.role("main");
    const preparedOne = await prepareProviderRequest(role, requestOne);
    const preparedTwo = await prepareProviderRequest(role, requestTwo);

    const first = collectProviderStream(role, preparedOne);
    await started.promise;
    const second = await collectProviderStream(role, preparedTwo);
    expect(second.failed).toBe(true);
    const error = second.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("quota");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('"a" (budget)');
    expect(harness.calls).toHaveLength(1);

    gate.resolve();
    const firstResult = await first;
    expect(firstResult.text).toBe("ok");
    expect(run.budgetLedger.consumedTokens).toBe(5);
    expect(run.budgetLedger.reservedTokens).toBe(0);
  });

  it("skips a candidate whose concurrent reservation fails and uses the next eligible one", async () => {
    const requestOne = gatewayRequest();
    const requestTwo = gatewayRequest();
    const inputTokens = estimateProviderRequestInputTokens(requestOne);
    const projectionA = inputTokens + 100;
    const projectionB = inputTokens + 10;
    const started = deferred();
    const gate = deferred();
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 100 },
        b: { connection: "primary", model: "model-b", maxOutputTokens: 10 },
      },
      roles: { main: { candidates: ["a", "b"] } },
      behaviors: {
        "model-a": () => {
          started.resolve();
          return (async function* () {
            await gate.promise;
            yield { type: "text_delta", text: "from a" };
            yield { type: "usage", usage: usage(3) };
            yield { type: "done", finishReason: "stop" };
          })();
        },
        "model-b": textStream("from b", { usage: usage(2) }),
      },
    });
    const run = harness.gateway.createRun({
      budget: { maxTokens: projectionA + projectionB },
    });
    const role = run.role("main");
    const preparedOne = await prepareProviderRequest(role, requestOne);
    const preparedTwo = await prepareProviderRequest(role, requestTwo);

    const first = collectProviderStream(role, preparedOne);
    await started.promise;
    const second = await collectProviderStream(role, preparedTwo);
    expect(second.text).toBe("from b");
    gate.resolve();
    const firstResult = await first;
    expect(firstResult.text).toBe("from a");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(run.budgetLedger.consumedTokens).toBe(5);
    expect(run.budgetLedger.reservedTokens).toBe(0);
  });

  it("charges failed-attempt usage and records costs only for priced candidates", async () => {
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        priced: {
          connection: "primary",
          model: "priced-model",
          maxOutputTokens: 10,
          pricing: {
            inputPerMillion: 1,
            outputPerMillion: 2,
            currency: "USD",
          },
        },
        unpriced: {
          connection: "primary",
          model: "unpriced-model",
          maxOutputTokens: 10,
        },
      },
      roles: { main: { candidates: ["priced", "unpriced"] } },
      behaviors: {
        "priced-model": streamThenError(
          [
            {
              type: "usage",
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          ],
          serverError("priced failed"),
        ),
        "unpriced-model": textStream("ok", {
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        }),
      },
    });
    const run = harness.gateway.createRun();

    const result = await collectProviderStream(
      run.role("main"),
      gatewayRequest(),
    );
    expect(result.text).toBe("ok");
    expect(run.budgetLedger.consumedTokens).toBe(45);
    expect(run.budgetLedger.costs).toEqual([
      {
        currency: "USD",
        inputMicros: 10,
        outputMicros: 10,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 20,
      },
    ]);
  });

  it("does not apply run budgets to standalone embed and batch operations", async () => {
    const request = gatewayRequest();
    const projection = estimateProviderRequestInputTokens(request) + 10;
    const embedInputs: string[] = [];
    const batchIds: string[] = [];
    const harness = createGatewayHarness({
      providers: { primary: {} },
      models: {
        a: { connection: "primary", model: "model-a", maxOutputTokens: 10 },
      },
      roles: { main: { candidates: ["a"] } },
      behaviors: { "model-a": textStream("unused") },
      embed: async (embedRequest) => {
        embedInputs.push(String(embedRequest.input));
        return {
          embeddings: [{ index: 0, vector: [1, 2, 3] }],
          model: "embed-model",
        };
      },
      submitBatch: async (batchRequest) => {
        batchIds.push(
          batchRequest.items.map((item) => item.customId).join(","),
        );
        return { id: "batch_1", status: "in_progress" };
      },
    });
    const run = harness.gateway.createRun({
      budget: { maxTokens: projection - 1 },
    });

    const blocked = await collectProviderStream(run.role("main"), request);
    expect(blocked.failed).toBe(true);
    expect((blocked.error as ProviderError).category).toBe("quota");
    expect((blocked.error as ProviderError).retryable).toBe(false);
    expect(harness.calls).toHaveLength(0);

    const embedding = await harness.factory.embed("a", { input: "hello" });
    expect(embedding.embeddings).toEqual([{ index: 0, vector: [1, 2, 3] }]);
    expect(embedInputs).toEqual(["hello"]);

    const job = await harness.factory.submitBatch("a", {
      items: [
        {
          customId: "item-1",
          request: {
            messages: [
              { role: "user", parts: [{ type: "text", text: "batch hello" }] },
            ],
            tools: [],
          },
        },
      ],
    });
    expect(job).toEqual({ id: "batch_1", status: "in_progress" });
    expect(batchIds).toEqual(["item-1"]);

    expect(harness.calls).toHaveLength(0);
    expect(run.budgetLedger.consumedTokens).toBe(0);
    expect(run.budgetLedger.reservedTokens).toBe(0);
  });
});
