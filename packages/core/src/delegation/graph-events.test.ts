import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../events.js";
import { RunLockLostError } from "../run-lock.js";
import type { Usage } from "../types.js";
import { emptyUsage } from "../usage.js";
import { type GraphClock, runGraph } from "./graph-engine.js";
import {
  EVENT_ERROR_MESSAGE_CODE_POINTS,
  type GraphLifecycleEvent,
  graphNodeMetadata,
  NODE_FINISHED_SUMMARY_CODE_POINTS,
  projectGraphRecordEvent,
} from "./graph-events.js";
import { createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
} from "./node-executor.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import { SessionNotDurableError } from "./recorder.js";
import type { GraphRecord, GraphRecordBody } from "./records.js";
import { resumeGraph } from "./resume.js";
import { DelegationRuntime } from "./runtime.js";
import { openGate } from "./test-support.js";
import { codePointLength } from "./text.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const SESSION_ID = "session_1";

class StepClock implements GraphClock {
  private millis = Date.parse("2026-12-18T00:00:00.000Z");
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

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 18, 0, 0, seconds)).toISOString();
}

function planOf(
  nodes: Array<{
    id: string;
    type?: "explore" | "reviewer" | "planner" | "implementer";
    dependsOn?: string[];
    prompt?: string;
  }>,
) {
  return createAcceptedPlan({
    planId: PLAN_ID,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type ?? "explore",
      prompt: node.prompt ?? `Work on ${node.id}.`,
      dependsOn: node.dependsOn ?? [],
    })),
  });
}

function completed(summary = "done"): DelegationExecutionFacts {
  return {
    envelope: {
      status: "completed",
      summary,
      findings: [`${summary} finding`],
    },
    usage: USAGE,
  };
}

function executorOf(
  handler: (
    nodeId: string,
    attempt: number,
  ) => DelegationExecutionFacts | Promise<DelegationExecutionFacts>,
): NodeExecutor {
  return {
    async execute(input) {
      return await handler(input.nodeId, input.attempt);
    },
  };
}

function stamped(
  seq: number,
  body: GraphRecordBody,
  overrides: { graphAttempt?: number; planId?: string } = {},
): GraphRecord {
  return {
    recordVersion: 1,
    planId: overrides.planId ?? PLAN_ID,
    graphAttempt: overrides.graphAttempt ?? 2,
    graphSeq: seq,
    at: at(seq),
    ...body,
  } as GraphRecord;
}

