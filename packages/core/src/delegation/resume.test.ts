import { describe, expect, it } from "vitest";
import { RunLockLostError } from "../run-lock.js";
import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import { addUsage, emptyUsage } from "../usage.js";
import { projectDependencyDigest } from "./dependency-digest.js";
import type { GraphClock } from "./graph-engine.js";
import type { GraphResult, NodeEnvelope, NodeError } from "./graph-result.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
} from "./node-executor.js";
import { countGraphStatuses, type NodeStatus } from "./protocol.js";
import { reconstructGraph } from "./reconstruct.js";
import type {
  GraphRecord,
  LiveGraphStatus,
  PlanStartedNode,
  RecordedNodeStatus,
  ResumeAction,
} from "./records.js";
import { GraphResumeError, resumeGraph } from "./resume.js";
import { openGate } from "./test-support.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE_A: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const USAGE_B: Usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 };
const USAGE_C: Usage = { inputTokens: 30, outputTokens: 15, totalTokens: 45 };
const OLD_START = "2026-12-15T10:00:00.000Z";
const OLD_FINISH = "2026-12-15T10:00:01.234Z";

function at(tick: number): string {
  return new Date(
    Date.parse("2026-12-15T00:00:00.000Z") + tick * 1_000,
  ).toISOString();
}

function usageOf(totalTokens: number): Usage {
  return { inputTokens: totalTokens, outputTokens: 0, totalTokens };
}

const NODES: PlanStartedNode[] = [
  { id: "a", type: "explore", dependsOn: [], prompt: "A." },
  { id: "b", type: "reviewer", dependsOn: [], prompt: "B." },
  { id: "c", type: "explore", dependsOn: ["b"], prompt: "C." },
];

interface NodeFinishedOptions {
  usage?: Usage;
  startedAt?: string | null;
  finishedAt?: string;
  durationMs?: number;
  transcriptPath?: string;
  envelope?: NodeEnvelope;
  error?: NodeError;
  blockedBy?: string[];
  reason?: string;
}

/** Builds dated, contiguous delegation records for reconstruction fixtures. */
class GraphRecords {
  readonly records: GraphRecord[] = [];
  private nextSeq = 1;
  private attempt = 1;
  private tick = 1;

  constructor(private readonly planId = PLAN_ID) {}

  private now(): string {
    const value = at(this.tick);
    this.tick += 1;
    return value;
  }

  private envelope(attempt = this.attempt) {
    const graphSeq = this.nextSeq;
    this.nextSeq += 1;
    return {
      recordVersion: 1 as const,
      planId: this.planId,
      graphAttempt: attempt,
      graphSeq,
      at: this.now(),
    };
  }

  planStarted(
    nodes: PlanStartedNode[] = NODES,
    budgets = { tokens: 1_000_000, timeMs: 1_800_000 },
  ): this {
    this.attempt = 1;
    this.records.push({
      ...this.envelope(),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "ask",
      isolationMode: "none",
      budgets,
      nodes,
    });
    return this;
  }

  planRejected(): this {
    this.records.push({
      ...this.envelope(),
      type: "plan_rejected",
      stage: "validation",
      errors: [{ code: "plan_empty", message: "Plan has no nodes." }],
    });
    return this;
  }

