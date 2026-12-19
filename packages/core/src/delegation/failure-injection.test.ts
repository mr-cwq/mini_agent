import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApprovalRequest,
  ApprovalResolution,
  Approver,
} from "../approval.js";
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
  ApplyService,
} from "./apply-service.js";
import { BaselineError } from "./baseline.js";
import {
  createGitRepo,
  gitAvailable,
  hasGitRef,
  pathExists,
} from "./git-test-support.js";
import {
  type GraphApplyRuntime,
  type GraphClock,
  runGraph,
} from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import {
  graphBaselineManifestPath,
  prepareGraphBaseline,
  WorktreeIsolation,
} from "./isolation.js";
import {
  graphBaselineRefName,
  nodeBaselineRefName,
} from "./isolation-paths.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
  NodeIsolation,
  NodeIsolationStart,
} from "./node-executor.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord } from "./records.js";
import { resumeGraph } from "./resume.js";
import { countingGate, openGate } from "./test-support.js";
import { WorktreeError } from "./worktree.js";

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

function worktreePath(input: NodeExecutionInput): string {
  return `.mini-agent/worktrees/${input.planId}/node-${input.nodeId}/attempt-${input.attempt}`;
}

function fakeIsolation() {
  const discarded: string[] = [];
  const cleaned: string[] = [];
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
      return {
        worktreePreserved: true,
        transcriptPath: `.mini-agent/delegation/${input.input.planId}/node-${input.input.nodeId}/attempt-${input.input.attempt}/transcript.jsonl`,
      };
    },
    async discard(_input, worktree) {
      discarded.push(worktree.path);
    },
    async cleanupApplied({ input }) {
      cleaned.push(input.nodeId);
      return { worktreePreserved: false };
    },
  };
  return { isolation, discarded, cleaned };
}

function readyInfoFor(input: ApplyPrepareInput): ApplyPreparedInfo {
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
  info: ApplyPreparedInfo,
  baselineFingerprint: string,
): ApplyExecutionResult {
  const directory = `.mini-agent/delegation/${input.identity.planId}/node-${input.identity.nodeId}/attempt-${input.identity.attempt}/apply-${input.identity.applyAttempt}`;
  return {
    status: "applied",
    preTree: TREE,
    preFingerprint: baselineFingerprint,
    postTree: POST_TREE,
    postFingerprint: POST_FINGERPRINT,
    filesChanged: info.filesChanged,
    patchRef: info.patchRef,
    manifestRef: `${directory}/apply-manifest.json`,
    logRef: `${directory}/apply.log`,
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
    baselineFingerprint: string,
  ) => Promise<ApplyExecutionResult> | ApplyExecutionResult;
}

function fakeApply(hooks: FakeApplyHooks = {}): ApplyService {
  const prepared = new Map<
    string,
    { info: ApplyPreparedInfo; baseline: string }
  >();
  return {
    async prepare(input) {
      const preparation = hooks.prepare
        ? await hooks.prepare(input)
        : { kind: "ready" as const, info: readyInfoFor(input) };
      if (preparation.kind === "ready") {
        prepared.set(input.identity.applyId, {
          info: preparation.info,
          baseline: input.worktree.baselineFingerprint,
        });
      }
      return preparation;
    },
    async execute(input) {
      const state = prepared.get(input.identity.applyId);
      if (state === undefined) {
        throw new Error("missing prepared state");
      }
      if (hooks.execute) {
        return await hooks.execute(input, state.info, state.baseline);
      }
      await input.onPrepared({
        preTree: TREE,
        preFingerprint: state.baseline,
        postTree: POST_TREE,
        postFingerprint: POST_FINGERPRINT,
        patchHash: state.info.patchHash,
        filesChanged: state.info.filesChanged,
        patchRef: state.info.patchRef,
        manifestRef: `${state.info.patchRef.replace("/change.patch", "/apply-manifest.json")}`,
        logRef: `${state.info.patchRef.replace("/change.patch", "/apply.log")}`,
      });
      return appliedResult(input, state.info, state.baseline);
    },
    async recordPreStart(): Promise<ApplyPreStartRecorded> {
      return { conflictRef: null };
    },
  };
}

