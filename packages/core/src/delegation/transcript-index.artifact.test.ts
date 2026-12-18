import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunLockLostError } from "../run-lock.js";
import type { Usage } from "../types.js";
import { emptyUsage } from "../usage.js";
import { type GraphClock, runGraph } from "./graph-engine.js";
import type { GraphReport } from "./graph-report.js";
import { createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
} from "./node-executor.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import { SessionNotDurableError } from "./recorder.js";
import type { GraphRecord } from "./records.js";
import { resumeGraph } from "./resume.js";
import { openGate } from "./test-support.js";
import {
  buildTranscriptIndexFromReconstructed,
  type TranscriptIndex,
  transcriptIndexArtifactPath,
  writeTranscriptIndexArtifact,
} from "./transcript-index.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const SESSION_ID = "session_1";
const TREE_A = "b".repeat(40);
const TREE_B = "c".repeat(40);
const FP_A = `bl1-${"a".repeat(64)}`;
const FP_B = `bl1-${"d".repeat(64)}`;
const PATCH_HASH = `sha256-${"e".repeat(64)}`;
const APPLY_ID = "apply_0123456789ABCDEFGHJKMNPQRS";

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

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-index-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function planOf() {
  return createAcceptedPlan({
    planId: PLAN_ID,
    nodes: [
      { id: "scan", type: "explore", prompt: "Scan.", dependsOn: [] },
      {
        id: "report",
        type: "reviewer",
        prompt: "Report.",
        dependsOn: ["scan"],
      },
    ],
  });
}

function transcriptFor(nodeId: string, attempt: number): string {
  return `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/${nodeId}/attempt-${attempt}.jsonl`;
}

function executorOf(
  options: { includeTranscript?: boolean } = {},
): NodeExecutor {
  return {
    async execute(input): Promise<DelegationExecutionFacts> {
      return {
        envelope: {
          status: "completed",
          summary: `${input.nodeId} done`,
          findings: [],
        },
        usage: USAGE,
        ...(options.includeTranscript === false
          ? {}
          : {
              transcriptPath: transcriptFor(input.nodeId, input.attempt),
            }),
      };
    },
  };
}

function recordSink(
  options: {
    onRecord?: (record: GraphRecord) => Promise<void> | void;
    failOnFinished?: boolean;
  } = {},
) {
  const records: GraphRecord[] = [];
  return {
    records,
    sink: async (record: GraphRecord): Promise<void> => {
      await options.onRecord?.(record);
      if (options.failOnFinished && record.type === "graph_finished") {
        throw new Error("session append failed");
      }
      records.push(record);
    },
  };
}

function reconstruct(records: readonly GraphRecord[]) {
  const content = records.map((record) => JSON.stringify(record)).join("\n");
  const scan = scanDelegationRecords(content);
  return reconstructGraph(scan.records, PLAN_ID, { warnings: scan.warnings });
}

function artifactPath(): string {
  return path.join(
    workspace,
    ...transcriptIndexArtifactPath(PLAN_ID).split("/"),
  );
}

