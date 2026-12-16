import { describe, expect, it } from "vitest";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import {
  type GraphClock,
  type RunGraphOptions,
  runGraph,
} from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  DelegationFailureCode,
  NodeExecutionInput,
  NodeExecutor,
} from "./node-executor.js";
import type { GraphRecord } from "./records.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

/** Advances one second and ten monotonic milliseconds per read. */
class StepClock implements GraphClock {
  private millis = Date.parse("2026-12-16T00:00:00.000Z");
  private mono = 0;

  nowIso(): string {
    const iso = new Date(this.millis).toISOString();
    this.millis += 1_000;
    return iso;
  }

  monotonicMs(): number {
    const value = this.mono;
    this.mono += 10;
    return value;
  }
}

interface NodeSpec {
  id: string;
  type?: SubagentType;
  dependsOn?: string[];
}

function planOf(nodes: NodeSpec[]): AcceptedPlan {
  return createAcceptedPlan({
    planId: PLAN_ID,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type ?? "explore",
      prompt: `Work on ${node.id}.`,
      dependsOn: node.dependsOn ?? [],
    })),
  });
}

type Handler = (
  input: NodeExecutionInput,
) => DelegationExecutionFacts | Promise<DelegationExecutionFacts>;

function executorOf(handlers: Record<string, Handler>) {
  const calls: NodeExecutionInput[] = [];
  const harness = { overlap: false };
  let active = 0;

  const executor: NodeExecutor = {
    async execute(input) {
      calls.push(input);
      active += 1;
      if (active > 1) {
        harness.overlap = true;
      }
      try {
        // Yield so any accidental concurrency becomes observable.
        await Promise.resolve();
        const handler = handlers[input.nodeId];
        if (!handler) {
          throw new Error(`No handler for node "${input.nodeId}".`);
        }
        return await handler(input);
      } finally {
        active -= 1;
      }
    },
  };

  return { executor, calls, harness };
}

function completed(summary = "done"): DelegationExecutionFacts {
  return {
    envelope: {
      status: "completed",
      summary,
      findings: [`${summary} finding`],
      files_touched: [`${summary}.ts`],
    },
    usage: USAGE,
  };
}

function failedExecution(
  code: DelegationFailureCode,
  message: string,
): DelegationExecutionFacts {
  return {
    envelope: { status: "error", error: message },
    usage: USAGE,
    failure: { code, message },
  };
}

function budgetExecution(
  dimension: "tokens" | "time",
): DelegationExecutionFacts {
  return {
    envelope: {
      status: "budget_exceeded",
      summary: `partial ${dimension}`,
      findings: [],
    },
    usage: USAGE,
    budgetExceededBy: dimension,
  };
}

function recordSink(options: { failAt?: number } = {}) {
  const records: GraphRecord[] = [];
  let attempts = 0;

  const sink = async (record: GraphRecord): Promise<void> => {
    attempts += 1;
    if (attempts === options.failAt) {
      throw new Error("append failed");
    }
    records.push(record);
  };

  return { records, sink };
}

function run(
  plan: AcceptedPlan,
  executor: NodeExecutor,
  overrides: Partial<RunGraphOptions> = {},
) {
  return runGraph({
    plan,
    executor,
    signal: new AbortController().signal,
    permissionMode: "ask",
    isolationMode: "none",
    clock: new StepClock(),
    ...overrides,
  });
}