function applyRuntime(options: { approver?: Approver } = {}) {
  const requests: ApprovalRequest[] = [];
  const resolutions: ApprovalResolution[] = [];
  const events: AgentEvent[] = [];
  const baseApprover: Approver = options.approver ?? {
    async request() {
      return { scope: "once" };
    },
  };
  const checkpoint: RunCheckpoint = {
    async createCheckpoint() {
      return {
        checkpointId: "parent_cp",
        complete: true,
        fileCount: 0,
        bytes: 0,
      };
    },
  };
  const runtime: GraphApplyRuntime = {
    taskCallId: "call_plan",
    approver: {
      async request(request) {
        requests.push(request);
        return await baseApprover.request(request);
      },
    },
    checkpoint,
    emit: (event) => {
      events.push(event);
    },
    onApprovalResolved: (resolution) => {
      resolutions.push(resolution);
    },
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
    baseline: { tree: TREE, fingerprint: FINGERPRINT },
    workspaceRoot: "/workspace",
    taskCallId: "call_plan",
    clock: new StepClock(),
    gate: openGate(),
    ...overrides,
  };
}

function jsonl(records: readonly GraphRecord[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

let root: string | undefined;

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

describe.skipIf(!gitAvailable)("baseline failure injection", () => {
  it("F-03 fails graph baseline capture and manifest writes closed without artifacts", async () => {
    root = await createGitRepo("mini-agent-fi-baseline-");
    await mkdir(path.join(root, ".mini-agent"), { recursive: true });
    await writeFile(path.join(root, ".mini-agent", "tmp"), "blocked", "utf8");

    const tempBlocked = await prepareGraphBaseline({
      workspaceRoot: root,
      planId: PLAN_ID,
      implementerNodeIds: ["change"],
    });
    expect(tempBlocked).toMatchObject({
      ok: false,
      reason: "baseline_incomplete",
      details: { cause: "agent_state_unsafe" },
    });
    expect(hasGitRef(root, graphBaselineRefName(PLAN_ID))).toBe(false);
    expect(
      await pathExists(
        path.join(root, ...graphBaselineManifestPath(PLAN_ID).split("/")),
      ),
    ).toBe(false);

    await rm(path.join(root, ".mini-agent", "tmp"), { force: true });
    await writeFile(
      path.join(root, ".mini-agent", "delegation"),
      "blocked",
      "utf8",
    );

    const manifestBlocked = await prepareGraphBaseline({
      workspaceRoot: root,
      planId: PLAN_ID,
      implementerNodeIds: ["change"],
    });
    expect(manifestBlocked).toMatchObject({
      ok: false,
      reason: "baseline_incomplete",
      details: { cause: "manifest_write_failed" },
    });
    expect(hasGitRef(root, graphBaselineRefName(PLAN_ID))).toBe(false);
    expect(
      await pathExists(
        path.join(root, ...graphBaselineManifestPath(PLAN_ID).split("/")),
      ),
    ).toBe(false);
    await expect(
      readFile(path.join(root, "src", "app.ts"), "utf8"),
    ).resolves.toBe("export const app = 1;\n");
  });
});

describe.skipIf(!gitAvailable)(
  "worktree provisioning failure injection",
  () => {
    it("F-04 records node baseline capture and worktree creation failures before start", async () => {
      for (const stage of ["baseline", "worktree"] as const) {
        root = await createGitRepo(`mini-agent-fi-provision-${stage}-`);
        const isolation = new WorktreeIsolation({
          workspaceRoot: root,
          ...(stage === "baseline"
            ? {
                captureBaseline: async () => {
                  throw new BaselineError(
                    "baseline_incomplete",
                    "baseline read failed",
                    { cause: "io_failed" },
                  );
                },
              }
            : {
                createWorktree: async () => {
                  throw new WorktreeError(
                    "worktree_unavailable",
                    "injected worktree add failure",
                    { stage: "materialize", cause: "git_failed" },
                  );
                },
              }),
        });
        const { executor, started } = executorOf({
          change: () => completed("change"),
          review: () => completed("review"),
          scan: () => completed("scan"),
        });
        const records: GraphRecord[] = [];

        const result = await runGraph({
          plan: planOf([
            { id: "change", type: "implementer" },
            { id: "review", type: "reviewer", dependsOn: ["change"] },
            { id: "scan", type: "explore" },
          ]),
          executor,
          signal: new AbortController().signal,
          permissionMode: "ask",
          isolationMode: "worktree",
          baseline: { tree: TREE, fingerprint: FINGERPRINT },
          isolation,
          workspaceRoot: root,
          clock: new StepClock(),
          gate: openGate(),
          recordSink: async (record) => {
            records.push(record);
          },
        });

        expect(started).toEqual(["scan"]);
        expect(result.status).toBe("partial");
        expect(result.nodes[0]).toMatchObject({
          id: "change",
          status: "failed",
          error: {
            code: "worktree_creation_failed",
            details: {
              reason:
                stage === "worktree"
                  ? "worktree_unavailable"
                  : "baseline_incomplete",
              stage: stage === "worktree" ? "materialize" : "baseline",
              ...(stage === "worktree"
                ? { cause: "git_failed" }
                : { cause: "io_failed" }),
            },
          },
        });
        expect(result.nodes[0]).not.toHaveProperty("worktree");
        expect(result.nodes[1]).toMatchObject({
          id: "review",
          status: "blocked",
          blockedBy: ["change"],
        });
        expect(result.nodes[2]).toMatchObject({
          id: "scan",
          status: "completed",
        });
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
          reason:
            stage === "worktree"
              ? "worktree_unavailable"
              : "baseline_incomplete",
          error: { code: "worktree_creation_failed" },
        });
        expect(hasGitRef(root, nodeBaselineRefName(PLAN_ID, "change", 1))).toBe(
          false,
        );
        expect(
          await pathExists(
            path.join(
              root,
              ".mini-agent",
              "worktrees",
              PLAN_ID,
              "node-change",
              "attempt-1",
            ),
          ),
        ).toBe(false);
        await rm(root, { recursive: true, force: true });
        root = undefined;
      }
    });

    it("F-12 aborts during provisioning without starting the child and discards prepared work", async () => {
      const deferred = deferredOf<NodeIsolationStart | undefined>();
      let markPrepared: (() => void) | undefined;
      const prepareStarted = new Promise<void>((resolve) => {
        markPrepared = resolve;
      });
      const discarded: string[] = [];
      let executed = false;
      const isolation: NodeIsolation = {
        prepare() {
          markPrepared?.();
          return deferred.promise;
        },
        async finalize() {
          return { worktreePreserved: true };
        },
        async discard(_input, worktree) {
          discarded.push(worktree.path);
        },
      };
      const { gate, held } = countingGate();
      const records: GraphRecord[] = [];
      const controller = new AbortController();
      const worktree = {
        path: `.mini-agent/worktrees/${PLAN_ID}/node-impl/attempt-1`,
        nodeBaselineTree: TREE,
        baselineFingerprint: FINGERPRINT,
      };
      const runPromise = runGraph({
        plan: planOf([{ id: "impl", type: "implementer" }]),
        executor: {
          async execute() {
            executed = true;
            return completed("impl");
          },
        },
        signal: controller.signal,
        permissionMode: "ask",
        isolationMode: "worktree",
        baseline: { tree: TREE, fingerprint: FINGERPRINT },
        isolation,
        gate,
        clock: new StepClock(),
        recordSink: async (record) => {
          records.push(record);
        },
      });

      await prepareStarted;
      controller.abort();
      deferred.resolve({ worktree, executionRoot: "/wt/impl" });
      const result = await runPromise;

      expect(executed).toBe(false);
      expect(discarded).toEqual([worktree.path]);
      expect(held()).toBe(0);
      expect(result.status).toBe("cancelled");
      expect(result.nodes[0]).toMatchObject({ status: "cancelled" });
      expect(records.some((record) => record.type === "node_started")).toBe(
        false,
      );
      expect(
        records.find((record) => record.type === "graph_finished"),
      ).toMatchObject({ type: "graph_finished", status: "cancelled" });
    });
  },
);

