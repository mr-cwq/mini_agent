import assert from "node:assert/strict";
import {
  type AgentEvent,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { expectNoErrors } from "../assertions.ts";
import {
  delayedTurn,
  scriptedProvider,
  textTurn,
  toolTurn,
} from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Aborting resolves the run as cancelled both while the provider is streaming
 * and while a tool is executing, which are the terminal outcomes the product
 * loop documents.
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

    const toolEvents: AgentEvent[] = [];
    const toolController = new AbortController();
    const toolProvider = scriptedProvider(
      toolTurn("shell", { command: "sleep 3" }, "sleep-1"),
      textTurn("unreachable"),
    );

    const toolResult = await runAgent("Run a slow command.", {
      execution: {
        provider: toolProvider,
        model: "fake",
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: workspace,
        approver: {
          async request() {
            return { scope: "once" as const };
          },
        },
      },
      tools: createBuiltinTools(),
      signal: toolController.signal,
      onEvent: (event) => {
        toolEvents.push(event);
        if (event.type === "tool_call_start") {
          setTimeout(() => toolController.abort(), 50);
        }
      },
    });

    assert.equal(toolResult.reason, "cancelled");
    assert.ok(
      toolEvents.some((event) => event.type === "tool_call_start"),
      "Expected the shell tool to start before cancellation.",
    );
    assert.ok(
      toolEvents.some(
        (event) => event.type === "done" && event.reason === "cancelled",
      ),
      "Expected a done event with reason cancelled during tool execution.",
    );
  },
};