describe("graph lifecycle events", () => {
  it("EV-01 emits one event per committed record with the same stamp and graph_result last", async () => {
    const records: GraphRecord[] = [];
    const events: AgentEvent[] = [];
    const result = await runGraph({
      plan: planOf([
        { id: "scan", prompt: "Scan secret prompt." },
        {
          id: "report",
          type: "reviewer",
          dependsOn: ["scan"],
          prompt: "Report secret prompt.",
        },
      ]),
      executor: executorOf((nodeId, attempt) => ({
        ...completed(`${nodeId} done`),
        transcriptPath: `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/${nodeId}/attempt-${attempt}.jsonl`,
      })),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      recordSink: async (record) => {
        records.push(record);
      },
      emit: (event) => events.push(event),
    });

    const lifecycle = events.filter(
      (event): event is GraphLifecycleEvent =>
        event.type !== "graph_result" &&
        ![
          "text_delta",
          "tool_call_start",
          "tool_call_end",
          "tool_result",
          "usage",
          "todo_updated",
          "checkpoint_created",
          "approval_requested",
          "approval_resolved",
          "subagent_event",
          "compaction",
          "error",
          "done",
        ].includes(event.type),
    );
    expect(records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "graph_started",
      "node_ready",
      "node_started",
      "node_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
      "graph_result",
    ]);
    expect(lifecycle).toHaveLength(records.length);
    for (const [index, record] of records.entries()) {
      const event = lifecycle[index];
      expect(event).toMatchObject({
        planId: record.planId,
        graphAttempt: record.graphAttempt,
        graphSeq: record.graphSeq,
        at: record.at,
      });
      expect(event?.graphSeq).toBe(index + 1);
    }
    expect(
      events.map((event) => ("graphSeq" in event ? event.graphSeq : null)),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, null]);

    const started = lifecycle[0];
    expect(started).toEqual({
      type: "graph_started",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 1,
      at: records[0]?.at,
      protocolVersion: 1,
      nodeIds: ["scan", "report"],
      nodeCount: 2,
      nodes: [
        { id: "scan", type: "explore", dependsOn: [] },
        { id: "report", type: "reviewer", dependsOn: ["scan"] },
      ],
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      permissionMode: "ask",
    });
    expect(JSON.stringify(started)).not.toContain("secret prompt");
    expect(JSON.stringify(events)).not.toContain("secret prompt");

    expect(lifecycle[1]).toMatchObject({
      type: "node_ready",
      nodeId: "scan",
      attempt: 1,
      dependencyIds: [],
    });
    expect(lifecycle[4]).toMatchObject({
      type: "node_ready",
      nodeId: "report",
      attempt: 1,
      dependencyIds: ["scan"],
    });
    expect(lifecycle[3]).toMatchObject({
      type: "node_finished",
      nodeId: "scan",
      status: "completed",
      transcriptPath: `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/scan/attempt-1.jsonl`,
      summary: "scan done",
      usage: USAGE,
    });
    expect(lifecycle[3]).not.toHaveProperty("findings");
    expect(lifecycle[7]).toMatchObject({
      type: "graph_finished",
      status: "completed",
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    });

    const graphResult = events.at(-1);
    expect(graphResult).toMatchObject({
      type: "graph_result",
      planId: PLAN_ID,
      result,
    });
    expect(graphResult).not.toHaveProperty("graphSeq");
    if (graphResult?.type === "graph_result") {
      expect(graphResult.report).toMatchObject({
        planId: PLAN_ID,
        graphAttempt: 1,
        status: "completed",
      });
      expect(graphResult.result).toEqual(result);
    }
  });

  it("EV-02 emits graph_rejected only for recorded validation/preflight rejections", async () => {
    const events: unknown[] = [];
    const runtime = new DelegationRuntime({ depth: 0 });
    const errors = [
      { code: "plan_empty" as const, message: "Plan has no nodes." },
    ];

    const recorded = await runtime.recordPlanRejection(
      PLAN_ID,
      "validation",
      errors,
      (event) => events.push(event),
    );

    expect(recorded).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "graph_rejected",
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 1,
      stage: "validation",
      errors,
    });
    expect(Number.isNaN(Date.parse((events[0] as { at: string }).at))).toBe(
      false,
    );

    const sunkEvents: unknown[] = [];
    const sunkRecords: GraphRecord[] = [];
    const sunk = new DelegationRuntime({
      depth: 0,
      recordSink: async (record) => {
        await Promise.resolve();
        sunkRecords.push(record);
        // The event fires only after the durable append resolves.
        expect(sunkEvents).toHaveLength(0);
      },
    });
    await sunk.recordPlanRejection(PLAN_ID, "preflight", errors, (event) =>
      sunkEvents.push(event),
    );
    expect(sunkRecords).toHaveLength(1);
    expect(sunkEvents).toHaveLength(1);
    expect(sunkEvents[0]).toMatchObject({
      type: "graph_rejected",
      planId: sunkRecords[0]?.planId,
      graphAttempt: sunkRecords[0]?.graphAttempt,
      graphSeq: sunkRecords[0]?.graphSeq,
      at: sunkRecords[0]?.at,
      stage: "preflight",
    });

    const failedEvents: unknown[] = [];
    const failing = new DelegationRuntime({
      depth: 0,
      recordSink: async () => {
        throw new Error("disk full");
      },
    });
    expect(
      await failing.recordPlanRejection(
        PLAN_ID,
        "validation",
        errors,
        (event) => failedEvents.push(event),
      ),
    ).toBe(false);
    expect(failedEvents).toEqual([]);
  });

  it("EV-03 projects apply events, keeps rollback record-only, and bounds errors", () => {
    const hugeMessage = "m".repeat(1_500);
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-1/apply-1/change.patch`;
    const started = projectGraphRecordEvent(
      stamped(1, {
        type: "apply_started",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        applySequence: 1,
        patchRef,
        preFingerprint: `bl1-${"a".repeat(64)}`,
        approval: { required: false },
      }),
    );
    expect(started).toMatchObject({
      type: "apply_started",
      planId: PLAN_ID,
      graphAttempt: 2,
      graphSeq: 1,
      at: at(1),
      nodeId: "impl",
      applyAttempt: 1,
      applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
      applySequence: 1,
      patchRef,
    });

    const prepared = projectGraphRecordEvent(
      stamped(2, {
        type: "apply_prepared",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        applySequence: 1,
        preTree: "b".repeat(40),
        preFingerprint: `bl1-${"a".repeat(64)}`,
        mergedTree: "c".repeat(40),
        postFingerprint: `bl1-${"d".repeat(64)}`,
        patchHash: `sha256-${"e".repeat(64)}`,
        filesChanged: 2,
      }),
    );
    expect(prepared).toMatchObject({
      type: "apply_prepared",
      filesChanged: 2,
      mergedTree: "c".repeat(40),
    });

    const finished = projectGraphRecordEvent(
      stamped(3, {
        type: "apply_finished",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        status: "conflict",
        reason: "merge_conflict",
        error: {
          code: "apply_conflict",
          message: hugeMessage,
          details: { conflictPaths: ["src/a.ts"] },
        },
        conflictRef: patchRef.replace("change.patch", "conflict.json"),
        approval: { required: false },
        worktreePreserved: true,
      }),
    );
    expect(finished).toMatchObject({
      type: "apply_finished",
      status: "conflict",
      reason: "merge_conflict",
      conflictRef: patchRef.replace("change.patch", "conflict.json"),
    });
    if (finished?.type === "apply_finished") {
      expect(codePointLength(finished.error?.message ?? "")).toBe(
        EVENT_ERROR_MESSAGE_CODE_POINTS,
      );
      expect(JSON.stringify(finished)).not.toContain("conflictPaths");
      expect(finished.error).not.toHaveProperty("details");
    }

    const recovered = projectGraphRecordEvent(
      stamped(4, {
        type: "apply_recovered",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        status: "pending",
        reason: "apply_interrupted",
        worktreePreserved: true,
      }),
    );
    expect(recovered).toMatchObject({
      type: "apply_recovered",
      nodeId: "impl",
      status: "pending",
      reason: "apply_interrupted",
      worktreePreserved: true,
    });

    const rollback = projectGraphRecordEvent(
      stamped(5, {
        type: "apply_rollback_finished",
        nodeId: "impl",
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        rollbackId: "rollback_0123456789ABCDEFGHJKMNPQRS",
        status: "rolled_back",
        applySequenceRange: [1, 1],
        startedAt: at(5),
        finishedAt: at(6),
        reason: "rolled_back",
      }),
    );
    expect(rollback).toBeUndefined();
  });

  it("EV-03 emits additive apply_recovered and graph_resumed events with record stamps", async () => {
    const records: GraphRecord[] = [];
    const events: AgentEvent[] = [];
    const result = await runGraph({
      plan: planOf([{ id: "impl", type: "implementer" }]),
      executor: executorOf(() => {
        throw new Error("node must not run");
      }),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "worktree",
      applyMode: "pending",
      clock: new StepClock(),
      gate: openGate(),
      recordSink: async (record) => {
        records.push(record);
      },
      emit: (event) => events.push(event),
      resume: {
        priorGraphAttempt: 1,
        resumeAction: "continue",
        nextGraphSeq: 4,
        priorUsage: emptyUsage(),
        seed: {
          nodes: [
            {
              id: "impl",
              status: "completed",
              attempt: 1,
              started: true,
              usage: emptyUsage(),
              timings: { startedAt: at(1), finishedAt: at(2), durationMs: 10 },
              transcriptPath: null,
              applyStatus: "applied",
              applyError: null,
              applyConflictRef: null,
              envelope: { status: "completed", summary: "done" },
              error: null,
            },
          ],
        },
        applyRecoveries: [
          {
            nodeId: "impl",
            status: "applied",
            error: null,
            conflictRef: null,
            record: {
              type: "apply_recovered",
              nodeId: "impl",
              attempt: 1,
              applyAttempt: 1,
              applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
              status: "applied",
              reason: "post_fingerprint",
            },
          },
        ],
      },
    });

    expect(result.status).toBe("completed");
    expect(records.map((record) => record.type)).toEqual([
      "graph_resumed",
      "apply_recovered",
      "graph_finished",
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "graph_resumed",
      "apply_recovered",
      "graph_finished",
      "graph_result",
    ]);
    for (const [index, record] of records.entries()) {
      expect(events[index]).toMatchObject({
        planId: record.planId,
        graphAttempt: 2,
        graphSeq: record.graphSeq,
        at: record.at,
      });
      expect(record.graphSeq).toBe(index + 4);
    }
    expect(events[1]).toMatchObject({
      type: "apply_recovered",
      nodeId: "impl",
      status: "applied",
      reason: "post_fingerprint",
    });
    expect(events[0]).toMatchObject({
      type: "graph_resumed",
      nodes: [{ id: "impl", type: "implementer", dependsOn: [] }],
    });
  });

  it("EV-04 sequences contiguous events without a sink and bounds node summary and error", async () => {
    const events: Array<{
      type: string;
      graphSeq?: number;
      [key: string]: unknown;
    }> = [];
    const result = await runGraph({
      plan: planOf([{ id: "ok" }, { id: "bad", dependsOn: ["ok"] }]),
      executor: executorOf(async (nodeId) => {
        if (nodeId === "ok") {
          return {
            envelope: {
              status: "completed",
              summary: "s".repeat(1_500),
              findings: ["secret-finding"],
            },
            usage: USAGE,
          };
        }
        return {
          envelope: { status: "error", error: "e".repeat(1_500) },
          usage: USAGE,
          failure: { code: "subagent_error", message: "x".repeat(1_500) },
        };
      }),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      emit: (event) => events.push(event as (typeof events)[number]),
    });

    expect(result.status).toBe("partial");
    expect(result).not.toHaveProperty("transcriptIndexPath");
    expect(events.map((event) => event.type)).toEqual([
      "graph_started",
      "node_ready",
      "node_started",
      "node_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
      "graph_result",
    ]);
    expect(
      events
        .filter((event) => event.type !== "graph_result")
        .map((event) => event.graphSeq),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(events.at(-1)).not.toHaveProperty("graphSeq");

    const finishedEvents = events.filter(
      (event) => event.type === "node_finished",
    );
    const okEvent = finishedEvents.find((event) => event.nodeId === "ok");
    expect(codePointLength(String(okEvent?.summary))).toBe(
      NODE_FINISHED_SUMMARY_CODE_POINTS,
    );
    expect(okEvent).not.toHaveProperty("findings");
    const badEvent = finishedEvents.find((event) => event.nodeId === "bad");
    const badError = badEvent?.error as { code: string; message: string };
    expect(badError.code).toBe("subagent_error");
    expect(codePointLength(badError.message)).toBe(
      EVENT_ERROR_MESSAGE_CODE_POINTS,
    );
    expect(
      JSON.stringify(events.filter((event) => event.type !== "graph_result")),
    ).not.toContain("secret-finding");
  });

  it("EV-08 continues graphSeq on resume, starts with graph_resumed, and never emits graph_interrupted live", async () => {
    const prior: GraphRecord[] = [
      stamped(
        1,
        {
          type: "plan_started",
          protocolVersion: 1,
          permissionMode: "ask",
          isolationMode: "none",
          budgets: { tokens: 500_000, timeMs: 1_800_000 },
          nodes: [
            { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
            {
              id: "report",
              type: "reviewer",
              dependsOn: ["scan"],
              prompt: "Report.",
            },
          ],
        },
        { graphAttempt: 1 },
      ),
      stamped(
        2,
        {
          type: "node_started",
          nodeId: "scan",
          attempt: 1,
          subagentType: "explore",
          kind: "read-only",
          resumed: false,
          startedAt: at(2),
        },
        { graphAttempt: 1 },
      ),
      stamped(
        3,
        {
          type: "node_finished",
          nodeId: "scan",
          attempt: 1,
          status: "completed",
          usage: USAGE,
          startedAt: at(2),
          finishedAt: at(3),
          durationMs: 1_000,
        },
        { graphAttempt: 1 },
      ),
      stamped(
        4,
        {
          type: "node_started",
          nodeId: "report",
          attempt: 1,
          subagentType: "reviewer",
          kind: "read-only",
          resumed: false,
          startedAt: at(4),
        },
        { graphAttempt: 1 },
      ),
    ];
    const scan = scanDelegationRecords(
      prior.map((record) => JSON.stringify(record)).join("\n"),
    );
    const reconstructed = reconstructGraph(scan.records, PLAN_ID);
    expect(reconstructed.status).toBe("interrupted");

    const records = [...prior];
    const events: unknown[] = [];
    const result = await resumeGraph({
      reconstruction: reconstructed,
      executor: executorOf((nodeId) => ({
        ...completed(`${nodeId} done`),
        transcriptPath: `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/${nodeId}/attempt-2.jsonl`,
      })),
      gate: openGate(),
      signal: new AbortController().signal,
      clock: new StepClock(),
      recordSink: async (record) => {
        records.push(record);
      },
      emit: (event) => events.push(event),
    });

    expect(result.status).toBe("completed");
    expect(events[0]).toMatchObject({
      type: "graph_resumed",
      planId: PLAN_ID,
      graphAttempt: 2,
      graphSeq: 5,
      priorGraphAttempt: 1,
      resumeAction: "continue",
      nodeIds: ["scan", "report"],
      nodeCount: 2,
      nodes: [
        { id: "scan", type: "explore", dependsOn: [] },
        { id: "report", type: "reviewer", dependsOn: ["scan"] },
      ],
    });
    expect(JSON.stringify(events[0])).not.toContain("Scan.");
    const lifecycle = events.slice(0, -1) as GraphLifecycleEvent[];
    expect(lifecycle.map((event) => event.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(lifecycle.map((event) => event.graphSeq)).toEqual([5, 6, 7, 8, 9]);
    expect(lifecycle.every((event) => event.graphAttempt === 2)).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "graph_result",
      planId: PLAN_ID,
      result,
    });
    expect(
      events.some(
        (event) => (event as { type: string }).type === "graph_interrupted",
      ),
    ).toBe(false);
    const appended = records.slice(prior.length);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    for (const [index, record] of appended.entries()) {
      expect(lifecycle[index]).toMatchObject({
        planId: record.planId,
        graphAttempt: record.graphAttempt,
        graphSeq: record.graphSeq,
        at: record.at,
      });
    }
    expect(appended[0]).toMatchObject({
      type: "graph_resumed",
      nodes: [
        { id: "scan", type: "explore", dependsOn: [] },
        { id: "report", type: "reviewer", dependsOn: ["scan"] },
      ],
    });
    const resumedRecord = appended[0];
    if (resumedRecord?.type === "graph_resumed") {
      expect(projectGraphRecordEvent(resumedRecord)).toMatchObject({
        type: "graph_resumed",
        nodes: [
          { id: "scan", type: "explore", dependsOn: [] },
          { id: "report", type: "reviewer", dependsOn: ["scan"] },
        ],
        nodeIds: ["scan", "report"],
        nodeCount: 2,
      });
    } else {
      throw new Error("expected a graph_resumed record");
    }
  });

  it("EV-03 projects node_finished budget facts when a budget is exhausted", async () => {
    const records: GraphRecord[] = [];
    const events: AgentEvent[] = [];
    await runGraph({
      plan: planOf([{ id: "only" }]),
      executor: executorOf(() => ({
        envelope: {
          status: "budget_exceeded",
          summary: "partial",
          findings: [],
        },
        usage: USAGE,
        budgetExceededBy: "tokens",
      })),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      nodeAllowance: { maxTokens: 100, timeoutMs: 1_000 },
      recordSink: async (record) => {
        records.push(record);
      },
      emit: (event) => events.push(event),
    });

    const finishedRecord = records.find(
      (record) => record.type === "node_finished",
    );
    expect(finishedRecord).toMatchObject({
      type: "node_finished",
      status: "budget_exceeded",
      reason: "node_tokens",
      budget: { kind: "tokens", limit: 100, observed: 15 },
    });
    const finishedEvent = events.find(
      (event) => event.type === "node_finished",
    );
    expect(finishedEvent).toMatchObject({
      type: "node_finished",
      budget: { kind: "tokens", limit: 100, observed: 15 },
    });
  });

  it("EV-08 publishes no event for a failed append or an interrupted run", async () => {
    const failedEvents: unknown[] = [];
    const failedRecords: GraphRecord[] = [];
    await expect(
      runGraph({
        plan: planOf([{ id: "only" }]),
        executor: executorOf(() => completed("only")),
        signal: new AbortController().signal,
        permissionMode: "ask",
        isolationMode: "none",
        clock: new StepClock(),
        gate: openGate(),
        recordSink: async (record) => {
          failedRecords.push(record);
          if (record.type === "node_started") {
            throw new Error("disk full");
          }
        },
        emit: (event) => failedEvents.push(event),
      }),
    ).rejects.toBeInstanceOf(SessionNotDurableError);
    expect(failedRecords.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
    ]);
    expect(
      (failedEvents as Array<{ type: string }>).map((event) => event.type),
    ).toEqual(["graph_started", "node_ready"]);

    const interruptedEvents: unknown[] = [];
    let lost = false;
    await expect(
      runGraph({
        plan: planOf([{ id: "only" }]),
        executor: executorOf(() => {
          lost = true;
          return completed("only");
        }),
        signal: new AbortController().signal,
        permissionMode: "ask",
        isolationMode: "none",
        clock: new StepClock(),
        gate: openGate(),
        lock: { verify: async () => !lost },
        recordSink: async () => undefined,
        emit: (event) => interruptedEvents.push(event),
      }),
    ).rejects.toBeInstanceOf(RunLockLostError);
    const interruptedTypes = (interruptedEvents as Array<{ type: string }>).map(
      (event) => event.type,
    );
    expect(interruptedTypes).not.toContain("graph_finished");
    expect(interruptedTypes).not.toContain("graph_result");
    expect(interruptedTypes).not.toContain("graph_interrupted");
    expect(interruptedTypes).toEqual([
      "graph_started",
      "node_ready",
      "node_started",
      "node_finished",
    ]);
  });
});

describe("graph event projection property", () => {
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return state;
    };
  }

  function sampleBody(next: () => number): GraphRecordBody {
    const kind = next() % 8;
    const prompt = `secret-prompt-${next()}`;
    const summary = "s".repeat(1_100 + (next() % 50));
    const errorMessage = "e".repeat(1_100 + (next() % 50));
    switch (kind) {
      case 0:
        return {
          type: "plan_started",
          protocolVersion: 1,
          permissionMode: "ask",
          isolationMode: "none",
          budgets: { tokens: 1_000, timeMs: 1_000 },
          nodes: [
            {
              id: "scan",
              type: "explore",
              dependsOn: [],
              prompt,
            },
            {
              id: "report",
              type: "reviewer",
              dependsOn: ["scan"],
              prompt,
            },
          ],
        };
      case 1:
        return {
          type: "node_ready",
          nodeId: "scan",
          attempt: 1,
          dependencyIds: [],
        };
      case 2:
        return {
          type: "node_started",
          nodeId: "scan",
          attempt: 1,
          subagentType: "explore",
          kind: "read-only",
          resumed: false,
          startedAt: at(1),
        };
      case 3:
        return {
          type: "node_finished",
          nodeId: "scan",
          attempt: 1,
          status: "completed",
          usage: USAGE,
          startedAt: at(1),
          finishedAt: at(2),
          durationMs: 1_000,
          transcriptPath: `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/scan/attempt-1.jsonl`,
          envelope: {
            status: "completed",
            summary,
            findings: [prompt],
            files_touched: [prompt],
            next_steps: [prompt],
          },
          error: { code: "subagent_error", message: errorMessage },
        };
      case 4:
        return {
          type: "apply_started",
          nodeId: "impl",
          attempt: 1,
          applyAttempt: 1,
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          applySequence: 1,
          patchRef: "patch",
          preFingerprint: `bl1-${"a".repeat(64)}`,
          approval: { required: false },
        };
      case 5:
        return {
          type: "apply_finished",
          nodeId: "impl",
          attempt: 1,
          applyAttempt: 1,
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          status: "failed",
          reason: "io_error",
          error: {
            code: "apply_failed",
            message: errorMessage,
            details: { secret: prompt },
          },
          conflictRef: null,
          approval: { required: false },
          worktreePreserved: true,
        };
      case 6:
        return {
          type: "apply_rollback_finished",
          nodeId: "impl",
          applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
          rollbackId: "rollback_0123456789ABCDEFGHJKMNPQRS",
          status: "rolled_back",
          applySequenceRange: [1, 1],
          startedAt: at(1),
          finishedAt: at(2),
          reason: "rolled_back",
        };
      default:
        return {
          type: "graph_finished",
          status: "completed",
          counts: {
            total: 1,
            nodes: {
              pending: 0,
              ready: 0,
              running: 0,
              completed: 1,
              failed: 0,
              blocked: 0,
              cancelled: 0,
              budget_exceeded: 0,
              interrupted: 0,
            },
            apply: {
              not_applicable: 1,
              pending: 0,
              running: 0,
              applied: 0,
              conflict: 0,
              failed: 0,
              skipped: 0,
            },
          },
          usage: USAGE,
          startedAt: at(1),
          finishedAt: at(2),
          durationMs: 1_000,
          summary,
        };
    }
  }

  it("EV-07 projects contiguous, bounded, prompt-free events for seeded records", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const next = seeded(seed);
      const records = Array.from({ length: 6 }, (_, index) =>
        stamped(index + 1, sampleBody(next)),
      );
      const events = records.flatMap((record) => {
        const event = projectGraphRecordEvent(record, {
          nodes: [
            { id: "scan", type: "explore", dependsOn: [] },
            { id: "report", type: "reviewer", dependsOn: ["scan"] },
          ],
        });
        return event === undefined ? [] : [event];
      });
      expect(events.length).toBeLessThanOrEqual(records.length);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("secret-prompt");
      expect(serialized).not.toContain("secret");
      expect(serialized).not.toContain('"findings"');
      expect(serialized).not.toContain('"files_touched"');
      expect(serialized).not.toContain('"next_steps"');
      for (const [index, event] of events.entries()) {
        expect(event.graphSeq).toBeLessThanOrEqual(records.length);
        expect(event.graphSeq).toBeGreaterThanOrEqual(1);
        if (event.type === "node_finished") {
          expect(codePointLength(event.summary ?? "")).toBeLessThanOrEqual(
            NODE_FINISHED_SUMMARY_CODE_POINTS,
          );
          if (event.error !== undefined) {
            expect(codePointLength(event.error.message)).toBeLessThanOrEqual(
              EVENT_ERROR_MESSAGE_CODE_POINTS,
            );
          }
        }
        if (event.type === "apply_finished" && event.error !== undefined) {
          expect(codePointLength(event.error.message)).toBeLessThanOrEqual(
            EVENT_ERROR_MESSAGE_CODE_POINTS,
          );
          expect(event.error).not.toHaveProperty("details");
        }
        if (event.type === "graph_resumed") {
          expect(event.nodes).toEqual([
            { id: "scan", type: "explore", dependsOn: [] },
            { id: "report", type: "reviewer", dependsOn: ["scan"] },
          ]);
        }
        expect(event.graphSeq).toBe(records[event.graphSeq - 1]?.graphSeq);
        expect(event.planId).toBe(PLAN_ID);
        expect(event.graphAttempt).toBe(2);
        expect(event.at).toBe(at(event.graphSeq));
        const before = events[index - 1];
        if (before !== undefined) {
          expect(event.graphSeq).toBeGreaterThan(before.graphSeq);
        }
      }
    }
  });

  it("EV-07 reconstructs old and node_ready-bearing sessions with intact continuity", () => {
    const baseRecords: GraphRecord[] = [
      stamped(
        1,
        {
          type: "plan_started",
          protocolVersion: 1,
          permissionMode: "ask",
          isolationMode: "none",
          budgets: { tokens: 500_000, timeMs: 1_800_000 },
          nodes: [
            { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
            {
              id: "report",
              type: "reviewer",
              dependsOn: ["scan"],
              prompt: "Report.",
            },
          ],
        },
        { graphAttempt: 1 },
      ),
    ];
    const withReady: GraphRecord[] = [
      baseRecords[0] as GraphRecord,
      stamped(
        2,
        {
          type: "node_ready",
          nodeId: "scan",
          attempt: 1,
          dependencyIds: [],
        },
        { graphAttempt: 1 },
      ),
      stamped(
        3,
        {
          type: "node_started",
          nodeId: "scan",
          attempt: 1,
          subagentType: "explore",
          kind: "read-only",
          resumed: false,
          startedAt: at(3),
        },
        { graphAttempt: 1 },
      ),
      stamped(
        4,
        {
          type: "node_finished",
          nodeId: "scan",
          attempt: 1,
          status: "completed",
          usage: USAGE,
          startedAt: at(3),
          finishedAt: at(4),
          durationMs: 1_000,
        },
        { graphAttempt: 1 },
      ),
    ];
    const oldScan = scanDelegationRecords(
      baseRecords.map((record) => JSON.stringify(record)).join("\n"),
    );
    const newScan = scanDelegationRecords(
      withReady.map((record) => JSON.stringify(record)).join("\n"),
    );
    expect(newScan.warnings).toEqual([]);
    expect(newScan.records[1]).toMatchObject({
      ignored: true,
      type: "node_ready",
      graphSeq: 2,
    });
    const oldGraph = reconstructGraph(oldScan.records, PLAN_ID);
    const newGraph = reconstructGraph(newScan.records, PLAN_ID);
    expect(newGraph.status).toBe("interrupted");
    expect(newGraph.resumable).toBe(true);
    expect(newGraph.graphAttempt).toBe(1);
    expect(newGraph.nextGraphSeq).toBe(5);
    expect(newGraph.nodes?.[0]).toMatchObject({
      id: "scan",
      status: "completed",
      attempt: 1,
    });
    expect(oldGraph.status).toBe("interrupted");
    expect(newGraph.nodes?.map((node) => node.id)).toEqual(["scan", "report"]);
    expect(newGraph.nodes?.[0]?.usage).toEqual(USAGE);
  });

  it("EV-07 keeps seeded engine event/record projection aligned and stops lifecycle events at graph_finished", async () => {
    for (let seed = 1; seed <= 24; seed += 1) {
      const next = seeded(seed * 97 + 13);
      const nodeCount = 1 + (next() % 4);
      const nodeSpecs = Array.from({ length: nodeCount }, (_, index) => {
        const id = `n${index}`;
        const dependsOn = Array.from(
          { length: index },
          (_, prior) => `n${prior}`,
        ).filter(() => next() % 3 === 0);
        return {
          id,
          type: next() % 5 === 0 ? ("reviewer" as const) : ("explore" as const),
          dependsOn,
          prompt: `Work on ${id}.`,
        };
      });
      const outcomes = new Map(
        nodeSpecs.map((node) => [
          node.id,
          next() % 4 === 0 ? "failed" : "completed",
        ]),
      );
      const plan = createAcceptedPlan({ planId: PLAN_ID, nodes: nodeSpecs });
      const records: GraphRecord[] = [];
      const events: AgentEvent[] = [];
      const result = await runGraph({
        plan,
        executor: executorOf((nodeId) =>
          outcomes.get(nodeId) === "failed"
            ? {
                envelope: { status: "error", error: "boom" },
                usage: USAGE,
                failure: { code: "subagent_error", message: "boom" },
              }
            : {
                ...completed(nodeId),
                transcriptPath: `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/${nodeId}/attempt-1.jsonl`,
              },
        ),
        signal: new AbortController().signal,
        permissionMode: "ask",
        isolationMode: "none",
        clock: new StepClock(),
        gate: openGate(),
        recordSink: async (record) => {
          records.push(record);
        },
        emit: (event) => events.push(event),
      });

      const projected = records.map((record) =>
        projectGraphRecordEvent(record, {
          nodes: graphNodeMetadata(plan.nodes),
        }),
      );
      expect(events.slice(0, -1)).toEqual(projected);
      expect(events.at(-1)).toMatchObject({
        type: "graph_result",
        planId: PLAN_ID,
        result,
      });
      expect(records.map((record) => record.graphSeq)).toEqual(
        records.map((_, index) => index + 1),
      );
      expect(records.at(-1)?.type).toBe("graph_finished");
      expect(events.at(-2)?.type).toBe("graph_finished");
      const graphFinishedIndex = events.findIndex(
        (event) => event.type === "graph_finished",
      );
      expect(graphFinishedIndex).toBeGreaterThanOrEqual(0);
      expect(
        events.slice(graphFinishedIndex + 1).map((event) => event.type),
      ).toEqual(["graph_result"]);
      expect(
        events.filter(
          (event) =>
            event.type === "graph_finished" || event.type === "graph_result",
        ),
      ).toHaveLength(2);
    }
  });
});