describe("runGraph", () => {
  it("runs dependencies first and reports nodes in plan order", async () => {
    const plan = planOf([
      { id: "report", dependsOn: ["scan"] },
      { id: "scan" },
    ]);
    const { executor, calls } = executorOf({
      scan: () => completed("scanned"),
      report: () => completed("reported"),
    });

    const result = await run(plan, executor);

    expect(calls.map((call) => call.nodeId)).toEqual(["scan", "report"]);
    expect(result.nodes.map((node) => node.id)).toEqual(["report", "scan"]);
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(result.status).toBe("completed");
    expect(calls[0]).toMatchObject({
      planId: PLAN_ID,
      attempt: 1,
      type: "explore",
      prompt: "Work on scan.",
    });
  });

  it("runs independent ready nodes one at a time in plan order", async () => {
    const plan = planOf([{ id: "first" }, { id: "second" }]);
    const { executor, calls, harness } = executorOf({
      first: () => completed("first"),
      second: () => completed("second"),
    });

    await run(plan, executor);

    expect(calls.map((call) => call.nodeId)).toEqual(["first", "second"]);
    expect(harness.overlap).toBe(false);
  });

  it("aggregates usage, timings, transcripts, and the record lifecycle", async () => {
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      a: () => ({
        ...completed("a"),
        transcriptPath: ".mini-agent/subagents/session_1/a/attempt-1.jsonl",
      }),
      b: () => completed("b"),
    });

    const result = await run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      recordSink: sink,
      sessionId: "session_1",
    });

    expect(calls[0]?.sessionId).toBe("session_1");
    expect(result.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
    expect(result.nodes[0]).toMatchObject({
      transcriptPath: ".mini-agent/subagents/session_1/a/attempt-1.jsonl",
      timings: { durationMs: 20 },
      usage: USAGE,
      envelope: { status: "completed", summary: "a" },
    });
    expect(result.nodes[0]?.timings.startedAt).not.toBeNull();
    expect(result.nodes[0]?.timings.finishedAt).not.toBeNull();
    expect(result.timings.durationMs).toBe(70);

    expect(records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_started",
      "node_finished",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(records.map((record) => record.graphSeq)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    for (const record of records) {
      expect(record).toMatchObject({
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
      });
      expect(Number.isNaN(Date.parse(record.at))).toBe(false);
    }

    const started = records[0];
    expect(started).toMatchObject({
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "ask",
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
    });
    expect(
      started?.type === "plan_started"
        ? started.nodes.map((node) => node.id)
        : [],
    ).toEqual(["a", "b"]);

    const finished = records.at(-1);
    expect(finished).toMatchObject({
      type: "graph_finished",
      status: "completed",
      counts: { total: 2, nodes: { completed: 2 } },
    });
    expect(
      finished?.type === "graph_finished" ? finished.summary : "",
    ).toContain(PLAN_ID);
  });

  it("blocks dependents of a failed node while independent work continues", async () => {
    const plan = planOf([
      { id: "scan" },
      { id: "report", dependsOn: ["scan"] },
      { id: "outline" },
    ]);
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      scan: () => failedExecution("subagent_error", "scan blew up"),
      outline: () => completed("outline"),
      report: () => {
        throw new Error("a blocked node must not run");
      },
    });

    const result = await run(plan, executor, { recordSink: sink });

    expect(calls.map((call) => call.nodeId)).toEqual(["scan", "outline"]);
    expect(result.status).toBe("partial");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "failed",
      "blocked",
      "completed",
    ]);
    expect(result.nodes[0]?.error).toEqual({
      code: "subagent_error",
      message: "scan blew up",
    });
    expect(result.nodes[1]).toMatchObject({
      status: "blocked",
      blockedBy: ["scan"],
      error: {
        code: "blocked_by_dependency",
        details: { upstreamIds: ["scan"] },
      },
      envelope: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
    expect(result.counts).toMatchObject({
      total: 3,
      nodes: { failed: 1, blocked: 1, completed: 1 },
    });

    const blocked = records.find(
      (record) =>
        record.type === "node_finished" && record.status === "blocked",
    );
    expect(blocked).toMatchObject({
      type: "node_finished",
      nodeId: "report",
      blockedBy: ["scan"],
      startedAt: null,
      reason: "upstream_failed",
    });
    expect(
      records.some(
        (record) =>
          record.type === "node_started" && record.nodeId === "report",
      ),
    ).toBe(false);
  });

  it("turns an executor throw into a failed node with a stable code", async () => {
    const { executor } = executorOf({});

    const result = await run(planOf([{ id: "only" }]), executor);

    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.status).toBe("failed");
    expect(result.nodes[0]?.error?.code).toBe("internal_error");
    expect(result.nodes[0]?.error?.message).toContain(
      'No handler for node "only"',
    );
    expect(result.nodes[0]?.envelope?.status).toBe("error");
  });

  it("labels blocked records with the documented reason for their blocker", async () => {
    const plan = planOf([
      { id: "fail" },
      { id: "after-fail", dependsOn: ["fail"] },
      { id: "after-blocked", dependsOn: ["after-fail"] },
      { id: "budget" },
      { id: "after-budget", dependsOn: ["budget"] },
    ]);
    const { records, sink } = recordSink();
    const { executor } = executorOf({
      fail: () => failedExecution("subagent_error", "boom"),
      budget: () => budgetExecution("time"),
    });

    const result = await run(plan, executor, { recordSink: sink });

    expect(result.status).toBe("failed");
    const reasons = records
      .filter(
        (record) =>
          record.type === "node_finished" && record.status === "blocked",
      )
      .map((record) =>
        record.type === "node_finished" ? [record.nodeId, record.reason] : [],
      );
    expect(reasons).toEqual([
      ["after-fail", "upstream_failed"],
      ["after-blocked", "upstream_blocked"],
      ["after-budget", "upstream_budget_exceeded"],
    ]);
  });

  it("keeps missing_subagent_result for an absent or invalid result (F-07)", async () => {
    const { executor } = executorOf({
      only: () =>
        failedExecution(
          "missing_subagent_result",
          "Subagent finished without calling submit_result.",
        ),
    });

    const result = await run(planOf([{ id: "only" }]), executor);

    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.error).toEqual({
      code: "missing_subagent_result",
      message: "Subagent finished without calling submit_result.",
    });
  });

  it("keeps subagent_error for provider and tool failures (F-05/F-06)", async () => {
    const plan = planOf([{ id: "provider" }, { id: "tool" }]);
    const { executor } = executorOf({
      provider: () =>
        failedExecution("subagent_error", "provider returned terminal 500"),
      tool: () => failedExecution("subagent_error", "tool crashed"),
    });

    const result = await run(plan, executor);

    expect(result.status).toBe("failed");
    expect(result.nodes.map((node) => node.error)).toEqual([
      { code: "subagent_error", message: "provider returned terminal 500" },
      { code: "subagent_error", message: "tool crashed" },
    ]);
    expect(result.nodes.map((node) => node.status)).toEqual([
      "failed",
      "failed",
    ]);
  });

  it("maps node token exhaustion to budget_exceeded with a structured dimension (F-08)", async () => {
    const plan = planOf([
      { id: "scan" },
      { id: "report", dependsOn: ["scan"] },
    ]);
    const { executor } = executorOf({
      scan: () => budgetExecution("tokens"),
      report: () => completed("report"),
    });

    const result = await run(plan, executor);

    // No node completed, so the documented precedence is `failed`, not `partial`.
    expect(result.status).toBe("failed");
    expect(result.nodes[0]).toMatchObject({
      status: "budget_exceeded",
      error: {
        code: "node_budget_exceeded",
        details: { dimension: "tokens" },
      },
      envelope: { status: "budget_exceeded", summary: "partial tokens" },
    });
    expect(result.nodes[0]?.error?.message).not.toMatch(/tokens|time/);
    expect(result.nodes[1]).toMatchObject({
      status: "blocked",
      blockedBy: ["scan"],
      error: {
        code: "blocked_by_dependency",
        details: { upstreamIds: ["scan"] },
      },
    });
  });

  it("maps node time exhaustion to budget_exceeded with a structured dimension (F-09)", async () => {
    const plan = planOf([{ id: "scan" }, { id: "report" }]);
    const { executor } = executorOf({
      scan: () => budgetExecution("time"),
      report: () => completed("report"),
    });

    const result = await run(plan, executor);

    // `report` is independent, so it still completes and the graph is partial.
    expect(result.status).toBe("partial");
    expect(result.nodes[0]?.status).toBe("budget_exceeded");
    expect(result.nodes[0]?.error?.details).toEqual({ dimension: "time" });
    expect(result.nodes[1]?.status).toBe("completed");
  });

  it("finalizes partial when a completed node is followed by a failure", async () => {
    const plan = planOf([{ id: "first" }, { id: "second" }]);
    const { executor } = executorOf({
      first: () => completed("first"),
      second: () => failedExecution("subagent_error", "second failed"),
    });

    const result = await run(plan, executor);

    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "failed",
    ]);
    expect(result.status).toBe("partial");
    expect(result.counts.nodes.completed).toBe(1);
  });

  it("finalizes failed when every node failed or was blocked", async () => {
    const plan = planOf([
      { id: "a" },
      { id: "b", dependsOn: ["a"] },
      { id: "c" },
    ]);
    const { executor } = executorOf({
      a: () => failedExecution("subagent_error", "a failed"),
      b: () => {
        throw new Error("a blocked node must not run");
      },
      c: () => failedExecution("missing_subagent_result", "c never submitted"),
    });

    const result = await run(plan, executor);

    expect(result.nodes.map((node) => node.status)).toEqual([
      "failed",
      "blocked",
      "failed",
    ]);
    expect(result.status).toBe("failed");
    expect(result.counts.nodes.completed).toBe(0);
  });

  it("cancels every unstarted node when the parent aborts", async () => {
    const controller = new AbortController();
    const plan = planOf([
      { id: "first" },
      { id: "second", dependsOn: ["first"] },
    ]);
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      first: () => {
        controller.abort();
        return completed("first");
      },
      second: () => {
        throw new Error("an unstarted node must not run");
      },
    });

    const result = await run(plan, executor, {
      signal: controller.signal,
      recordSink: sink,
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["first"]);
    expect(result.status).toBe("cancelled");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "cancelled",
    ]);
    expect(result.nodes[0]?.envelope?.status).toBe("completed");
    expect(result.nodes[1]?.envelope).toBeNull();
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
    });
    expect(
      records.some(
        (record) =>
          record.type === "node_finished" &&
          record.nodeId === "second" &&
          record.status === "cancelled",
      ),
    ).toBe(true);
  });

  it("cancels every node before any start when the parent has already aborted (F-12)", async () => {
    const controller = new AbortController();
    controller.abort();
    const { executor, calls } = executorOf({});

    const result = await run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      signal: controller.signal,
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });

  it("cancellation wins over a failure observed during the running node (F-12)", async () => {
    const controller = new AbortController();
    const plan = planOf([
      { id: "first" },
      { id: "second", dependsOn: ["first"] },
      { id: "other" },
    ]);
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      first: () => completed("first"),
      second: () => {
        controller.abort();
        return failedExecution("subagent_error", "failed while aborting");
      },
      other: () => {
        throw new Error("a node must not start after the abort took effect");
      },
    });

    const result = await run(plan, executor, {
      signal: controller.signal,
      recordSink: sink,
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["first", "second"]);
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "cancelled",
      "cancelled",
    ]);
    expect(result.status).toBe("cancelled");
    expect(result.nodes[0]?.envelope?.status).toBe("completed");
    expect(result.counts.nodes.failed).toBe(0);
    // A cancelled node reports cancellation, not the failure that raced it.
    expect(result.nodes[1]).toMatchObject({
      status: "cancelled",
      error: null,
      envelope: { status: "cancelled" },
    });
    expect(
      records.filter(
        (record) =>
          record.type === "node_finished" && record.status === "cancelled",
      ),
    ).toEqual([
      expect.objectContaining({ nodeId: "second", reason: "graph_cancelled" }),
      expect.objectContaining({ nodeId: "other", reason: "graph_cancelled" }),
    ]);
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
      reason: "graph_cancelled",
    });
  });

  it("cancellation wins over a budget-exceeded outcome observed during the running node (F-12)", async () => {
    const controller = new AbortController();
    const plan = planOf([
      { id: "first" },
      { id: "second", dependsOn: ["first"] },
    ]);
    const { executor } = executorOf({
      first: () => completed("first"),
      second: () => {
        controller.abort();
        return budgetExecution("tokens");
      },
    });

    const result = await run(plan, executor, { signal: controller.signal });

    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "cancelled",
    ]);
    expect(result.status).toBe("cancelled");
    expect(result.counts.nodes.budget_exceeded).toBe(0);
    expect(result.nodes[1]).toMatchObject({
      status: "cancelled",
      error: null,
      envelope: { status: "cancelled", summary: "partial tokens" },
    });
  });

  it("does not call the executor when the abort lands during the start append", async () => {
    const controller = new AbortController();
    const { executor, calls } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      signal: controller.signal,
      recordSink: async (record) => {
        if (record.type === "node_started") {
          controller.abort();
        }
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(result.nodes[0]?.status).toBe("cancelled");
  });

  it("does not relabel a graph whose work is already terminal", async () => {
    const controller = new AbortController();
    const { executor } = executorOf({
      only: () => {
        controller.abort();
        return completed("only");
      },
    });

    const result = await run(planOf([{ id: "only" }]), executor, {
      signal: controller.signal,
    });

    expect(result.status).toBe("completed");
    expect(result.nodes[0]?.status).toBe("completed");
  });

  it("warns about a failed record append and leaves a sequence gap", async () => {
    const { records, sink } = recordSink({ failAt: 3 });
    const { executor } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      recordSink: sink,
    });

    expect(result.status).toBe("completed");
    expect(records.map((record) => record.graphSeq)).toEqual([1, 2, 4]);
    expect(result.warnings?.some((warning) => warning.includes("record"))).toBe(
      true,
    );
  });

  it("returns a terminal result instead of throwing when projection fails", async () => {
    const { executor } = executorOf({
      only: () => ({
        ...completed("only"),
        // Longer than the 8,192-byte node cap and untruncatable.
        transcriptPath: "x".repeat(9_000),
      }),
    });

    const result = await run(planOf([{ id: "only" }]), executor);

    // A run whose finalization is unusable is `failed`, even if a node
    // completed before the engine failed.
    expect(result.status).toBe("failed");
    expect(
      result.warnings?.some((warning) =>
        warning.includes("Internal delegation engine failure"),
      ),
    ).toBe(true);
    expect(result.nodes[0]?.status).toBe("completed");
  });

  it("keeps caller warnings in the result", async () => {
    const { executor } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      warnings: ["implementer isolation disabled"],
    });

    expect(result.warnings).toEqual(["implementer isolation disabled"]);
  });
});

