import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalRequest, Approver } from "../approval.js";
import { CheckpointManager } from "../checkpoint.js";
import { acquireRunLock } from "../run-lock.js";
import { graphNodeTranscriptArchivePath } from "../subagent.js";
import {
  materializeTreeChange,
  stageThenLandApply,
  writeApplyChangePatch,
} from "./apply.js";
import { WorktreeApplyService } from "./apply-service.js";
import { captureBaseline } from "./baseline.js";
import { createGitRepo, gitAvailable } from "./git-test-support.js";
import { WorktreeIsolation } from "./isolation.js";
import { worktreeRelativePath } from "./isolation-paths.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
} from "./node-executor.js";
import { generateWorktreeChangePatch } from "./patch.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type {
  ApplyApprovalFacts,
  GraphRecord,
  NodeWorktreeFacts,
  PlanStartedNode,
} from "./records.js";
import { resumeGraph, validateResumeIsolation } from "./resume.js";
import { openGate, TEST_PLAN_ID } from "./test-support.js";

const PLAN_ID = TEST_PLAN_ID;
const USAGE = { inputTokens: 2, outputTokens: 1, totalTokens: 3 };
const APPLY_ID_A = "apply_0123456789ABCDEFGHJKMNPQRS";
const APPLY_ID_B = "apply_0123456789ABCDEFGHJKMNPQRT";

let root: string | undefined;

beforeEach(() => {
  root = undefined;
});

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 17, 0, 0, seconds)).toISOString();
}

class Records {
  readonly records: GraphRecord[] = [];
  private seq = 0;
  private graphAttempt = 1;

  private envelope() {
    this.seq += 1;
    return {
      recordVersion: 1 as const,
      planId: PLAN_ID,
      graphAttempt: this.graphAttempt,
      graphSeq: this.seq,
      at: at(this.seq),
    };
  }

  planStarted(
    nodes: PlanStartedNode[],
    options: {
      baseline: { tree: string; fingerprint: string };
      permissionMode?: "ask" | "auto";
      taskCallId?: string;
    },
  ) {
    this.records.push({
      ...this.envelope(),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: options.permissionMode ?? "auto",
      isolationMode: "worktree",
      applyMode: "pending",
      ...(options.taskCallId !== undefined
        ? { taskCallId: options.taskCallId }
        : {}),
      baseline: { ...options.baseline },
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes,
    });
    return this;
  }

