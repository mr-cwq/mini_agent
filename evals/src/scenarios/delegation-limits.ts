import assert from "node:assert/strict";
import {
  type AgentEvent,
  type AgentRunResult,
  createPermissionPolicy,
  type LLMProvider,
  type PermissionMode,
  type ProviderEvent,
  type ProviderRequest,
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
import {
  delayedTurn,
  scriptedProvider,
  textTurn,
  toolCallsTurn,
  toolTurn,
} from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

interface DelegationRun {
  sessionId: string;
  parentTurns: FakeTurn[];
  subagentTurns: FakeTurn[];
  subagentProvider?: LLMProvider;
  permissions?: PermissionMode;
  budget?: SubagentBudget;
}

/**
 * Routes each child Run to its own scripted provider by matching a marker in
 * the delegation prompt, and records how many child streams overlapped.
 */
class ObservingRoutingProvider implements LLMProvider {
  readonly name = "observing-router";
  active = 0;
  maxActive = 0;
  private readonly routes: Array<{ marker: string; provider: LLMProvider }>;

  constructor(routes: Array<{ marker: string; provider: LLMProvider }>) {
    this.routes = routes;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const context = JSON.stringify(request.messages);
    const route = this.routes.find(({ marker }) => context.includes(marker));
    if (!route) {
      throw new Error(
        "No subagent route matched the delegation prompt. Add a marker route.",
      );
    }

    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      yield* route.provider.stream(request);
    } finally {
      this.active -= 1;
    }
  }
}

function exploreChild(marker: string, summary: string) {
  return {
    marker,
    provider: scriptedProvider(
      delayedTurn(
        toolTurn("read_file", { path: "src/needle.ts" }, `${marker}-read`),
        25,
      ),
      toolTurn(
        "submit_result",
        {
          summary,
          findings: ["src/needle.ts exports needle"],
          files_touched: ["src/needle.ts"],
        },
        `${marker}-submit`,
      ),
    ),
  };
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

    const parallelRouter = new ObservingRoutingProvider([
      exploreChild("first parallel exploration", "First exploration done."),
      exploreChild("second parallel exploration", "Second exploration done."),
    ]);
    const parallel = await runDelegation(workspace, {
      sessionId: "delegation-parallel",
      subagentTurns: [],
      subagentProvider: parallelRouter,
      parentTurns: [
        toolCallsTurn([
          {
            name: "task",
            arguments: {
              type: "explore",
              prompt: "first parallel exploration",
            },
            id: "call_task_parallel_a",
          },
          {
            name: "task",
            arguments: {
              type: "explore",
              prompt: "second parallel exploration",
            },
            id: "call_task_parallel_b",
          },
        ]),
        textTurn("Both read-only delegations completed."),
      ],
    });
    assert.equal(parallel.reason, "completed");
    assert.ok(
      parallelRouter.maxActive >= 2,
      `Expected two read-only delegations to overlap, saw ${parallelRouter.maxActive}.`,
    );
    expectDelegationStatuses(parallel.events, ["completed", "completed"]);

    const serializedRouter = new ObservingRoutingProvider([
      exploreChild("serialized exploration", "Exploration done."),
      {
        marker: "serialized implementation",
        provider: scriptedProvider(
          toolTurn(
            "write_file",
            {
              path: "src/serialized.ts",
              content: "export const serialized = true;\n",
            },
            "serialized-write",
          ),
          toolTurn(
            "submit_result",
            {
              summary: "Wrote src/serialized.ts.",
              findings: [],
              files_touched: ["src/serialized.ts"],
            },
            "serialized-submit",
          ),
        ),
      },
    ]);
    const serialized = await runDelegation(workspace, {
      sessionId: "delegation-serialized",
      permissions: "ask",
      subagentTurns: [],
      subagentProvider: serializedRouter,
      parentTurns: [
        toolCallsTurn([
          {
            name: "task",
            arguments: {
              type: "explore",
              prompt: "serialized exploration",
            },
            id: "call_task_serialized_explore",
          },
          {
            name: "task",
            arguments: {
              type: "implementer",
              prompt: "serialized implementation",
            },
            id: "call_task_serialized_implement",
          },
        ]),
        textTurn("The implementer waited for the read-only delegation."),
      ],
    });
    assert.equal(serialized.reason, "completed");
    assert.equal(
      serializedRouter.maxActive,
      1,
      "An implementer must not overlap a read-only delegation.",
    );
    await expectFile(
      workspace,
      "src/serialized.ts",
      "export const serialized = true;\n",
    );
    expectDelegationStatuses(serialized.events, ["completed", "completed"]);

    expectDelegationStatuses(
      [
        ...explore.events,
        ...implementer.events,
        ...budget.events,
        ...missing.events,
        ...parallel.events,
        ...serialized.events,
      ],
      [
        "completed",
        "completed",
        "budget_exceeded",
        "error",
        "completed",
        "completed",
        "completed",
        "completed",
      ],
    );
  },
};

async function runDelegation(
  workspace: string,
  options: DelegationRun,
): Promise<DelegationResult> {
  const events: AgentEvent[] = [];
  const parent = scriptedProvider(...options.parentTurns);
  const subagent =
    options.subagentProvider ?? scriptedProvider(...options.subagentTurns);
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