describe("apply failure injection", () => {
  it("F-14 records thrown apply preparation and execution failures without leaking leases", async () => {
    const cases = [
      {
        label: "prepare",
        apply: fakeApply({
          prepare() {
            throw new Error("prepare exploded");
          },
        }),
        expectedSequence: false,
        expectedPrepared: false,
      },
      {
        label: "execute",
        apply: fakeApply({
          execute() {
            throw new Error("execute exploded");
          },
        }),
        expectedSequence: true,
        expectedPrepared: false,
      },
    ] as const;

    for (const entry of cases) {
      const plan = planOf([
        { id: "change", type: "implementer" },
        { id: "review", type: "reviewer", dependsOn: ["change"] },
      ]);
      const { executor } = executorOf({
        change: () => completed("change"),
        review: () => completed("review"),
      });
      const { isolation } = fakeIsolation();
      const runtime = applyRuntime();
      const { gate, held } = countingGate();
      const records: GraphRecord[] = [];

      const result = await runGraph(
        baseRun(plan, executor, {
          isolation,
          apply: entry.apply,
          applyRuntime: runtime.runtime,
          gate,
          recordSink: async (record) => {
            records.push(record);
          },
        }),
      );

      expect(held(), entry.label).toBe(0);
      expect(result.status, entry.label).toBe("partial");
      expect(result.nodes[0], entry.label).toMatchObject({
        status: "completed",
        apply: {
          status: "failed",
          reason: "apply_exception",
          error: {
            code: "apply_failed",
            details: { cause: "apply_exception" },
          },
        },
        worktree: { status: "preserved" },
      });
      expect(result.nodes[1], entry.label).toMatchObject({
        status: "blocked",
        blockedBy: ["change"],
      });
      expect(
        records.find(
          (record) =>
            record.type === "node_finished" && record.nodeId === "review",
        ),
        entry.label,
      ).toMatchObject({ status: "blocked", reason: "upstream_apply_failed" });
      expect(
        records.some((record) => record.type === "apply_prepared"),
        entry.label,
      ).toBe(entry.expectedPrepared);
      const started = records.find((record) => record.type === "apply_started");
      expect(started !== undefined, entry.label).toBe(entry.expectedSequence);
      const finished = records.find(
        (record) => record.type === "apply_finished",
      );
      expect(finished, entry.label).toMatchObject({
        type: "apply_finished",
        status: "failed",
        reason: "apply_exception",
        error: { code: "apply_failed" },
        worktreePreserved: true,
      });
      if (entry.expectedSequence) {
        expect(finished, entry.label).toMatchObject({ applySequence: 1 });
      } else {
        expect(finished, entry.label).not.toHaveProperty("applySequence");
      }
    }
  });

  it("F-16 records an approver channel failure as a denial and preserves the worktree", async () => {
    const plan = planOf([
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer", dependsOn: ["change"] },
    ]);
    const { executor } = executorOf({
      change: () => completed("change"),
      review: () => completed("review"),
    });
    const { isolation } = fakeIsolation();
    const runtime = applyRuntime({
      approver: {
        async request() {
          throw new Error("approval channel unavailable");
        },
      },
    });
    const { gate, held } = countingGate();
    const records: GraphRecord[] = [];

    const result = await runGraph(
      baseRun(plan, executor, {
        isolation,
        apply: fakeApply(),
        applyRuntime: runtime.runtime,
        gate,
        recordSink: async (record) => {
          records.push(record);
        },
      }),
    );

    expect(held()).toBe(0);
    expect(runtime.requests).toHaveLength(1);
    expect(runtime.resolutions).toHaveLength(1);
    expect(runtime.resolutions[0]).toMatchObject({ outcome: "denied" });
    expect(result.status).toBe("partial");
    expect(result.nodes[0]).toMatchObject({
      status: "completed",
      apply: {
        status: "skipped",
        reason: "approval_denied",
        error: { code: "apply_approval_denied" },
      },
      worktree: { status: "preserved" },
    });
    expect(result.nodes[1]).toMatchObject({
      status: "blocked",
      blockedBy: ["change"],
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "review",
      ),
    ).toMatchObject({ status: "blocked", reason: "upstream_apply_skipped" });
    expect(
      records.find((record) => record.type === "apply_finished"),
    ).toMatchObject({
      type: "apply_finished",
      status: "skipped",
      reason: "approval_denied",
      approval: { required: true, outcome: "denied" },
    });
    expect(records.some((record) => record.type === "apply_started")).toBe(
      false,
    );
  });

  it("F-14/F-17 fails closed and stays resumable when apply records cannot be appended", async () => {
    for (const failingType of [
      "apply_started",
      "apply_prepared",
      "apply_finished",
    ] as const) {
      const plan = planOf([
        { id: "change", type: "implementer" },
        { id: "review", type: "reviewer", dependsOn: ["change"] },
      ]);
      const { executor } = executorOf({
        change: () => completed("change"),
        review: () => completed("review"),
      });
      const { isolation } = fakeIsolation();
      const runtime = applyRuntime();
      const { gate, held } = countingGate();
      const records: GraphRecord[] = [];

      await expect(
        runGraph(
          baseRun(plan, executor, {
            isolation,
            apply: fakeApply(),
            applyRuntime: runtime.runtime,
            gate,
            recordSink: async (record) => {
              if (record.type === failingType) {
                throw new Error("disk full");
              }
              records.push(record);
            },
          }),
        ),
        failingType,
      ).rejects.toMatchObject({ code: "session_not_durable", planId: PLAN_ID });

      expect(held(), failingType).toBe(0);
      expect(
        records.some((record) => record.type === "graph_finished"),
        failingType,
      ).toBe(false);
      expect(
        records.some((record) => record.type === failingType),
        failingType,
      ).toBe(false);

      const scan = scanDelegationRecords(jsonl(records));
      const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
        warnings: scan.warnings,
      });
      expect(reconstructed.status, failingType).toBe("interrupted");
      expect(reconstructed.resumable, failingType).toBe(true);
      expect(reconstructed.nodes?.[0], failingType).toMatchObject({
        id: "change",
        status: "completed",
        apply: { status: "pending" },
      });
    }
  });
});

