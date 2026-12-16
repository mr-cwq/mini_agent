import {
  type AgentEvent,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  expectNoErrors,
  expectToolResult,
  expectToolSequence,
} from "../assertions.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Proves the harness drives a real Run through the public loop with a scripted
 * provider. Feature scenarios live in their own modules.
 */
export const smokeScenario: EvalScenario = {
  name: "harness-smoke",
  fixture: "smoke",
  async run({ workspace }) {
    const events: AgentEvent[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "read-1",
            name: "read_file",
            arguments: { path: "hello.txt" },
          },
        ],
      },
      { text: "The file says hello." },
    ]);

    const result = await runAgent("Read hello.txt", {
      execution: {
        provider,
        model: "fake",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
      },
      tools: createBuiltinTools(),
      onEvent: (event) => events.push(event),
    });

    expectNoErrors(events);
    expectToolSequence(events, ["read_file"]);
    expectToolResult(events, "read_file", /hello from the eval fixture/);

    if (result.reason !== "completed") {
      throw new Error(`Expected a completed run, got "${result.reason}".`);
    }
  },
};
