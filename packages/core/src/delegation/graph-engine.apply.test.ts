import { describe, expect, it } from "vitest";
import type {
  ApprovalRequest,
  ApprovalResolution,
  Approver,
} from "../approval.js";
import type { CheckpointOutcome } from "../checkpoint.js";
import type { AgentEvent } from "../events.js";
import type { RunCheckpoint } from "../execution-context.js";
import type { Usage } from "../types.js";
import type {
  ApplyExecuteInput,
  ApplyExecutionResult,
  ApplyPreparation,
  ApplyPreparedInfo,
  ApplyPrepareInput,
  ApplyPreStartRecorded,
  ApplyPreStartRecordInput,
  ApplyService,
} from "./apply-service.js";
import {
  type GraphApplyRuntime,
  type GraphClock,
  runGraph,
} from "./graph-engine.js";
import type { GraphReport } from "./graph-report.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
  NodeIsolation,
} from "./node-executor.js";
import type { GraphRecord, NodeWorktreeFacts } from "./records.js";
import { countingGate, openGate, settleTasks } from "./test-support.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const TREE = "b".repeat(40);
const POST_TREE = "c".repeat(40);
const FINGERPRINT = `bl1-${"a".repeat(64)}`;
const POST_FINGERPRINT = `bl1-${"d".repeat(64)}`;
const PATCH_HASH = `sha256-${"e".repeat(64)}`;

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

function planOf(
  nodes: Array<{
    id: string;
    type?: "explore" | "reviewer" | "implementer";
    dependsOn?: string[];
  }>,
): AcceptedPlan {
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
  handlers: Record<
    string,
    () => Promise<DelegationExecutionFacts> | DelegationExecutionFacts
  >,
) {
  const started: string[] = [];
  const executor: NodeExecutor = {
    async execute(input) {
      started.push(input.nodeId);
      const handler = handlers[input.nodeId];
      if (!handler) {
        throw new Error(`No handler for node "${input.nodeId}".`);
      }
      return await handler();
    },
  };
  return { executor, started };
}

function recordSink() {
  const records: GraphRecord[] = [];
  return {
    records,
    sink: async (record: GraphRecord): Promise<void> => {
      records.push(record);
    },
  };
}

interface FakeIsolationOptions {
  cleanup?: (
    input: NodeExecutionInput,
    worktree: NodeWorktreeFacts,
  ) => Promise<{ worktreePreserved: boolean; warnings?: readonly string[] }>;
}

function fakeIsolation(options: FakeIsolationOptions = {}) {
  const cleaned: string[] = [];
  const finalized: string[] = [];
  const isolation: NodeIsolation = {
    async prepare(input) {
      if (input.type !== "implementer") {
        return undefined;
      }
      return {
        worktree: {
          path: worktreePath(input),
          nodeBaselineTree: TREE,
          baselineFingerprint: FINGERPRINT,
        },
        executionRoot: `/wt/${input.nodeId}`,
      };
    },
    async finalize(input) {
      finalized.push(input.input.nodeId);
      return {
        worktreePreserved: true,
        transcriptPath: `.mini-agent/delegation/${input.input.planId}/node-${input.input.nodeId}/attempt-${input.input.attempt}/transcript.jsonl`,
      };
    },
    cleanupApplied: async ({ input, worktree }) => {
      cleaned.push(input.nodeId);
      if (options.cleanup) {
        return await options.cleanup(input, worktree);
      }
      return { worktreePreserved: false };
    },
  };
  return { isolation, cleaned, finalized };
}

function worktreePath(input: NodeExecutionInput): string {
  return `.mini-agent/worktrees/${input.planId}/node-${input.nodeId}/attempt-${input.attempt}`;
}

function readyInfo(input: ApplyPrepareInput): ApplyPreparedInfo {
  return {
    patchRef: `.mini-agent/delegation/${input.identity.planId}/node-${input.identity.nodeId}/attempt-${input.identity.attempt}/apply-${input.identity.applyAttempt}/change.patch`,
    patchHash: PATCH_HASH,
    filesChanged: 1,
    insertions: 1,
    deletions: 0,
    warnings: [],
    baselineFingerprint: input.worktree.baselineFingerprint,
  };
}

function appliedResult(
  input: ApplyExecuteInput,
  baselineFingerprint: string,
): ApplyExecutionResult {
  return {
    status: "applied",
    preTree: TREE,
    preFingerprint: baselineFingerprint,
    postTree: POST_TREE,
    postFingerprint: POST_FINGERPRINT,
    filesChanged: 1,
    patchRef: `.mini-agent/delegation/${input.identity.planId}/node-${input.identity.nodeId}/attempt-${input.identity.attempt}/apply-${input.identity.applyAttempt}/change.patch`,
    manifestRef: `.mini-agent/delegation/${input.identity.planId}/node-${input.identity.nodeId}/attempt-${input.identity.attempt}/apply-${input.identity.applyAttempt}/apply-manifest.json`,
    logRef: `.mini-agent/delegation/${input.identity.planId}/node-${input.identity.nodeId}/attempt-${input.identity.attempt}/apply-${input.identity.applyAttempt}/apply.log`,
    warnings: [],
  };
}

