import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../errors.js";
import { applyTreeRefName } from "./apply-paths.js";
import { buildGraphGcReport, parseGraphGcOlderThan } from "./graph-gc.js";
import { applyGraphGc } from "./graph-gc-delete.js";

const PLAN_A = "plan_0123456789ABCDEFGHJKMNPQRS";
const PLAN_B = "plan_0123456789ABCDEFGHJKMNPQRT";
const PLAN_C = "plan_0123456789ABCDEFGHJKMNPQRV";
const PLAN_ORPHAN = "plan_0123456789ABCDEFGHJKMNPQRW";
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};
const ROLLBACK_ID = "rollback_0123456789ABCDEFGHJKMNPQRS";
const APPLY_ID = "apply_0123456789ABCDEFGHJKMNPQRS";

let workspace: string;
let sessionsDir: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-gc-core-"));
  sessionsDir = path.join(workspace, ".mini-agent", "sessions");
  await mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(date: string): string {
  return new Date(date).toISOString();
}

function base(planId: string, seq: number, timestamp: string, attempt = 1) {
  return {
    recordVersion: 1 as const,
    planId,
    graphAttempt: attempt,
    graphSeq: seq,
    at: at(timestamp),
  };
}

function planStarted(
  planId: string,
  timestamp: string,
  options: {
    nodes?: unknown[];
    isolationMode?: "none" | "worktree" | "serial-unisolated";
    baseline?: { tree: string; fingerprint: string };
  } = {},
) {
  return {
    ...base(planId, 1, timestamp),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "ask",
    isolationMode: options.isolationMode ?? "none",
    ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes: options.nodes ?? [
      { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
    ],
  };
}

function nodeStarted(
  planId: string,
  seq: number,
  nodeId: string,
  timestamp: string,
  options: {
    subagentType?: "explore" | "reviewer" | "implementer";
    kind?: "read-only" | "implementer";
    attempt?: number;
    worktree?: {
      path: string;
      nodeBaselineTree: string;
      baselineFingerprint: string;
    };
  } = {},
) {
  return {
    ...base(planId, seq, timestamp),
    type: "node_started",
    nodeId,
    attempt: options.attempt ?? 1,
    subagentType: options.subagentType ?? "explore",
    kind: options.kind ?? "read-only",
    resumed: false,
    startedAt: at(timestamp),
    ...(options.worktree !== undefined ? { worktree: options.worktree } : {}),
  };
}

function nodeFinished(
  planId: string,
  seq: number,
  nodeId: string,
  status: "completed" | "failed" | "cancelled",
  timestamp: string,
  options: {
    attempt?: number;
    transcriptPath?: string;
    worktreePreserved?: boolean;
  } = {},
) {
  return {
    ...base(planId, seq, timestamp),
    type: "node_finished",
    nodeId,
    attempt: options.attempt ?? 1,
    status,
    usage: USAGE,
    startedAt: at(timestamp),
    finishedAt: at(timestamp),
    durationMs: 0,
    ...(options.transcriptPath !== undefined
      ? { transcriptPath: options.transcriptPath }
      : {}),
    ...(options.worktreePreserved !== undefined
      ? { worktreePreserved: options.worktreePreserved }
      : {}),
    ...(status === "completed"
      ? { envelope: { status: "completed", summary: `done ${nodeId}` } }
      : status === "failed"
        ? { error: { code: "subagent_error", message: `${nodeId} failed` } }
        : {
            envelope: { status: "cancelled", summary: `cancelled ${nodeId}` },
          }),
  };
}

function counts(
  nodes: Partial<Record<string, number>>,
  apply: Partial<Record<string, number>> = {},
) {
  return {
    total:
      (nodes.completed ?? 0) + (nodes.failed ?? 0) + (nodes.cancelled ?? 0),
    nodes: {
      pending: 0,
      ready: 0,
      running: 0,
      completed: nodes.completed ?? 0,
      failed: nodes.failed ?? 0,
      blocked: nodes.blocked ?? 0,
      cancelled: nodes.cancelled ?? 0,
      budget_exceeded: nodes.budget_exceeded ?? 0,
      interrupted: nodes.interrupted ?? 0,
    },
    apply: {
      not_applicable: apply.not_applicable ?? 0,
      pending: apply.pending ?? 0,
      running: apply.running ?? 0,
      applied: apply.applied ?? 0,
      conflict: apply.conflict ?? 0,
      failed: apply.failed ?? 0,
      skipped: apply.skipped ?? 0,
    },
  };
}

function graphFinished(
  planId: string,
  seq: number,
  timestamp: string,
  status: "completed" | "failed" | "partial" | "cancelled",
  nodeCounts: Parameters<typeof counts>[0],
  applyCounts: Parameters<typeof counts>[1] = { not_applicable: 1 },
) {
  const nodeCount =
    (nodeCounts.completed ?? 0) +
    (nodeCounts.failed ?? 0) +
    (nodeCounts.cancelled ?? 0);
  return {
    ...base(planId, seq, timestamp),
    type: "graph_finished",
    status,
    counts: counts(nodeCounts, applyCounts),
    usage: {
      inputTokens: nodeCount * 10,
      outputTokens: nodeCount * 5,
      totalTokens: nodeCount * 15,
    },
    startedAt: at(timestamp),
    finishedAt: at(timestamp),
    durationMs: 0,
    summary: `Plan ${planId}: ${status}`,
  };
}

function completedReadOnly(
  planId: string,
  date = "2026-01-01T00:00:00Z",
): unknown[] {
  return [
    planStarted(planId, date),
    nodeStarted(planId, 2, "scan", date),
    nodeFinished(planId, 3, "scan", "completed", date),
    graphFinished(planId, 4, date, "completed", { completed: 1 }),
  ];
}

function worktreePlanRecords(planId: string, date: string): unknown[] {
  const worktree = {
    path: `.mini-agent/worktrees/${planId}/node-impl/attempt-1`,
    nodeBaselineTree: BASELINE.tree,
    baselineFingerprint: BASELINE.fingerprint,
  };
  return [
    planStarted(planId, date, {
      isolationMode: "worktree",
      baseline: BASELINE,
      nodes: [
        { id: "impl", type: "implementer", dependsOn: [], prompt: "Do it." },
        {
          id: "review",
          type: "reviewer",
          dependsOn: ["impl"],
          prompt: "Review it.",
        },
      ],
    }),
    nodeStarted(planId, 2, "impl", date, {
      subagentType: "implementer",
      kind: "implementer",
      worktree,
    }),
    nodeFinished(planId, 3, "impl", "completed", date, {
      transcriptPath: `.mini-agent/delegation/${planId}/node-impl/attempt-1/transcript.jsonl`,
      worktreePreserved: true,
    }),
    nodeStarted(planId, 4, "review", date, { subagentType: "reviewer" }),
    nodeFinished(planId, 5, "review", "completed", date),
    graphFinished(
      planId,
      6,
      date,
      "completed",
      { completed: 2 },
      { not_applicable: 2 },
    ),
  ];
}

async function writeSession(
  fileName: string,
  sessionId: string,
  records: readonly unknown[],
): Promise<string> {
  const filePath = path.join(sessionsDir, fileName);
  const lines = [
    JSON.stringify({
      type: "session_start",
      id: sessionId,
      createdAt: at("2026-01-01T00:00:00Z"),
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
    }),
    ...records.map((record) => JSON.stringify(record)),
  ];
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

async function writeArtifact(
  relativePosix: string,
  content: string,
): Promise<string> {
  const target = path.join(workspace, ...relativePosix.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return target;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trimEnd();
}

async function initGitRepo(): Promise<string> {
  git(workspace, ["init", "-q"]);
  git(workspace, ["config", "user.email", "test@example.com"]);
  git(workspace, ["config", "user.name", "Test User"]);
  await writeFile(path.join(workspace, "README.md"), "# test\n", "utf8");
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-qm", "initial"]);
  return git(workspace, ["rev-parse", "HEAD"]);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

function hasRef(ref: string): boolean {
  try {
    git(workspace, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

describe("parseGraphGcOlderThan", () => {
  it("accepts non-negative integer days and rejects invalid values", () => {
    expect(parseGraphGcOlderThan("0")).toBe(0);
    expect(parseGraphGcOlderThan("7")).toBe(7);
    expect(parseGraphGcOlderThan(3)).toBe(3);
    for (const invalid of ["", "-1", "1.5", "abc", " 2", "1e3"]) {
      expect(() => parseGraphGcOlderThan(invalid)).toThrow(ConfigError);
    }
    expect(() => parseGraphGcOlderThan(-1)).toThrow(ConfigError);
    expect(() => parseGraphGcOlderThan(1.5)).toThrow(ConfigError);
  });
});

describe("buildGraphGcReport", () => {
  it("inventories archives, transcript index, private refs, and totals without mutation", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      worktreePlanRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archiveRoot = `.mini-agent/delegation/${PLAN_A}`;
    const transcript = `${archiveRoot}/node-impl/attempt-1/transcript.jsonl`;
    const index = `${archiveRoot}/transcript-index.json`;
    const patch = `${archiveRoot}/node-impl/attempt-1/apply-1/change.patch`;
    await writeArtifact(transcript, '{"role":"user"}\n');
    await writeArtifact(index, '{"indexVersion":1}\n');
    await writeArtifact(patch, "diff --git a b\n");
    const worktree = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    await writeArtifact(`${worktree}/src/file.txt`, "hello");
    git(workspace, [
      "update-ref",
      `refs/mini-agent/delegation/${PLAN_A}/baseline`,
      head,
    ]);
    git(workspace, [
      "update-ref",
      `refs/mini-agent/delegation/${PLAN_A}/node-impl/attempt-1/baseline`,
      head,
    ]);
    git(workspace, [
      "update-ref",
      `refs/mini-agent/delegation/${PLAN_ORPHAN}/baseline`,
      head,
    ]);
    await writeArtifact(
      `.mini-agent/delegation/${PLAN_ORPHAN}/leftover.txt`,
      "orphan",
    );
    await writeArtifact(
      `.mini-agent/worktrees/${PLAN_ORPHAN}/node-x/attempt-1/file.txt`,
      "orphan worktree",
    );
    const sessionBefore = await readFile(sessionPath, "utf8");
    const archiveBefore = await readFile(
      path.join(workspace, ...transcript.split("/")),
      "utf8",
    );

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });

    expect(report.gcVersion).toBe(1);
    expect(report.applied).toBe(false);
    expect(report.filters).toEqual({});
    expect(report.plans).toHaveLength(1);
    const plan = report.plans[0];
    expect(plan).toBeDefined();
    if (plan === undefined) {
      return;
    }
    expect(plan.planId).toBe(PLAN_A);
    expect(plan.status).toBe("completed");
    expect(plan.eligible).toBe(true);
    expect(plan.reasons).toEqual([]);
    expect(plan.sessionPath).toBe(sessionPath);
    expect(plan.lastRecordAt).toBe(at("2026-01-01T00:00:00Z"));
    expect(plan.archive.directory).toBe(archiveRoot);
    expect(plan.archive.exists).toBe(true);
    expect(plan.archive.files.map((file) => file.path)).toEqual([
      `${archiveRoot}/node-impl/attempt-1/apply-1/change.patch`,
      `${archiveRoot}/node-impl/attempt-1/transcript.jsonl`,
      index,
    ]);
    expect(plan.archive.fileCount).toBe(3);
    expect(plan.archive.bytes).toBe(
      Buffer.byteLength("diff --git a b\n") +
        Buffer.byteLength('{"role":"user"}\n') +
        Buffer.byteLength('{"indexVersion":1}\n'),
    );
    expect(plan.transcriptIndex).toEqual({
      path: index,
      exists: true,
      bytes: Buffer.byteLength('{"indexVersion":1}\n'),
    });
    expect(plan.privateRefs).toEqual([
      `refs/mini-agent/delegation/${PLAN_A}/baseline`,
      `refs/mini-agent/delegation/${PLAN_A}/node-impl/attempt-1/baseline`,
    ]);
    expect(plan.worktrees).toEqual([
      {
        nodeId: "impl",
        attempt: 1,
        path: worktree,
        exists: true,
        retained: true,
        bytes: Buffer.byteLength("hello"),
      },
    ]);
    expect(plan.rollbacks).toEqual([]);
    expect(plan.rollbackAudit).toEqual([]);
    expect(plan.bytes).toBe(plan.archive.bytes + Buffer.byteLength("hello"));
    expect(plan.warnings).toEqual([]);
    expect(report.totals).toEqual({
      plans: 1,
      eligiblePlans: 1,
      archiveFiles: 3,
      archiveBytes: plan.archive.bytes,
      worktrees: 1,
      worktreeBytes: Buffer.byteLength("hello"),
      privateRefs: 2,
      bytes: plan.bytes,
    });
    expect(report.warnings).toEqual([
      `Unrecorded orphan delegation artifact entry: .mini-agent/delegation/${PLAN_ORPHAN}; not deleted.`,
      `Unrecorded orphan private ref: refs/mini-agent/delegation/${PLAN_ORPHAN}/baseline; not deleted.`,
      `Unrecorded orphan worktree entry: .mini-agent/worktrees/${PLAN_ORPHAN}; not deleted.`,
    ]);

    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(
      await readFile(path.join(workspace, ...transcript.split("/")), "utf8"),
    ).toBe(archiveBefore);
    expect(
      await pathExists(
        path.join(
          workspace,
          ".mini-agent",
          "delegation",
          PLAN_ORPHAN,
          "leftover.txt",
        ),
      ),
    ).toBe(true);
    expect(
      await pathExists(
        path.join(
          workspace,
          ".mini-agent",
          "worktrees",
          PLAN_ORPHAN,
          "node-x",
          "attempt-1",
          "file.txt",
        ),
      ),
    ).toBe(true);
  });

  it("treats completed, partial, failed, and cancelled as terminal and others as ineligible", async () => {
    const completed = await writeSession(
      "completed.jsonl",
      "session-completed",
      completedReadOnly(PLAN_A),
    );
    const partial = await writeSession("partial.jsonl", "session-partial", [
      planStarted(PLAN_B, "2026-01-01T00:00:00Z", {
        nodes: [
          { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
          {
            id: "report",
            type: "reviewer",
            dependsOn: ["scan"],
            prompt: "Report.",
          },
        ],
      }),
      nodeStarted(PLAN_B, 2, "scan", "2026-01-01T00:00:00Z"),
      nodeFinished(PLAN_B, 3, "scan", "completed", "2026-01-01T00:00:00Z"),
      nodeStarted(PLAN_B, 4, "report", "2026-01-01T00:00:00Z", {
        subagentType: "reviewer",
      }),
      nodeFinished(PLAN_B, 5, "report", "failed", "2026-01-01T00:00:00Z"),
      graphFinished(
        PLAN_B,
        6,
        "2026-01-01T00:00:00Z",
        "partial",
        { completed: 1, failed: 1 },
        { not_applicable: 2 },
      ),
    ]);
    const failed = await writeSession("failed.jsonl", "session-failed", [
      planStarted(PLAN_C, "2026-01-01T00:00:00Z"),
      nodeStarted(PLAN_C, 2, "scan", "2026-01-01T00:00:00Z"),
      nodeFinished(PLAN_C, 3, "scan", "failed", "2026-01-01T00:00:00Z"),
      graphFinished(PLAN_C, 4, "2026-01-01T00:00:00Z", "failed", { failed: 1 }),
    ]);
    const cancelled = await writeSession(
      "cancelled.jsonl",
      "session-cancelled",
      [
        planStarted(PLAN_ORPHAN, "2026-01-01T00:00:00Z"),
        nodeStarted(PLAN_ORPHAN, 2, "scan", "2026-01-01T00:00:00Z"),
        nodeFinished(
          PLAN_ORPHAN,
          3,
          "scan",
          "cancelled",
          "2026-01-01T00:00:00Z",
        ),
        graphFinished(PLAN_ORPHAN, 4, "2026-01-01T00:00:00Z", "cancelled", {
          cancelled: 1,
        }),
      ],
    );
    const interrupted = await writeSession(
      "interrupted.jsonl",
      "session-interrupted",
      [
        planStarted(PLAN_A, "2026-01-01T00:00:00Z"),
        nodeStarted(PLAN_A, 2, "scan", "2026-01-01T00:00:00Z"),
      ],
    );
    const rejected = await writeSession("rejected.jsonl", "session-rejected", [
      {
        ...base(PLAN_B, 1, "2026-01-01T00:00:00Z"),
        type: "plan_rejected",
        stage: "validation",
        errors: [
          { code: "plan_empty", message: "A plan must contain a node." },
        ],
      },
    ]);
    const unsupported = await writeSession(
      "unsupported.jsonl",
      "session-unsupported",
      [
        {
          type: "plan_started",
          recordVersion: 2,
          planId: PLAN_C,
          graphAttempt: 1,
          graphSeq: 1,
        },
      ],
    );
    const corrupt = await writeSession("corrupt.jsonl", "session-corrupt", [
      planStarted(PLAN_ORPHAN, "2026-01-01T00:00:00Z"),
      nodeStarted(PLAN_ORPHAN, 2, "scan", "2026-01-01T00:00:00Z"),
      nodeFinished(PLAN_ORPHAN, 3, "scan", "completed", "2026-01-01T00:00:00Z"),
      graphFinished(PLAN_ORPHAN, 4, "2026-01-01T00:00:00Z", "failed", {
        completed: 1,
      }),
    ]);

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [completed, partial, failed, cancelled],
    });
    expect(
      report.plans.map((plan) => [plan.planId, plan.status, plan.eligible]),
    ).toEqual([
      [PLAN_A, "completed", true],
      [PLAN_B, "partial", true],
      [PLAN_C, "failed", true],
      [PLAN_ORPHAN, "cancelled", true],
    ]);

    const interruptedOnly = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [interrupted],
    });
    expect(interruptedOnly.plans[0]).toMatchObject({
      planId: PLAN_A,
      status: "interrupted",
      eligible: false,
    });
    expect(interruptedOnly.plans[0]?.reasons).toContain("interrupted");

    const corruptOnly = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [corrupt],
    });
    expect(corruptOnly.plans[0]).toMatchObject({
      planId: PLAN_ORPHAN,
      status: "interrupted",
      eligible: false,
    });
    expect(corruptOnly.plans[0]?.reasons).toEqual(
      expect.arrayContaining(["interrupted", "record_corrupt"]),
    );

    const unsupportedOnly = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [unsupported],
    });
    expect(unsupportedOnly.plans[0]).toMatchObject({
      planId: PLAN_C,
      status: "unsupported",
      eligible: false,
    });
    expect(unsupportedOnly.plans[0]?.reasons).toContain("unsupported");

    const rejectedOnly = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [rejected],
    });
    expect(rejectedOnly.plans[0]).toMatchObject({
      planId: PLAN_B,
      status: "rejected",
      eligible: false,
    });
    expect(rejectedOnly.plans[0]?.reasons).toContain("rejected");
  });

  it("dedupes duplicate plan ids across sessions and warns", async () => {
    const first = await writeSession(
      "a.jsonl",
      "session-a",
      completedReadOnly(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const second = await writeSession(
      "b.jsonl",
      "session-b",
      completedReadOnly(PLAN_A, "2026-01-02T00:00:00Z"),
    );

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [second, first],
    });

    expect(report.plans).toHaveLength(1);
    expect(report.plans[0]?.sessionPath).toBe(first);
    expect(report.plans[0]?.lastRecordAt).toBe(at("2026-01-01T00:00:00Z"));
    expect(report.warnings).toContain(
      `Plan ${PLAN_A} appears in multiple sessions; using the first discovered session.`,
    );
  });

  it("filters by plan and old durable record time including rollback audits", async () => {
    const oldPath = await writeSession(
      "old.jsonl",
      "session-old",
      completedReadOnly(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    await writeFile(
      oldPath,
      `${await readFile(oldPath, "utf8")}${JSON.stringify({
        ...base(PLAN_A, 5, "2026-01-06T00:00:00Z"),
        type: "apply_rollback_finished",
        nodeId: "scan",
        applyId: APPLY_ID,
        rollbackId: ROLLBACK_ID,
        status: "rolled_back",
        applySequenceRange: [1, 1],
        startedAt: at("2026-01-06T00:00:00Z"),
        finishedAt: at("2026-01-06T00:00:00Z"),
        reason: "rolled_back",
      })}\n`,
      "utf8",
    );
    const recentPath = await writeSession(
      "recent.jsonl",
      "session-recent",
      completedReadOnly(PLAN_B, "2026-01-09T00:00:00Z"),
    );

    const filtered = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [oldPath, recentPath],
      planId: PLAN_B,
      now: "2026-01-10T00:00:00Z",
    });
    expect(filtered.plans.map((plan) => plan.planId)).toEqual([PLAN_B]);
    expect(filtered.filters).toEqual({ planId: PLAN_B });

    const older = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [oldPath, recentPath],
      olderThanDays: 2,
      now: "2026-01-10T00:00:00Z",
    });
    expect(older.filters).toEqual({
      olderThanDays: 2,
      cutoff: at("2026-01-08T00:00:00Z"),
    });
    const byId = new Map(older.plans.map((plan) => [plan.planId, plan]));
    expect(byId.get(PLAN_A)).toMatchObject({
      eligible: true,
      reasons: [],
      lastRecordAt: at("2026-01-06T00:00:00Z"),
    });
    expect(byId.get(PLAN_B)).toMatchObject({
      eligible: false,
      reasons: ["newer_than_cutoff"],
      lastRecordAt: at("2026-01-09T00:00:00Z"),
    });

    const olderEnough = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [oldPath, recentPath],
      olderThanDays: 5,
      now: "2026-01-10T00:00:00Z",
    });
    const byIdEnough = new Map(
      olderEnough.plans.map((plan) => [plan.planId, plan]),
    );
    expect(byIdEnough.get(PLAN_A)).toMatchObject({
      eligible: false,
      reasons: ["newer_than_cutoff"],
      lastRecordAt: at("2026-01-06T00:00:00Z"),
    });
    expect(byIdEnough.get(PLAN_B)?.eligible).toBe(false);
    expect(byIdEnough.get(PLAN_B)?.reasons).toEqual(["newer_than_cutoff"]);

    const missing = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [oldPath, recentPath],
      planId: PLAN_C,
      now: "2026-01-10T00:00:00Z",
    });
    expect(missing.plans).toEqual([]);
    expect(missing.warnings).toContain(
      `No delegation graph found for plan ${PLAN_C} in the scanned sessions.`,
    );
  });

  it("marks plans without a parseable timestamp ineligible with a warning", async () => {
    const unsupportedPath = await writeSession(
      "unsupported.jsonl",
      "session-unsupported",
      [
        {
          type: "plan_started",
          recordVersion: 2,
          planId: PLAN_A,
          graphAttempt: 1,
          graphSeq: 1,
        },
      ],
    );

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [unsupportedPath],
      olderThanDays: 1,
      now: "2026-01-10T00:00:00Z",
    });
    expect(report.plans[0]).toMatchObject({
      planId: PLAN_A,
      status: "unsupported",
      lastRecordAt: null,
      eligible: false,
    });
    expect(report.plans[0]?.reasons).toEqual(
      expect.arrayContaining(["unsupported", "missing_timestamp"]),
    );
    expect(report.plans[0]?.warnings).toContain(
      `Plan ${PLAN_A} has no parseable durable record timestamp.`,
    );
  });

  it("refuses rollback manifests that are incomplete or ambiguous", async () => {
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const rollbackRoot = `.mini-agent/delegation/${PLAN_A}/rollback`;
    const manifestBase = {
      version: 1,
      policy: "delegation-rollback-v1",
      rollbackId: ROLLBACK_ID,
      planId: PLAN_A,
      startedAt: at("2026-01-01T00:00:00Z"),
      initialFingerprint: `bl1-${"a".repeat(64)}`,
      finalFingerprint: `bl1-${"d".repeat(64)}`,
      applySequenceRange: [1, 1] as [number, number],
      steps: [
        {
          nodeId: "scan",
          applyId: APPLY_ID,
          applySequence: 1,
          attempt: 1,
          status: "in_progress",
          preTree: "a".repeat(40),
          postTree: "b".repeat(40),
          preFingerprint: `bl1-${"a".repeat(64)}`,
          postFingerprint: `bl1-${"d".repeat(64)}`,
        },
      ],
    };
    await writeArtifact(
      `${rollbackRoot}/${ROLLBACK_ID}/rollback-manifest.json`,
      JSON.stringify({ ...manifestBase, status: "in_progress" }),
    );

    const incomplete = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    const plan = incomplete.plans[0];
    expect(plan?.eligible).toBe(false);
    expect(plan?.reasons).toContain("rollback_manifest_incomplete");
    expect(plan?.rollbacks).toEqual([
      {
        rollbackId: ROLLBACK_ID,
        manifestPath: `${rollbackRoot}/${ROLLBACK_ID}/rollback-manifest.json`,
        status: "in_progress",
        settled: false,
        warning: `Rollback ${ROLLBACK_ID} is in progress; settle rollback before Graph GC.`,
      },
    ]);
    expect(plan?.warnings).toContain(
      `Rollback ${ROLLBACK_ID} is in progress; settle rollback before Graph GC.`,
    );

    await writeArtifact(
      `${rollbackRoot}/${ROLLBACK_ID}/rollback-manifest.json`,
      JSON.stringify({ ...manifestBase, status: "rolled_back" }),
    );
    const settled = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(settled.plans[0]).toMatchObject({
      eligible: true,
      reasons: [],
    });
    expect(settled.plans[0]?.rollbacks).toEqual([
      {
        rollbackId: ROLLBACK_ID,
        manifestPath: `${rollbackRoot}/${ROLLBACK_ID}/rollback-manifest.json`,
        status: "rolled_back",
        settled: true,
      },
    ]);

    await writeArtifact(
      `${rollbackRoot}/${ROLLBACK_ID}/rollback-manifest.json`,
      "{not json",
    );
    const ambiguous = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(ambiguous.plans[0]?.eligible).toBe(false);
    expect(ambiguous.plans[0]?.reasons).toContain(
      "rollback_manifest_ambiguous",
    );
    expect(ambiguous.plans[0]?.rollbacks[0]).toMatchObject({
      status: "unknown",
      settled: false,
    });
  });

  it("does not follow symlinked archive or worktree paths", async () => {
    if (process.platform === "win32") {
      // Windows symlink creation needs privilege; use a non-directory path instead.
      const sessionPath = await writeSession(
        "one.jsonl",
        "session-one",
        completedReadOnly(PLAN_A),
      );
      const archivePath = path.join(
        workspace,
        ".mini-agent",
        "delegation",
        PLAN_A,
      );
      await mkdir(path.dirname(archivePath), { recursive: true });
      await writeFile(archivePath, "not a directory", "utf8");
      const report = await buildGraphGcReport({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
      });
      expect(report.plans[0]?.eligible).toBe(false);
      expect(report.plans[0]?.reasons).toContain("unsafe_archive_path");
      expect(report.plans[0]?.archive.files).toEqual([]);
      return;
    }

    await writeArtifact("delegation-target/secret.txt", "do not read");
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      worktreePlanRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const delegationRoot = path.join(workspace, ".mini-agent", "delegation");
    await mkdir(delegationRoot, { recursive: true });
    await symlink(
      path.join(workspace, "delegation-target"),
      path.join(delegationRoot, PLAN_A),
    );
    const worktreeParent = path.join(
      workspace,
      ".mini-agent",
      "worktrees",
      PLAN_A,
      "node-impl",
    );
    await mkdir(worktreeParent, { recursive: true });
    await symlink(
      path.join(workspace, "delegation-target"),
      path.join(worktreeParent, "attempt-1"),
    );

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    const plan = report.plans[0];
    expect(plan?.eligible).toBe(false);
    expect(plan?.reasons).toEqual(
      expect.arrayContaining(["unsafe_archive_path", "unsafe_worktree_path"]),
    );
    expect(plan?.archive.files).toEqual([]);
    expect(plan?.archive.bytes).toBe(0);
    expect(plan?.worktrees[0]).toMatchObject({
      nodeId: "impl",
      attempt: 1,
      exists: false,
      retained: true,
    });
    expect(plan?.worktrees[0]?.warning).toMatch(/symlink/i);
    expect(plan?.warnings.some((warning) => /symlink/i.test(warning))).toBe(
      true,
    );
  });

  it("skips symlinked files inside an archive and warns", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A),
    );
    const archiveRoot = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archiveRoot}/real.json`, "1234");
    await writeArtifact("outside.txt", "do not count");
    await symlink(
      path.join(workspace, "outside.txt"),
      path.join(workspace, ...archiveRoot.split("/"), "linked.json"),
    );

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    const plan = report.plans[0];
    expect(plan?.archive.files).toEqual([
      { path: `${archiveRoot}/real.json`, bytes: 4 },
    ]);
    expect(plan?.archive.bytes).toBe(4);
    expect(plan?.warnings).toContain(
      `Skipped symlinked artifact path without following it: ${archiveRoot}/linked.json`,
    );
    expect(plan?.eligible).toBe(true);
  });

  it("handles missing sessions, unreadable session files, and non-git workspaces", async () => {
    const missing = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [],
    });
    expect(missing.plans).toEqual([]);
    expect(missing.warnings).toEqual([]);
    expect(missing.totals).toEqual({
      plans: 0,
      eligiblePlans: 0,
      archiveFiles: 0,
      archiveBytes: 0,
      worktrees: 0,
      worktreeBytes: 0,
      privateRefs: 0,
      bytes: 0,
    });

    const unreadable = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [path.join(sessionsDir, "missing.jsonl")],
    });
    expect(unreadable.plans).toEqual([]);
    expect(unreadable.warnings[0]).toMatch(/Could not read session/);
  });
});

describe("applyGraphGc", () => {
  function allowLock(): { verify(): Promise<boolean> } {
    return { verify: async () => true };
  }

  it("deletes selected archives and private refs while preserving sessions, worktrees, and other plans", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      worktreePlanRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const otherSession = await writeSession(
      "two.jsonl",
      "session-two",
      completedReadOnly(PLAN_B, "2026-01-01T00:00:00Z"),
    );
    const archiveA = `.mini-agent/delegation/${PLAN_A}`;
    const archiveB = `.mini-agent/delegation/${PLAN_B}`;
    const worktreeA = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    await writeArtifact(`${archiveA}/transcript-index.json`, "{}\n");
    await writeArtifact(
      `${archiveA}/node-impl/attempt-1/transcript.jsonl`,
      "transcript",
    );
    await writeArtifact(`${archiveB}/transcript-index.json`, "{}\n");
    await writeArtifact(`${worktreeA}/src/file.txt`, "worktree");
    await writeArtifact(
      `.mini-agent/worktrees/${PLAN_ORPHAN}/node-x/attempt-1/file.txt`,
      "orphan",
    );
    const refsA = [
      `refs/mini-agent/delegation/${PLAN_A}/baseline`,
      `refs/mini-agent/delegation/${PLAN_A}/node-impl/attempt-1/baseline`,
      applyTreeRefName(PLAN_A, 1, "pre"),
    ];
    const refB = `refs/mini-agent/delegation/${PLAN_B}/baseline`;
    const refOrphan = `refs/mini-agent/delegation/${PLAN_ORPHAN}/baseline`;
    for (const ref of [...refsA, refB, refOrphan]) {
      git(workspace, ["update-ref", ref, head]);
    }
    const sessionBefore = await readFile(sessionPath, "utf8");

    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath, otherSession],
      planId: PLAN_A,
      lock: allowLock(),
    });

    expect(result.failure).toBeUndefined();
    expect(result.report).toMatchObject({
      applied: true,
      filters: { planId: PLAN_A },
      deleted: {
        plans: [PLAN_A],
        archiveDirectories: [archiveA],
        privateRefs: [...refsA].sort(),
      },
    });
    expect(result.report.errors).toBeUndefined();
    expect(await pathExists(path.join(workspace, ...archiveA.split("/")))).toBe(
      false,
    );
    for (const ref of refsA) {
      expect(hasRef(ref)).toBe(false);
    }
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(await pathExists(path.join(workspace, ...archiveB.split("/")))).toBe(
      true,
    );
    expect(hasRef(refB)).toBe(true);
    expect(hasRef(refOrphan)).toBe(true);
    expect(
      await pathExists(path.join(workspace, ...worktreeA.split("/"))),
    ).toBe(true);
    expect(
      await pathExists(
        path.join(
          workspace,
          ".mini-agent",
          "worktrees",
          PLAN_ORPHAN,
          "node-x",
          "attempt-1",
          "file.txt",
        ),
      ),
    ).toBe(true);
  });

  it("requires an explicit selector, skips ineligible plans, and is idempotent", async () => {
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const interruptedPath = await writeSession("two.jsonl", "session-two", [
      planStarted(PLAN_B, "2026-01-01T00:00:00Z"),
    ]);
    const archiveA = `.mini-agent/delegation/${PLAN_A}`;
    const archiveB = `.mini-agent/delegation/${PLAN_B}`;
    await writeArtifact(`${archiveA}/transcript-index.json`, "{}\n");
    await writeArtifact(`${archiveB}/transcript-index.json`, "{}\n");

    await expect(
      applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
        lock: allowLock(),
      }),
    ).rejects.toThrow(ConfigError);
    expect(await pathExists(path.join(workspace, ...archiveA.split("/")))).toBe(
      true,
    );

    const ineligible = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [interruptedPath],
      planId: PLAN_B,
      lock: allowLock(),
    });
    expect(ineligible.failure).toBeUndefined();
    expect(ineligible.report).toMatchObject({
      applied: true,
      deleted: { plans: [], archiveDirectories: [], privateRefs: [] },
    });
    expect(ineligible.report.plans[0]?.eligible).toBe(false);
    expect(await pathExists(path.join(workspace, ...archiveB.split("/")))).toBe(
      true,
    );

    const first = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: allowLock(),
    });
    expect(first.report.deleted?.archiveDirectories).toEqual([archiveA]);
    const second = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: allowLock(),
    });
    expect(second.failure).toBeUndefined();
    expect(second.report).toMatchObject({
      applied: true,
      deleted: { plans: [], archiveDirectories: [], privateRefs: [] },
    });
    expect(second.report.errors).toBeUndefined();
    expect(second.report.plans[0]?.archive.exists).toBe(false);
  });

  it("stops all further deletion on Run lock loss with run_lock_lost", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      worktreePlanRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const otherPath = await writeSession(
      "two.jsonl",
      "session-two",
      completedReadOnly(PLAN_B, "2026-01-01T00:00:00Z"),
    );
    const archiveA = `.mini-agent/delegation/${PLAN_A}`;
    const archiveB = `.mini-agent/delegation/${PLAN_B}`;
    await writeArtifact(`${archiveA}/transcript-index.json`, "{}\n");
    await writeArtifact(`${archiveB}/transcript-index.json`, "{}\n");
    const refsA = [
      `refs/mini-agent/delegation/${PLAN_A}/baseline`,
      `refs/mini-agent/delegation/${PLAN_A}/node-impl/attempt-1/baseline`,
    ];
    for (const ref of refsA) {
      git(workspace, ["update-ref", ref, head]);
    }
    let checks = 0;
    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath, otherPath],
      olderThanDays: 0,
      now: "2030-01-01T00:00:00Z",
      lock: {
        async verify() {
          checks += 1;
          return checks <= 2;
        },
      },
    });

    expect(checks).toBe(3);
    expect(result.failure).toEqual({
      code: "run_lock_lost",
      message: "The workspace Run lock was lost during Graph GC.",
    });
    expect(result.report).toMatchObject({
      applied: true,
      deleted: {
        plans: [PLAN_A],
        archiveDirectories: [archiveA],
        privateRefs: [],
      },
      errors: ["The workspace Run lock was lost during Graph GC."],
    });
    expect(await pathExists(path.join(workspace, ...archiveA.split("/")))).toBe(
      false,
    );
    for (const ref of refsA) {
      expect(hasRef(ref)).toBe(true);
    }
    expect(await pathExists(path.join(workspace, ...archiveB.split("/")))).toBe(
      true,
    );
  });

  it("collects per-item failures, continues, and is retryable", async () => {
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const otherPath = await writeSession(
      "two.jsonl",
      "session-two",
      completedReadOnly(PLAN_B, "2026-01-01T00:00:00Z"),
    );
    const archiveA = `.mini-agent/delegation/${PLAN_A}`;
    const archiveB = `.mini-agent/delegation/${PLAN_B}`;
    await writeArtifact(`${archiveA}/transcript-index.json`, "{}\n");
    await writeArtifact(`${archiveB}/transcript-index.json`, "{}\n");

    const failed = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath, otherPath],
      olderThanDays: 0,
      now: "2030-01-01T00:00:00Z",
      lock: allowLock(),
      removeDirectory: async (absolutePath) => {
        if (absolutePath.includes(PLAN_A)) {
          throw new Error("injected unlink failure");
        }
        await rm(absolutePath, { recursive: true, force: true });
      },
    });

    expect(failed.failure).toEqual({
      code: "gc_incomplete",
      message: "Graph GC completed with 1 error(s); see report.errors.",
    });
    expect(failed.report.applied).toBe(true);
    expect(failed.report.deleted).toEqual({
      plans: [PLAN_B],
      archiveDirectories: [archiveB],
      privateRefs: [],
    });
    expect(failed.report.errors).toHaveLength(1);
    expect(failed.report.errors?.[0]).toContain(
      `Failed to remove archive directory ${archiveA} for plan ${PLAN_A}`,
    );
    expect(failed.report.errors?.[0]).toContain("injected unlink failure");
    expect(await pathExists(path.join(workspace, ...archiveA.split("/")))).toBe(
      true,
    );
    expect(await pathExists(path.join(workspace, ...archiveB.split("/")))).toBe(
      false,
    );

    const retry = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath, otherPath],
      olderThanDays: 0,
      now: "2030-01-01T00:00:00Z",
      lock: allowLock(),
    });
    expect(retry.failure).toBeUndefined();
    expect(retry.report.deleted).toEqual({
      plans: [PLAN_A],
      archiveDirectories: [archiveA],
      privateRefs: [],
    });
    expect(await pathExists(path.join(workspace, ...archiveA.split("/")))).toBe(
      false,
    );
  });
});