describe("record durability failure injection", () => {
  it("F-18 keeps a torn graph_finished interrupted and resumes without rerunning completed nodes", async () => {
    const plan = planOf([
      { id: "scan", type: "explore" },
      { id: "summary", type: "reviewer", dependsOn: ["scan"] },
    ]);
    const executed: string[] = [];
    const records: GraphRecord[] = [];
    const executor: NodeExecutor = {
      async execute(input) {
        executed.push(input.nodeId);
        return completed(input.nodeId);
      },
    };

    const result = await runGraph({
      plan,
      executor,
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      recordSink: async (record) => {
        records.push(record);
      },
    });
    expect(result.status).toBe("completed");
    expect(executed).toEqual(["scan", "summary"]);

    const lines = records.map((record) => JSON.stringify(record));
    const last = lines.at(-1);
    if (last === undefined) {
      throw new Error("expected durable records");
    }
    const torn = `${lines.slice(0, -1).join("\n")}\n${last.slice(0, 18)}\n`;
    const scan = scanDelegationRecords(torn);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });

    expect(reconstructed.status).toBe("interrupted");
    expect(reconstructed.resumable).toBe(true);
    expect(reconstructed.nodes?.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(reconstructed.nextGraphSeq).toBe(records.at(-1)?.graphSeq);

    const resumedRecords: GraphRecord[] = [];
    let resumedCalls = 0;
    const resumed = await resumeGraph({
      reconstruction: reconstructed,
      executor: {
        async execute() {
          resumedCalls += 1;
          throw new Error("completed nodes must not execute again");
        },
      },
      signal: new AbortController().signal,
      gate: openGate(),
      clock: new StepClock(),
      recordSink: async (record) => {
        resumedRecords.push(record);
      },
    });

    expect(resumed.status).toBe("completed");
    expect(resumedCalls).toBe(0);
    expect(resumedRecords.map((record) => record.type)).toEqual([
      "graph_resumed",
      "graph_finished",
    ]);
    expect(resumedRecords[0]).toMatchObject({
      type: "graph_resumed",
      graphAttempt: 2,
      resumeAction: "continue",
      graphSeq: reconstructed.nextGraphSeq,
    });
    expect(resumedRecords[1]).toMatchObject({
      type: "graph_finished",
      graphAttempt: 2,
      status: "completed",
      graphSeq: (reconstructed.nextGraphSeq ?? 0) + 1,
    });
  });
});

function deferredOf<T>() {
  let resolveFn: ((value: T) => void) | undefined;
  let rejectFn: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve(value: T) {
      resolveFn?.(value);
    },
    reject(reason?: unknown) {
      rejectFn?.(reason);
    },
  };
}