interface FakeApplyHooks {
  prepare?: (
    input: ApplyPrepareInput,
  ) => Promise<ApplyPreparation> | ApplyPreparation;
  execute?: (
    input: ApplyExecuteInput,
    info: ApplyPreparedInfo,
  ) => Promise<ApplyExecutionResult> | ApplyExecutionResult;
  recordPreStart?: (
    input: ApplyPreStartRecordInput,
  ) => Promise<ApplyPreStartRecorded> | ApplyPreStartRecorded;
}

function fakeApply(hooks: FakeApplyHooks = {}) {
  const prepareInputs: ApplyPrepareInput[] = [];
  const executeInputs: ApplyExecuteInput[] = [];
  const preStarts: ApplyPreStartRecordInput[] = [];
  const prepared = new Map<
    string,
    { info: ApplyPreparedInfo; baseline: string }
  >();
  const service: ApplyService = {
    async prepare(input) {
      prepareInputs.push(input);
      if (hooks.prepare) {
        const result = await hooks.prepare(input);
        if (result.kind === "ready") {
          prepared.set(input.identity.applyId, {
            info: result.info,
            baseline: input.worktree.baselineFingerprint,
          });
        }
        return result;
      }
      const info = readyInfo(input);
      prepared.set(input.identity.applyId, {
        info,
        baseline: input.worktree.baselineFingerprint,
      });
      return { kind: "ready", info };
    },
    async execute(input) {
      executeInputs.push(input);
      const state = prepared.get(input.identity.applyId);
      if (!state) {
        throw new Error("missing prepared state");
      }
      if (hooks.execute) {
        return await hooks.execute(input, state.info);
      }
      await input.onPrepared({
        preTree: TREE,
        preFingerprint: state.baseline,
        postTree: POST_TREE,
        postFingerprint: POST_FINGERPRINT,
        patchHash: state.info.patchHash,
        filesChanged: state.info.filesChanged,
        patchRef: state.info.patchRef,
        manifestRef: "manifest",
        logRef: "log",
      });
      return appliedResult(input, state.baseline);
    },
    ...(hooks.recordPreStart
      ? {
          async recordPreStart(input: ApplyPreStartRecordInput) {
            preStarts.push(input);
            return (
              (await hooks.recordPreStart?.(input)) ?? { conflictRef: null }
            );
          },
        }
      : {
          async recordPreStart(
            input: ApplyPreStartRecordInput,
          ): Promise<ApplyPreStartRecorded> {
            preStarts.push(input);
            return { conflictRef: null };
          },
        }),
  };
  return { service, prepareInputs, executeInputs, preStarts };
}

function checkpointFixture(
  outcome: CheckpointOutcome | (() => Promise<CheckpointOutcome>),
) {
  let calls = 0;
  const checkpoint: RunCheckpoint = {
    async createCheckpoint() {
      calls += 1;
      return typeof outcome === "function" ? await outcome() : outcome;
    },
  };
  return { checkpoint, calls: () => calls };
}

function runtimeWith(parts: Partial<GraphApplyRuntime> = {}): {
  runtime: GraphApplyRuntime;
  requests: ApprovalRequest[];
  resolutions: ApprovalResolution[];
  events: AgentEvent[];
} {
  const requests: ApprovalRequest[] = [];
  const resolutions: ApprovalResolution[] = [];
  const events: AgentEvent[] = [];
  const baseApprover: Approver = parts.approver ?? {
    async request() {
      return { scope: "once" };
    },
  };
  const approver: Approver = {
    async request(request) {
      requests.push(request);
      return await baseApprover.request(request);
    },
  };
  const runtime: GraphApplyRuntime = {
    taskCallId: "call_plan",
    emit: (event) => events.push(event),
    onApprovalResolved: (resolution) => resolutions.push(resolution),
    ...parts,
    approver,
  };
  return { runtime, requests, resolutions, events };
}

function baseRun(
  plan: AcceptedPlan,
  executor: NodeExecutor,
  overrides: Parameters<typeof runGraph>[0] extends infer T
    ? Partial<Extract<T, object>>
    : never = {},
) {
  return {
    plan,
    executor,
    signal: new AbortController().signal,
    permissionMode: "ask" as const,
    isolationMode: "worktree" as const,
    applyMode: "pending" as const,
    workspaceRoot: "/workspace",
    taskCallId: "call_plan",
    clock: new StepClock(),
    gate: openGate(),
    ...overrides,
  };
}

