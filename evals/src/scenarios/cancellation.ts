import assert from "node:assert/strict";
import {
  type AgentEvent,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { expectNoErrors } from "../assertions.ts";
import { delayedTurn, scriptedProvider, textTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Aborting the run while the provider is still streaming resolves the run as
 * cancelled, which is the terminal outcome the product loop documents.
 */
export const cancellationScenario: EvalScenario = {
  name: "cancellation",
  fixture: "basic-project",
  async run({ workspace }) {
    const events: AgentEvent[] = [];
    const provider = scriptedProvider(
      delayedTurn(textTurn("too late"), 10_000),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25);

    let result: Awaited<ReturnType<typeof runAgent>>;
    try {
      result = await runAgent("Cancel this run.", {
        execution: {
          provider,
          model: "fake",
          permissions: createPermissionPolicy("plan"),
          workspaceRoot: workspace,
        },
        tools: createBuiltinTools(),
        signal: controller.signal,
        onEvent: (event) => events.push(event),
      });
    } finally {
      clearTimeout(timer);
    }

    assert.equal(result.reason, "cancelled");
    expectNoErrors(events);
    assert.ok(
      events.some(
        (event) => event.type === "done" && event.reason === "cancelled",
      ),
      "Expected a done event with reason cancelled.",
    );
  },
};
