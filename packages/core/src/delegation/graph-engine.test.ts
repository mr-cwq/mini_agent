import { describe, expect, it } from "vitest";
import { DelegationScheduler } from "../delegation-scheduler.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import { emptyUsage } from "../usage.js";
import {
  type DelegationGate,
  type GraphClock,
  type RunGraphOptions,
  runGraph,
} from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import { IsolationProvisioningError } from "./isolation.js";
import type {
  DelegationExecutionFacts,
  DelegationFailureCode,
  NodeExecutionInput,
  NodeExecutor,
  NodeIsolation,
} from "./node-executor.js";
import type { GraphRecord } from "./records.js";
import { countingGate, openGate, settleTasks } from "./test-support.js";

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

/** A clock the test advances explicitly, so gate waits are observable. */
class ManualClock implements GraphClock {
  private millis = Date.parse("2026-12-16T00:00:00.000Z");
  private mono = 0;

  nowIso(): string {
    return new Date(this.millis).toISOString();
  }

  monotonicMs(): number {
    return this.mono;
  }

  advance(ms: number): void {
    this.mono += ms;
    this.millis += ms;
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

/** Most engine tests do not exercise the gate; grants are unbounded and free. */
const OPEN_GATE = openGate();
const EMPTY_RESUME = {
  priorUsage: emptyUsage(),
  seed: { nodes: [] },
};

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
    gate: OPEN_GATE,
    ...overrides,
  });
}

interface DeferredNode {
  resolve(facts?: DelegationExecutionFacts): void;
  reject(error: unknown): void;
}

/**
 * An executor whose nodes stay running until the test settles them. It also
 * measures real overlap, exclusivity, and the order nodes entered execution.
 */
function deferredExecutor() {
  const calls: NodeExecutionInput[] = [];
  const started: string[] = [];
  const pending = new Map<string, DeferredNode>();
  const violations: string[] = [];
  const peak = { readOnly: 0, exclusive: 0, total: 0 };
  let activeReadOnly = 0;
  let activeExclusive = 0;

  const executor: NodeExecutor = {
    execute(input) {
      calls.push(input);
      started.push(input.nodeId);
      if (input.type === "implementer") {
        activeExclusive += 1;
        peak.exclusive = Math.max(peak.exclusive, activeExclusive);
        if (activeReadOnly > 0) {
          violations.push(
            `implementer "${input.nodeId}" overlapped ${activeReadOnly} read-only nodes`,
          );
        }
      } else {
        activeReadOnly += 1;
        peak.readOnly = Math.max(peak.readOnly, activeReadOnly);
        if (activeExclusive > 0) {
          violations.push(`"${input.nodeId}" overlapped an implementer`);
        }
      }
      peak.total = Math.max(peak.total, activeReadOnly + activeExclusive);

      return new Promise<DelegationExecutionFacts>((resolve, reject) => {
        const settle = (input_: NodeExecutionInput): void => {
          pending.delete(input_.nodeId);
          if (input_.type === "implementer") {
            activeExclusive -= 1;
          } else {
            activeReadOnly -= 1;
          }
        };
        pending.set(input.nodeId, {
          resolve: (facts = completed(input.nodeId)) => {
            settle(input);
            resolve(facts);
          },
          reject: (error) => {
            settle(input);
            reject(error);
          },
        });
      });
    },
  };

  const settle = (nodeId: string): DeferredNode => {
    const node = pending.get(nodeId);
    if (!node) {
      throw new Error(`Node "${nodeId}" is not running.`);
    }
    return node;
  };

  return {
    executor,
    calls,
    started,
    violations,
    peak,
    resolve: (nodeId: string, facts?: DelegationExecutionFacts): void =>
      settle(nodeId).resolve(facts),
    reject: (nodeId: string, error: unknown): void =>
      settle(nodeId).reject(error),
    running: (): string[] => [...pending.keys()],
  };
}

