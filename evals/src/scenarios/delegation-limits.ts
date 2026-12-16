import assert from "node:assert/strict";
import {
  type AgentEvent,
  type AgentRunResult,
  createPermissionPolicy,
  type PermissionMode,
  runAgent,
  type SubagentBudget,
} from "@mini-agent/core";
import type { FakeTurn } from "@mini-agent/providers";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  delegationEnvelopes,
  expectDelegationStatuses,
  expectFile,
} from "../assertions.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

interface DelegationRun {
  sessionId: string;
  parentTurns: FakeTurn[];
  subagentTurns: FakeTurn[];
  permissions?: PermissionMode;
  budget?: SubagentBudget;
}

interface DelegationResult {
  events: AgentEvent[];
  reason: AgentRunResult["reason"];
}

/**
 * Covers the four delegation outcomes the orchestrator must surface: a
 * completed read-only child, an implementer that writes, a token budget that
 * yields a partial envelope, and a child that never calls submit_result.
 */
export const delegationLimitsScenario: EvalScenario = {
  name: "delegation-limits",
  fixture: "delegation-project",
  async run({ workspace }) {
    const explore = await runDelegation(workspace, {
      sessionId: "delegation-explore",
      parentTurns: [
        toolTurn(
          "task",
          { type: "explore", prompt: "Find the needle in src/needle.ts." },
          "call_task_explore",
        ),
        textTurn("The explore delegation completed."),
      ],
      subagentTurns: [
        toolTurn("read_file", { path: "src/needle.ts" }, "call_read_needle"),
        toolTurn(
          "submit_result",
          {
            summary: "Found the needle.",
            findings: ["src/needle.ts exports needle"],
            files_touched: ["src/needle.ts"],
          },
          "call_submit_explore",
        ),
      ],
    });
    assert.equal(explore.reason, "completed");
    const exploreEnvelope = delegationEnvelopes(explore.events).at(-1);
    assert.equal(exploreEnvelope?.status, "completed");
    assert.match(exploreEnvelope?.summary ?? "", /Found the needle/);

    const implementer = await runDelegation(workspace, {
      sessionId: "delegation-implementer",
      permissions: "ask",
      parentTurns: [
        toolTurn(
          "task",
          { type: "implementer", prompt: "Write src/implemented.ts." },
          "call_task_implementer",
        ),
        textTurn("The implementer delegation completed."),
      ],
      subagentTurns: [
        toolTurn(
          "write_file",
          {
            path: "src/implemented.ts",
            content: "export const implemented = true;\n",
          },
          "call_write_implemented",
        ),
        toolTurn(
          "submit_result",
          {
            summary: "Wrote src/implemented.ts.",
            findings: [],
            files_touched: ["src/implemented.ts"],
          },
          "call_submit_implementer",
        ),
      ],
    });
    assert.equal(implementer.reason, "completed");
    const implementerEnvelope = delegationEnvelopes(implementer.events).at(-1);
    assert.equal(implementerEnvelope?.status, "completed");
    await expectFile(
      workspace,
      "src/implemented.ts",
      "export const implemented = true;\n",
    );

    const budget = await runDelegation(workspace, {
      sessionId: "delegation-budget",
      budget: { maxTokens: 100, timeoutMs: 10_000 },
      parentTurns: [
        toolTurn(
          "task",
          { type: "explore", prompt: "Search until the budget runs out." },
          "call_task_budget",
        ),
        textTurn("The delegation budget was exceeded."),
      ],
      subagentTurns: [
        {
          ...textTurn("Partial finding before the budget ran out."),
          usage: { inputTokens: 90, outputTokens: 60, totalTokens: 150 },
        },
      ],
    });
    assert.equal(budget.reason, "completed");
    const budgetEnvelope = delegationEnvelopes(budget.events).at(-1);
    assert.equal(budgetEnvelope?.status, "budget_exceeded");
    assert.match(budgetEnvelope?.summary ?? "", /Partial finding/);

    const missing = await runDelegation(workspace, {
      sessionId: "delegation-missing-submit",
      parentTurns: [
        toolTurn(
          "task",
          { type: "explore", prompt: "Look around without submitting." },
          "call_task_missing",
        ),
        textTurn("The delegation ended without a result."),
      ],
      subagentTurns: [
        textTurn("I found nothing yet."),
        textTurn("Still nothing to report."),
      ],
    });
    assert.equal(missing.reason, "completed");
    const missingEnvelope = delegationEnvelopes(missing.events).at(-1);
    assert.equal(missingEnvelope?.status, "error");
    assert.match(missingEnvelope?.error ?? "", /submit_result/);

    expectDelegationStatuses(
      [
        ...explore.events,
        ...implementer.events,
        ...budget.events,
        ...missing.events,
      ],
      ["completed", "completed", "budget_exceeded", "error"],
    );
  },
};

async function runDelegation(
  workspace: string,
  options: DelegationRun,
): Promise<DelegationResult> {
  const events: AgentEvent[] = [];
  const parent = scriptedProvider(...options.parentTurns);
  const subagent = scriptedProvider(...options.subagentTurns);
  const mode = options.permissions ?? "plan";

  const result = await runAgent("delegate the bounded task", {
    execution: {
      provider: parent,
      model: "parent-model",
      subagentProvider: subagent,
      subagentModel: "subagent-model",
      permissions: createPermissionPolicy(mode),
      workspaceRoot: workspace,
      ...(options.budget ? { subagentBudget: options.budget } : {}),
      ...(mode === "ask"
        ? {
            approver: {
              async request() {
                return { scope: "once" as const };
              },
            },
          }
        : {}),
    },
    tools: createBuiltinTools(),
    system: "parent system",
    sessionId: options.sessionId,
    onEvent: (event) => events.push(event),
  });

  return { events, reason: result.reason };
}