  nodeStarted(nodeId: string, attempt: number, worktree: NodeWorktreeFacts) {
    this.records.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt,
      subagentType: "implementer",
      kind: "implementer",
      resumed: attempt > 1,
      startedAt: at(this.seq),
      worktree: { ...worktree },
    });
    return this;
  }

  nodeFinished(
    nodeId: string,
    attempt: number,
    options: { worktreePreserved?: boolean; applyStatus?: "pending" } = {},
  ) {
    this.records.push({
      ...this.envelope(),
      type: "node_finished",
      nodeId,
      attempt,
      status: "completed",
      usage: USAGE,
      startedAt: at(this.seq - 1),
      finishedAt: at(this.seq),
      durationMs: 1_000,
      envelope: { status: "completed", summary: `${nodeId} done` },
      applyStatus: options.applyStatus ?? "pending",
      worktreePreserved: options.worktreePreserved ?? true,
    });
    return this;
  }

  applyStarted(input: {
    nodeId: string;
    applyId: string;
    applySequence: number;
    applyAttempt?: number;
    patchRef: string;
    preFingerprint: string;
    safetyCheckpointId?: string;
    approval?: ApplyApprovalFacts;
  }) {
    this.records.push({
      ...this.envelope(),
      type: "apply_started",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: input.applyAttempt ?? 1,
      applyId: input.applyId,
      applySequence: input.applySequence,
      patchRef: input.patchRef,
      preFingerprint: input.preFingerprint,
      approval: input.approval ?? { required: false },
      ...(input.safetyCheckpointId !== undefined
        ? { safetyCheckpointId: input.safetyCheckpointId }
        : {}),
    });
    return this;
  }

  applyPrepared(input: {
    nodeId: string;
    applyId: string;
    applySequence: number;
    applyAttempt?: number;
    preTree: string;
    preFingerprint: string;
    mergedTree: string;
    postFingerprint: string;
    patchHash: string;
    filesChanged: number;
  }) {
    this.records.push({
      ...this.envelope(),
      type: "apply_prepared",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: input.applyAttempt ?? 1,
      applyId: input.applyId,
      applySequence: input.applySequence,
      preTree: input.preTree,
      preFingerprint: input.preFingerprint,
      mergedTree: input.mergedTree,
      postFingerprint: input.postFingerprint,
      patchHash: input.patchHash,
      filesChanged: input.filesChanged,
    });
    return this;
  }

  applyFinished(input: {
    nodeId: string;
    applyId: string;
    applySequence: number;
    applyAttempt?: number;
    status: "applied" | "conflict" | "failed" | "skipped";
    preTree: string;
    postTree: string;
    preFingerprint: string;
    postFingerprint: string;
    filesChanged: number;
    patchRef: string;
    error?: { code: string; message: string } | null;
    reason?: string;
    approval?: ApplyApprovalFacts;
    checkpointId?: string;
    worktreePreserved?: boolean;
  }) {
    this.records.push({
      ...this.envelope(),
      type: "apply_finished",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: input.applyAttempt ?? 1,
      applyId: input.applyId,
      status: input.status,
      applySequence: input.applySequence,
      preTree: input.preTree,
      postTree: input.postTree,
      preFingerprint: input.preFingerprint,
      postFingerprint: input.postFingerprint,
      filesChanged: input.filesChanged,
      patchRef: input.patchRef,
      startedAt: at(this.seq),
      finishedAt: at(this.seq),
      durationMs: 100,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      error: input.error ?? null,
      conflictRef: null,
      approval: input.approval ?? { required: false },
      ...(input.checkpointId !== undefined
        ? { checkpointId: input.checkpointId }
        : {}),
      worktreePreserved: input.worktreePreserved ?? true,
    });
    return this;
  }

  graphResumed(priorGraphAttempt = 1) {
    this.graphAttempt = priorGraphAttempt + 1;
    this.records.push({
      ...this.envelope(),
      type: "graph_resumed",
      priorGraphAttempt,
      resumeAction: "continue",
    });
    return this;
  }

  applyRecovered(input: {
    nodeId: string;
    applyId: string;
    applyAttempt?: number;
    status: "pending" | "conflict";
    reason: string;
    applySequence?: number;
  }) {
    this.records.push({
      ...this.envelope(),
      type: "apply_recovered",
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: input.applyAttempt ?? 1,
      applyId: input.applyId,
      ...(input.applySequence !== undefined
        ? { applySequence: input.applySequence }
        : {}),
      status: input.status,
      reason: input.reason,
      error:
        input.status === "conflict"
          ? { code: "apply_conflict", message: "interrupted" }
          : null,
      conflictRef: null,
      worktreePreserved: true,
    });
    return this;
  }

  jsonl(): string {
    return `${this.records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  }
}

function reconstruct(records: Records) {
  const scan = scanDelegationRecords(records.jsonl());
  return {
    scan,
    reconstructed: reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    }),
  };
}

async function archivedTranscript(
  workspace: string,
  nodeId: string,
  attempt = 1,
): Promise<void> {
  const relative = graphNodeTranscriptArchivePath(PLAN_ID, nodeId, attempt);
  const target = path.join(workspace, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "{}\n", "utf8");
}

async function prepareWorktree(
  workspace: string,
  nodeId: string,
  filePath: string,
  content: string,
) {
  const isolation = new WorktreeIsolation({ workspaceRoot: workspace });
  const input: NodeExecutionInput = {
    planId: PLAN_ID,
    nodeId,
    type: "implementer",
    prompt: `Work on ${nodeId}.`,
    attempt: 1,
    signal: new AbortController().signal,
    retainLease: true,
  };
  const prepared = await isolation.prepare(input);
  if (!prepared?.executionRoot) {
    throw new Error("expected worktree preparation");
  }
  const target = path.join(prepared.executionRoot, ...filePath.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  await archivedTranscript(workspace, nodeId, 1);
  return {
    isolation,
    input,
    worktree: prepared.worktree,
    executionRoot: prepared.executionRoot,
  };
}

async function applyFromWorktree(input: {
  workspace: string;
  worktree: NodeWorktreeFacts;
  nodeId: string;
  applyId: string;
  applySequence: number;
}) {
  const canonical = await realpath(input.workspace);
  const patch = await generateWorktreeChangePatch({
    worktree: {
      workspaceRoot: canonical,
      planId: PLAN_ID,
      nodeId: input.nodeId,
      attempt: 1,
      path: path.join(canonical, ...input.worktree.path.split("/")),
      relativePath: input.worktree.path,
      baselineTree: input.worktree.nodeBaselineTree,
      baselineFingerprint: input.worktree.baselineFingerprint,
    },
  });
  let prepared:
    | {
        preTree: string;
        preFingerprint: string;
        postTree: string;
        postFingerprint: string;
        patchHash: string;
        filesChanged: number;
        patchRef: string;
      }
    | undefined;
  const outcome = await stageThenLandApply({
    workspaceRoot: input.workspace,
    identity: {
      planId: PLAN_ID,
      nodeId: input.nodeId,
      attempt: 1,
      applyAttempt: 1,
      applyId: input.applyId,
      applySequence: input.applySequence,
    },
    baseline: {
      tree: input.worktree.nodeBaselineTree,
      fingerprint: input.worktree.baselineFingerprint,
    },
    patch,
    onPrepared: async (value) => {
      prepared = value;
    },
  });
  if (outcome.status !== "applied" || prepared === undefined) {
    throw new Error(`expected applied outcome, got ${outcome.status}`);
  }
  return {
    patch,
    prepared,
    outcome,
  };
}

function preparedEvidenceFields(prepared: {
  preTree: string;
  preFingerprint: string;
  postTree: string;
  postFingerprint: string;
  patchHash: string;
  filesChanged: number;
}) {
  return {
    preTree: prepared.preTree,
    preFingerprint: prepared.preFingerprint,
    mergedTree: prepared.postTree,
    postFingerprint: prepared.postFingerprint,
    patchHash: prepared.patchHash,
    filesChanged: prepared.filesChanged,
  };
}

function executorNeverCalled(): {
  executor: NodeExecutor;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    executor: {
      async execute(input): Promise<DelegationExecutionFacts> {
        calls.push(input.nodeId);
        throw new Error("unexpected node execution");
      },
    },
  };
}

describe.skipIf(!gitAvailable)("apply recovery on resume", () => {
  it("recovers a post-fingerprint apply as applied, cleans the worktree, and unblocks dependents", async () => {
    root = await createGitRepo("mini-agent-recover-post-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const tree = await prepareWorktree(
      root,
      "build",
      "change.txt",
      "build change\n",
    );
    const { prepared } = await applyFromWorktree({
      workspace: root,
      worktree: tree.worktree,
      nodeId: "build",
      applyId: APPLY_ID_A,
      applySequence: 1,
    });
    const records = new Records()
      .planStarted(
        [
          { id: "build", type: "implementer", dependsOn: [], prompt: "Build." },
          {
            id: "review",
            type: "reviewer",
            dependsOn: ["build"],
            prompt: "Review.",
          },
        ],
        {
          baseline: { tree: initial.tree, fingerprint: initial.fingerprint },
        },
      )
      .nodeStarted("build", 1, tree.worktree)
      .nodeFinished("build", 1)
      .applyStarted({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: prepared.patchRef,
        preFingerprint: prepared.preFingerprint,
      })
      .applyPrepared({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        ...preparedEvidenceFields(prepared),
      });
    const { reconstructed } = reconstruct(records);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(reconstructed.result).toMatchObject({
      nodes: [
        { id: "build", apply: { status: "pending" } },
        { id: "review", status: "interrupted" },
      ],
    });
    const appended: GraphRecord[] = [];
    const calls: string[] = [];
    const executor: NodeExecutor = {
      async execute(input): Promise<DelegationExecutionFacts> {
        calls.push(input.nodeId);
        return {
          envelope: { status: "completed", summary: "reviewed", findings: [] },
          usage: USAGE,
        };
      },
    };
    const resumed = await resumeGraph({
      reconstruction: reconstructed,
      executor,
      gate: openGate(),
      signal: new AbortController().signal,
      apply: new WorktreeApplyService(),
      applyRuntime: {
        checkpoint: new CheckpointManager({ workspaceRoot: root }),
      },
      workspaceRoot: root,
      isolation: tree.isolation,
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    // The dependent read-only node still runs after the recovered apply.
    expect(resumed.status).toBe("completed");
    expect(calls).toEqual(["review"]);
    expect(appended[0]?.type).toBe("graph_resumed");
    expect(appended[1]).toMatchObject({
      type: "apply_recovered",
      nodeId: "build",
      applyAttempt: 1,
      applyId: APPLY_ID_A,
      status: "applied",
      reason: "post_fingerprint",
      worktreePreserved: false,
    });
    expect(appended.some((record) => record.type === "apply_finished")).toBe(
      false,
    );
    await expect(
      readFile(path.join(root, "change.txt"), "utf8"),
    ).resolves.toMatch(/^build change\r?\n$/);
    const worktreeRoot = path.join(
      await realpath(root),
      ...tree.worktree.path.split("/"),
    );
    await expect(
      readFile(path.join(worktreeRoot, "change.txt")),
    ).rejects.toThrow();

    const after = new Records();
    after.records.push(...records.records, ...appended);
    const roundTrip = reconstruct(after);
    expect(roundTrip.reconstructed.status).toBe("completed");
    expect(roundTrip.reconstructed.nodes?.[0]?.apply?.status).toBe("applied");
    expect(roundTrip.reconstructed.nodes?.[0]?.worktree?.status).toBe(
      "removed",
    );
    expect(roundTrip.reconstructed.nodes?.[1]?.status).toBe("completed");
  }, 60_000);

  it("retries a pre-fingerprint apply as applyAttempt+1 with the validated stored patch", async () => {
    root = await createGitRepo("mini-agent-recover-pre-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const checkpointManager = new CheckpointManager({ workspaceRoot: root });
    const checkpoint = await checkpointManager.createCheckpoint();
    const tree = await prepareWorktree(
      root,
      "build",
      "change.txt",
      "build change\n",
    );
    const { prepared } = await applyFromWorktree({
      workspace: root,
      worktree: tree.worktree,
      nodeId: "build",
      applyId: APPLY_ID_A,
      applySequence: 1,
    });
    // Revert the parent to the pre-apply state, simulating a crash before any
    // materialization while the durable prepared evidence remains.
    await materializeTreeChange({
      workspaceRoot: root,
      fromTree: prepared.postTree,
      toTree: prepared.preTree,
    });
    const reverted = await captureBaseline({ workspaceRoot: root });
    expect(reverted.fingerprint).toBe(prepared.preFingerprint);
    const records = new Records()
      .planStarted(
        [{ id: "build", type: "implementer", dependsOn: [], prompt: "Build." }],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("build", 1, tree.worktree)
      .nodeFinished("build", 1)
      .applyStarted({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: prepared.patchRef,
        preFingerprint: prepared.preFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        ...preparedEvidenceFields(prepared),
      });
    const { reconstructed } = reconstruct(records);
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorNeverCalled();
    const resumed = await resumeGraph({
      reconstruction: reconstructed,
      executor,
      gate: openGate(),
      signal: new AbortController().signal,
      apply: new WorktreeApplyService(),
      applyRuntime: { checkpoint: checkpointManager },
      workspaceRoot: root,
      isolation: tree.isolation,
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(resumed.status).toBe("completed");
    expect(calls).toEqual([]);
    expect(appended.map((record) => record.type)).toEqual([
      "graph_resumed",
      "apply_recovered",
      "apply_started",
      "apply_prepared",
      "apply_finished",
      "graph_finished",
    ]);
    expect(appended[1]).toMatchObject({
      type: "apply_recovered",
      nodeId: "build",
      applyAttempt: 1,
      applyId: APPLY_ID_A,
      status: "pending",
      reason: "pre_fingerprint",
    });
    const retryStarted = appended[2];
    expect(retryStarted).toMatchObject({
      type: "apply_started",
      nodeId: "build",
      applyAttempt: 2,
      applySequence: 2,
      safetyCheckpointId: checkpoint.checkpointId,
    });
    expect((retryStarted as { applyId: string }).applyId).not.toBe(APPLY_ID_A);
    expect(appended[4]).toMatchObject({
      type: "apply_finished",
      nodeId: "build",
      applyAttempt: 2,
      applySequence: 2,
      status: "applied",
      preFingerprint: prepared.preFingerprint,
      postFingerprint: prepared.postFingerprint,
      worktreePreserved: false,
    });
    await expect(
      readFile(path.join(root, "change.txt"), "utf8"),
    ).resolves.toMatch(/^build change\r?\n$/);
    const after = new Records();
    after.records.push(...records.records, ...appended);
    expect(reconstruct(after).reconstructed).toMatchObject({
      status: "completed",
      applySequence: 2,
    });
    expect(reconstruct(after).reconstructed.result).toMatchObject({
      nodes: [{ apply: { status: "applied" } }],
    });
  }, 60_000);

  it("restores the safety checkpoint, replays applied patches, and retries an ambiguous apply", async () => {
    root = await createGitRepo("mini-agent-recover-ambiguous-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const checkpointManager = new CheckpointManager({ workspaceRoot: root });
    const checkpoint = await checkpointManager.createCheckpoint();
    const first = await prepareWorktree(root, "one", "one.txt", "one\n");
    const firstApply = await applyFromWorktree({
      workspace: root,
      worktree: first.worktree,
      nodeId: "one",
      applyId: APPLY_ID_A,
      applySequence: 1,
    });
    const second = await prepareWorktree(root, "two", "two.txt", "two\n");
    const secondApply = await applyFromWorktree({
      workspace: root,
      worktree: second.worktree,
      nodeId: "two",
      applyId: APPLY_ID_B,
      applySequence: 2,
    });
    // External change: parent matches neither the interrupted apply's pre nor post.
    await writeFile(path.join(root, "ambiguous.txt"), "external\n", "utf8");
    const records = new Records()
      .planStarted(
        [
          { id: "one", type: "implementer", dependsOn: [], prompt: "One." },
          {
            id: "two",
            type: "implementer",
            dependsOn: ["one"],
            prompt: "Two.",
          },
        ],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("one", 1, first.worktree)
      .nodeFinished("one", 1)
      .applyStarted({
        nodeId: "one",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: firstApply.prepared.patchRef,
        preFingerprint: firstApply.prepared.preFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "one",
        applyId: APPLY_ID_A,
        applySequence: 1,
        ...preparedEvidenceFields(firstApply.prepared),
      })
      .applyFinished({
        nodeId: "one",
        applyId: APPLY_ID_A,
        applySequence: 1,
        status: "applied",
        preTree: firstApply.prepared.preTree,
        postTree: firstApply.prepared.postTree,
        preFingerprint: firstApply.prepared.preFingerprint,
        postFingerprint: firstApply.prepared.postFingerprint,
        filesChanged: firstApply.prepared.filesChanged,
        patchRef: firstApply.prepared.patchRef,
        checkpointId: checkpoint.checkpointId,
      })
      .nodeStarted("two", 1, second.worktree)
      .nodeFinished("two", 1)
      .applyStarted({
        nodeId: "two",
        applyId: APPLY_ID_B,
        applySequence: 2,
        patchRef: secondApply.prepared.patchRef,
        preFingerprint: secondApply.prepared.preFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "two",
        applyId: APPLY_ID_B,
        applySequence: 2,
        ...preparedEvidenceFields(secondApply.prepared),
      });
    const { reconstructed } = reconstruct(records);
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorNeverCalled();
    const lock = await acquireRunLock(root);
    try {
      const resumed = await resumeGraph({
        reconstruction: reconstructed,
        executor,
        gate: openGate(),
        signal: new AbortController().signal,
        apply: new WorktreeApplyService(),
        applyRuntime: { checkpoint: checkpointManager },
        workspaceRoot: root,
        isolation: second.isolation,
        lock,
        recordSink: async (record) => {
          appended.push(record);
        },
      });

      expect(resumed.status).toBe("completed");
      expect(calls).toEqual([]);
      expect(
        appended.map(
          (record) =>
            `${record.type}:${record.type === "apply_recovered" ? (record as { status: string }).status : record.type === "apply_started" ? String((record as { applySequence: number }).applySequence) : ""}`,
        ),
      ).toEqual([
        "graph_resumed:",
        "apply_recovered:pending",
        "apply_started:3",
        "apply_prepared:",
        "apply_finished:",
        "graph_finished:",
      ]);
      expect(appended[1]).toMatchObject({
        type: "apply_recovered",
        nodeId: "two",
        applyAttempt: 1,
        status: "pending",
        reason: "checkpoint_restored",
      });
      expect(appended[2]).toMatchObject({
        type: "apply_started",
        nodeId: "two",
        applyAttempt: 2,
        applySequence: 3,
      });
      expect(appended[4]).toMatchObject({
        type: "apply_finished",
        nodeId: "two",
        applyAttempt: 2,
        applySequence: 3,
        status: "applied",
      });
      await expect(
        readFile(path.join(root, "one.txt"), "utf8"),
      ).resolves.toMatch(/^one\r?\n$/);
      await expect(
        readFile(path.join(root, "two.txt"), "utf8"),
      ).resolves.toMatch(/^two\r?\n$/);
      await expect(
        readFile(path.join(root, "ambiguous.txt"), "utf8"),
      ).rejects.toThrow();
      const after = new Records();
      after.records.push(...records.records, ...appended);
      expect(reconstruct(after).reconstructed).toMatchObject({
        status: "completed",
        applySequence: 3,
      });
    } finally {
      await lock.release();
    }
  }, 60_000);

  it("marks an ambiguous apply as apply_interrupted conflict when no safe checkpoint exists", async () => {
    root = await createGitRepo("mini-agent-recover-conflict-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const tree = await prepareWorktree(root, "build", "change.txt", "build\n");
    const { prepared } = await applyFromWorktree({
      workspace: root,
      worktree: tree.worktree,
      nodeId: "build",
      applyId: APPLY_ID_A,
      applySequence: 1,
    });
    await materializeTreeChange({
      workspaceRoot: root,
      fromTree: prepared.postTree,
      toTree: prepared.preTree,
    });
    await writeFile(path.join(root, "external.txt"), "x\n", "utf8");
    const records = new Records()
      .planStarted(
        [
          { id: "build", type: "implementer", dependsOn: [], prompt: "Build." },
          {
            id: "review",
            type: "reviewer",
            dependsOn: ["build"],
            prompt: "Review.",
          },
        ],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("build", 1, tree.worktree)
      .nodeFinished("build", 1)
      .applyStarted({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: prepared.patchRef,
        preFingerprint: prepared.preFingerprint,
      })
      .applyPrepared({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        ...preparedEvidenceFields(prepared),
      });
    const { reconstructed } = reconstruct(records);
    const appended: GraphRecord[] = [];
    const { executor, calls } = executorNeverCalled();
    const resumed = await resumeGraph({
      reconstruction: reconstructed,
      executor,
      gate: openGate(),
      signal: new AbortController().signal,
      apply: new WorktreeApplyService(),
      applyRuntime: {
        checkpoint: new CheckpointManager({ workspaceRoot: root }),
      },
      workspaceRoot: root,
      isolation: tree.isolation,
      recordSink: async (record) => {
        appended.push(record);
      },
    });

    expect(resumed.status).toBe("partial");
    expect(calls).toEqual([]);
    expect(appended[1]).toMatchObject({
      type: "apply_recovered",
      nodeId: "build",
      status: "conflict",
      reason: "apply_interrupted",
      error: { code: "apply_conflict" },
      worktreePreserved: true,
    });
    expect(resumed.nodes[0]?.apply).toMatchObject({
      status: "conflict",
      reason: "apply_interrupted",
      error: { code: "apply_conflict" },
    });
    expect(resumed.nodes[1]).toMatchObject({
      status: "blocked",
      blockedBy: ["build"],
    });
    // Evidence is preserved, including the worktree and patch artifacts.
    const worktreeRoot = path.join(
      await realpath(root),
      ...tree.worktree.path.split("/"),
    );
    await expect(
      readFile(path.join(worktreeRoot, "change.txt"), "utf8"),
    ).resolves.toMatch(/^build\r?\n$/);
    await expect(
      readFile(path.join(root, "external.txt"), "utf8"),
    ).resolves.toMatch(/^x\r?\n$/);
    const after = new Records();
    after.records.push(...records.records, ...appended);
    expect(reconstruct(after).reconstructed).toMatchObject({
      status: "partial",
    });
  }, 60_000);

  it("does not automatically restore when a live lock is not owned by the caller", async () => {
    root = await createGitRepo("mini-agent-recover-lock-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const checkpointManager = new CheckpointManager({ workspaceRoot: root });
    const checkpoint = await checkpointManager.createCheckpoint();
    const tree = await prepareWorktree(root, "build", "change.txt", "build\n");
    const { prepared } = await applyFromWorktree({
      workspace: root,
      worktree: tree.worktree,
      nodeId: "build",
      applyId: APPLY_ID_A,
      applySequence: 1,
    });
    await materializeTreeChange({
      workspaceRoot: root,
      fromTree: prepared.postTree,
      toTree: prepared.preTree,
    });
    await writeFile(path.join(root, "external.txt"), "x\n", "utf8");
    const records = new Records()
      .planStarted(
        [{ id: "build", type: "implementer", dependsOn: [], prompt: "Build." }],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("build", 1, tree.worktree)
      .nodeFinished("build", 1)
      .applyStarted({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: prepared.patchRef,
        preFingerprint: prepared.preFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        ...preparedEvidenceFields(prepared),
      });
    const { reconstructed } = reconstruct(records);
    const appended: GraphRecord[] = [];
    const { executor } = executorNeverCalled();
    const other = await acquireRunLock(root);
    try {
      const resumed = await resumeGraph({
        reconstruction: reconstructed,
        executor,
        gate: openGate(),
        signal: new AbortController().signal,
        apply: new WorktreeApplyService(),
        applyRuntime: { checkpoint: checkpointManager },
        workspaceRoot: root,
        isolation: tree.isolation,
        recordSink: async (record) => {
          appended.push(record);
        },
      });
      expect(resumed.nodes[0]?.apply).toMatchObject({
        status: "conflict",
        reason: "apply_interrupted",
      });
      expect(appended[1]).toMatchObject({
        type: "apply_recovered",
        status: "conflict",
        reason: "apply_interrupted",
        error: { details: { cause: "checkpoint_restore_failed" } },
      });
      // The external edit was not overwritten by an unowned restore.
      await expect(
        readFile(path.join(root, "external.txt"), "utf8"),
      ).resolves.toMatch(/^x\r?\n$/);
    } finally {
      await other.release();
    }
  }, 60_000);

  it("re-prompts ask-mode apply approval on resume with recorded or fallback taskCallId", async () => {
    for (const recordedTaskCallId of ["call_recorded", undefined] as const) {
      root = await createGitRepo("mini-agent-recover-ask-");
      const initial = await captureBaseline({ workspaceRoot: root });
      const tree = await prepareWorktree(
        root,
        "build",
        "change.txt",
        "build\n",
      );
      const records = new Records()
        .planStarted(
          [
            {
              id: "build",
              type: "implementer",
              dependsOn: [],
              prompt: "Build.",
            },
          ],
          {
            baseline: { tree: initial.tree, fingerprint: initial.fingerprint },
            permissionMode: "ask",
            ...(recordedTaskCallId !== undefined
              ? { taskCallId: recordedTaskCallId }
              : {}),
          },
        )
        .nodeStarted("build", 1, tree.worktree)
        .nodeFinished("build", 1);
      const { reconstructed } = reconstruct(records);
      const requests: ApprovalRequest[] = [];
      const approver: Approver = {
        async request(request) {
          requests.push(request);
          return { scope: "once" };
        },
      };
      const appended: GraphRecord[] = [];
      const { executor } = executorNeverCalled();
      const resumed = await resumeGraph({
        reconstruction: reconstructed,
        executor,
        gate: openGate(),
        signal: new AbortController().signal,
        apply: new WorktreeApplyService(),
        applyRuntime: {
          approver,
          checkpoint: new CheckpointManager({ workspaceRoot: root }),
          taskCallId: "resume_fallback",
        },
        workspaceRoot: root,
        taskCallId: "resume_fallback",
        isolation: tree.isolation,
        recordSink: async (record) => {
          appended.push(record);
        },
      });
      expect(resumed.status).toBe("completed");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        toolName: "apply",
        preview: { kind: "apply", nodeId: "build", filesChanged: 1 },
        subagent: {
          type: "implementer",
          nodeId: "build",
          taskCallId: recordedTaskCallId ?? "resume_fallback",
        },
      });
      expect(
        appended.find((record) => record.type === "apply_finished"),
      ).toMatchObject({
        status: "applied",
        approval: {
          required: true,
          outcome: "allowed",
          attributedTo: expect.stringContaining(
            recordedTaskCallId ?? "resume_fallback",
          ),
        },
      });
      await expect(
        readFile(path.join(root, "change.txt"), "utf8"),
      ).resolves.toMatch(/^build\r?\n$/);
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  }, 60_000);

  it("restores and retries an ambiguous pending-retry apply without a second recovery record", async () => {
    root = await createGitRepo("mini-agent-recover-pending-retry-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const checkpointManager = new CheckpointManager({ workspaceRoot: root });
    const checkpoint = await checkpointManager.createCheckpoint();
    const tree = await prepareWorktree(root, "build", "change.txt", "build\n");
    const { prepared } = await applyFromWorktree({
      workspace: root,
      worktree: tree.worktree,
      nodeId: "build",
      applyId: APPLY_ID_A,
      applySequence: 1,
    });
    await writeFile(path.join(root, "external.txt"), "x\n", "utf8");
    const records = new Records()
      .planStarted(
        [{ id: "build", type: "implementer", dependsOn: [], prompt: "Build." }],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("build", 1, tree.worktree)
      .nodeFinished("build", 1)
      .applyStarted({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: prepared.patchRef,
        preFingerprint: prepared.preFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        ...preparedEvidenceFields(prepared),
      })
      .graphResumed()
      .applyRecovered({
        nodeId: "build",
        applyId: APPLY_ID_A,
        status: "pending",
        reason: "pre_fingerprint",
        applySequence: 1,
      });
    const { reconstructed } = reconstruct(records);
    expect(reconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
      graphAttempt: 2,
      applySequence: 1,
    });
    expect(reconstructed.nodes?.[0]?.applyEvidence).toMatchObject({
      state: "pending_retry",
      applyAttempt: 1,
      applySequence: 1,
      postFingerprint: prepared.postFingerprint,
    });
    const appended: GraphRecord[] = [];
    const { executor } = executorNeverCalled();
    const lock = await acquireRunLock(root);
    try {
      const resumed = await resumeGraph({
        reconstruction: reconstructed,
        executor,
        gate: openGate(),
        signal: new AbortController().signal,
        apply: new WorktreeApplyService(),
        applyRuntime: { checkpoint: checkpointManager },
        workspaceRoot: root,
        isolation: tree.isolation,
        lock,
        recordSink: async (record) => {
          appended.push(record);
        },
      });
      expect(resumed.status).toBe("completed");
      expect(appended.map((record) => record.type)).toEqual([
        "graph_resumed",
        "apply_started",
        "apply_prepared",
        "apply_finished",
        "graph_finished",
      ]);
      expect(appended[1]).toMatchObject({
        type: "apply_started",
        nodeId: "build",
        applyAttempt: 2,
        applySequence: 2,
        safetyCheckpointId: checkpoint.checkpointId,
      });
      expect(appended[3]).toMatchObject({
        type: "apply_finished",
        nodeId: "build",
        applyAttempt: 2,
        applySequence: 2,
        status: "applied",
      });
      await expect(
        readFile(path.join(root, "change.txt"), "utf8"),
      ).resolves.toMatch(/^build\r?\n$/);
      await expect(
        readFile(path.join(root, "external.txt"), "utf8"),
      ).rejects.toThrow();
      const after = new Records();
      after.records.push(...records.records, ...appended);
      expect(reconstruct(after).reconstructed).toMatchObject({
        status: "completed",
        applySequence: 2,
      });
    } finally {
      await lock.release();
    }
  }, 60_000);

  it("retries an apply_started-only interrupted apply from its stored patch", async () => {
    root = await createGitRepo("mini-agent-recover-started-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const checkpointManager = new CheckpointManager({ workspaceRoot: root });
    const checkpoint = await checkpointManager.createCheckpoint();
    const tree = await prepareWorktree(root, "build", "change.txt", "build\n");
    const canonical = await realpath(root);
    const patch = await generateWorktreeChangePatch({
      worktree: {
        workspaceRoot: canonical,
        planId: PLAN_ID,
        nodeId: "build",
        attempt: 1,
        path: path.join(canonical, ...tree.worktree.path.split("/")),
        relativePath: tree.worktree.path,
        baselineTree: tree.worktree.nodeBaselineTree,
        baselineFingerprint: tree.worktree.baselineFingerprint,
      },
    });
    const identity = {
      planId: PLAN_ID,
      nodeId: "build",
      attempt: 1,
      applyAttempt: 1,
      applyId: APPLY_ID_A,
      applySequence: 1,
    };
    const { patchRef } = await writeApplyChangePatch({
      workspaceRoot: root,
      identity,
      patch,
    });
    const records = new Records()
      .planStarted(
        [{ id: "build", type: "implementer", dependsOn: [], prompt: "Build." }],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("build", 1, tree.worktree)
      .nodeFinished("build", 1)
      .applyStarted({
        nodeId: "build",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef,
        preFingerprint: tree.worktree.baselineFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      });
    const { reconstructed } = reconstruct(records);
    expect(reconstructed.nodes?.[0]?.applyEvidence).toMatchObject({
      state: "running",
      applySequence: 1,
    });
    const appended: GraphRecord[] = [];
    const { executor } = executorNeverCalled();
    const resumed = await resumeGraph({
      reconstruction: reconstructed,
      executor,
      gate: openGate(),
      signal: new AbortController().signal,
      apply: new WorktreeApplyService(),
      applyRuntime: { checkpoint: checkpointManager },
      workspaceRoot: root,
      isolation: tree.isolation,
      recordSink: async (record) => {
        appended.push(record);
      },
    });
    expect(resumed.status).toBe("completed");
    expect(appended[1]).toMatchObject({
      type: "apply_recovered",
      nodeId: "build",
      status: "pending",
      reason: "pre_fingerprint",
    });
    expect(appended[2]).toMatchObject({
      type: "apply_started",
      nodeId: "build",
      applyAttempt: 2,
      applySequence: 2,
      safetyCheckpointId: checkpoint.checkpointId,
    });
    expect(appended[4]).toMatchObject({
      type: "apply_finished",
      nodeId: "build",
      applyAttempt: 2,
      applySequence: 2,
      status: "applied",
    });
    await expect(
      readFile(path.join(root, "change.txt"), "utf8"),
    ).resolves.toMatch(/^build\r?\n$/);
  }, 60_000);

  it("reuses a recorded complete safety checkpoint or creates a new one on resume", async () => {
    for (const reuse of [true, false]) {
      root = await createGitRepo("mini-agent-recover-checkpoint-");
      const initial = await captureBaseline({ workspaceRoot: root });
      const checkpointManager = new CheckpointManager({ workspaceRoot: root });
      const checkpoint = reuse
        ? await checkpointManager.createCheckpoint()
        : undefined;
      const recordedId = checkpoint?.checkpointId ?? "cp_missing";
      const tree = await prepareWorktree(root, "two", "two.txt", "two\n");
      const postTree = "9".repeat(40);
      const syntheticTree = postTree;
      const postFingerprint = `bl1-${"f".repeat(64)}`;
      const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-one/attempt-1/apply-1/change.patch`;
      const records = new Records()
        .planStarted(
          [
            { id: "one", type: "implementer", dependsOn: [], prompt: "One." },
            {
              id: "two",
              type: "implementer",
              dependsOn: ["one"],
              prompt: "Two.",
            },
          ],
          {
            baseline: { tree: initial.tree, fingerprint: initial.fingerprint },
          },
        )
        .nodeStarted("one", 1, {
          path: worktreeRelativePath(PLAN_ID, "one", 1),
          nodeBaselineTree: initial.tree,
          baselineFingerprint: initial.fingerprint,
        })
        .nodeFinished("one", 1)
        .applyStarted({
          nodeId: "one",
          applyId: APPLY_ID_A,
          applySequence: 1,
          patchRef,
          preFingerprint: initial.fingerprint,
          safetyCheckpointId: recordedId,
        })
        .applyPrepared({
          nodeId: "one",
          applyId: APPLY_ID_A,
          applySequence: 1,
          preTree: initial.tree,
          preFingerprint: initial.fingerprint,
          mergedTree: syntheticTree,
          postFingerprint,
          patchHash: `sha256-${"1".repeat(64)}`,
          filesChanged: 1,
        })
        .applyFinished({
          nodeId: "one",
          applyId: APPLY_ID_A,
          applySequence: 1,
          status: "applied",
          preTree: initial.tree,
          postTree,
          preFingerprint: initial.fingerprint,
          postFingerprint,
          filesChanged: 1,
          patchRef,
          checkpointId: recordedId,
          worktreePreserved: false,
        })
        .nodeStarted("two", 1, tree.worktree)
        .nodeFinished("two", 1);
      const { reconstructed } = reconstruct(records);
      expect(reconstructed.safetyCheckpointId).toBe(recordedId);
      expect(reconstructed.applySequence).toBe(1);
      const appended: GraphRecord[] = [];
      const { executor } = executorNeverCalled();
      const resumed = await resumeGraph({
        reconstruction: reconstructed,
        executor,
        gate: openGate(),
        signal: new AbortController().signal,
        apply: new WorktreeApplyService(),
        applyRuntime: { checkpoint: checkpointManager },
        workspaceRoot: root,
        isolation: tree.isolation,
        recordSink: async (record) => {
          appended.push(record);
        },
      });
      expect(resumed.status).toBe("completed");
      const started = appended.find(
        (record) => record.type === "apply_started",
      );
      expect(started).toMatchObject({
        type: "apply_started",
        nodeId: "two",
        applySequence: 2,
      });
      if (reuse) {
        expect(started).toMatchObject({ safetyCheckpointId: recordedId });
      } else {
        expect(started).not.toMatchObject({ safetyCheckpointId: recordedId });
        expect(
          (started as { safetyCheckpointId: string }).safetyCheckpointId,
        ).toMatch(/^cp_/);
      }
      const checkpointDirectory = path.join(root, ".mini-agent", "checkpoints");
      const count = async () => {
        try {
          return (await readdir(checkpointDirectory)).filter((name) =>
            name.startsWith("cp_"),
          ).length;
        } catch {
          return 0;
        }
      };
      expect(await count()).toBe(1);
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  }, 60_000);

  it("marks an ambiguous apply conflict when applied replay evidence is missing", async () => {
    root = await createGitRepo("mini-agent-recover-evidence-");
    const initial = await captureBaseline({ workspaceRoot: root });
    const checkpointManager = new CheckpointManager({ workspaceRoot: root });
    const checkpoint = await checkpointManager.createCheckpoint();
    const tree = await prepareWorktree(root, "two", "two.txt", "two\n");
    const { prepared } = await applyFromWorktree({
      workspace: root,
      worktree: tree.worktree,
      nodeId: "two",
      applyId: APPLY_ID_B,
      applySequence: 2,
    });
    await materializeTreeChange({
      workspaceRoot: root,
      fromTree: prepared.postTree,
      toTree: prepared.preTree,
    });
    await writeFile(path.join(root, "external.txt"), "x\n", "utf8");
    const onePatchRef = `.mini-agent/delegation/${PLAN_ID}/node-one/attempt-1/apply-1/change.patch`;
    const records = new Records()
      .planStarted(
        [
          { id: "one", type: "implementer", dependsOn: [], prompt: "One." },
          {
            id: "two",
            type: "implementer",
            dependsOn: ["one"],
            prompt: "Two.",
          },
        ],
        { baseline: { tree: initial.tree, fingerprint: initial.fingerprint } },
      )
      .nodeStarted("one", 1, {
        path: worktreeRelativePath(PLAN_ID, "one", 1),
        nodeBaselineTree: initial.tree,
        baselineFingerprint: initial.fingerprint,
      })
      .nodeFinished("one", 1)
      .applyStarted({
        nodeId: "one",
        applyId: APPLY_ID_A,
        applySequence: 1,
        patchRef: onePatchRef,
        preFingerprint: initial.fingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "one",
        applyId: APPLY_ID_A,
        applySequence: 1,
        preTree: initial.tree,
        preFingerprint: initial.fingerprint,
        mergedTree: "9".repeat(40),
        postFingerprint: `bl1-${"f".repeat(64)}`,
        patchHash: `sha256-${"1".repeat(64)}`,
        filesChanged: 1,
      })
      .applyFinished({
        nodeId: "one",
        applyId: APPLY_ID_A,
        applySequence: 1,
        status: "applied",
        preTree: initial.tree,
        postTree: "9".repeat(40),
        preFingerprint: initial.fingerprint,
        postFingerprint: `bl1-${"f".repeat(64)}`,
        filesChanged: 1,
        patchRef: onePatchRef,
        checkpointId: checkpoint.checkpointId,
      })
      .nodeStarted("two", 1, tree.worktree)
      .nodeFinished("two", 1)
      .applyStarted({
        nodeId: "two",
        applyId: APPLY_ID_B,
        applySequence: 2,
        patchRef: prepared.patchRef,
        preFingerprint: prepared.preFingerprint,
        safetyCheckpointId: checkpoint.checkpointId,
      })
      .applyPrepared({
        nodeId: "two",
        applyId: APPLY_ID_B,
        applySequence: 2,
        ...preparedEvidenceFields(prepared),
      });
    const { reconstructed } = reconstruct(records);
    const appended: GraphRecord[] = [];
    const { executor } = executorNeverCalled();
    const resumed = await resumeGraph({
      reconstruction: reconstructed,
      executor,
      gate: openGate(),
      signal: new AbortController().signal,
      apply: new WorktreeApplyService(),
      applyRuntime: { checkpoint: checkpointManager },
      workspaceRoot: root,
      isolation: tree.isolation,
      recordSink: async (record) => {
        appended.push(record);
      },
    });
    expect(resumed.status).toBe("partial");
    expect(appended[1]).toMatchObject({
      type: "apply_recovered",
      nodeId: "two",
      status: "conflict",
      reason: "apply_interrupted",
      error: { code: "apply_conflict", details: { cause: "patch_missing" } },
    });
    await expect(
      readFile(path.join(root, "external.txt"), "utf8"),
    ).resolves.toMatch(/^x\r?\n$/);
    const after = new Records();
    after.records.push(...records.records, ...appended);
    expect(reconstruct(after).reconstructed.status).toBe("partial");
  }, 60_000);
});

describe.skipIf(!gitAvailable)(
  "resume isolation validation for unresolved applies",
  () => {
    it("requires worktree/repository capability when only an apply is unresolved", async () => {
      root = await createGitRepo("mini-agent-resume-apply-validation-");
      const baseline = await captureBaseline({ workspaceRoot: root });
      const records = new Records()
        .planStarted(
          [
            {
              id: "build",
              type: "implementer",
              dependsOn: [],
              prompt: "Build.",
            },
          ],
          {
            baseline: {
              tree: baseline.tree,
              fingerprint: baseline.fingerprint,
            },
          },
        )
        .nodeStarted("build", 1, {
          path: worktreeRelativePath(PLAN_ID, "build", 1),
          nodeBaselineTree: baseline.tree,
          baselineFingerprint: baseline.fingerprint,
        })
        .nodeFinished("build", 1);
      const { reconstructed } = reconstruct(records);
      const outcome = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: root,
        policy: "reject",
      });
      expect(outcome).toMatchObject({ ok: true, required: true });
    }, 60_000);
  },
);
