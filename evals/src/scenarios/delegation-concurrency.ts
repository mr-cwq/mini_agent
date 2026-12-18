import assert from "node:assert/strict";
import {
  type AgentEvent,
  createPermissionPolicy,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  type GraphRecord,
  ISOLATION_DISABLED_WARNING,
  NON_GIT_OPT_IN_SOURCE,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { finishedNodes, graphResult, startedNodeIds } from "../graph-view.ts";
import { type PlanNodeRoute, PlanNodeRouter } from "../plan-router.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

const OVERLAP_WIDTH = 2;
const OVERLAP_TIMEOUT_MS = 2_000;

interface ConcurrentRoute extends PlanNodeRoute {
  kind: "read-only" | "implementer";
}

/**
 * Routes each plan node to its scripted child, holds read-only streams until
 * two of them are in flight, and records real overlap. A sequential engine
 * fails on the timeout instead of hanging the offline suite.
 */
class ConcurrentPlanRouter extends PlanNodeRouter<ConcurrentRoute> {
  readonly name = "concurrent-plan-router";
  readonly violations: string[] = [];
  peakReadOnly = 0;
  private activeReadOnly = 0;
  private activeImplementer = 0;
  private barrierOpen = false;
  private releaseBarrier!: () => void;
  private readonly barrier: Promise<void>;

  constructor(routes: ConcurrentRoute[]) {
    super(routes);
    this.barrier = new Promise<void>((resolve) => {
      this.releaseBarrier = resolve;
    });
  }

  protected async beforeStream(route: ConcurrentRoute): Promise<void> {
    if (route.kind === "implementer") {
      this.activeImplementer += 1;
      if (this.activeReadOnly > 0) {
        this.violations.push(
          `implementer overlapped ${this.activeReadOnly} read-only nodes`,
        );
      }
      return;
    }

    this.activeReadOnly += 1;
    this.peakReadOnly = Math.max(this.peakReadOnly, this.activeReadOnly);
    if (this.activeImplementer > 0) {
      this.violations.push("read-only node overlapped an implementer");
    }
    if (this.barrierOpen) {
      return;
    }
    if (this.activeReadOnly >= OVERLAP_WIDTH) {
      this.barrierOpen = true;
      this.releaseBarrier();
    }
    await withinTimeout(this.barrier);
  }

  protected afterStream(route: ConcurrentRoute): void {
    if (route.kind === "implementer") {
      this.activeImplementer -= 1;
    } else {
      this.activeReadOnly -= 1;
    }
  }
}

/** Fails the scenario instead of hanging when read-only work never overlaps. */
async function withinTimeout(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          "Expected two read-only nodes to stream concurrently; the graph admitted them sequentially.",
        ),
      );
    }, OVERLAP_TIMEOUT_MS);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Stage 2 conformance: two read-only nodes genuinely overlap, an opted-in
 * implementer that is ready alongside them still runs alone after they drain,
 * and a graph that cannot fund one node's allowance refuses to start any node.
 */
