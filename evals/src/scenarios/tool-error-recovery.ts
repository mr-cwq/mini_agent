import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  type AgentEvent,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  eventTypes,
  expectEventOrder,
  expectNoErrors,
  expectToolError,
  expectToolSequence,
  toolCallNames,
} from "../assertions.ts";
import { compareGolden } from "../golden.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * A missing file is an ordinary tool error, not a failed run. The error result
 * reaches the model and a later text turn completes the loop.
 */
export const toolErrorRecoveryScenario: EvalScenario = {
  name: "tool-error-recovery",
  fixture: "basic-project",
  async run({ workspace, update }) {
    const events: AgentEvent[] = [];
    const provider = scriptedProvider(
      toolTurn("read_file", { path: "does-not-exist.txt" }, "read-missing"),
      textTurn("Recovered after the missing file."),
    );

    const result = await runAgent("Read the missing file.", {
      execution: {
        provider,
        model: "fake",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
      },
      tools: createBuiltinTools(),
      onEvent: (event) => events.push(event),
    });

    assert.equal(result.reason, "completed");
    expectNoErrors(events);
    expectToolSequence(events, ["read_file"]);
    expectToolError(
      events,
      "read_file",
      /read_file.*failed.*(?:ENOENT|no such file)/i,
    );
    expectEventOrder(events, ["tool_result", "done"]);

    await compareGolden(
      fileURLToPath(
        new URL("../../golden/tool-error-recovery.json", import.meta.url),
      ),
      {
        toolCalls: toolCallNames(events),
        events: eventTypes(events),
      },
      { update, workspaceRoot: workspace },
    );

    const lastMessage = result.messages.at(-1);
    assert.equal(lastMessage?.role, "assistant");
    assert.deepEqual(lastMessage?.parts[0], {
      type: "text",
      text: "Recovered after the missing file.",
    });
  },
};