describe("graph budgets", () => {
  const NODE_ALLOWANCE = { maxTokens: 100, timeoutMs: 600_000 };
  const AMPLE_BUDGET = { maxTokens: 500_000, timeMs: 1_800_000 };

  it("records the configured budgets on plan_started and runs unchanged", async () => {
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      a: () => completed("a"),
      b: () => completed("b"),
    });

    const result = await run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      recordSink: sink,
      graphBudget: { maxTokens: 1_000, timeMs: 1_800_000 },
      nodeAllowance: NODE_ALLOWANCE,
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["a", "b"]);
    expect(result.status).toBe("completed");
    expect(records[0]).toMatchObject({
      type: "plan_started",
      budgets: { tokens: 1_000, timeMs: 1_800_000 },
    });
    expect(result.nodes.map((node) => node.timings.startedAt)).not.toContain(
      null,
    );
  });

  it("exhausts every unstarted node when the graph cannot fund one allowance (F-10)", async () => {
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({});

    const result = await run(
      planOf([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c" }]),
      executor,
      {
        recordSink: sink,
        graphBudget: { maxTokens: 50, timeMs: 1_800_000 },
        nodeAllowance: NODE_ALLOWANCE,
      },
    );

    expect(calls).toEqual([]);
    expect(result.status).toBe("failed");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "budget_exceeded",
      "budget_exceeded",
      "budget_exceeded",
    ]);
    for (const node of result.nodes) {
      expect(node).toMatchObject({
        status: "budget_exceeded",
        apply: { status: "not_applicable" },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        timings: { startedAt: null, finishedAt: null, durationMs: null },
        error: {
          code: "graph_budget_exceeded",
          details: { dimension: "tokens" },
        },
      });
    }
    expect(records.some((record) => record.type === "node_started")).toBe(
      false,
    );
    const finished = records.filter(
      (record) => record.type === "node_finished",
    );
    expect(finished).toHaveLength(3);
    for (const record of finished) {
      expect(record).toMatchObject({
        type: "node_finished",
        status: "budget_exceeded",
        reason: "graph_tokens",
        startedAt: null,
        durationMs: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: {
          code: "graph_budget_exceeded",
          details: { dimension: "tokens" },
        },
      });
    }
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "failed",
      counts: { nodes: { budget_exceeded: 3 } },
    });
  });

  it("uses the time dimension when a full timeout no longer fits (F-11)", async () => {
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({});

    const result = await run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      recordSink: sink,
      graphBudget: { maxTokens: 500_000, timeMs: 1_000 },
      nodeAllowance: NODE_ALLOWANCE,
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("failed");
    expect(result.nodes[0]?.error).toMatchObject({
      code: "graph_budget_exceeded",
      details: { dimension: "time" },
    });
    expect(
      records.find(
        (record) => record.type === "node_finished" && record.nodeId === "a",
      ),
    ).toMatchObject({
      status: "budget_exceeded",
      reason: "graph_time",
      startedAt: null,
    });
  });

  it("rechecks the deadline immediately before starting a node", async () => {
    const { executor, calls } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      // The first admission check fits; the second no longer does.
      graphBudget: {
        maxTokens: 500_000,
        timeMs: NODE_ALLOWANCE.timeoutMs + 15,
      },
      nodeAllowance: NODE_ALLOWANCE,
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("failed");
    expect(result.nodes[0]).toMatchObject({
      status: "budget_exceeded",
      error: {
        code: "graph_budget_exceeded",
        details: { dimension: "time" },
      },
    });
  });

  it("funds the first node but exhausts the second after charging observed usage", async () => {
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      first: () => completed("first"),
    });

    const result = await run(
      planOf([{ id: "first" }, { id: "second" }]),
      executor,
      {
        recordSink: sink,
        graphBudget: { maxTokens: NODE_ALLOWANCE.maxTokens, timeMs: 1_800_000 },
        nodeAllowance: NODE_ALLOWANCE,
      },
    );

    expect(calls.map((call) => call.nodeId)).toEqual(["first"]);
    expect(result.status).toBe("partial");
    expect(result.nodes[0]).toMatchObject({
      id: "first",
      status: "completed",
      usage: USAGE,
    });
    expect(result.nodes[1]).toMatchObject({
      id: "second",
      status: "budget_exceeded",
      error: {
        code: "graph_budget_exceeded",
        details: { dimension: "tokens" },
      },
      usage: { totalTokens: 0 },
      timings: { startedAt: null },
    });
    expect(
      records.filter(
        (record) =>
          record.type === "node_finished" &&
          record.status === "budget_exceeded",
      ),
    ).toEqual([
      expect.objectContaining({
        nodeId: "second",
        reason: "graph_tokens",
      }),
    ]);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" && record.nodeId === "second",
      ),
    ).toBe(false);
  });

  it("runs a read-only plan normally when budgets are ample", async () => {
    const { executor } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      graphBudget: AMPLE_BUDGET,
      nodeAllowance: NODE_ALLOWANCE,
    });

    expect(result.status).toBe("completed");
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      envelope: { status: "completed" },
      error: null,
    });
  });
});