  nodeStarted(
    nodeId: string,
    attempt: number,
    subagentType: SubagentType = "explore",
    startedAt = OLD_START,
  ): this {
    this.records.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt,
      subagentType,
      kind: subagentType === "implementer" ? "implementer" : "read-only",
      resumed: attempt > 1,
      startedAt,
    });
    return this;
  }

  nodeFinished(
    nodeId: string,
    attempt: number,
    status: RecordedNodeStatus,
    options: NodeFinishedOptions = {},
  ): this {
    this.records.push({
      ...this.envelope(),
      type: "node_finished",
      nodeId,
      attempt,
      status,
      usage: options.usage ?? emptyUsage(),
      startedAt: options.startedAt ?? null,
      finishedAt: options.finishedAt ?? this.now(),
      durationMs: options.durationMs ?? 100,
      ...(options.transcriptPath !== undefined
        ? { transcriptPath: options.transcriptPath }
        : {}),
      ...(options.envelope !== undefined ? { envelope: options.envelope } : {}),
      ...(options.error !== undefined ? { error: options.error } : {}),
      ...(options.blockedBy !== undefined
        ? { blockedBy: [...options.blockedBy] }
        : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
    });
    return this;
  }

  graphResumed(resumeAction: ResumeAction = "continue"): this {
    const priorGraphAttempt = this.attempt;
    this.attempt += 1;
    this.records.push({
      ...this.envelope(),
      type: "graph_resumed",
      priorGraphAttempt,
      resumeAction,
    });
    return this;
  }

  cancelRequested(): this {
    this.records.push({
      ...this.envelope(),
      type: "cancel_requested",
      source: "parent_run",
    });
    return this;
  }

  graphFinished(
    status: LiveGraphStatus,
    nodeStatuses: readonly NodeStatus[],
    usage: Usage,
    reason?: string,
  ): this {
    this.records.push({
      ...this.envelope(),
      type: "graph_finished",
      status,
      ...(reason !== undefined ? { reason } : {}),
      counts: countGraphStatuses(
        nodeStatuses.map((nodeStatus) => ({
          status: nodeStatus,
          applyStatus: "not_applicable" as const,
        })),
      ),
      usage,
      startedAt: OLD_START,
      finishedAt: OLD_FINISH,
      durationMs: 1_234,
      summary: `Plan ${PLAN_ID}: ${status}.`,
    });
    return this;
  }
}