describe("graph engine ordered apply", () => {
  it("applies after approval, records the lifecycle, cleans up, and unblocks dependents", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
    ]);
    const { executor, started } = executorOf({
      change: () => completed("changed"),
      review: () => completed("reviewed"),
    });
    const { isolation, cleaned } = fakeIsolation();
    const apply = fakeApply();
    const checkpoint = checkpointFixture({
      checkpointId: "parent_cp",
      complete: true,
      fileCount: 1,
      bytes: 2,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.nodes.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(result.nodes[0]).toMatchObject({
      apply: { status: "applied", error: null, conflictRef: null },
      worktree: {
        path: worktreePath({
          planId: PLAN_ID,
          nodeId: "change",
          attempt: 1,
        } as NodeExecutionInput),
        status: "removed",
      },
    });
    expect(result.nodes[0]?.apply).not.toHaveProperty("reason");
    expect(result.nodes[1]?.apply).toMatchObject({
      status: "not_applicable",
      error: null,
      conflictRef: null,
    });
    expect(cleaned).toEqual(["change"]);
    expect(checkpoint.calls()).toBe(1);
    expect(runtime.requests).toHaveLength(1);
    expect(runtime.resolutions).toHaveLength(1);
    expect(started).toEqual(["change", "review"]);

    const request = runtime.requests[0];
    const applyId = apply.prepareInputs[0]?.identity.applyId;
    expect(applyId).toMatch(/^apply_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(request).toMatchObject({
      toolName: "apply",
      callId: applyId,
      preview: {
        kind: "apply",
        planId: PLAN_ID,
        nodeId: "change",
        applyId,
        applySequence: 1,
        patchRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/change.patch`,
        filesChanged: 1,
        insertions: 1,
        deletions: 0,
        warnings: [],
        baselineFingerprint: FINGERPRINT,
      },
      subagent: {
        type: "implementer",
        taskCallId: "call_plan",
        nodeId: "change",
        planId: PLAN_ID,
        applyId,
        applySequence: 1,
      },
    });
    expect(
      runtime.events
        .filter(
          (event) =>
            event.type === "approval_requested" ||
            event.type === "approval_resolved",
        )
        .map((event) => event.type),
    ).toEqual(["approval_requested", "approval_resolved"]);
    const approvalResolved = runtime.events.find(
      (event) => event.type === "approval_resolved",
    );
    expect(approvalResolved).toMatchObject({
      type: "approval_resolved",
      resolution: { request, outcome: "allowed", scope: "once" },
    });
    expect(runtime.resolutions[0]).toMatchObject({
      request,
      outcome: "allowed",
      scope: "once",
    });
    const graphEvents = runtime.events.filter(
      (event) =>
        event.type !== "approval_requested" &&
        event.type !== "approval_resolved",
    );
    expect(graphEvents.map((event) => event.type)).toEqual([
      "graph_started",
      "node_ready",
      "node_started",
      "node_finished",
      "apply_started",
      "apply_prepared",
      "apply_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
      "graph_result",
    ]);
    for (const [index, record] of records.entries()) {
      expect(graphEvents[index]).toMatchObject({
        planId: record.planId,
        graphAttempt: record.graphAttempt,
        graphSeq: record.graphSeq,
        at: record.at,
      });
    }
    expect(graphEvents[5]).toMatchObject({
      type: "apply_prepared",
      nodeId: "change",
      filesChanged: 1,
    });
    expect(graphEvents[6]).toMatchObject({
      type: "apply_finished",
      nodeId: "change",
      status: "applied",
      filesChanged: 1,
    });
    expect(graphEvents.at(-1)).toMatchObject({
      type: "graph_result",
      planId: PLAN_ID,
      result: { status: "completed" },
    });
    expect(records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "apply_started",
      "apply_prepared",
      "apply_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(records[0]).toMatchObject({
      type: "plan_started",
      applyMode: "pending",
      taskCallId: "call_plan",
      isolationMode: "worktree",
    });
    expect(records[3]).toMatchObject({
      type: "node_finished",
      nodeId: "change",
      applyStatus: "pending",
      worktreePreserved: true,
    });
    expect(records[4]).toMatchObject({
      type: "apply_started",
      nodeId: "change",
      attempt: 1,
      applyAttempt: 1,
      applyId,
      applySequence: 1,
      patchRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/change.patch`,
      preFingerprint: FINGERPRINT,
      approval: {
        required: true,
        outcome: "allowed",
        attributedTo: `subagent implementer · call_plan · node change · plan ${PLAN_ID} · apply ${applyId} #1`,
      },
      safetyCheckpointId: "parent_cp",
    });
    expect(records[5]).toMatchObject({
      type: "apply_prepared",
      nodeId: "change",
      attempt: 1,
      applyAttempt: 1,
      applyId,
      applySequence: 1,
      preTree: TREE,
      preFingerprint: FINGERPRINT,
      mergedTree: POST_TREE,
      postFingerprint: POST_FINGERPRINT,
      patchHash: PATCH_HASH,
      filesChanged: 1,
    });
    expect(records[6]).toMatchObject({
      type: "apply_finished",
      nodeId: "change",
      attempt: 1,
      applyAttempt: 1,
      applyId,
      status: "applied",
      applySequence: 1,
      preTree: TREE,
      postTree: POST_TREE,
      preFingerprint: FINGERPRINT,
      postFingerprint: POST_FINGERPRINT,
      filesChanged: 1,
      patchRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/change.patch`,
      error: null,
      conflictRef: null,
      approval: {
        required: true,
        outcome: "allowed",
        attributedTo: expect.stringContaining(applyId ?? ""),
      },
      checkpointId: "parent_cp",
      worktreePreserved: false,
    });
    expect(records[6]).not.toHaveProperty("reason");
    expect(records[8]).toMatchObject({
      type: "node_started",
      nodeId: "review",
    });
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "completed",
      counts: {
        total: 2,
        nodes: { completed: 2 },
        apply: { applied: 1, not_applicable: 1 },
      },
    });
  });

  it("produces a live Graph report with apply facts, budgets, usage, and timings", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
    ]);
    const { executor } = executorOf({
      change: () => completed("changed"),
      review: () => completed("reviewed"),
    });
    const { isolation } = fakeIsolation();
    const apply = fakeApply();
    const checkpoint = checkpointFixture({
      checkpointId: "parent_cp",
      complete: true,
      fileCount: 1,
      bytes: 2,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const reports: GraphReport[] = [];

    const result = await runGraph(
      baseRun(plan, executor, {
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        onGraphReport: (report) => reports.push(report),
      }),
    );

    expect(result.status).toBe("completed");
    expect(reports).toHaveLength(1);
    const report = reports[0];
    expect(report).toMatchObject({
      reportVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      status: "completed",
      counts: result.counts,
      usage: result.usage,
      timings: result.timings,
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      warnings: [],
    });
    expect(report?.nodes.map((node) => node.id)).toEqual(["change", "review"]);
    expect(report?.nodes[0]).toMatchObject({
      id: "change",
      type: "implementer",
      status: "completed",
      error: null,
      apply: {
        status: "applied",
        filesChanged: 1,
        durationMs: expect.any(Number),
      },
      usage: USAGE,
      timings: result.nodes[0]?.timings,
    });
    expect(report?.nodes[1]).toMatchObject({
      id: "review",
      type: "reviewer",
      status: "completed",
      apply: { status: "not_applicable" },
    });
  });

  it("reuses one safety checkpoint across applies and assigns monotonic sequences", async () => {
    const plan = planOf([
      { id: "first", type: "implementer" },
      { id: "second", type: "implementer" },
    ]);
    const { executor, started } = executorOf({
      first: () => completed("first"),
      second: () => completed("second"),
    });
    const { isolation, cleaned } = fakeIsolation();
    const apply = fakeApply();
    const checkpoint = checkpointFixture({
      checkpointId: "cp_once",
      complete: true,
      fileCount: 0,
      bytes: 0,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("completed");
    expect(started).toEqual(["first", "second"]);
    expect(checkpoint.calls()).toBe(1);
    expect(cleaned).toEqual(["first", "second"]);
    expect(runtime.requests).toHaveLength(0);
    const startedRecords = records.filter(
      (record) => record.type === "apply_started",
    );
    expect(startedRecords).toMatchObject([
      {
        nodeId: "first",
        applySequence: 1,
        safetyCheckpointId: "cp_once",
        approval: { required: false },
      },
      {
        nodeId: "second",
        applySequence: 2,
        safetyCheckpointId: "cp_once",
        approval: { required: false },
      },
    ]);
    const finishedRecords = records.filter(
      (record) => record.type === "apply_finished",
    );
    expect(finishedRecords).toMatchObject([
      {
        nodeId: "first",
        status: "applied",
        applySequence: 1,
        checkpointId: "cp_once",
        worktreePreserved: false,
      },
      {
        nodeId: "second",
        status: "applied",
        applySequence: 2,
        checkpointId: "cp_once",
        worktreePreserved: false,
      },
    ]);
    expect(
      apply.executeInputs.map((input) => input.identity.applySequence),
    ).toEqual([1, 2]);
  });

  it("skips empty patches before approval and checkpoint and removes the worktree", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
    ]);
    const { executor, started } = executorOf({
      change: () => completed("no changes"),
      review: () => completed("reviewed"),
    });
    const { isolation, cleaned } = fakeIsolation();
    const apply = fakeApply({
      prepare: (input) => ({ kind: "empty", info: readyInfo(input) }),
    });
    const checkpoint = checkpointFixture({
      checkpointId: "cp",
      complete: true,
      fileCount: 0,
      bytes: 0,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("completed");
    expect(started).toEqual(["change", "review"]);
    expect(result.nodes[0]).toMatchObject({
      apply: {
        status: "skipped",
        reason: "empty_patch",
        error: null,
        conflictRef: null,
      },
      worktree: { status: "removed" },
    });
    expect(cleaned).toEqual(["change"]);
    expect(checkpoint.calls()).toBe(0);
    expect(runtime.requests).toHaveLength(0);
    expect(apply.executeInputs).toHaveLength(0);
    expect(records.some((record) => record.type === "apply_started")).toBe(
      false,
    );
    expect(records.some((record) => record.type === "apply_prepared")).toBe(
      false,
    );
    const finished = records.find((record) => record.type === "apply_finished");
    expect(finished).toMatchObject({
      nodeId: "change",
      status: "skipped",
      reason: "empty_patch",
      error: null,
      conflictRef: null,
      approval: { required: false },
      worktreePreserved: false,
    });
    expect(finished).not.toHaveProperty("applySequence");
  });

  it("denies apply approval, preserves the worktree, and blocks dependents", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
    ]);
    const { executor, started } = executorOf({
      change: () => completed("changed"),
      review: () => completed("reviewed"),
    });
    const { isolation, cleaned } = fakeIsolation();
    const apply = fakeApply();
    const runtime = runtimeWith({
      approver: {
        async request() {
          return { scope: "deny" };
        },
      },
    });
    const { records, sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("partial");
    expect(started).toEqual(["change"]);
    expect(cleaned).toEqual([]);
    expect(apply.executeInputs).toHaveLength(0);
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      apply: {
        status: "skipped",
        reason: "approval_denied",
        error: { code: "apply_approval_denied" },
        conflictRef: null,
      },
      worktree: { status: "preserved" },
    });
    expect(result.nodes[1]).toMatchObject({
      status: "blocked",
      blockedBy: ["change"],
      apply: { status: "not_applicable" },
    });
    expect(records.some((record) => record.type === "apply_started")).toBe(
      false,
    );
    expect(
      records.find((record) => record.type === "apply_finished"),
    ).toMatchObject({
      nodeId: "change",
      status: "skipped",
      reason: "approval_denied",
      error: { code: "apply_approval_denied" },
      conflictRef: null,
      approval: { required: true, outcome: "denied" },
      worktreePreserved: true,
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "review",
      ),
    ).toMatchObject({
      status: "blocked",
      blockedBy: ["change"],
      reason: "upstream_apply_skipped",
    });
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "partial",
      counts: {
        nodes: { completed: 1, blocked: 1 },
        apply: { skipped: 1, not_applicable: 1 },
      },
    });
    expect(runtime.requests).toHaveLength(1);
    expect(runtime.resolutions[0]).toMatchObject({
      outcome: "denied",
    });
    expect(apply.preStarts).toHaveLength(1);
    expect(apply.preStarts[0]).toMatchObject({
      status: "skipped",
      reason: "approval_denied",
      approval: { required: true, outcome: "denied" },
    });
  });

  it("conflicts before materialization when auto safety checkpoint is incomplete", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
    ]);
    const { executor } = executorOf({
      change: () => completed("changed"),
      review: () => completed("reviewed"),
    });
    const { isolation, cleaned } = fakeIsolation();
    const apply = fakeApply({
      recordPreStart: () => ({
        conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/conflict.json`,
      }),
    });
    const checkpoint = checkpointFixture({
      complete: false,
      reason: "too_many_files",
      fileCount: 10,
      bytes: 100,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("partial");
    expect(checkpoint.calls()).toBe(1);
    expect(cleaned).toEqual([]);
    expect(apply.executeInputs).toHaveLength(0);
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      apply: {
        status: "conflict",
        reason: "safety_checkpoint_incomplete",
        error: {
          code: "apply_conflict",
          details: {
            cause: "safety_checkpoint_incomplete",
            reason: "too_many_files",
          },
        },
        conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/conflict.json`,
      },
      worktree: { status: "preserved" },
    });
    expect(result.nodes[1]?.status).toBe("blocked");
    expect(records.some((record) => record.type === "apply_started")).toBe(
      false,
    );
    const finished = records.find((record) => record.type === "apply_finished");
    expect(finished).toMatchObject({
      nodeId: "change",
      status: "conflict",
      reason: "safety_checkpoint_incomplete",
      error: { code: "apply_conflict" },
      conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/conflict.json`,
      approval: { required: false },
      worktreePreserved: true,
    });
    expect(finished).not.toHaveProperty("applySequence");
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "review",
      ),
    ).toMatchObject({
      status: "blocked",
      reason: "upstream_apply_conflict",
    });
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "partial",
      counts: {
        nodes: { completed: 1, blocked: 1 },
        apply: { conflict: 1, not_applicable: 1 },
      },
    });
  });

  it("treats a missing auto checkpoint runtime as an incomplete safety checkpoint", async () => {
    const plan = planOf([{ id: "change", type: "implementer" }]);
    const { executor } = executorOf({ change: () => completed("changed") });
    const { isolation } = fakeIsolation();
    const apply = fakeApply();
    const { sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtimeWith().runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("partial");
    expect(result.nodes[0]).toMatchObject({
      apply: {
        status: "conflict",
        reason: "safety_checkpoint_incomplete",
        error: {
          code: "apply_conflict",
          details: { reason: "checkpoint_unavailable" },
        },
      },
    });
    expect(apply.executeInputs).toHaveLength(0);
  });

  it("keeps an incomplete ask checkpoint advisory and records the warning", async () => {
    const plan = planOf([{ id: "change", type: "implementer" }]);
    const { executor } = executorOf({ change: () => completed("changed") });
    const { isolation } = fakeIsolation();
    const apply = fakeApply();
    const checkpoint = checkpointFixture({
      complete: false,
      reason: "too_large",
      fileCount: 1,
      bytes: 2,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const result = await runGraph(
      baseRun(plan, executor, {
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );

    expect(result.status).toBe("completed");
    const warning =
      "Safety checkpoint was incomplete (too_large); apply proceeded in ask mode.";
    expect(result.warnings).toContain(warning);
    expect(result.nodes[0]).toMatchObject({
      apply: { status: "applied", error: null, conflictRef: null },
    });
    const started = records.find((record) => record.type === "apply_started");
    expect(started).not.toHaveProperty("safetyCheckpointId");
    const finished = records.find((record) => record.type === "apply_finished");
    expect(finished).toMatchObject({
      status: "applied",
      // Ask mode remains best-effort even when the checkpoint is incomplete.
      approval: { required: true, outcome: "allowed" },
    });
    expect(finished).not.toHaveProperty("checkpointId");
    expect(
      finished?.type === "apply_finished" ? finished.warnings : [],
    ).toContain(warning);
  });

  it("records pre-start prepare conflicts and failures without a start record", async () => {
    for (const preparation of [
      {
        kind: "conflict" as const,
        reason: "baseline_drift" as const,
        errorCode: "baseline_drift" as const,
        message: "The workspace drifted.",
        conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/conflict.json`,
        warnings: ["drift warning"],
        blockedReason: "upstream_apply_conflict",
        expectedReason: "baseline_drift",
        expectedCode: "baseline_drift",
      },
      {
        kind: "failed" as const,
        reason: "io_error" as const,
        errorCode: "apply_failed" as const,
        message: "Disk full.",
        warnings: [],
        blockedReason: "upstream_apply_failed",
        expectedReason: "io_error",
        expectedCode: "apply_failed",
      },
      {
        kind: "failed" as const,
        reason: "worktree_missing" as const,
        errorCode: "worktree_missing" as const,
        message: "Worktree is missing.",
        warnings: [],
        blockedReason: "upstream_apply_failed",
        expectedReason: "worktree_missing",
        expectedCode: "worktree_missing",
      },
    ]) {
      const plan = planOf([
        { id: "change", type: "implementer" },
        { id: "review", type: "reviewer", dependsOn: ["change"] },
      ]);
      const { executor, started } = executorOf({
        change: () => completed("changed"),
        review: () => completed("reviewed"),
      });
      const { isolation, cleaned } = fakeIsolation();
      const apply = fakeApply({ prepare: () => preparation });
      const runtime = runtimeWith({
        checkpoint: checkpointFixture({
          checkpointId: "cp",
          complete: true,
          fileCount: 0,
          bytes: 0,
        }).checkpoint,
      });
      const { records, sink } = recordSink();

      const result = await runGraph(
        baseRun(plan, executor, {
          isolation,
          apply: apply.service,
          applyRuntime: runtime.runtime,
          recordSink: sink,
        }),
      );

      expect(result.status).toBe("partial");
      expect(started).toEqual(["change"]);
      expect(cleaned).toEqual([]);
      expect(apply.executeInputs).toHaveLength(0);
      expect(runtime.requests).toHaveLength(0);
      expect(result.nodes[0]).toMatchObject({
        apply: {
          status: preparation.kind,
          reason: preparation.expectedReason,
          error: { code: preparation.expectedCode },
          conflictRef:
            preparation.kind === "conflict" ? preparation.conflictRef : null,
        },
        worktree: { status: "preserved" },
      });
      expect(result.nodes[1]?.status).toBe("blocked");
      expect(records.some((record) => record.type === "apply_started")).toBe(
        false,
      );
      const finished = records.find(
        (record) => record.type === "apply_finished",
      );
      expect(finished).toMatchObject({
        nodeId: "change",
        status: preparation.kind,
        reason: preparation.expectedReason,
        error: { code: preparation.expectedCode },
        conflictRef:
          preparation.kind === "conflict" ? preparation.conflictRef : null,
        approval: { required: false },
        worktreePreserved: true,
      });
      expect(finished).not.toHaveProperty("applySequence");
      expect(
        records.find(
          (record) =>
            record.type === "node_finished" && record.nodeId === "review",
        ),
      ).toMatchObject({
        status: "blocked",
        reason: preparation.blockedReason,
      });
    }
  });

  it("records running conflicts and failures with sequence, evidence, and blocked dependents", async () => {
    for (const execution of [
      {
        status: "conflict" as const,
        reason: "merge_conflict" as const,
        errorCode: "apply_conflict" as const,
        message: "Conflict.",
        conflictRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/conflict.json`,
        expectedCode: "apply_conflict",
        blockedReason: "upstream_apply_conflict",
        cleanup: false,
      },
      {
        status: "failed" as const,
        reason: "io_error" as const,
        errorCode: "apply_failed" as const,
        message: "I/O failed.",
        conflictRef: null,
        expectedCode: "apply_failed",
        blockedReason: "upstream_apply_failed",
        cleanup: false,
      },
    ]) {
      const plan = planOf([
        { id: "change", type: "implementer" },
        { id: "review", type: "reviewer", dependsOn: ["change"] },
      ]);
      const { executor } = executorOf({
        change: () => completed("changed"),
        review: () => completed("reviewed"),
      });
      const { isolation, cleaned } = fakeIsolation();
      const apply = fakeApply({
        execute: async (input, info) => {
          await input.onPrepared({
            preTree: TREE,
            preFingerprint: FINGERPRINT,
            postTree: POST_TREE,
            postFingerprint: POST_FINGERPRINT,
            patchHash: info.patchHash,
            filesChanged: 1,
            patchRef: info.patchRef,
            manifestRef: "manifest",
            logRef: "log",
          });
          const trees = {
            preTree: TREE,
            preFingerprint: FINGERPRINT,
            postTree: POST_TREE,
            postFingerprint: POST_FINGERPRINT,
            filesChanged: 1,
          };
          return execution.status === "conflict"
            ? {
                status: "conflict",
                reason: "merge_conflict",
                errorCode: "apply_conflict",
                message: execution.message,
                conflictRef: execution.conflictRef,
                patchRef: info.patchRef,
                warnings: [],
                trees,
              }
            : {
                status: "failed",
                reason: "io_error",
                errorCode: "apply_failed",
                message: execution.message,
                patchRef: info.patchRef,
                warnings: [],
                trees,
              };
        },
      });
      const runtime = runtimeWith({
        checkpoint: checkpointFixture({
          checkpointId: "cp",
          complete: true,
          fileCount: 0,
          bytes: 0,
        }).checkpoint,
      });
      const { records, sink } = recordSink();

      const result = await runGraph(
        baseRun(plan, executor, {
          permissionMode: "auto",
          isolation,
          apply: apply.service,
          applyRuntime: runtime.runtime,
          recordSink: sink,
        }),
      );

      expect(result.status).toBe("partial");
      expect(cleaned).toEqual([]);
      expect(result.nodes[0]).toMatchObject({
        status: "completed",
        apply: {
          status: execution.status,
          reason: execution.reason,
          error: { code: execution.expectedCode },
          conflictRef: execution.conflictRef,
        },
        worktree: { status: "preserved" },
      });
      expect(result.nodes[1]?.status).toBe("blocked");
      expect(records.map((record) => record.type)).toEqual([
        "plan_started",
        "node_ready",
        "node_started",
        "node_finished",
        "apply_started",
        "apply_prepared",
        "apply_finished",
        "node_finished",
        "graph_finished",
      ]);
      expect(records[6]).toMatchObject({
        type: "apply_finished",
        status: execution.status,
        applySequence: 1,
        reason: execution.reason,
        error: { code: execution.expectedCode },
        conflictRef: execution.conflictRef,
        preTree: TREE,
        postTree: POST_TREE,
        filesChanged: 1,
        worktreePreserved: true,
      });
      expect(records[7]).toMatchObject({
        type: "node_finished",
        nodeId: "review",
        status: "blocked",
        reason: execution.blockedReason,
      });
    }
  });

  it("keeps applied with a warning when post-apply cleanup fails", async () => {
    const plan = planOf([{ id: "change", type: "implementer" }]);
    const { executor } = executorOf({ change: () => completed("changed") });
    const { isolation } = fakeIsolation({
      cleanup: async () => ({
        worktreePreserved: true,
        warnings: ["busy handle"],
      }),
    });
    const apply = fakeApply();
    const checkpoint = checkpointFixture({
      checkpointId: "cp",
      complete: true,
      fileCount: 0,
      bytes: 0,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();
    const reports: GraphReport[] = [];

    const result = await runGraph(
      baseRun(plan, executor, {
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
        onGraphReport: (report) => reports.push(report),
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.warnings).toContain("busy handle");
    expect(reports[0]?.warnings).toContain("busy handle");
    expect(result.nodes[0]).toMatchObject({
      apply: { status: "applied", error: null, conflictRef: null },
      worktree: { status: "preserved" },
    });
    expect(
      records.find((record) => record.type === "apply_finished"),
    ).toMatchObject({
      status: "applied",
      worktreePreserved: true,
      warnings: ["busy handle"],
    });
  });

  it("skips a pending apply as graph_cancelled and preserves the worktree", async () => {
    const plan = planOf([{ id: "change", type: "implementer" }]);
    const controller = new AbortController();
    const { executor } = executorOf({ change: () => completed("changed") });
    const { isolation, cleaned } = fakeIsolation();
    const apply = fakeApply();
    let approvalRequested: (() => void) | undefined;
    const approvalGate = new Promise<void>((resolve) => {
      approvalRequested = resolve;
    });
    const runtime = runtimeWith({
      approver: {
        request() {
          approvalRequested?.();
          return new Promise(() => undefined);
        },
      },
    });
    const { records, sink } = recordSink();

    const runPromise = runGraph(
      baseRun(plan, executor, {
        signal: controller.signal,
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );
    await approvalGate;
    controller.abort();
    const result = await runPromise;

    expect(result.status).toBe("cancelled");
    expect(cleaned).toEqual([]);
    expect(apply.executeInputs).toHaveLength(0);
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      apply: {
        status: "skipped",
        reason: "graph_cancelled",
        error: null,
        conflictRef: null,
      },
      worktree: { status: "preserved" },
    });
    expect(runtime.resolutions).toHaveLength(1);
    expect(runtime.resolutions[0]).toMatchObject({
      outcome: "denied",
      request: { preview: { kind: "apply" } },
    });
    expect(records.some((record) => record.type === "apply_started")).toBe(
      false,
    );
    expect(
      records.find((record) => record.type === "apply_finished"),
    ).toMatchObject({
      nodeId: "change",
      status: "skipped",
      reason: "graph_cancelled",
      error: null,
      conflictRef: null,
      approval: { required: true, outcome: "denied" },
      worktreePreserved: true,
    });
    expect(
      records.map((record) => record.type).indexOf("cancel_requested"),
    ).toBeLessThan(
      records.map((record) => record.type).indexOf("apply_finished"),
    );
    expect(
      records.find((record) => record.type === "graph_finished"),
    ).toMatchObject({ status: "cancelled" });
  });

  it("lets a running apply settle before cancellation skips later work", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer" },
    ]);
    const controller = new AbortController();
    const { executor, started } = executorOf({
      change: () => completed("changed"),
      review: () => completed("reviewed"),
    });
    const { isolation, cleaned } = fakeIsolation();
    let releaseExecute: ((result: ApplyExecutionResult) => void) | undefined;
    let executeStarted: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      executeStarted = resolve;
    });
    const apply = fakeApply({
      execute: async (input, info) => {
        await input.onPrepared({
          preTree: TREE,
          preFingerprint: FINGERPRINT,
          postTree: POST_TREE,
          postFingerprint: POST_FINGERPRINT,
          patchHash: info.patchHash,
          filesChanged: 1,
          patchRef: info.patchRef,
          manifestRef: "manifest",
          logRef: "log",
        });
        executeStarted?.();
        return await new Promise<ApplyExecutionResult>((resolve) => {
          releaseExecute = resolve;
        });
      },
    });
    const checkpoint = checkpointFixture({
      checkpointId: "cp",
      complete: true,
      fileCount: 0,
      bytes: 0,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const runPromise = runGraph(
      baseRun(plan, executor, {
        signal: controller.signal,
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );
    await startedPromise;
    controller.abort();
    const releaseResult = appliedResult(
      apply.executeInputs[0] as ApplyExecuteInput,
      FINGERPRINT,
    );
    releaseExecute?.(releaseResult);
    const result = await runPromise;

    expect(result.status).toBe("cancelled");
    expect(started).toEqual(["change"]);
    expect(cleaned).toEqual(["change"]);
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      apply: { status: "applied", error: null, conflictRef: null },
      worktree: { status: "removed" },
    });
    expect(result.nodes[1]).toMatchObject({
      status: "cancelled",
      apply: { status: "not_applicable" },
    });
    const applyFinishedIndex = records.findIndex(
      (record) => record.type === "apply_finished",
    );
    const cancelIndex = records.findIndex(
      (record) => record.type === "cancel_requested",
    );
    expect(applyFinishedIndex).toBeGreaterThan(-1);
    expect(cancelIndex).toBeGreaterThan(-1);
    expect(cancelIndex).toBeLessThan(applyFinishedIndex);
    expect(records[applyFinishedIndex]).toMatchObject({
      status: "applied",
      applySequence: 1,
      worktreePreserved: false,
    });
    expect(
      records.find((record) => record.type === "graph_finished"),
    ).toMatchObject({
      status: "cancelled",
      reason: "graph_cancelled",
    });
  });

  it("finalizes a single-node graph as cancelled when aborted during a running apply", async () => {
    const plan = planOf([{ id: "change", type: "implementer" }]);
    const controller = new AbortController();
    const { executor } = executorOf({ change: () => completed("changed") });
    const { isolation, cleaned } = fakeIsolation();
    let executeStarted: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      executeStarted = resolve;
    });
    let releaseExecute: ((result: ApplyExecutionResult) => void) | undefined;
    const apply = fakeApply({
      execute: async (input, info) => {
        await input.onPrepared({
          preTree: TREE,
          preFingerprint: FINGERPRINT,
          postTree: POST_TREE,
          postFingerprint: POST_FINGERPRINT,
          patchHash: info.patchHash,
          filesChanged: 1,
          patchRef: info.patchRef,
          manifestRef: "manifest",
          logRef: "log",
        });
        executeStarted?.();
        return await new Promise<ApplyExecutionResult>((resolve) => {
          releaseExecute = resolve;
        });
      },
    });
    const checkpoint = checkpointFixture({
      checkpointId: "cp",
      complete: true,
      fileCount: 0,
      bytes: 0,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const { records, sink } = recordSink();

    const runPromise = runGraph(
      baseRun(plan, executor, {
        signal: controller.signal,
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        recordSink: sink,
      }),
    );
    await startedPromise;
    controller.abort();
    releaseExecute?.(
      appliedResult(apply.executeInputs[0] as ApplyExecuteInput, FINGERPRINT),
    );
    const result = await runPromise;

    expect(result.status).toBe("cancelled");
    expect(cleaned).toEqual(["change"]);
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      apply: { status: "applied", error: null, conflictRef: null },
      worktree: { status: "removed" },
    });
    expect(records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "apply_started",
      "apply_prepared",
      "cancel_requested",
      "apply_finished",
      "graph_finished",
    ]);
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
      reason: "graph_cancelled",
    });
  });

  it("drains applies before admissions and holds implementer exclusivity across apply", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer" },
    ]);
    const { executor, started } = executorOf({
      change: () => completed("changed"),
      review: () => completed("reviewed"),
    });
    const { isolation } = fakeIsolation();
    let releasePrepare: (() => void) | undefined;
    let prepareStarted: (() => void) | undefined;
    const prepareStartedPromise = new Promise<void>((resolve) => {
      prepareStarted = resolve;
    });
    const apply = fakeApply({
      prepare: async (input) => {
        prepareStarted?.();
        await new Promise<void>((resolve) => {
          releasePrepare = resolve;
        });
        return { kind: "ready", info: readyInfo(input) };
      },
    });
    const checkpoint = checkpointFixture({
      checkpointId: "cp",
      complete: true,
      fileCount: 0,
      bytes: 0,
    });
    const runtime = runtimeWith({ checkpoint: checkpoint.checkpoint });
    const gate = countingGate();
    const { sink } = recordSink();

    const runPromise = runGraph(
      baseRun(plan, executor, {
        permissionMode: "auto",
        isolation,
        apply: apply.service,
        applyRuntime: runtime.runtime,
        gate: gate.gate,
        recordSink: sink,
      }),
    );
    let settled = false;
    void runPromise.then(() => {
      settled = true;
    });
    await prepareStartedPromise;
    await settleTasks();
    expect(started).toEqual(["change"]);
    expect(gate.held()).toBe(1);
    expect(settled).toBe(false);
    releasePrepare?.();
    const result = await runPromise;
    expect(settled).toBe(true);

    expect(result.status).toBe("completed");
    expect(started).toEqual(["change", "review"]);
    expect(gate.held()).toBe(0);
    expect(gate.acquired).toEqual(["exclusive", "read-only"]);
  });
});