describe("Transcript index artifact", () => {
  it("TI-02 writes the artifact atomically after graph_finished and matches reconstruction", async () => {
    const artifact = artifactPath();
    let existedDuringFinish: boolean | undefined;
    const harness = recordSink({
      onRecord: async (record) => {
        if (record.type === "graph_finished") {
          existedDuringFinish = await exists(artifact);
        }
      },
    });

    const result = await runGraph({
      plan: planOf(),
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      recordSink: harness.sink,
    });

    expect(existedDuringFinish).toBe(false);
    expect(result.status).toBe("completed");
    expect(result.transcriptIndexPath).toBe(
      `.mini-agent/delegation/${PLAN_ID}/transcript-index.json`,
    );
    expect(await exists(artifact)).toBe(true);

    const written = JSON.parse(
      await readFile(artifact, "utf8"),
    ) as TranscriptIndex;
    const expected = buildTranscriptIndexFromReconstructed(
      reconstruct(harness.records),
    );
    expect(written).toEqual(expected);
    expect(written).toMatchObject({
      indexVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphStatus: "completed",
    });
    expect(written.entries).toEqual([
      {
        nodeId: "scan",
        attempt: 1,
        type: "explore",
        status: "completed",
        applyStatus: "not_applicable",
        transcriptPath: transcriptFor("scan", 1),
        transcriptSource: "live",
        startedAt: result.nodes[0]?.timings.startedAt,
        finishedAt: result.nodes[0]?.timings.finishedAt,
        durationMs: result.nodes[0]?.timings.durationMs,
        usage: USAGE,
      },
      {
        nodeId: "report",
        attempt: 1,
        type: "reviewer",
        status: "completed",
        applyStatus: "not_applicable",
        transcriptPath: transcriptFor("report", 1),
        transcriptSource: "live",
        startedAt: result.nodes[1]?.timings.startedAt,
        finishedAt: result.nodes[1]?.timings.finishedAt,
        durationMs: result.nodes[1]?.timings.durationMs,
        usage: USAGE,
      },
    ]);

    if (process.platform !== "win32") {
      const planDir = path.dirname(artifact);
      expect((await stat(planDir)).mode & 0o777).toBe(0o700);
      expect((await stat(artifact)).mode & 0o777).toBe(0o600);
    }
  });

  it("TI-02 atomically replaces an existing private artifact across platforms", async () => {
    const first: TranscriptIndex = {
      indexVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphStatus: "completed",
      entries: [],
    };
    const second: TranscriptIndex = {
      ...first,
      graphAttempt: 2,
      graphStatus: "cancelled",
    };
    const artifact = artifactPath();

    await writeTranscriptIndexArtifact(workspace, first);
    expect(JSON.parse(await readFile(artifact, "utf8"))).toEqual(first);
    // Replacing an existing target proves Windows writable atomic replacement
    // through the shared private writer as well as the POSIX rename path.
    await writeTranscriptIndexArtifact(workspace, second);
    expect(JSON.parse(await readFile(artifact, "utf8"))).toEqual(second);
    expect(await readdir(path.dirname(artifact))).toEqual([
      "transcript-index.json",
    ]);
    const info = await stat(artifact);
    expect(info.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(path.dirname(artifact))).mode & 0o777).toBe(0o700);
      expect(info.mode & 0o777).toBe(0o600);
    }
  });

  it("TI-02 skips the artifact without a sessionId or workspace and writes no file when finalization is not durable", async () => {
    const plan = planOf();

    const noSession = await runGraph({
      plan,
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      workspaceRoot: workspace,
    });
    expect(noSession.status).toBe("completed");
    expect(noSession).not.toHaveProperty("transcriptIndexPath");
    expect(await exists(artifactPath())).toBe(false);

    const noWorkspace = await runGraph({
      plan,
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      sessionId: SESSION_ID,
    });
    expect(noWorkspace.status).toBe("completed");
    expect(noWorkspace).not.toHaveProperty("transcriptIndexPath");

    // A session without a durable record sink has no durable graph_finished.
    const noDurableSink = await runGraph({
      plan,
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
    });
    expect(noDurableSink.status).toBe("completed");
    expect(noDurableSink).not.toHaveProperty("transcriptIndexPath");
    expect(await exists(artifactPath())).toBe(false);

    const harness = recordSink();
    await expect(
      runGraph({
        plan,
        executor: executorOf(),
        signal: new AbortController().signal,
        permissionMode: "ask",
        isolationMode: "none",
        clock: new StepClock(),
        gate: openGate(),
        sessionId: SESSION_ID,
        workspaceRoot: workspace,
        recordSink: async (record) => {
          if (record.type === "graph_finished") {
            throw new Error("session append failed");
          }
          await harness.sink(record);
        },
      }),
    ).rejects.toBeInstanceOf(SessionNotDurableError);
    expect(await exists(artifactPath())).toBe(false);

    const failed = await runGraph({
      plan,
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: {
        async acquire() {
          throw new Error("gate unavailable");
        },
      },
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      recordSink: harness.sink,
    });
    expect(failed.status).toBe("failed");
    expect(failed).not.toHaveProperty("transcriptIndexPath");
    expect(await exists(artifactPath())).toBe(false);
  });

  it("TI-02 writes no artifact for an attempt interrupted by lock loss", async () => {
    const harness = recordSink();
    let lost = false;
    const resultPromise = runGraph({
      plan: planOf(),
      executor: {
        async execute(): Promise<DelegationExecutionFacts> {
          lost = true;
          return {
            envelope: {
              status: "completed",
              summary: "done",
              findings: [],
            },
            usage: USAGE,
            transcriptPath: transcriptFor("scan", 1),
          };
        },
      },
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      lock: { verify: async () => !lost },
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      recordSink: harness.sink,
    });

    await expect(resultPromise).rejects.toBeInstanceOf(RunLockLostError);
    expect(
      harness.records.some((record) => record.type === "graph_finished"),
    ).toBe(false);
    expect(await exists(artifactPath())).toBe(false);
  });

  it("TI-02 turns a write failure into a bounded warning without altering graph status", async () => {
    const delegationDir = path.join(workspace, ".mini-agent", "delegation");
    await mkdir(delegationDir, { recursive: true });
    // A file where the plan directory must be created makes the write fail.
    await writeFile(path.join(delegationDir, PLAN_ID), "blocked", "utf8");
    const harness = recordSink();
    const reports: GraphReport[] = [];

    const result = await runGraph({
      plan: planOf(),
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      recordSink: harness.sink,
      onGraphReport: (report) => reports.push(report),
    });

    expect(result.status).toBe("completed");
    expect(result).not.toHaveProperty("transcriptIndexPath");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toMatch(/could not write transcript index/i);
    expect(result.warnings?.[0]).not.toContain(workspace);
    expect(result.warnings?.[0]?.length).toBeLessThanOrEqual(500);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.warnings).toEqual(result.warnings);
    const finished = harness.records.find(
      (record) => record.type === "graph_finished",
    );
    expect(finished).toMatchObject({ status: "completed" });
  });

  it("TI-02 keeps the write-failure warning visible when other warnings fill the cap", async () => {
    const delegationDir = path.join(workspace, ".mini-agent", "delegation");
    await mkdir(delegationDir, { recursive: true });
    await writeFile(path.join(delegationDir, PLAN_ID), "blocked", "utf8");
    const reports: GraphReport[] = [];

    const result = await runGraph({
      plan: planOf(),
      executor: executorOf(),
      signal: new AbortController().signal,
      permissionMode: "ask",
      isolationMode: "none",
      clock: new StepClock(),
      gate: openGate(),
      warnings: Array.from({ length: 10 }, (_, index) => `warning ${index}`),
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      recordSink: recordSink().sink,
      onGraphReport: (report) => reports.push(report),
    });

    expect(result.warnings?.[0]).toMatch(/could not write transcript index/i);
    expect(result.warnings).toHaveLength(10);
    expect(result.warnings?.at(-1)).toBe("2 more warnings omitted.");
    expect(reports[0]?.warnings).toEqual(result.warnings);
  });

  it("TI-02 derives parity across a resumed attempt with historical attempts", async () => {
    const prior: GraphRecord[] = [
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 1,
        at: at(1),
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
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 2,
        at: at(2),
        type: "node_started",
        nodeId: "scan",
        attempt: 1,
        subagentType: "explore",
        kind: "read-only",
        resumed: false,
        startedAt: at(2),
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 3,
        at: at(3),
        type: "node_finished",
        nodeId: "scan",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        transcriptPath: transcriptFor("scan", 1),
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 4,
        at: at(4),
        type: "node_started",
        nodeId: "report",
        attempt: 1,
        subagentType: "reviewer",
        kind: "read-only",
        resumed: false,
        startedAt: at(4),
      },
    ];
    const records = [...prior];
    const reconstructed = reconstruct(records);
    expect(reconstructed.status).toBe("interrupted");

    const result = await resumeGraph({
      reconstruction: reconstructed,
      executor: executorOf(),
      gate: openGate(),
      signal: new AbortController().signal,
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      clock: new StepClock(),
      recordSink: async (record) => {
        records.push(record);
      },
    });

    expect(result.status).toBe("completed");
    expect(result.transcriptIndexPath).toBe(
      `.mini-agent/delegation/${PLAN_ID}/transcript-index.json`,
    );
    const written = JSON.parse(
      await readFile(artifactPath(), "utf8"),
    ) as TranscriptIndex;
    const expected = buildTranscriptIndexFromReconstructed(
      reconstruct(records),
    );
    expect(written).toEqual(expected);
    expect(written).toMatchObject({
      indexVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 2,
      graphStatus: "completed",
    });
    expect(
      written.entries.map((entry) => [
        entry.nodeId,
        entry.attempt,
        entry.status,
      ]),
    ).toEqual([
      ["scan", 1, "completed"],
      ["report", 1, "interrupted"],
      ["report", 2, "completed"],
    ]);
    expect(written.entries[1]).toMatchObject({
      transcriptPath: null,
      transcriptSource: "none",
      startedAt: at(4),
      finishedAt: null,
      durationMs: null,
      usage: emptyUsage(),
    });
    expect(written.entries[2]).toMatchObject({
      transcriptPath: transcriptFor("report", 2),
      transcriptSource: "live",
      usage: USAGE,
    });
  });

  it("TI-02 keeps seeded worktree transcript pointers in a resumed artifact", async () => {
    const archivePath = `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/transcript.jsonl`;
    const worktreePath = `.mini-agent/worktrees/${PLAN_ID}/node-build/attempt-1`;
    const livePath = `${worktreePath}/.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/build/attempt-1.jsonl`;
    const patchRef = `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/apply-1/change.patch`;
    const records: GraphRecord[] = [
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 1,
        at: at(1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "worktree",
        applyMode: "pending",
        baseline: { tree: TREE_A, fingerprint: FP_A },
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          {
            id: "build",
            type: "implementer",
            dependsOn: [],
            prompt: "Build.",
          },
          {
            id: "review",
            type: "reviewer",
            dependsOn: ["build"],
            prompt: "Review.",
          },
        ],
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 2,
        at: at(2),
        type: "node_started",
        nodeId: "build",
        attempt: 1,
        subagentType: "implementer",
        kind: "implementer",
        resumed: false,
        startedAt: at(2),
        worktree: {
          path: worktreePath,
          nodeBaselineTree: TREE_A,
          baselineFingerprint: FP_A,
        },
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 3,
        at: at(3),
        type: "node_finished",
        nodeId: "build",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        transcriptPath: archivePath,
        liveTranscriptPath: livePath,
        worktreePreserved: true,
        applyStatus: "pending",
        envelope: { status: "completed", summary: "built" },
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 4,
        at: at(4),
        type: "apply_started",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID,
        applySequence: 1,
        patchRef,
        preFingerprint: FP_A,
        approval: { required: false },
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 5,
        at: at(5),
        type: "apply_prepared",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID,
        applySequence: 1,
        preTree: TREE_A,
        preFingerprint: FP_A,
        mergedTree: TREE_B,
        postFingerprint: FP_B,
        patchHash: PATCH_HASH,
        filesChanged: 1,
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 6,
        at: at(6),
        type: "apply_finished",
        nodeId: "build",
        attempt: 1,
        applyAttempt: 1,
        applyId: APPLY_ID,
        status: "applied",
        applySequence: 1,
        preTree: TREE_A,
        postTree: TREE_B,
        preFingerprint: FP_A,
        postFingerprint: FP_B,
        filesChanged: 1,
        patchRef,
        startedAt: at(5),
        finishedAt: at(6),
        durationMs: 1_000,
        error: null,
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: false,
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 7,
        at: at(7),
        type: "node_started",
        nodeId: "review",
        attempt: 1,
        subagentType: "reviewer",
        kind: "read-only",
        resumed: false,
        startedAt: at(7),
      },
    ];
    const reconstructed = reconstruct(records);
    expect(reconstructed.status).toBe("interrupted");

    const result = await resumeGraph({
      reconstruction: reconstructed,
      executor: executorOf(),
      gate: openGate(),
      signal: new AbortController().signal,
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      clock: new StepClock(),
      recordSink: async (record) => {
        records.push(record);
      },
    });

    expect(result.status).toBe("completed");
    const written = JSON.parse(
      await readFile(artifactPath(), "utf8"),
    ) as TranscriptIndex;
    expect(written).toEqual(
      buildTranscriptIndexFromReconstructed(reconstruct(records)),
    );
    expect(written.entries).toEqual([
      expect.objectContaining({
        nodeId: "build",
        attempt: 1,
        type: "implementer",
        status: "completed",
        applyStatus: "applied",
        transcriptPath: archivePath,
        liveTranscriptPath: livePath,
        transcriptSource: "archive",
      }),
      expect.objectContaining({
        nodeId: "review",
        attempt: 1,
        type: "reviewer",
        status: "interrupted",
        applyStatus: "not_applicable",
        transcriptPath: null,
        transcriptSource: "none",
      }),
      expect.objectContaining({
        nodeId: "review",
        attempt: 2,
        type: "reviewer",
        status: "completed",
        applyStatus: "not_applicable",
        transcriptPath: transcriptFor("review", 2),
        transcriptSource: "live",
      }),
    ]);
  });

  it("TI-02 omits seeded nodes that never had an attempt record in resumed artifacts", async () => {
    const records: GraphRecord[] = [
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 1,
        at: at(1),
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
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 2,
        at: at(2),
        type: "node_started",
        nodeId: "scan",
        attempt: 1,
        subagentType: "explore",
        kind: "read-only",
        resumed: false,
        startedAt: at(2),
      },
      {
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 1,
        graphSeq: 3,
        at: at(3),
        type: "node_finished",
        nodeId: "scan",
        attempt: 1,
        status: "failed",
        usage: USAGE,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        error: { code: "subagent_error", message: "failed" },
      },
    ];
    const reconstructed = reconstruct(records);
    expect(reconstructed.status).toBe("interrupted");
    expect(reconstructed.nodes?.map((node) => node.attempt)).toEqual([1, null]);

    const result = await resumeGraph({
      reconstruction: reconstructed,
      executor: {
        async execute(): Promise<DelegationExecutionFacts> {
          throw new Error("no node should run");
        },
      },
      gate: openGate(),
      signal: new AbortController().signal,
      sessionId: SESSION_ID,
      workspaceRoot: workspace,
      clock: new StepClock(),
      recordSink: async (record) => {
        records.push(record);
      },
    });

    expect(result.status).toBe("failed");
    const written = JSON.parse(
      await readFile(artifactPath(), "utf8"),
    ) as TranscriptIndex;
    expect(written).toEqual(
      buildTranscriptIndexFromReconstructed(reconstruct(records)),
    );
    expect(written.entries.map((entry) => entry.nodeId)).toEqual(["scan"]);
  });
});