class ResumeClock implements GraphClock {
  private millis = Date.parse("2026-12-16T00:00:00.000Z");
  private mono = 500_000;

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

type Handler = (
  input: NodeExecutionInput,
) => DelegationExecutionFacts | Promise<DelegationExecutionFacts>;

function executorOf(handlers: Record<string, Handler>) {
  const calls: NodeExecutionInput[] = [];
  const executor: NodeExecutor = {
    async execute(input) {
      calls.push(input);
      const handler = handlers[input.nodeId];
      if (!handler) {
        throw new Error(`Node "${input.nodeId}" must not execute.`);
      }
      return handler(input);
    },
  };
  return { executor, calls };
}

function completed(
  summary: string,
  usage: Usage = USAGE_B,
): DelegationExecutionFacts {
  return {
    envelope: {
      status: "completed",
      summary,
      findings: [`${summary} finding`],
    },
    usage,
  };
}

function reconstruct(records: readonly GraphRecord[]) {
  return reconstructGraph(records, PLAN_ID);
}

function graphResultOf(
  reconstructed: ReturnType<typeof reconstructGraph>,
): GraphResult {
  const result = reconstructed.result;
  if (!("protocolVersion" in result) || !("nodes" in result)) {
    throw new Error("Expected a Graph result.");
  }
  return result as GraphResult;
}

describe("resumeGraph", () => {
  it("runs only non-terminal nodes and preserves completed evidence", async () => {
    const prior = new GraphRecords()
      .planStarted()
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: USAGE_A,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 1_234,
        transcriptPath: "transcripts/a.jsonl",
        envelope: { status: "completed", summary: "a original" },
      })
      .nodeStarted("b", 1, "reviewer").records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");
    expect(reconstruction.resumable).toBe(true);

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({
      b: () => completed("b attempt 2", USAGE_B),
      c: () => completed("c attempt 1", USAGE_C),
    });

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["b", "c"]);
    expect(calls.map((call) => call.attempt)).toEqual([2, 1]);
    expect(result.status).toBe("completed");
    expect(result.usage).toEqual(addUsage(addUsage(USAGE_A, USAGE_B), USAGE_C));
    expect(result.timings.startedAt.startsWith("2026-12-16")).toBe(true);

    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    expect(byId.get("a")).toMatchObject({
      status: "completed",
      usage: USAGE_A,
      timings: {
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 1_234,
      },
      transcriptPath: "transcripts/a.jsonl",
      envelope: { status: "completed", summary: "a original" },
      error: null,
    });
    expect(byId.get("b")).toMatchObject({
      status: "completed",
      usage: USAGE_B,
      envelope: { status: "completed", summary: "b attempt 2" },
    });
    expect(byId.get("b")?.timings.startedAt?.startsWith("2026-12-16")).toBe(
      true,
    );
    expect(byId.get("c")).toMatchObject({
      status: "completed",
      usage: USAGE_C,
      envelope: { status: "completed", summary: "c attempt 1" },
    });

    expect(
      appended.map((record) => `${record.type}:${record.graphSeq}`),
    ).toEqual([
      "graph_resumed:5",
      "node_ready:6",
      "node_started:7",
      "node_finished:8",
      "node_ready:9",
      "node_started:10",
      "node_finished:11",
      "graph_finished:12",
    ]);
    expect(appended.every((record) => record.graphAttempt === 2)).toBe(true);
    expect(appended[2]).toMatchObject({
      type: "node_started",
      nodeId: "b",
      attempt: 2,
      resumed: true,
    });
    expect(appended[5]).toMatchObject({
      type: "node_started",
      nodeId: "c",
      attempt: 1,
      resumed: false,
    });
    expect(appended.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "completed",
      usage: addUsage(addUsage(USAGE_A, USAGE_B), USAGE_C),
      counts: { total: 3, nodes: { completed: 3 } },
    });

    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip.status).toBe("completed");
    expect(roundTrip.resumable).toBe(false);
    expect(roundTrip.graphAttempt).toBe(2);
    expect(graphResultOf(roundTrip).usage).toEqual(
      addUsage(addUsage(USAGE_A, USAGE_B), USAGE_C),
    );
    const roundNodes = new Map(
      (roundTrip.nodes ?? []).map((node) => [node.id, node]),
    );
    expect(roundNodes.get("a")).toMatchObject({
      attempt: 1,
      usage: USAGE_A,
      envelope: { summary: "a original" },
    });
    expect(roundNodes.get("b")).toMatchObject({ attempt: 2, usage: USAGE_B });
    expect(roundNodes.get("c")).toMatchObject({ attempt: 1, usage: USAGE_C });
  });

  it("accumulates prior tokens while resetting the deadline and node allowance", async () => {
    const prior = new GraphRecords()
      .planStarted(NODES, { tokens: 100, timeMs: 1_000 })
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: usageOf(55),
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 86_400_000,
      }).records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({
      b: () => completed("b", usageOf(10)),
      c: () => {
        throw new Error("c must be refused by the exhausted graph budget");
      },
    });

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      nodeAllowance: { maxTokens: 40, timeoutMs: 200 },
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls.map((call) => call.nodeId)).toEqual(["b"]);
    expect(result.status).toBe("partial");
    expect(result.usage).toEqual(usageOf(65));
    expect(result.timings.startedAt.startsWith("2026-12-16")).toBe(true);
    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    expect(byId.get("b")).toMatchObject({
      status: "completed",
      usage: usageOf(10),
    });
    expect(byId.get("c")).toMatchObject({
      status: "budget_exceeded",
      usage: emptyUsage(),
      error: {
        code: "graph_budget_exceeded",
        details: { dimension: "tokens" },
      },
    });
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_started",
      "node_finished",
      "node_ready",
      "node_finished",
      "graph_finished",
    ]);
    expect(appended[5]).toMatchObject({
      type: "node_finished",
      nodeId: "c",
      attempt: 1,
      status: "budget_exceeded",
      reason: "graph_tokens",
      error: { code: "graph_budget_exceeded" },
    });
    expect(appended.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "partial",
      usage: usageOf(65),
    });

    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip.status).toBe("partial");
    expect(roundTrip.resumable).toBe(false);
    expect(graphResultOf(roundTrip).usage).toEqual(usageOf(65));
    expect(roundTrip.nodes?.find((node) => node.id === "c")).toMatchObject({
      status: "budget_exceeded",
      started: false,
      timings: { startedAt: null, finishedAt: null, durationMs: null },
    });
  });

  it("refuses remaining nodes when prior consumption exhausted the token budget", async () => {
    const prior = new GraphRecords()
      .planStarted(NODES, { tokens: 100, timeMs: 1_000 })
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: usageOf(120),
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 100,
      }).records;
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    const result = await resumeGraph({
      reconstruction: reconstruct(prior),
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      nodeAllowance: { maxTokens: 20, timeoutMs: 200 },
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("partial");
    expect(result.usage).toEqual(usageOf(120));
    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    for (const id of ["b", "c"]) {
      expect(byId.get(id)).toMatchObject({
        status: "budget_exceeded",
        usage: emptyUsage(),
        error: {
          code: "graph_budget_exceeded",
          details: { dimension: "tokens" },
        },
      });
    }
    expect(afterType(appended, "node_started")).toEqual([]);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_finished",
      "node_finished",
      "graph_finished",
    ]);
    expect(appended[2]).toMatchObject({
      type: "node_finished",
      nodeId: "b",
      attempt: 1,
      status: "budget_exceeded",
      reason: "graph_tokens",
    });
    expect(appended[3]).toMatchObject({
      type: "node_finished",
      nodeId: "c",
      attempt: 1,
      status: "budget_exceeded",
      reason: "graph_tokens",
    });
    expect(reconstruct([...prior, ...appended]).status).toBe("partial");
  });

  it("finalizes an all-terminal interrupted graph without starting nodes", async () => {
    const prior = new GraphRecords()
      .planStarted()
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: USAGE_A,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 250,
        envelope: { status: "completed", summary: "a done" },
      })
      .nodeStarted("b", 1, "reviewer")
      .nodeFinished("b", 1, "failed", {
        usage: USAGE_B,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 350,
        error: { code: "subagent_error", message: "boom" },
        envelope: { status: "error", error: "boom" },
      }).records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("partial");
    expect(result.usage).toEqual(addUsage(USAGE_A, USAGE_B));
    expect(afterType(appended, "node_started")).toEqual([]);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "graph_finished",
    ]);
    expect(appended[0]).toMatchObject({
      type: "graph_resumed",
      graphSeq: 6,
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
    expect(appended[1]).toMatchObject({
      type: "graph_finished",
      status: "partial",
      usage: addUsage(USAGE_A, USAGE_B),
      counts: { total: 3, nodes: { completed: 1, failed: 1, blocked: 1 } },
    });
    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    expect(byId.get("a")).toMatchObject({
      status: "completed",
      envelope: { summary: "a done" },
    });
    expect(byId.get("b")).toMatchObject({
      status: "failed",
      error: { code: "subagent_error", message: "boom" },
    });
    expect(byId.get("c")).toMatchObject({
      status: "blocked",
      blockedBy: ["b"],
      error: {
        code: "blocked_by_dependency",
        details: { upstreamIds: ["b"] },
      },
    });

    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip.status).toBe("partial");
    expect(roundTrip.resumable).toBe(false);
    expect(roundTrip.nodes?.find((node) => node.id === "c")).toMatchObject({
      status: "blocked",
      blockedBy: ["b"],
    });
  });

  it("finalizes an all-completed interrupted graph as completed", async () => {
    const prior = new GraphRecords()
      .planStarted([NODES[0] as PlanStartedNode])
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: USAGE_A,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 100,
      }).records;
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    const result = await resumeGraph({
      reconstruction: reconstruct(prior),
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("completed");
    expect(result.usage).toEqual(USAGE_A);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "graph_finished",
    ]);
    expect(appended[1]).toMatchObject({
      type: "graph_finished",
      status: "completed",
      counts: { total: 1, nodes: { completed: 1 } },
    });
    expect(reconstruct([...prior, ...appended]).status).toBe("completed");
  });

  it("finalizes an explicit cancel without starting nodes and keeps interrupted nodes", async () => {
    const prior = new GraphRecords()
      .planStarted()
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: USAGE_A,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 100,
        transcriptPath: "transcripts/a.jsonl",
        envelope: { status: "completed", summary: "a done" },
      })
      .nodeStarted("b", 1, "reviewer").records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");
    expect(reconstruction.resumeAction).toBe("continue");

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      cancel: true,
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(result.usage).toEqual(USAGE_A);
    expect(result.timings.startedAt.startsWith("2026-12-16")).toBe(true);
    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    expect(byId.get("a")).toMatchObject({
      status: "completed",
      usage: USAGE_A,
      transcriptPath: "transcripts/a.jsonl",
      envelope: { summary: "a done" },
    });
    expect(byId.get("b")).toMatchObject({
      status: "interrupted",
      usage: emptyUsage(),
      timings: { startedAt: OLD_START, finishedAt: null, durationMs: null },
      error: { code: "interrupted" },
    });
    expect(byId.get("c")).toMatchObject({
      status: "cancelled",
      usage: emptyUsage(),
      error: null,
    });
    expect(afterType(appended, "node_started")).toEqual([]);
    expect(
      appended.map((record) => `${record.type}:${record.graphSeq}`),
    ).toEqual(["graph_resumed:5", "node_finished:6", "graph_finished:7"]);
    expect(appended[0]).toMatchObject({
      type: "graph_resumed",
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "cancel",
    });
    expect(appended[1]).toMatchObject({
      type: "node_finished",
      nodeId: "c",
      attempt: 1,
      status: "cancelled",
      reason: "graph_cancelled",
    });
    expect(appended[2]).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
      reason: "graph_cancelled",
      usage: USAGE_A,
      counts: {
        total: 3,
        nodes: { completed: 1, interrupted: 1, cancelled: 1 },
      },
    });

    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip.status).toBe("cancelled");
    expect(roundTrip.resumable).toBe(false);
    expect(roundTrip.result).toMatchObject({ status: "cancelled" });
    const roundNodes = new Map(
      (roundTrip.nodes ?? []).map((node) => [node.id, node]),
    );
    expect(roundNodes.get("a")?.status).toBe("completed");
    expect(roundNodes.get("b")?.status).toBe("interrupted");
    expect(roundNodes.get("c")).toMatchObject({
      status: "cancelled",
      started: false,
      timings: { startedAt: null, finishedAt: null, durationMs: null },
    });
  });

  it("honors durable cancel intent on resume", async () => {
    const prior = new GraphRecords()
      .planStarted()
      .nodeStarted("a", 1)
      .cancelRequested().records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");
    expect(reconstruction.resumeAction).toBe("cancel");

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("cancelled");
    expect(appended[0]).toMatchObject({
      type: "graph_resumed",
      graphAttempt: 2,
      resumeAction: "cancel",
    });
    expect(appended.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
    });
    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    expect(byId.get("a")?.status).toBe("interrupted");
    expect(byId.get("b")?.status).toBe("cancelled");
  });

  it("keeps a second interruption resumable as the next node attempt", async () => {
    const pair = NODES.slice(0, 2);
    const prior = new GraphRecords()
      .planStarted(pair)
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: USAGE_A,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 100,
        envelope: { status: "completed", summary: "a done" },
      })
      .nodeStarted("b", 1, "reviewer")
      .graphResumed()
      .nodeStarted("b", 2, "reviewer").records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");
    expect(reconstruction.graphAttempt).toBe(2);
    expect(reconstruction.resumable).toBe(true);

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({
      b: () => completed("b attempt 3", USAGE_B),
    });

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(
      calls.map((call) => ({ id: call.nodeId, attempt: call.attempt })),
    ).toEqual([{ id: "b", attempt: 3 }]);
    expect(result.status).toBe("completed");
    expect(result.usage).toEqual(addUsage(USAGE_A, USAGE_B));
    expect(appended[0]).toMatchObject({
      type: "graph_resumed",
      graphSeq: 7,
      graphAttempt: 3,
      priorGraphAttempt: 2,
      resumeAction: "continue",
    });
    expect(appended[2]).toMatchObject({
      type: "node_started",
      nodeId: "b",
      attempt: 3,
      resumed: true,
    });
    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip.status).toBe("completed");
    expect(roundTrip.graphAttempt).toBe(3);
    expect(roundTrip.nodes?.find((node) => node.id === "b")).toMatchObject({
      attempt: 3,
      usage: USAGE_B,
    });
  });

  it.each([
    [
      "terminal",
      new GraphRecords()
        .planStarted([NODES[0] as PlanStartedNode])
        .nodeStarted("a", 1)
        .nodeFinished("a", 1, "completed", {
          usage: USAGE_A,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 100,
        })
        .graphFinished("completed", ["completed"], USAGE_A).records,
    ],
    [
      "corrupt",
      new GraphRecords()
        .planStarted([NODES[0] as PlanStartedNode])
        .nodeFinished("a", 1, "completed").records,
    ],
    ["rejected", new GraphRecords().planRejected().records],
    ["none", []],
  ])("refuses a %s reconstruction", async (_name, records) => {
    const reconstruction = reconstruct(records);
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    await expect(
      resumeGraph({
        reconstruction,
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        clock: new ResumeClock(),
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    ).rejects.toBeInstanceOf(GraphResumeError);

    expect(calls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("refuses a recorded token budget that cannot fund admission", async () => {
    // Zero recorded tokens are parseable but cannot seed a positive ledger.
    const invalidBudget = new GraphRecords().planStarted(
      [NODES[0] as PlanStartedNode],
      { tokens: 0, timeMs: 1_000 },
    ).records;
    const reconstruction = reconstruct(invalidBudget);
    expect(reconstruction.status).toBe("interrupted");
    expect(reconstruction.resumable).toBe(true);

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    await expect(
      resumeGraph({
        reconstruction,
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    ).rejects.toMatchObject({
      code: "graph_not_resumable",
      planId: PLAN_ID,
    });
    expect(calls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("stops admissions and cancels in-flight children when the lock is lost", async () => {
    const pair = NODES.slice(0, 2);
    const prior = new GraphRecords().planStarted(pair).records;
    let lockHeld = true;
    const appended: GraphRecord[] = [];
    let childAborted = false;
    const { executor, calls } = executorOf({
      a: (input) => {
        lockHeld = false;
        return new Promise((resolve) => {
          input.signal.addEventListener(
            "abort",
            () => {
              childAborted = true;
              resolve({
                envelope: { status: "cancelled", error: "aborted" },
                usage: emptyUsage(),
              });
            },
            { once: true },
          );
        });
      },
    });

    await expect(
      resumeGraph({
        reconstruction: reconstruct(prior),
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        clock: new ResumeClock(),
        lock: { verify: async () => lockHeld },
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    ).rejects.toBeInstanceOf(RunLockLostError);

    expect(calls.map((call) => call.nodeId)).toEqual(["a"]);
    expect(childAborted).toBe(true);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_ready",
      "node_started",
    ]);
    expect(afterType(appended, "graph_finished")).toEqual([]);
    expect(afterType(appended, "node_finished")).toEqual([]);
    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip).toMatchObject({
      status: "interrupted",
      graphAttempt: 2,
      resumable: true,
    });
    expect(roundTrip.nodes?.map((node) => node.status)).toEqual([
      "interrupted",
      "interrupted",
    ]);
  });

  it("cancels an in-flight child when the lock is lost while waiting", async () => {
    const single = [NODES[0] as PlanStartedNode];
    const prior = new GraphRecords().planStarted(single).records;
    let lockHeld = true;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let childAborted = false;
    const appended: GraphRecord[] = [];
    const { executor } = executorOf({
      a: (input) => {
        markStarted();
        return new Promise((resolve) => {
          input.signal.addEventListener(
            "abort",
            () => {
              childAborted = true;
              resolve({
                envelope: { status: "cancelled", error: "aborted" },
                usage: emptyUsage(),
              });
            },
            { once: true },
          );
        });
      },
    });

    const running = resumeGraph({
      reconstruction: reconstruct(prior),
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      lock: { verify: async () => lockHeld },
      recordSink: async (record) => {
        appended.push(record);
      },
    });
    await started;
    lockHeld = false;

    await expect(running).rejects.toBeInstanceOf(RunLockLostError);
    expect(childAborted).toBe(true);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_started",
    ]);
    expect(afterType(appended, "graph_finished")).toEqual([]);
    expect(afterType(appended, "node_finished")).toEqual([]);
  });

  it("verifies the lock before finalization and writes no graph_finished", async () => {
    const single = [NODES[0] as PlanStartedNode];
    const prior = new GraphRecords().planStarted(single).records;
    let lockHeld = true;
    const appended: GraphRecord[] = [];
    const { executor } = executorOf({
      a: () => {
        lockHeld = false;
        return completed("a", USAGE_A);
      },
    });

    await expect(
      resumeGraph({
        reconstruction: reconstruct(prior),
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        clock: new ResumeClock(),
        lock: { verify: async () => lockHeld },
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    ).rejects.toBeInstanceOf(RunLockLostError);

    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_started",
      "node_finished",
    ]);
    expect(afterType(appended, "graph_finished")).toEqual([]);
    const roundTrip = reconstruct([...prior, ...appended]);
    expect(roundTrip).toMatchObject({
      status: "interrupted",
      graphAttempt: 2,
      resumable: true,
    });
    expect(roundTrip.nodes?.[0]?.status).toBe("completed");
  });

  it("refuses to open an attempt when the lock is already lost", async () => {
    const prior = new GraphRecords().planStarted([
      NODES[0] as PlanStartedNode,
    ]).records;
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    await expect(
      resumeGraph({
        reconstruction: reconstruct(prior),
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        lock: { verify: async () => false },
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    ).rejects.toBeInstanceOf(RunLockLostError);
    expect(calls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("refuses fractional recorded usage with a stable refusal", async () => {
    const prior = new GraphRecords()
      .planStarted([NODES[0] as PlanStartedNode])
      .nodeStarted("a", 1)
      .nodeFinished("a", 1, "completed", {
        usage: { inputTokens: 1.5, outputTokens: 0, totalTokens: 1.5 },
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 100,
      }).records;
    const reconstruction = reconstruct(prior);
    expect(reconstruction.status).toBe("interrupted");

    const appended: GraphRecord[] = [];
    const { executor, calls } = executorOf({});

    await expect(
      resumeGraph({
        reconstruction,
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
        recordSink: async (record) => {
          appended.push(record);
        },
      }),
    ).rejects.toBeInstanceOf(GraphResumeError);
    expect(calls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("refuses an unsupported record version", async () => {
    const unsupported = [
      {
        type: "plan_started",
        recordVersion: 2,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 1,
      },
    ] as unknown as GraphRecord[];
    const reconstruction = reconstruct(unsupported);
    expect(reconstruction.status).toBe("unsupported");
    const { executor, calls } = executorOf({});

    await expect(
      resumeGraph({
        reconstruction,
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
      }),
    ).rejects.toMatchObject({
      code: "record_schema_unsupported",
      planId: PLAN_ID,
    });
    expect(calls).toEqual([]);
  });

  it("regenerates the dependency digest from reconstructed facts on resume (DG-03)", async () => {
    const nodes: PlanStartedNode[] = [
      {
        id: "scan",
        type: "explore",
        dependsOn: [],
        prompt: "Scan prompt.",
      },
      {
        id: "report",
        type: "reviewer",
        dependsOn: ["scan"],
        prompt: "Report prompt.",
      },
    ];
    const envelope = {
      status: "completed" as const,
      summary: "scan done",
      findings: ["scan finding"],
      files_touched: ["src/scan.ts"],
      next_steps: ["scan next"],
    };
    const prior = new GraphRecords()
      .planStarted(nodes)
      .nodeStarted("scan", 1)
      .nodeFinished("scan", 1, "completed", {
        usage: USAGE_A,
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 1_234,
        transcriptPath: "transcripts/scan.jsonl",
        envelope,
      }).records;
    const reconstruction = reconstruct(prior);
    const { executor, calls } = executorOf({
      report: () => completed("reported", USAGE_B),
    });

    const result = await resumeGraph({
      reconstruction,
      executor,
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new ResumeClock(),
      recordSink: async () => undefined,
    });

    expect(result.status).toBe("completed");
    expect(calls.map((call) => call.nodeId)).toEqual(["report"]);
    const expected = projectDependencyDigest([
      {
        id: "scan",
        type: "explore",
        status: "completed",
        applyStatus: "not_applicable",
        envelope,
      },
    ]);
    expect(calls[0]?.prompt).toBe(`Report prompt.\n\n${expected}`);
    expect(calls[0]?.prompt).not.toContain("scan next");
  });
});

function afterType(
  records: readonly GraphRecord[],
  type: GraphRecord["type"],
): GraphRecord[] {
  return records.filter((record) => record.type === type);
}
