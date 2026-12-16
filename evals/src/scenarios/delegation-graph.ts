import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  createPermissionPolicy,
  type GraphRecord,
  type LLMProvider,
  type ProviderEvent,
  type ProviderRequest,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

/** Routes each plan node to its scripted child and records execution order. */
class PlanNodeRouter implements LLMProvider {
  readonly name = "plan-node-router";
  readonly prompts: string[] = [];
  private readonly routes: Array<{ marker: string; provider: LLMProvider }>;

  constructor(routes: Array<{ marker: string; provider: LLMProvider }>) {
    this.routes = routes;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const context = JSON.stringify(request.messages);
    const route = this.routes.find(({ marker }) => context.includes(marker));
    if (!route) {
      throw new Error("No route matched a plan node prompt.");
    }
    // One node may ask its model several times; order is first contact only.
    if (!this.prompts.includes(route.marker)) {
      this.prompts.push(route.marker);
    }
    yield* route.provider.stream(request);
  }
}

function graphResult(events: AgentEvent[], toolCallId: string) {
  const result = events.find(
    (event) => event.type === "tool_result" && event.toolCallId === toolCallId,
  );
  assert.ok(result && result.type === "tool_result", "missing plan result");
  assert.equal(result.isError, false);
  return JSON.parse(result.content) as {
    planId: string;
    status: string;
    summary: string;
    counts: { total: number; nodes: { completed: number } };
    nodes: Array<{
      id: string;
      status: string;
      transcriptPath: string | null;
    }>;
    truncation?: unknown;
    warnings?: unknown;
  };
}

async function readJsonl(filePath: string) {
  const content = await readFile(filePath, "utf8");
  return content
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * Runs a multi-node graph end to end: the plan is submitted in one order, the
 * dependency executes first, results keep plan order, and every node leaves a
 * transcript and an ordered session record.
 */
export const delegationGraphScenario: EvalScenario = {
  name: "delegation-graph",
  fixture: "delegation-project",
  async run({ workspace }) {
    const events: AgentEvent[] = [];
    const records: GraphRecord[] = [];
    const router = new PlanNodeRouter([
      {
        marker: "Scan src/needle.ts.",
        provider: scriptedProvider(
          toolTurn("read_file", { path: "src/needle.ts" }, "call_read_scan"),
          toolTurn(
            "submit_result",
            {
              summary: "Found the needle.",
              findings: ["src/needle.ts exports needle"],
              files_touched: ["src/needle.ts"],
            },
            "call_submit_scan",
          ),
        ),
      },
      {
        marker: "Review the scan result.",
        provider: scriptedProvider(
          toolTurn(
            "submit_result",
            {
              summary: "The scan result is correct.",
              findings: ["No contradiction found"],
            },
            "call_submit_review",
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
              id: "review",
              type: "reviewer",
              prompt: "Review the scan result.",
              dependsOn: ["scan"],
            },
            {
              id: "scan",
              type: "explore",
              prompt: "Scan src/needle.ts.",
              dependsOn: [],
            },
          ],
        },
        "call_plan",
      ),
      textTurn("The plan completed."),
    );

    const result = await runAgent("run the plan", {
      execution: {
        provider: parent,
        model: "parent-model",
        subagentProvider: router,
        subagentModel: "subagent-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
      },
      tools: createBuiltinTools(),
      system: "parent system",
      sessionId: "delegation-graph",
      onEvent: (event) => events.push(event),
      onDelegationRecord: async (record) => {
        records.push(record as GraphRecord);
      },
    });

    assert.equal(result.reason, "completed");

    // The dependency ran first even though plan order lists it second.
    assert.deepEqual(router.prompts, [
      "Scan src/needle.ts.",
      "Review the scan result.",
    ]);

    const graph = graphResult(events, "call_plan");
    assert.match(graph.planId, /^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(graph.status, "completed");
    assert.deepEqual(
      graph.nodes.map((node) => node.id),
      ["review", "scan"],
    );
    assert.deepEqual(
      graph.nodes.map((node) => node.status),
      ["completed", "completed"],
    );
    assert.deepEqual(graph.counts, {
      total: 2,
      nodes: {
        pending: 0,
        ready: 0,
        running: 0,
        completed: 2,
        failed: 0,
        blocked: 0,
        cancelled: 0,
        budget_exceeded: 0,
        interrupted: 0,
      },
      apply: {
        not_applicable: 2,
        pending: 0,
        running: 0,
        applied: 0,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    });
    assert.match(graph.summary, new RegExp(`Plan ${graph.planId}: completed`));
    assert.match(graph.summary, /- review reviewer: completed/);
    assert.match(graph.summary, /- scan explore: completed/);
    assert.equal(graph.truncation, undefined);
    assert.equal(graph.warnings, undefined);

    for (const node of graph.nodes) {
      assert.equal(
        node.transcriptPath,
        `.mini-agent/subagents/delegation-graph/${graph.planId}/${node.id}/attempt-1.jsonl`,
      );
      const transcript = await readJsonl(
        path.join(workspace, node.transcriptPath ?? ""),
      );
      const start = transcript[0];
      assert.equal(start?.type, "subagent_start");
      assert.equal(
        start?.subagentType,
        node.id === "scan" ? "explore" : "reviewer",
      );
      assert.equal(start?.sessionId, "delegation-graph");
      assert.equal(start?.planId, graph.planId);
      assert.equal(start?.nodeId, node.id);
      assert.equal(start?.attempt, 1);
      assert.equal(
        start?.prompt,
        node.id === "scan" ? "Scan src/needle.ts." : "Review the scan result.",
      );
      assert.ok(!Number.isNaN(Date.parse(String(start?.startedAt))));
      assert.equal(transcript.at(-1)?.type, "subagent_result");
    }

    assert.deepEqual(
      records.map((record) => record.type),
      [
        "plan_started",
        "node_started",
        "node_finished",
        "node_started",
        "node_finished",
        "graph_finished",
      ],
    );
    assert.deepEqual(
      records.map((record) => record.graphSeq),
      [1, 2, 3, 4, 5, 6],
    );
    assert.ok(records.every((record) => record.planId === graph.planId));
    assert.equal(records[0]?.type, "plan_started");
    if (records[0]?.type === "plan_started") {
      assert.equal(records[0].isolationMode, "none");
    }
    if (records[1]?.type === "node_started") {
      assert.equal(records[1].nodeId, "scan");
    }
    const finished = records.at(-1);
    assert.equal(finished?.type, "graph_finished");
    if (finished?.type === "graph_finished") {
      assert.equal(finished.status, "completed");
    }
  },
};
