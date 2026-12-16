import assert from "node:assert/strict";
import {
  type AgentEvent,
  type Approver,
  createPermissionPolicy,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  expectApprovalOutcomes,
  expectFile,
  expectFileMissing,
  expectNoErrors,
  expectToolSequence,
} from "../assertions.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Ask mode asks for every write. The scenario allows the first write, denies
 * the second, and proves only the allowed file reached the workspace.
 */
export const askModeApprovalsScenario: EvalScenario = {
  name: "ask-mode-approvals",
  fixture: "basic-project",
  async run({ workspace }) {
    const events: AgentEvent[] = [];
    const approver: Approver = {
      async request(request) {
        const previewPath =
          request.preview.kind === "file" ? request.preview.path : "";
        return previewPath === "approved.txt"
          ? { scope: "once" }
          : { scope: "deny" };
      },
    };
    const provider = scriptedProvider(
      toolTurn(
        "write_file",
        { path: "approved.txt", content: "approved content\n" },
        "write-approved",
      ),
      toolTurn(
        "write_file",
        { path: "denied.txt", content: "denied content\n" },
        "write-denied",
      ),
      textTurn("One write was approved and one was denied."),
    );

    const result = await runAgent("Write two files.", {
      execution: {
        provider,
        model: "fake",
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: workspace,
        approver,
      },
      tools: createBuiltinTools(),
      onEvent: (event) => events.push(event),
    });

    assert.equal(result.reason, "completed");
    expectNoErrors(events);
    expectToolSequence(events, ["write_file", "write_file"]);
    expectApprovalOutcomes(events, ["allowed", "denied"]);

    await expectFile(workspace, "approved.txt", "approved content\n");
    await expectFileMissing(workspace, "denied.txt");

    const deniedResults = events.filter(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result" &&
        event.name === "write_file" &&
        event.isError,
    );
    assert.equal(deniedResults.length, 1);
    assert.match(deniedResults[0]?.content ?? "", /denied/i);
  },
};
