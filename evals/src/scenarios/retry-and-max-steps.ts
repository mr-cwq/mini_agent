import assert from "node:assert/strict";
import {
  type AgentEvent,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { expectNoErrors } from "../assertions.ts";
import {
  errorTurn,
  scriptedProvider,
  textTurn,
  toolTurn,
} from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * A retryable provider error is retried before any output, and the same
 * settings still terminate an always-tool-calling provider at maxSteps.
 */
export const retryAndMaxStepsScenario: EvalScenario = {
  name: "retry-and-max-steps",
  fixture: "basic-project",
  async run({ workspace }) {
    const retryEvents: AgentEvent[] = [];
    const retryProvider = scriptedProvider(
      errorTurn("rate limited", { retryable: true }),
      textTurn("after retry"),
    );

    const retryResult = await runAgent("Retry the request.", {
      execution: {
        provider: retryProvider,
        model: "fake",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
        maxAttempts: 3,
        retryBaseDelayMs: 0,
      },
      tools: createBuiltinTools(),
      onEvent: (event) => retryEvents.push(event),
    });

    assert.equal(retryResult.reason, "completed");
    expectNoErrors(retryEvents);
    // The ticket requires the retry call count: one failed attempt, one retry.
    assert.equal(retryProvider.requests.length, 2);
    assert.deepEqual(retryResult.messages.at(-1)?.parts[0], {
      type: "text",
      text: "after retry",
    });

    const loopProvider = scriptedProvider(
      ...Array.from({ length: 5 }, (_, index) =>
        toolTurn("read_file", { path: "README.md" }, `read-${index + 1}`),
      ),
    );
    const loopEvents: AgentEvent[] = [];

    const loopResult = await runAgent("Keep reading.", {
      execution: {
        provider: loopProvider,
        model: "fake",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
        maxSteps: 2,
      },
      tools: createBuiltinTools(),
      onEvent: (event) => loopEvents.push(event),
    });

    assert.equal(loopResult.reason, "max_steps");
    expectNoErrors(loopEvents);
    assert.ok(
      loopEvents.some(
        (event) => event.type === "done" && event.reason === "max_steps",
      ),
      "Expected a done event with reason max_steps.",
    );
  },
};