export const delegationConcurrencyScenario: EvalScenario = {
  name: "delegation-concurrency",
  fixture: "delegation-project",
  async run({ workspace }) {
    const router = new ConcurrentPlanRouter([
      {
        marker: "Scan src/needle.ts.",
        kind: "read-only",
        provider: scriptedProvider(
          toolTurn(
            "submit_result",
            { summary: "Found the needle.", findings: ["needle"] },
            "call_submit_scan_a",
          ),
        ),
      },
      {
        marker: "Review src/index.ts.",
        kind: "read-only",
        provider: scriptedProvider(
          toolTurn(
            "submit_result",
            { summary: "Reviewed the index.", findings: ["index"] },
            "call_submit_scan_b",
          ),
        ),
      },
      {
        marker: "Apply the reviewed change.",
        kind: "implementer",
        provider: scriptedProvider(
          toolTurn(
            "submit_result",
            { summary: "Applied the change.", findings: ["applied"] },
            "call_submit_change",
          ),
        ),
      },
    ]);
    const parent = scriptedProvider(
      toolTurn(
        "task_plan",
        {
          protocolVersion: 1,
          nodes: [
            {
              id: "scan-a",
              type: "explore",
              prompt: "Scan src/needle.ts.",
              dependsOn: [],
            },
            {
              id: "scan-b",
              type: "reviewer",
              prompt: "Review src/index.ts.",
              dependsOn: [],
            },
            {
              id: "change",
              type: "implementer",
              prompt: "Apply the reviewed change.",
              // No dependency: it is ready from the start, so exclusivity is
              // tested by the scheduler, not by dependency gating.
              dependsOn: [],
            },
          ],
        },
        "call_plan",
      ),
      textTurn("The concurrent plan completed."),
    );

    const events: AgentEvent[] = [];
    const records: GraphRecord[] = [];
    const run = await runAgent("run the concurrent plan", {
      execution: {
        provider: parent,
        model: "parent-model",
        subagentProvider: router,
        subagentModel: "subagent-model",
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: workspace,
        delegationPolicy: {
          nonGitImplementers: "serial-unisolated",
          graphMaxTokens: 500_000,
          graphTimeoutMs: 1_800_000,
          applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
          applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
        },
      },
      tools: createBuiltinTools(),
      system: "parent system",
      sessionId: "delegation-concurrency",
      onEvent: (event) => events.push(event),
      onDelegationRecord: async (record) => {
        records.push(record as GraphRecord);
      },
    });

    assert.equal(run.reason, "completed");
    // Real overlap happened, and the implementer never shared capacity.
    assert.equal(router.peakReadOnly, 2);
    assert.deepEqual(router.violations, []);

    const graph = graphResult(events, "call_plan");
    assert.match(graph.planId, /^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(graph.status, "completed");
    assert.deepEqual(
      graph.nodes.map((node) => node.id),
      ["scan-a", "scan-b", "change"],
    );
    assert.deepEqual(
      graph.nodes.map((node) => node.status),
      ["completed", "completed", "completed"],
    );
    assert.equal(graph.nodes[2]?.apply.status, "not_applicable");
    assert.equal(graph.nodes[2]?.envelope?.summary, "Applied the change.");
    assert.equal(graph.counts.nodes.completed, 3);
    assert.deepEqual(graph.warnings, [
      `${ISOLATION_DISABLED_WARNING} (config: ${NON_GIT_OPT_IN_SOURCE}=serial-unisolated)`,
    ]);

    // Both read-only nodes streamed first; the implementer ran afterwards.
    assert.deepEqual(
      new Set(router.prompts.slice(0, 2)),
      new Set(["Scan src/needle.ts.", "Review src/index.ts."]),
    );
    assert.equal(router.prompts[2], "Apply the reviewed change.");
    assert.deepEqual(startedNodeIds(records), ["scan-a", "scan-b", "change"]);

    // The batch order between the two scans may follow completion timing; what
    // matters is that both finishes commit before the implementer starts.
    assert.deepEqual(
      records.map((record) => record.type),
      [
        "plan_started",
        "node_ready",
        "node_ready",
        "node_ready",
        "node_started",
        "node_started",
        "node_finished",
        "node_finished",
        "node_started",
        "node_finished",
        "graph_finished",
      ],
    );
    assert.deepEqual(
      records.map((record) => record.graphSeq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
    const scanFinishes = records
      .slice(6, 8)
      .map((record) => (record.type === "node_finished" ? record.nodeId : ""));
    assert.deepEqual(new Set(scanFinishes), new Set(["scan-a", "scan-b"]));
    assert.equal(records[8]?.type, "node_started");
    assert.equal(
      records[8]?.type === "node_started" ? records[8].nodeId : "",
      "change",
    );
    assert.equal(records[9]?.type, "node_finished");
    assert.equal(
      records[9]?.type === "node_finished" ? records[9].nodeId : "",
      "change",
    );
    assert.equal(records[0]?.type, "plan_started");
    if (records[0]?.type === "plan_started") {
      assert.equal(records[0].isolationMode, "serial-unisolated");
      assert.deepEqual(records[0].budgets, {
        tokens: 500_000,
        timeMs: 1_800_000,
      });
      // The implementer was ready from the start; only exclusivity held it.
      assert.deepEqual(records[0].nodes[2]?.dependsOn, []);
    }
    assert.equal(records.at(-1)?.type, "graph_finished");

    // A graph budget below one node allowance refuses every node.
    const budgetParent = scriptedProvider(
      toolTurn(
        "task_plan",
        {
          protocolVersion: 1,
          nodes: [
            {
              id: "scan",
              type: "explore",
              prompt: "Scan src/needle.ts.",
              dependsOn: [],
            },
          ],
        },
        "call_budget_plan",
      ),
      textTurn("The budget plan was refused."),
    );
    const budgetEvents: AgentEvent[] = [];
    const budgetRecords: GraphRecord[] = [];
    const budgetRun = await runAgent("run the budget plan", {
      execution: {
        provider: budgetParent,
        model: "parent-model",
        subagentProvider: scriptedProvider(),
        subagentModel: "subagent-model",
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: workspace,
        delegationPolicy: {
          nonGitImplementers: "reject",
          graphMaxTokens: 50,
          graphTimeoutMs: 1_800_000,
          applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
          applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
        },
      },
      tools: createBuiltinTools(),
      system: "parent system",
      sessionId: "delegation-budget",
      onEvent: (event) => budgetEvents.push(event),
      onDelegationRecord: async (record) => {
        budgetRecords.push(record as GraphRecord);
      },
    });

    assert.equal(budgetRun.reason, "completed");
    const refused = graphResult(budgetEvents, "call_budget_plan");
    assert.equal(refused.status, "failed");
    assert.deepEqual(
      refused.nodes.map((node) => node.status),
      ["budget_exceeded"],
    );
    assert.equal(refused.nodes[0]?.error?.code, "graph_budget_exceeded");
    assert.deepEqual(refused.nodes[0]?.error?.details, { dimension: "tokens" });
    assert.deepEqual(startedNodeIds(budgetRecords), []);
    const budgetStarted = budgetRecords.find(
      (record) => record.type === "plan_started",
    );
    assert.ok(budgetStarted && budgetStarted.type === "plan_started");
    assert.equal(budgetStarted.budgets.tokens, 50);
    assert.deepEqual(
      finishedNodes(budgetRecords).map(({ status, reason }) => ({
        status,
        reason,
      })),
      [{ status: "budget_exceeded", reason: "graph_tokens" }],
    );
  },
};