function usageFacts(totalTokens: number): DelegationExecutionFacts {
  return {
    envelope: { status: "completed", summary: "done", findings: [] },
    usage: { inputTokens: totalTokens, outputTokens: 0, totalTokens },
  };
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

  it("starts independent ready nodes in plan order", async () => {
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "first" }, { id: "second" }]),
      harness.executor,
    );

    await settleTasks();
    expect(harness.started).toEqual(["first", "second"]);

    harness.resolve("first");
    harness.resolve("second");
    const result = await resultPromise;

    expect(result.status).toBe("completed");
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
      usage: USAGE,
      envelope: { status: "completed", summary: "a" },
      // "a" starts first and is applied after "b", so it spans both nodes.
      timings: { durationMs: 40 },
    });
    expect(result.nodes[1]?.timings.durationMs).toBe(20);
    expect(result.nodes[0]?.timings.startedAt).not.toBeNull();
    expect(result.nodes[0]?.timings.finishedAt).not.toBeNull();
    expect(result.timings.durationMs).toBe(110);

    // Independent nodes are admitted together: both starts commit before the
    // first completion is applied.
    expect(records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_ready",
      "node_started",
      "node_started",
      "node_finished",
      "node_finished",
      "graph_finished",
    ]);
    expect(records.map((record) => record.graphSeq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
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

  it("records baseline facts on plan_started for worktree mode", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const { records, sink } = recordSink();
    const { executor } = executorOf({ read: () => completed("read") });

    await run(planOf([{ id: "read" }]), executor, {
      isolationMode: "worktree",
      baseline,
      recordSink: sink,
    });

    expect(records[0]).toMatchObject({
      type: "plan_started",
      isolationMode: "worktree",
      baseline,
    });
  });

  it("records worktree facts around an isolated implementer execution", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const worktree = {
      path: `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    };
    const liveTranscriptPath = `${worktree.path}/.mini-agent/subagents/session_1/${PLAN_ID}/impl/attempt-1.jsonl`;
    const { records, sink } = recordSink();
    const { executor } = executorOf({
      impl: () => ({
        ...completed("impl"),
        transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`,
      }),
    });
    const isolation: NodeIsolation = {
      prepare: async () => ({ worktree }),
      finalize: async () => ({ worktreePreserved: true, liveTranscriptPath }),
    };

    const result = await run(
      planOf([{ id: "impl", type: "implementer" }]),
      executor,
      {
        isolationMode: "worktree",
        baseline,
        isolation,
        recordSink: sink,
        sessionId: "session_1",
      },
    );

    expect(
      records.find((record) => record.type === "node_started"),
    ).toMatchObject({ nodeId: "impl", worktree });
    expect(
      records.find((record) => record.type === "node_finished"),
    ).toMatchObject({
      nodeId: "impl",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`,
      worktreePreserved: true,
      liveTranscriptPath,
    });
    expect(result.nodes[0]).toMatchObject({
      id: "impl",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/transcript.jsonl`,
      worktree: {
        path: worktree.path,
        baselineFingerprint: baseline.fingerprint,
        status: "preserved",
      },
    });
  });

  it("records a worktree provisioning failure before start and continues independent branches", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
      { id: "scan", type: "explore" },
    ]);
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      scan: () => completed("scan"),
      change: () => {
        throw new Error("a node whose worktree failed must not run");
      },
      review: () => {
        throw new Error("a blocked node must not run");
      },
    });
    const isolation: NodeIsolation = {
      prepare: async (input) => {
        if (input.nodeId === "change") {
          throw new IsolationProvisioningError(
            "worktree_creation_failed",
            "worktree_unavailable",
            "Could not create worktree.",
            { cause: "git_failed" },
          );
        }
        return undefined;
      },
      finalize: async () => ({ worktreePreserved: true }),
    };

    const result = await run(plan, executor, {
      isolationMode: "worktree",
      baseline,
      isolation,
      recordSink: sink,
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["scan"]);
    expect(result.status).toBe("partial");
    expect(result.nodes[0]).toMatchObject({
      id: "change",
      status: "failed",
      transcriptPath: null,
      error: {
        code: "worktree_creation_failed",
        message: "Could not create worktree.",
        details: { reason: "worktree_unavailable", cause: "git_failed" },
      },
    });
    expect(result.nodes[0]).not.toHaveProperty("worktree");
    expect(result.nodes[1]).toMatchObject({
      id: "review",
      status: "blocked",
      blockedBy: ["change"],
    });
    expect(result.nodes[2]).toMatchObject({ id: "scan", status: "completed" });

    expect(
      records.some(
        (record) =>
          record.type === "node_started" && record.nodeId === "change",
      ),
    ).toBe(false);
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      status: "failed",
      startedAt: null,
      durationMs: 0,
      error: {
        code: "worktree_creation_failed",
        details: { reason: "worktree_unavailable", cause: "git_failed" },
      },
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "review",
      ),
    ).toMatchObject({
      status: "blocked",
      blockedBy: ["change"],
      reason: "upstream_failed",
    });
  });

  it("records an execution-root provisioning failure without a start", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({
      impl: () => {
        throw new Error("the child must not run");
      },
    });
    const isolation: NodeIsolation = {
      prepare: async () => {
        throw new IsolationProvisioningError(
          "execution_root_failed",
          "execution_root_unavailable",
          "Could not prepare the execution root.",
        );
      },
      finalize: async () => ({ worktreePreserved: true }),
    };

    const result = await run(
      planOf([{ id: "impl", type: "implementer" }]),
      executor,
      {
        isolationMode: "worktree",
        baseline,
        isolation,
        recordSink: sink,
      },
    );

    expect(calls).toEqual([]);
    expect(result.status).toBe("failed");
    expect(result.nodes[0]).toMatchObject({
      status: "failed",
      error: {
        code: "execution_root_failed",
        details: { reason: "execution_root_unavailable" },
      },
    });
    expect(result.nodes[0]).not.toHaveProperty("worktree");
    expect(
      records.find((record) => record.type === "node_finished"),
    ).toMatchObject({
      error: { code: "execution_root_failed" },
    });
    expect(records.some((record) => record.type === "node_started")).toBe(
      false,
    );
  });

  it("discards a prepared worktree when the start record cannot be appended", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const worktree = {
      path: `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    };
    const discarded: string[] = [];
    const { sink } = recordSink({ failAt: 3 });
    const { executor, calls } = executorOf({ impl: () => completed("impl") });
    const isolation: NodeIsolation = {
      prepare: async () => ({ worktree }),
      finalize: async () => ({ worktreePreserved: true }),
      discard: async (_input, facts) => {
        discarded.push(facts.path);
      },
    };

    await expect(
      run(planOf([{ id: "impl", type: "implementer" }]), executor, {
        isolationMode: "worktree",
        baseline,
        isolation,
        recordSink: sink,
      }),
    ).rejects.toMatchObject({ code: "session_not_durable" });

    expect(calls).toEqual([]);
    expect(discarded).toEqual([worktree.path]);
  });

  it("keeps a completed child outcome when finalization throws", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const worktree = {
      path: `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    };
    const { records, sink } = recordSink();
    const liveRelative = `.mini-agent/subagents/session_1/${PLAN_ID}/impl/attempt-1.jsonl`;
    const liveWorkspacePath = `${worktree.path}/${liveRelative}`;
    const { executor } = executorOf({
      impl: () => ({ ...completed("impl"), transcriptPath: liveRelative }),
    });
    const isolation: NodeIsolation = {
      prepare: async () => ({ worktree }),
      finalize: async () => {
        throw new Error("finalizer exploded");
      },
    };

    const result = await run(
      planOf([{ id: "impl", type: "implementer" }]),
      executor,
      {
        isolationMode: "worktree",
        baseline,
        isolation,
        recordSink: sink,
      },
    );

    expect(result.status).toBe("completed");
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      transcriptPath: liveWorkspacePath,
      worktree: { path: worktree.path, status: "preserved" },
    });
    expect(result.warnings?.join(" ")).toMatch(/finalize|preserv/i);
    expect(
      records.find((record) => record.type === "node_finished"),
    ).toMatchObject({
      status: "completed",
      transcriptPath: liveWorkspacePath,
      liveTranscriptPath: liveWorkspacePath,
      worktreePreserved: true,
    });
  });

  it("surfaces finalize warnings in the graph result", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const worktree = {
      path: `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    };
    const { executor } = executorOf({ impl: () => completed("impl") });
    const isolation: NodeIsolation = {
      prepare: async () => ({ worktree }),
      finalize: async () => ({
        worktreePreserved: true,
        warnings: ["cleanup warning"],
      }),
    };

    const result = await run(
      planOf([{ id: "impl", type: "implementer" }]),
      executor,
      {
        isolationMode: "worktree",
        baseline,
        isolation,
        warnings: ["initial warning"],
      },
    );

    expect(result.warnings).toEqual(["initial warning", "cleanup warning"]);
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
      { id: "other", dependsOn: ["second"] },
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
    const { gate, acquired, released } = countingGate();
    const { records, sink } = recordSink();

    const result = await run(planOf([{ id: "only" }]), executor, {
      signal: controller.signal,
      gate,
      recordSink: async (record) => {
        await sink(record);
        if (record.type === "node_started") {
          controller.abort();
        }
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(result.nodes[0]?.status).toBe("cancelled");
    // The start evidence is kept even though the child never ran.
    expect(result.nodes[0]?.timings.startedAt).toEqual(expect.any(String));
    expect(
      records.find((record) => record.type === "node_finished"),
    ).toMatchObject({ status: "cancelled", startedAt: expect.any(String) });
    // The lease was taken before the start append; the abort path returns it.
    expect(acquired).toEqual(["read-only"]);
    expect(released).toEqual(["read-only"]);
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

describe("concurrent admission", () => {
  it("runs three independent read-only nodes at once and queues the rest (S2)", async () => {
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]),
      harness.executor,
    );

    await settleTasks();
    expect(harness.started).toEqual(["a", "b", "c"]);
    expect(harness.peak.readOnly).toBe(3);
    expect(harness.peak.total).toBe(3);

    harness.resolve("a");
    await settleTasks();
    expect(harness.started).toEqual(["a", "b", "c", "d"]);

    harness.resolve("b");
    harness.resolve("c");
    harness.resolve("d");
    const result = await resultPromise;

    expect(result.status).toBe("completed");
    expect(result.counts.nodes.completed).toBe(4);
    expect(harness.violations).toEqual([]);
  });

  it("runs an implementer alone and starts no read-only node beside it (S3/S8)", async () => {
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "change", type: "implementer" }, { id: "a" }, { id: "b" }]),
      harness.executor,
    );

    await settleTasks();
    expect(harness.started).toEqual(["change"]);

    harness.resolve("change");
    await settleTasks();
    expect(harness.started).toEqual(["change", "a", "b"]);

    harness.resolve("a");
    harness.resolve("b");
    const result = await resultPromise;

    expect(result.status).toBe("completed");
    expect(harness.peak.exclusive).toBe(1);
    expect(harness.violations).toEqual([]);
  });

  it("finishes in-flight read-only nodes before a ready implementer starts (S8)", async () => {
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }, { id: "change", type: "implementer" }]),
      harness.executor,
    );

    await settleTasks();
    expect(harness.started).toEqual(["a", "b"]);

    harness.resolve("a");
    await settleTasks();
    expect(harness.started).toEqual(["a", "b"]);

    harness.resolve("b");
    await settleTasks();
    expect(harness.started).toEqual(["a", "b", "change"]);

    harness.resolve("change");
    const result = await resultPromise;

    expect(result.status).toBe("completed");
    expect(harness.violations).toEqual([]);
  });

  it("applies same-tick completions in plan order (S7)", async () => {
    const { records, sink } = recordSink();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }, { id: "c" }]),
      harness.executor,
      { recordSink: sink },
    );

    await settleTasks();
    expect(harness.started).toEqual(["a", "b", "c"]);

    // Settle out of plan order within one event-loop turn: the batch still
    // commits in plan order. The microtask gaps separate the settlements, so a
    // batch boundary derived from the first wake-up would order them wrongly.
    harness.resolve("c");
    await Promise.resolve();
    harness.resolve("a");
    await Promise.resolve();
    harness.resolve("b");
    await resultPromise;

    expect(
      records
        .filter((record) => record.type === "node_finished")
        .map((record) => record.nodeId),
    ).toEqual(["a", "b", "c"]);
  });

  it("waits out a token shortage and starts the next node after a release (BG-08)", async () => {
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }]),
      harness.executor,
      {
        graphBudget: { maxTokens: 150, timeMs: 1_800_000 },
        nodeAllowance: { maxTokens: 100, timeoutMs: 600_000 },
      },
    );

    await settleTasks();
    expect(harness.started).toEqual(["a"]);

    harness.resolve("a", usageFacts(15));
    await settleTasks();
    expect(harness.started).toEqual(["a", "b"]);

    harness.resolve("b", usageFacts(15));
    const result = await resultPromise;

    expect(result.status).toBe("completed");
    expect(result.usage.totalTokens).toBe(30);
    expect(harness.violations).toEqual([]);
  });

  it("exhausts tokens once admitted work drains without funding the next node (F-10)", async () => {
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }]),
      harness.executor,
      {
        graphBudget: { maxTokens: 120, timeMs: 1_800_000 },
        nodeAllowance: { maxTokens: 100, timeoutMs: 600_000 },
      },
    );

    await settleTasks();
    expect(harness.started).toEqual(["a"]);

    harness.resolve("a", usageFacts(50));
    const result = await resultPromise;

    expect(harness.started).toEqual(["a"]);
    expect(result.status).toBe("partial");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "budget_exceeded",
    ]);
    expect(result.nodes[1]?.error).toMatchObject({
      code: "graph_budget_exceeded",
      details: { dimension: "tokens" },
    });
  });

  it("stops admitting at the deadline and drains in-flight nodes (F-11)", async () => {
    const clock = new ManualClock();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c" }]),
      harness.executor,
      {
        clock,
        graphBudget: { maxTokens: 500_000, timeMs: 100_000 },
        nodeAllowance: { maxTokens: 100, timeoutMs: 40_000 },
      },
    );

    await settleTasks();
    expect(harness.started).toEqual(["a", "c"]);

    clock.advance(70_000);
    harness.resolve("a");
    await settleTasks();
    // "b" is ready now, but a full node timeout no longer fits; "c" finishes.
    expect(harness.started).toEqual(["a", "c"]);
    expect(harness.running()).toEqual(["c"]);

    harness.resolve("c");
    const result = await resultPromise;

    expect(result.status).toBe("partial");
    expect(result.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "budget_exceeded",
      "completed",
    ]);
    expect(result.nodes[1]?.error).toMatchObject({
      code: "graph_budget_exceeded",
      details: { dimension: "time" },
    });
  });

  it("holds the shared gate lease for every running node and releases it (S12)", async () => {
    const { gate, acquired, released } = countingGate();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }, { id: "change", type: "implementer" }]),
      harness.executor,
      { gate },
    );

    await settleTasks();
    expect(acquired).toEqual(["read-only", "read-only"]);
    expect(released).toEqual([]);
    expect(harness.calls.map((call) => call.lease?.kind)).toEqual([
      "read-only",
      "read-only",
    ]);

    harness.resolve("a");
    harness.resolve("b");
    await settleTasks();
    expect(acquired).toEqual(["read-only", "read-only", "exclusive"]);
    expect(released).toEqual(["read-only", "read-only"]);

    harness.resolve("change");
    await resultPromise;
    expect(released).toEqual(["read-only", "read-only", "exclusive"]);
  });

  it("shares the gate with delegations outside the graph (S2)", async () => {
    const scheduler = new DelegationScheduler();
    const signal = new AbortController().signal;
    const held = [
      await scheduler.acquire("read-only", signal),
      await scheduler.acquire("read-only", signal),
    ];
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }, { id: "c" }]),
      harness.executor,
      { gate: scheduler },
    );

    await settleTasks();
    // Two of the three read-only slots belong to callers outside the graph.
    expect(harness.started).toEqual(["a"]);

    harness.resolve("a");
    await settleTasks();
    expect(harness.started).toEqual(["a", "b"]);

    held[0]?.release();
    await settleTasks();
    expect(harness.started).toEqual(["a", "b", "c"]);

    harness.resolve("b");
    harness.resolve("c");
    const result = await resultPromise;

    expect(result.status).toBe("completed");
    held[1]?.release();
  });

  it("excludes gate queueing from node timings", async () => {
    const clock = new ManualClock();
    let openGate!: () => void;
    const opened = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const gate: DelegationGate = {
      async acquire(kind) {
        await opened;
        return { kind, release: () => undefined };
      },
    };
    const harness = deferredExecutor();
    const resultPromise = run(planOf([{ id: "a" }]), harness.executor, {
      clock,
      gate,
    });

    await settleTasks();
    expect(harness.started).toEqual([]);
    const queuedAt = clock.monotonicMs();

    clock.advance(5_000);
    openGate();
    await settleTasks();
    expect(harness.started).toEqual(["a"]);

    harness.resolve("a");
    const result = await resultPromise;

    expect(result.nodes[0]?.timings.durationMs).toBe(0);
    expect(Date.parse(result.nodes[0]?.timings.startedAt ?? "")).toBe(
      Date.parse(result.timings.startedAt) + 5_000,
    );
    expect(result.timings.durationMs).toBeGreaterThanOrEqual(
      clock.monotonicMs() - queuedAt,
    );
  });
});

describe("cancellation under concurrency", () => {
  it("drains in-flight nodes with their partial usage and transcripts (CN-02)", async () => {
    const controller = new AbortController();
    const { records, sink } = recordSink();
    const { gate, released } = countingGate();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }, { id: "c" }]),
      harness.executor,
      { signal: controller.signal, recordSink: sink, gate },
    );

    await settleTasks();
    expect(harness.started).toEqual(["a", "b", "c"]);

    // "a" completes and is applied before the abort; it must be preserved.
    harness.resolve("a", {
      ...completed("a"),
      transcriptPath: ".mini-agent/subagents/session/a.jsonl",
    });
    await settleTasks();
    expect(released).toEqual(["read-only"]);

    controller.abort();
    // "b" would have failed and "c" would have exhausted its node budget;
    // cancellation relabels both but keeps their partial evidence.
    harness.resolve("b", {
      ...budgetExecution("tokens"),
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      transcriptPath: ".mini-agent/subagents/session/b.jsonl",
    });
    harness.resolve("c", {
      envelope: { status: "cancelled", error: "child observed the abort" },
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      transcriptPath: ".mini-agent/subagents/session/c.jsonl",
    });

    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "cancelled",
      "cancelled",
    ]);
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      transcriptPath: ".mini-agent/subagents/session/a.jsonl",
    });
    expect(result.nodes[1]).toMatchObject({
      status: "cancelled",
      error: null,
      envelope: { status: "cancelled", summary: "partial tokens" },
      usage: { totalTokens: 7 },
      transcriptPath: ".mini-agent/subagents/session/b.jsonl",
      timings: { startedAt: expect.any(String) },
    });
    expect(result.nodes[2]).toMatchObject({
      status: "cancelled",
      error: null,
      envelope: { status: "cancelled" },
      usage: { totalTokens: 3 },
      transcriptPath: ".mini-agent/subagents/session/c.jsonl",
    });
    expect(result.counts.nodes).toMatchObject({
      completed: 1,
      cancelled: 2,
      failed: 0,
      budget_exceeded: 0,
    });

    // Every lease is released exactly once on the cancellation path.
    expect(released).toEqual(["read-only", "read-only", "read-only"]);

    const cancelled = records.filter(
      (record) =>
        record.type === "node_finished" && record.status === "cancelled",
    );
    expect(
      cancelled.map((record) =>
        record.type === "node_finished"
          ? [record.nodeId, record.reason, record.usage.totalTokens]
          : [],
      ),
    ).toEqual([
      ["b", "graph_cancelled", 7],
      ["c", "graph_cancelled", 3],
    ]);
  });

  it("relabels failures from the same settlement batch as cancelled (F-12)", async () => {
    const controller = new AbortController();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "failed" }, { id: "budget" }, { id: "threw" }]),
      harness.executor,
      { signal: controller.signal },
    );

    await settleTasks();
    expect(harness.started).toEqual(["failed", "budget", "threw"]);

    controller.abort();
    harness.resolve("failed", failedExecution("subagent_error", "boom"));
    harness.resolve("budget", budgetExecution("time"));
    harness.reject("threw", new Error("adapter crashed"));

    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    for (const node of result.nodes) {
      expect(node).toMatchObject({
        status: "cancelled",
        error: null,
        envelope: { status: "cancelled" },
      });
    }
    expect(result.counts.nodes.failed).toBe(0);
    expect(result.counts.nodes.budget_exceeded).toBe(0);
  });

  it("does not start a node whose gate lease resolves after the abort (CN-04)", async () => {
    const controller = new AbortController();
    const { records, sink } = recordSink();
    const released: string[] = [];
    let grant!: () => void;
    const granted = new Promise<void>((resolve) => {
      grant = resolve;
    });
    const gate: DelegationGate = {
      async acquire(kind) {
        await granted;
        return { kind, release: () => released.push(kind) };
      },
    };
    const harness = deferredExecutor();
    const resultPromise = run(planOf([{ id: "a" }]), harness.executor, {
      signal: controller.signal,
      recordSink: sink,
      gate,
    });

    await settleTasks();
    expect(harness.started).toEqual([]);

    controller.abort();
    grant();
    const result = await resultPromise;

    expect(harness.calls).toEqual([]);
    expect(released).toEqual(["read-only"]);
    expect(result.status).toBe("cancelled");
    expect(result.nodes[0]).toMatchObject({
      status: "cancelled",
      usage: { totalTokens: 0 },
      timings: { startedAt: null },
      error: null,
    });
    expect(records.some((record) => record.type === "node_started")).toBe(
      false,
    );
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
      reason: "graph_cancelled",
    });
  });

  it("keeps a committed status and cancels the rest when the abort lands mid-batch", async () => {
    const controller = new AbortController();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }]),
      harness.executor,
      {
        signal: controller.signal,
        recordSink: async (record) => {
          if (record.type === "node_finished") {
            controller.abort();
          }
        },
      },
    );

    await settleTasks();
    harness.resolve("a", failedExecution("subagent_error", "a failed"));
    harness.resolve("b", failedExecution("subagent_error", "b failed"));

    const result = await resultPromise;

    // "a" was already terminal when the abort took effect, so its failure
    // stands; "b" was still running, so cancellation wins for it.
    expect(result.status).toBe("cancelled");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "failed",
      "cancelled",
    ]);
  });

  it("cannot relabel a graph whose work is terminal when the abort lands on the last append", async () => {
    const controller = new AbortController();
    let finishes = 0;
    const { executor } = executorOf({
      a: () => failedExecution("subagent_error", "a failed"),
      b: () => failedExecution("subagent_error", "b failed"),
    });

    const result = await run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      signal: controller.signal,
      recordSink: async (record) => {
        if (record.type === "node_finished") {
          finishes += 1;
          if (finishes === 2) {
            controller.abort();
          }
        }
      },
    });

    // Both nodes were terminal before the abort; the graph keeps its status.
    expect(result.status).toBe("failed");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "failed",
      "failed",
    ]);
  });

  it("cancels settlements that complete in the same tick as the abort (F-12)", async () => {
    const controller = new AbortController();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "done" }, { id: "failed" }]),
      harness.executor,
      { signal: controller.signal },
    );

    await settleTasks();
    // Both children settle, and the abort lands before the batch is applied.
    harness.resolve("done", completed("done"));
    harness.resolve("failed", failedExecution("subagent_error", "too late"));
    controller.abort();

    const result = await resultPromise;

    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "cancelled",
    ]);
    expect(result.status).toBe("cancelled");
    expect(result.counts.nodes.failed).toBe(0);
    expect(result.nodes[0]?.envelope?.status).toBe("completed");
    expect(result.nodes[1]).toMatchObject({
      status: "cancelled",
      error: null,
      envelope: { status: "cancelled" },
    });
  });

  it("leaves no unhandled settlement when a child rejects during the drain", async () => {
    const controller = new AbortController();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }]),
      harness.executor,
      {
        signal: controller.signal,
      },
    );

    await settleTasks();
    controller.abort();
    harness.reject("a", new Error("child crashed after the abort"));
    harness.reject("b", new Error("second child crashed"));

    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    expect(result.nodes.map((node) => node.error)).toEqual([null, null]);
    expect(result.nodes.map((node) => node.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });
});

describe("durable graph records", () => {
  it("writes node_started.resumed and a bounded node_finished.envelope", async () => {
    const { records, sink } = recordSink();
    const { executor } = executorOf({
      done: () => ({
        envelope: {
          status: "completed",
          summary: "s".repeat(2_500),
          findings: Array.from({ length: 25 }, () => "f".repeat(600)),
          files_touched: Array.from({ length: 55 }, () => "t".repeat(400)),
          next_steps: Array.from({ length: 12 }, () => "n".repeat(600)),
        },
        usage: USAGE,
      }),
      broken: () => failedExecution("subagent_error", "boom"),
      blocked: () => {
        throw new Error("a blocked node must not run");
      },
    });

    const result = await run(
      planOf([
        { id: "done" },
        { id: "broken" },
        { id: "blocked", dependsOn: ["broken"] },
      ]),
      executor,
      { recordSink: sink },
    );

    expect(result.status).toBe("partial");
    const starts = records.filter((record) => record.type === "node_started");
    expect(starts).toHaveLength(2);
    for (const start of starts) {
      expect(start).toMatchObject({ resumed: false });
    }

    const finished = records.filter(
      (record) => record.type === "node_finished",
    );
    const done = finished.find((record) => record.nodeId === "done");
    expect(done).toMatchObject({
      type: "node_finished",
      status: "completed",
    });
    if (done?.type !== "node_finished") {
      throw new Error("missing completed node record");
    }
    expect(done.envelope?.status).toBe("completed");
    expect(Array.from(done.envelope?.summary ?? "")).toHaveLength(2_000);
    expect(done.envelope?.summary?.endsWith("…")).toBe(true);
    expect(done.envelope?.findings).toHaveLength(20);
    expect(done.envelope?.findings?.[0]).toHaveLength(500);
    expect(done.envelope?.files_touched).toHaveLength(50);
    expect(done.envelope?.files_touched?.[0]).toHaveLength(300);
    expect(done.envelope?.next_steps).toHaveLength(10);
    expect(done.envelope?.next_steps?.[0]).toHaveLength(500);

    const broken = finished.find((record) => record.nodeId === "broken");
    expect(broken).toMatchObject({
      type: "node_finished",
      status: "failed",
      envelope: { status: "error", error: "boom" },
    });
    const blocked = finished.find((record) => record.nodeId === "blocked");
    expect(blocked).toMatchObject({ status: "blocked" });
    if (blocked?.type === "node_finished") {
      expect(blocked.envelope).toBeUndefined();
    }
  });

  it("writes graph_resumed first and starts nodes only after it is durable", async () => {
    const order: string[] = [];
    const { executor, calls } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      recordSink: async (record) => {
        order.push(`${record.type}:${record.graphSeq}:${record.graphAttempt}`);
        // Yield so a start appended before this commit would be observable.
        await Promise.resolve();
      },
      resume: {
        priorGraphAttempt: 1,
        resumeAction: "continue",
        nextGraphSeq: 4,
        ...EMPTY_RESUME,
      },
    });

    expect(result.status).toBe("completed");
    expect(calls).toHaveLength(1);
    expect(order).toEqual([
      "graph_resumed:4:2",
      "node_ready:5:2",
      "node_started:6:2",
      "node_finished:7:2",
      "graph_finished:8:2",
    ]);
  });

  it("starts no node when graph_resumed cannot be appended", async () => {
    const attempted: GraphRecord[] = [];
    const { executor, calls } = executorOf({ only: () => completed("only") });

    await expect(
      run(planOf([{ id: "only" }]), executor, {
        recordSink: async (record) => {
          attempted.push(record);
          throw new Error("disk full");
        },
        resume: {
          priorGraphAttempt: 1,
          resumeAction: "continue",
          nextGraphSeq: 4,
          ...EMPTY_RESUME,
        },
      }),
    ).rejects.toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });

    expect(calls).toEqual([]);
    expect(attempted).toHaveLength(1);
    expect(attempted[0]).toMatchObject({
      type: "graph_resumed",
      graphSeq: 4,
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
  });

  it("starts no node for a cancel resume and finalizes cancelled", async () => {
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      recordSink: sink,
      resume: {
        priorGraphAttempt: 1,
        resumeAction: "cancel",
        nextGraphSeq: 4,
        ...EMPTY_RESUME,
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(records.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_finished",
      "graph_finished",
    ]);
    expect(records[0]).toMatchObject({
      type: "graph_resumed",
      graphSeq: 4,
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "cancel",
    });
    expect(records[1]).toMatchObject({
      type: "node_finished",
      nodeId: "only",
      attempt: 1,
      status: "cancelled",
    });
  });

  it("persists cancel_requested when the parent was aborted before admission", async () => {
    const controller = new AbortController();
    controller.abort();
    const { records, sink } = recordSink();
    const { executor, calls } = executorOf({});

    const result = await run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      signal: controller.signal,
      recordSink: sink,
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(records.map((record) => record.type)).toEqual([
      "plan_started",
      "cancel_requested",
      "node_finished",
      "node_finished",
      "graph_finished",
    ]);
    expect(records[1]).toMatchObject({
      type: "cancel_requested",
      source: "parent_run",
    });
    expect(records.slice(2, 4).every((record) => record.graphSeq > 2)).toBe(
      true,
    );
  });

  it("persists cancel intent before waiting for a slow child to drain", async () => {
    const controller = new AbortController();
    const { records, sink } = recordSink();
    const harness = deferredExecutor();
    const resultPromise = run(planOf([{ id: "only" }]), harness.executor, {
      signal: controller.signal,
      recordSink: sink,
    });

    await settleTasks();
    controller.abort();
    await settleTasks();

    // The child has not settled yet, but the intent is already durable.
    expect(harness.running()).toEqual(["only"]);
    expect(records.at(-1)).toMatchObject({
      type: "cancel_requested",
      source: "parent_run",
    });

    harness.resolve("only", failedExecution("subagent_error", "late failure"));
    const result = await resultPromise;
    expect(result.status).toBe("cancelled");
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" &&
          record.nodeId === "only" &&
          record.status === "cancelled",
      ),
    ).toBeDefined();
  });

  it("persists cancel_requested before any sweep record on a parent abort", async () => {
    const controller = new AbortController();
    const { records, sink } = recordSink();
    const harness = deferredExecutor();
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }]),
      harness.executor,
      { signal: controller.signal, recordSink: sink },
    );

    await settleTasks();
    expect(harness.started).toEqual(["a", "b"]);
    harness.resolve("a");
    await settleTasks();
    controller.abort();
    harness.resolve("b", failedExecution("subagent_error", "too late"));

    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    const types = records.map((record) => record.type);
    const cancelIndex = types.indexOf("cancel_requested");
    const completedIndex = records.findIndex(
      (record) =>
        record.type === "node_finished" &&
        record.nodeId === "a" &&
        record.status === "completed",
    );
    const cancelledIndex = records.findIndex(
      (record) =>
        record.type === "node_finished" &&
        record.nodeId === "b" &&
        record.status === "cancelled",
    );
    expect(completedIndex).toBeGreaterThanOrEqual(0);
    expect(cancelIndex).toBeGreaterThan(completedIndex);
    expect(cancelledIndex).toBeGreaterThan(cancelIndex);
    expect(records[cancelIndex]).toMatchObject({
      type: "cancel_requested",
      source: "parent_run",
      recordVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
    });
    expect(records.at(-1)?.type).toBe("graph_finished");
  });

  it("writes no cancel_requested when the abort lands after all work is terminal", async () => {
    const controller = new AbortController();
    const { records, sink } = recordSink();
    const { executor } = executorOf({ only: () => completed("only") });

    const result = await run(planOf([{ id: "only" }]), executor, {
      signal: controller.signal,
      recordSink: async (record) => {
        await sink(record);
        if (record.type === "node_finished") {
          controller.abort();
        }
      },
    });

    expect(result.status).toBe("completed");
    expect(records.some((record) => record.type === "cancel_requested")).toBe(
      false,
    );
  });

  it("stops before starting anything when plan_started cannot be appended", async () => {
    const attempted: GraphRecord[] = [];
    const { executor, calls } = executorOf({ only: () => completed("only") });

    await expect(
      run(planOf([{ id: "only" }]), executor, {
        recordSink: async (record) => {
          attempted.push(record);
          throw new Error("disk full");
        },
      }),
    ).rejects.toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });

    expect(calls).toEqual([]);
    expect(attempted.map((record) => record.type)).toEqual(["plan_started"]);
  });

  it("releases the lease and starts no child when node_started fails to append", async () => {
    const { gate, acquired, released } = countingGate();
    const { executor, calls } = executorOf({ only: () => completed("only") });
    let attempts = 0;

    await expect(
      run(planOf([{ id: "only" }]), executor, {
        gate,
        recordSink: async (record) => {
          attempts += 1;
          if (record.type === "node_started") {
            throw new Error("disk full");
          }
        },
      }),
    ).rejects.toMatchObject({ code: "session_not_durable" });

    expect(calls).toEqual([]);
    expect(attempts).toBe(3);
    expect(acquired).toEqual(["read-only"]);
    expect(released).toEqual(["read-only"]);
  });

  it("stops admissions and appends nothing after a node_finished append fails", async () => {
    const { executor, calls } = executorOf({
      a: () => completed("a"),
      b: () => completed("b"),
    });
    const attempts: GraphRecord[] = [];

    await expect(
      run(planOf([{ id: "a" }, { id: "b", dependsOn: ["a"] }]), executor, {
        recordSink: async (record) => {
          attempts.push(record);
          if (record.type === "node_finished") {
            throw new Error("disk full");
          }
        },
      }),
    ).rejects.toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["a"]);
    expect(attempts.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
    ]);
    expect(attempts.some((record) => record.type === "graph_finished")).toBe(
      false,
    );
  });

  it("cancels in-flight children and releases their leases on append failure", async () => {
    const { gate, acquired, released } = countingGate();
    const harness = deferredExecutor();
    const signals: AbortSignal[] = [];
    const executor: NodeExecutor = {
      execute(input) {
        signals.push(input.signal);
        return harness.executor.execute(input);
      },
    };
    const attempted: GraphRecord[] = [];
    const resultPromise = run(planOf([{ id: "a" }, { id: "b" }]), executor, {
      gate,
      recordSink: async (record) => {
        attempted.push(record);
        if (record.type === "node_finished") {
          throw new Error("disk full");
        }
      },
    });

    await settleTasks();
    expect(harness.started).toEqual(["a", "b"]);
    harness.resolve("a");
    harness.resolve("b");

    await expect(resultPromise).rejects.toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });

    expect(attempted.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_ready",
      "node_started",
      "node_started",
      "node_finished",
    ]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(acquired).toEqual(["read-only", "read-only"]);
    expect(released).toEqual(["read-only", "read-only"]);
  });

  it("fails closed when cancel_requested cannot be appended", async () => {
    const controller = new AbortController();
    const harness = deferredExecutor();
    const attempted: GraphRecord[] = [];
    const resultPromise = run(
      planOf([{ id: "a" }, { id: "b" }]),
      harness.executor,
      {
        signal: controller.signal,
        recordSink: async (record) => {
          attempted.push(record);
          if (record.type === "cancel_requested") {
            throw new Error("disk full");
          }
        },
      },
    );

    await settleTasks();
    controller.abort();
    harness.resolve("a", failedExecution("subagent_error", "late a"));
    harness.resolve("b", failedExecution("subagent_error", "late b"));

    await expect(resultPromise).rejects.toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });
    expect(attempted.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_ready",
      "node_started",
      "node_started",
      "cancel_requested",
    ]);
  });

  it("fails closed when graph_finished cannot be appended", async () => {
    const attempted: GraphRecord[] = [];
    const { executor } = executorOf({ only: () => completed("only") });

    await expect(
      run(planOf([{ id: "only" }]), executor, {
        recordSink: async (record) => {
          attempted.push(record);
          if (record.type === "graph_finished") {
            throw new Error("disk full");
          }
        },
      }),
    ).rejects.toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });
    expect(attempted.at(-1)?.type).toBe("graph_finished");
  });
});
