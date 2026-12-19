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
import { buildGraphGcReport, listGraphGcPlanPrivateRefs } from "./graph-gc.js";
import { applyGraphGc } from "./graph-gc-delete.js";

const PLAN_A = "plan_0123456789ABCDEFGHJKMNPQRS";
const PLAN_B = "plan_0123456789ABCDEFGHJKMNPQRT";
const PLAN_ORPHAN = "plan_0123456789ABCDEFGHJKMNPQRW";
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};
const ROLLBACK_ID = "rollback_0123456789ABCDEFGHJKMNPQRS";
const APPLY_ID = "apply_0123456789ABCDEFGHJKMNPQRS";
const NOW = "2030-01-01T00:00:00Z";

let workspace: string;
let sessionsDir: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-gc-security-"));
  sessionsDir = path.join(workspace, ".mini-agent", "sessions");
  await mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(date: string): string {
  return new Date(date).toISOString();
}

function base(planId: string, seq: number, timestamp: string) {
  return {
    recordVersion: 1 as const,
    planId,
    graphAttempt: 1,
    graphSeq: seq,
    at: at(timestamp),
  };
}

function planStarted(
  planId: string,
  timestamp: string,
  options: {
    nodes?: unknown[];
    isolationMode?: "none" | "worktree";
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
    attempt: 1,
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
  timestamp: string,
  options: {
    transcriptPath?: string;
    worktreePreserved?: boolean;
  } = {},
) {
  return {
    ...base(planId, seq, timestamp),
    type: "node_finished",
    nodeId,
    attempt: 1,
    status: "completed",
    usage: USAGE,
    startedAt: at(timestamp),
    finishedAt: at(timestamp),
    durationMs: 0,
    envelope: { status: "completed", summary: `done ${nodeId}` },
    ...(options.transcriptPath !== undefined
      ? { transcriptPath: options.transcriptPath }
      : {}),
    ...(options.worktreePreserved !== undefined
      ? { worktreePreserved: options.worktreePreserved }
      : {}),
  };
}

function counts(completed: number, notApplicable: number) {
  return {
    total: completed,
    nodes: {
      pending: 0,
      ready: 0,
      running: 0,
      completed,
      failed: 0,
      blocked: 0,
      cancelled: 0,
      budget_exceeded: 0,
      interrupted: 0,
    },
    apply: {
      not_applicable: notApplicable,
      pending: 0,
      running: 0,
      applied: 0,
      conflict: 0,
      failed: 0,
      skipped: 0,
    },
  };
}

function graphFinished(
  planId: string,
  seq: number,
  timestamp: string,
  completed: number,
  notApplicable: number,
) {
  return {
    ...base(planId, seq, timestamp),
    type: "graph_finished",
    status: "completed",
    counts: counts(completed, notApplicable),
    usage: {
      inputTokens: completed * USAGE.inputTokens,
      outputTokens: completed * USAGE.outputTokens,
      totalTokens: completed * USAGE.totalTokens,
    },
    startedAt: at(timestamp),
    finishedAt: at(timestamp),
    durationMs: 0,
    summary: `Plan ${planId}: completed`,
  };
}

function completedReadOnly(
  planId: string,
  date = "2026-01-01T00:00:00Z",
): unknown[] {
  return [
    planStarted(planId, date),
    nodeStarted(planId, 2, "scan", date),
    nodeFinished(planId, 3, "scan", date),
    graphFinished(planId, 4, date, 1, 1),
  ];
}

function worktreeFacts(planId: string, nodeId = "impl", overridePath?: string) {
  return {
    path:
      overridePath ??
      `.mini-agent/worktrees/${planId}/node-${nodeId}/attempt-1`,
    nodeBaselineTree: BASELINE.tree,
    baselineFingerprint: BASELINE.fingerprint,
  };
}

function implementerRecords(
  planId: string,
  date: string,
  options: { worktreePath?: string } = {},
): unknown[] {
  return [
    planStarted(planId, date, {
      isolationMode: "worktree",
      baseline: BASELINE,
      nodes: [
        { id: "impl", type: "implementer", dependsOn: [], prompt: "Do it." },
      ],
    }),
    nodeStarted(planId, 2, "impl", date, {
      subagentType: "implementer",
      kind: "implementer",
      worktree: worktreeFacts(planId, "impl", options.worktreePath),
    }),
    nodeFinished(planId, 3, "impl", date, {
      transcriptPath: `.mini-agent/delegation/${planId}/node-impl/attempt-1/transcript.jsonl`,
      worktreePreserved: true,
    }),
    graphFinished(planId, 4, date, 1, 1),
  ];
}

function twoImplementerRecords(planId: string, date: string): unknown[] {
  return [
    planStarted(planId, date, {
      isolationMode: "worktree",
      baseline: BASELINE,
      nodes: [
        { id: "impl-a", type: "implementer", dependsOn: [], prompt: "Do A." },
        { id: "impl-b", type: "implementer", dependsOn: [], prompt: "Do B." },
      ],
    }),
    nodeStarted(planId, 2, "impl-a", date, {
      subagentType: "implementer",
      kind: "implementer",
      worktree: worktreeFacts(planId, "impl-a"),
    }),
    nodeFinished(planId, 3, "impl-a", date, {
      transcriptPath: `.mini-agent/delegation/${planId}/node-impl-a/attempt-1/transcript.jsonl`,
      worktreePreserved: true,
    }),
    nodeStarted(planId, 4, "impl-b", date, {
      subagentType: "implementer",
      kind: "implementer",
      worktree: worktreeFacts(planId, "impl-b"),
    }),
    nodeFinished(planId, 5, "impl-b", date, {
      transcriptPath: `.mini-agent/delegation/${planId}/node-impl-b/attempt-1/transcript.jsonl`,
      worktreePreserved: true,
    }),
    graphFinished(planId, 6, date, 2, 2),
  ];
}

function rollbackManifest(planId: string, status: string) {
  return {
    version: 1,
    policy: "delegation-rollback-v1",
    rollbackId: ROLLBACK_ID,
    planId,
    status,
    startedAt: at("2026-01-01T00:00:00Z"),
    initialFingerprint: `bl1-${"a".repeat(64)}`,
    finalFingerprint: `bl1-${"d".repeat(64)}`,
    applySequenceRange: [1, 1] as [number, number],
    steps: [
      {
        nodeId: "impl",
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

function git(args: readonly string[]): string {
  return execFileSync("git", ["-C", workspace, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trimEnd();
}

async function initGitRepo(): Promise<string> {
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test User"]);
  await writeFile(path.join(workspace, "README.md"), "# test\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-qm", "initial"]);
  return git(["rev-parse", "HEAD"]);
}

async function createRealWorktree(relativePosix: string): Promise<string> {
  const absolute = path.join(workspace, ...relativePosix.split("/"));
  await mkdir(path.dirname(absolute), { recursive: true });
  const head = git(["rev-parse", "HEAD"]);
  git(["worktree", "add", "--detach", absolute, head]);
  return absolute;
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
    git(["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

function allowLock() {
  return { verify: async () => true };
}

describe("graph-security.gc-deletion", () => {
  it("rejects forged or unsafe plan ids and never deletes outside paths", async () => {
    const outside = await writeArtifact("outside/keep.txt", "keep\n");
    const invalidIds = ["../outside", "plan_bad "];
    const records = invalidIds.flatMap((planId) => [
      planStarted(planId, "2026-01-01T00:00:00Z"),
    ]);
    const sessionPath = await writeSession("one.jsonl", "session-one", records);
    const sessionBefore = await readFile(sessionPath, "utf8");

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      olderThanDays: 0,
      now: NOW,
    });
    expect(report.plans).toHaveLength(invalidIds.length);
    for (const plan of report.plans) {
      expect(plan.eligible).toBe(false);
      expect(plan.reasons).toContain("unsafe_plan_id");
      expect(plan.archive).toMatchObject({
        directory: "",
        exists: false,
        files: [],
      });
      expect(plan.privateRefs).toEqual([]);
      expect(plan.worktrees).toEqual([]);
    }

    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      olderThanDays: 0,
      now: NOW,
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(result.failure).toBeUndefined();
    expect(result.report.deleted).toEqual({
      plans: [],
      archiveDirectories: [],
      privateRefs: [],
      worktrees: [],
    });
    expect(await readFile(outside, "utf8")).toBe("keep\n");
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);

    const filtered = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: "../outside",
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(filtered.report.deleted?.plans).toEqual([]);
    expect(await readFile(outside, "utf8")).toBe("keep\n");

    await expect(
      listGraphGcPlanPrivateRefs(workspace, "../outside"),
    ).rejects.toThrow();
  });

  it("refuses non-directory managed paths on every platform", async () => {
    await writeArtifact(".mini-agent/delegation", "not a directory");
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A),
    );
    const archiveReport = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(archiveReport.plans[0]).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["unsafe_archive_path"]),
    });
    const archiveResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(archiveResult.report.deleted?.plans).toEqual([]);
    expect(
      await readFile(path.join(workspace, ".mini-agent", "delegation"), "utf8"),
    ).toBe("not a directory");

    await rm(path.join(workspace, ".mini-agent", "delegation"), {
      recursive: true,
      force: true,
    });
    await initGitRepo();
    const worktreeRelative = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    const worktreeFile = await writeArtifact(
      worktreeRelative,
      "not a worktree directory",
    );
    const worktreeSession = await writeSession(
      "two.jsonl",
      "session-two",
      implementerRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );

    const worktreeReport = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [worktreeSession],
      includeWorktrees: true,
    });
    expect(worktreeReport.plans[0]).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["unsafe_worktree_path"]),
    });
    const worktreeResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [worktreeSession],
      planId: PLAN_A,
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(worktreeResult.report.deleted?.plans).toEqual([]);
    expect(await readFile(worktreeFile, "utf8")).toBe(
      "not a worktree directory",
    );
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  // POSIX boundary: Windows cannot create symlinks without privileges.
  it.skipIf(process.platform === "win32")(
    "refuses symlinked managed roots, archive paths, and worktree paths without touching targets",
    async () => {
      const target = path.join(workspace, "outside-target");
      await mkdir(target, { recursive: true });
      const keep = path.join(target, "keep.txt");
      await writeFile(keep, "keep\n", "utf8");
      const delegationRoot = path.join(workspace, ".mini-agent", "delegation");
      await symlink(target, delegationRoot);
      const sessionPath = await writeSession(
        "one.jsonl",
        "session-one",
        completedReadOnly(PLAN_A),
      );

      const archiveReport = await buildGraphGcReport({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
      });
      expect(archiveReport.plans[0]).toMatchObject({
        eligible: false,
        reasons: expect.arrayContaining(["unsafe_archive_path"]),
      });
      const archiveResult = await applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
        planId: PLAN_A,
        lock: allowLock(),
      });
      expect(archiveResult.report.deleted?.plans).toEqual([]);
      expect(await readFile(keep, "utf8")).toBe("keep\n");
      expect((await lstat(delegationRoot)).isSymbolicLink()).toBe(true);

      await rm(delegationRoot, { recursive: true, force: true });
      const worktreesRoot = path.join(workspace, ".mini-agent", "worktrees");
      await symlink(target, worktreesRoot);
      const worktreeSession = await writeSession(
        "two.jsonl",
        "session-two",
        implementerRecords(PLAN_A, "2026-01-01T00:00:00Z"),
      );
      const worktreeReport = await buildGraphGcReport({
        workspaceRoot: workspace,
        sessionPaths: [worktreeSession],
        includeWorktrees: true,
      });
      expect(worktreeReport.plans[0]).toMatchObject({
        eligible: false,
        reasons: expect.arrayContaining(["unsafe_worktree_path"]),
      });
      const worktreeResult = await applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [worktreeSession],
        planId: PLAN_A,
        includeWorktrees: true,
        lock: allowLock(),
      });
      expect(worktreeResult.report.deleted?.plans).toEqual([]);
      expect(await readFile(keep, "utf8")).toBe("keep\n");
      expect((await lstat(worktreesRoot)).isSymbolicLink()).toBe(true);
    },
  );

  // POSIX boundary: Windows cannot create symlinks without privileges.
  it.skipIf(process.platform === "win32")(
    "rejects a symlinked .mini-agent root through realpath canonicalization",
    async () => {
      const outsideRoot = await mkdtemp(
        path.join(tmpdir(), "mini-agent-gc-outside-"),
      );
      try {
        await mkdir(path.join(outsideRoot, "delegation", PLAN_A), {
          recursive: true,
        });
        const keep = path.join(outsideRoot, "delegation", PLAN_A, "keep.txt");
        await writeFile(keep, "keep\n", "utf8");
        const sessionPath = await writeSession(
          "one.jsonl",
          "session-one",
          completedReadOnly(PLAN_A),
        );
        const agentState = path.join(workspace, ".mini-agent");
        const sessionBackup = path.join(workspace, "session-backup.jsonl");
        await writeFile(sessionBackup, await readFile(sessionPath, "utf8"));
        await rm(agentState, { recursive: true, force: true });
        await symlink(outsideRoot, agentState);

        const report = await buildGraphGcReport({
          workspaceRoot: workspace,
          sessionPaths: [sessionBackup],
        });
        expect(report.plans[0]).toMatchObject({
          eligible: false,
          reasons: expect.arrayContaining(["unsafe_archive_path"]),
        });
        const result = await applyGraphGc({
          workspaceRoot: workspace,
          sessionPaths: [sessionBackup],
          planId: PLAN_A,
          lock: allowLock(),
        });
        expect(result.report.deleted?.plans).toEqual([]);
        expect(await readFile(keep, "utf8")).toBe("keep\n");
        expect((await lstat(agentState)).isSymbolicLink()).toBe(true);
      } finally {
        await rm(outsideRoot, { recursive: true, force: true });
      }
    },
  );

  // POSIX boundary: Windows cannot create symlinks without privileges.
  it.skipIf(process.platform === "win32")(
    "does not follow symlinks inside an archive or preserved worktree during deletion",
    async () => {
      const targetDir = path.join(workspace, "outside-link-target");
      await mkdir(targetDir, { recursive: true });
      const keep = path.join(targetDir, "keep.txt");
      await writeFile(keep, "keep\n", "utf8");

      const archiveRoot = `.mini-agent/delegation/${PLAN_A}`;
      await writeArtifact(`${archiveRoot}/transcript-index.json`, "{}\n");
      const escapeLink = path.join(
        workspace,
        ...archiveRoot.split("/"),
        "escape",
      );
      await symlink(targetDir, escapeLink);
      const archiveSession = await writeSession(
        "one.jsonl",
        "session-one",
        completedReadOnly(PLAN_A),
      );
      const archiveResult = await applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [archiveSession],
        planId: PLAN_A,
        lock: allowLock(),
      });
      expect(archiveResult.failure).toBeUndefined();
      expect(archiveResult.report.deleted?.archiveDirectories).toEqual([
        archiveRoot,
      ]);
      expect(
        await pathExists(path.join(workspace, ...archiveRoot.split("/"))),
      ).toBe(false);
      expect(await readFile(keep, "utf8")).toBe("keep\n");

      await initGitRepo();
      const worktreeRelative = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
      const worktreeAbsolute = await createRealWorktree(worktreeRelative);
      await symlink(targetDir, path.join(worktreeAbsolute, "escape"));
      const worktreeSession = await writeSession(
        "two.jsonl",
        "session-two",
        implementerRecords(PLAN_A, "2026-01-01T00:00:00Z"),
      );
      const worktreeResult = await applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [worktreeSession],
        planId: PLAN_A,
        includeWorktrees: true,
        lock: allowLock(),
      });
      expect(worktreeResult.failure).toBeUndefined();
      expect(worktreeResult.report.deleted?.worktrees).toEqual([
        worktreeRelative,
      ]);
      expect(await pathExists(worktreeAbsolute)).toBe(false);
      expect(await readFile(keep, "utf8")).toBe("keep\n");
    },
  );

  it("rejects unsafe private refs and preserves refs outside the plan namespace", async () => {
    await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A),
    );
    const validRefs = [
      `refs/mini-agent/delegation/${PLAN_A}/apply-1/pre`,
      `refs/mini-agent/delegation/${PLAN_A}/baseline`,
    ];
    const unsafeRef = `refs/mini-agent/delegation/${PLAN_A}/_unsafe`;
    const siblingRef = `refs/mini-agent/delegation/${PLAN_A}-evil/baseline`;
    const otherDelegationRef = "refs/mini-agent/other/baseline";
    const branchRef = "refs/heads/keep";
    for (const ref of [
      ...validRefs,
      unsafeRef,
      siblingRef,
      otherDelegationRef,
      branchRef,
    ]) {
      git(["update-ref", ref, "HEAD"]);
    }

    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(report.plans[0]).toMatchObject({ eligible: true, reasons: [] });
    expect(report.plans[0]?.privateRefs).toEqual(validRefs);
    expect(report.plans[0]?.warnings).toContain(
      `Ignoring unsafe private ref name: ${unsafeRef}`,
    );

    const listed = await listGraphGcPlanPrivateRefs(workspace, PLAN_A);
    expect(listed).toEqual({
      refs: validRefs,
      ignoredRefs: [unsafeRef],
    });

    const sessionBefore = await readFile(sessionPath, "utf8");
    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: allowLock(),
    });
    expect(result.report.deleted?.privateRefs).toEqual(validRefs);
    expect(result.report.errors).toEqual([
      `Skipped unsafe private ref "${unsafeRef}" for plan ${PLAN_A}.`,
    ]);
    expect(result.failure).toMatchObject({ code: "gc_incomplete" });
    for (const ref of validRefs) {
      expect(hasRef(ref)).toBe(false);
    }
    for (const ref of [unsafeRef, siblingRef, otherDelegationRef, branchRef]) {
      expect(hasRef(ref)).toBe(true);
    }
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
  });

  it("guards incomplete and tampered rollback manifests before any deletion", async () => {
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A),
    );
    const archiveRelative = `.mini-agent/delegation/${PLAN_A}`;
    const archiveFile = await writeArtifact(
      `${archiveRelative}/transcript-index.json`,
      "{}\n",
    );
    const rollbackRoot = `${archiveRelative}/rollback`;
    const manifestPath = `${rollbackRoot}/${ROLLBACK_ID}/rollback-manifest.json`;
    await initGitRepo();
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, "HEAD"]);
    const sessionBefore = await readFile(sessionPath, "utf8");

    await writeArtifact(
      manifestPath,
      JSON.stringify(rollbackManifest(PLAN_A, "in_progress")),
    );
    const incomplete = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(incomplete.plans[0]).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["rollback_manifest_incomplete"]),
    });
    const incompleteResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(incompleteResult.report.deleted?.plans).toEqual([]);
    expect(await readFile(archiveFile, "utf8")).toBe("{}\n");
    expect(hasRef(ref)).toBe(true);

    await writeArtifact(
      manifestPath,
      JSON.stringify(rollbackManifest(PLAN_B, "rolled_back")),
    );
    const tampered = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(tampered.plans[0]).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["rollback_manifest_ambiguous"]),
    });
    const tamperedResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: allowLock(),
    });
    expect(tamperedResult.report.deleted?.plans).toEqual([]);
    expect(await readFile(archiveFile, "utf8")).toBe("{}\n");
    expect(hasRef(ref)).toBe(true);

    await rm(path.join(workspace, ...rollbackRoot.split("/")), {
      recursive: true,
      force: true,
    });
    await writeArtifact(`${rollbackRoot}/unexpected.txt`, "unknown");
    const unknownEntry = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
    });
    expect(unknownEntry.plans[0]).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["rollback_manifest_ambiguous"]),
    });
    const unknownResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: allowLock(),
    });
    expect(unknownResult.report.deleted?.plans).toEqual([]);
    expect(await readFile(archiveFile, "utf8")).toBe("{}\n");
    expect(hasRef(ref)).toBe(true);
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
  });

  // POSIX boundary: Windows cannot create symlinks without privileges.
  it.skipIf(process.platform === "win32")(
    "treats a symlinked rollback manifest as ambiguous and preserves its target",
    async () => {
      const sessionPath = await writeSession(
        "one.jsonl",
        "session-one",
        completedReadOnly(PLAN_A),
      );
      const outside = await writeArtifact(
        "outside-manifest.json",
        JSON.stringify(rollbackManifest(PLAN_A, "rolled_back")),
      );
      const rollbackRoot = `.mini-agent/delegation/${PLAN_A}/rollback/${ROLLBACK_ID}`;
      const manifestDir = path.join(workspace, ...rollbackRoot.split("/"));
      await mkdir(manifestDir, { recursive: true });
      await symlink(outside, path.join(manifestDir, "rollback-manifest.json"));

      const report = await buildGraphGcReport({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
      });
      expect(report.plans[0]).toMatchObject({
        eligible: false,
        reasons: expect.arrayContaining(["rollback_manifest_ambiguous"]),
      });
      const result = await applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
        planId: PLAN_A,
        lock: allowLock(),
      });
      expect(result.report.deleted?.plans).toEqual([]);
      expect(await readFile(outside, "utf8")).toContain("rolled_back");
      expect(
        await pathExists(
          path.join(
            workspace,
            ...rollbackRoot.split("/"),
            "rollback-manifest.json",
          ),
        ),
      ).toBe(true);
    },
  );

  it("removes only managed worktrees and preserves orphans, unknown dirs, refs, and checkpoints", async () => {
    const head = await initGitRepo();
    const worktreeRelative = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    const worktreeAbsolute = await createRealWorktree(worktreeRelative);
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      implementerRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archiveRelative = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archiveRelative}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, head]);
    const userBranch = "refs/heads/keep";
    git(["update-ref", userBranch, head]);
    const orphanArchive = `.mini-agent/delegation/${PLAN_ORPHAN}/keep.txt`;
    const orphanWorktree = `.mini-agent/worktrees/${PLAN_ORPHAN}/node-x/attempt-1/keep.txt`;
    const unknownSibling = `.mini-agent/worktrees/${PLAN_A}/node-unknown/attempt-1/keep.txt`;
    await writeArtifact(orphanArchive, "orphan archive\n");
    await writeArtifact(orphanWorktree, "orphan worktree\n");
    await writeArtifact(unknownSibling, "unknown sibling\n");
    const orphanRef = `refs/mini-agent/delegation/${PLAN_ORPHAN}/baseline`;
    git(["update-ref", orphanRef, head]);
    const checkpoint = await writeArtifact(
      ".mini-agent/checkpoints/keep.json",
      "checkpoint\n",
    );
    const sessionBefore = await readFile(sessionPath, "utf8");

    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      olderThanDays: 0,
      now: NOW,
      includeWorktrees: true,
      lock: allowLock(),
    });

    expect(result.failure).toBeUndefined();
    expect(result.report.deleted).toEqual({
      plans: [PLAN_A],
      archiveDirectories: [archiveRelative],
      privateRefs: [ref],
      worktrees: [worktreeRelative],
    });
    expect(await pathExists(worktreeAbsolute)).toBe(false);
    expect(
      await pathExists(path.join(workspace, ...archiveRelative.split("/"))),
    ).toBe(false);
    expect(hasRef(ref)).toBe(false);
    expect(
      await readFile(path.join(workspace, ...orphanArchive.split("/")), "utf8"),
    ).toBe("orphan archive\n");
    expect(
      await readFile(
        path.join(workspace, ...orphanWorktree.split("/")),
        "utf8",
      ),
    ).toBe("orphan worktree\n");
    expect(
      await readFile(
        path.join(workspace, ...unknownSibling.split("/")),
        "utf8",
      ),
    ).toBe("unknown sibling\n");
    expect(hasRef(orphanRef)).toBe(true);
    expect(hasRef(userBranch)).toBe(true);
    expect(await readFile(checkpoint, "utf8")).toBe("checkpoint\n");
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(
      result.report.warnings.some((warning) =>
        warning.includes("Unrecorded orphan"),
      ),
    ).toBe(true);
  });

  it("requires a held Run lock and stops precisely when the lock is lost", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      completedReadOnly(PLAN_A),
    );
    const archiveRelative = `.mini-agent/delegation/${PLAN_A}`;
    const archiveFile = await writeArtifact(
      `${archiveRelative}/transcript-index.json`,
      "{}\n",
    );
    const refs = [
      `refs/mini-agent/delegation/${PLAN_A}/apply-1/pre`,
      `refs/mini-agent/delegation/${PLAN_A}/baseline`,
    ];
    for (const ref of refs) {
      git(["update-ref", ref, head]);
    }

    await expect(
      applyGraphGc({
        workspaceRoot: workspace,
        sessionPaths: [sessionPath],
        planId: PLAN_A,
        lock: undefined as never,
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(archiveFile, "utf8")).toBe("{}\n");
    for (const ref of refs) {
      expect(hasRef(ref)).toBe(true);
    }

    let checks = 0;
    const noLockResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: {
        async verify() {
          checks += 1;
          return false;
        },
      },
    });
    expect(checks).toBe(1);
    expect(noLockResult.failure?.code).toBe("run_lock_lost");
    expect(noLockResult.report.deleted?.plans).toEqual([]);
    expect(await readFile(archiveFile, "utf8")).toBe("{}\n");
    for (const ref of refs) {
      expect(hasRef(ref)).toBe(true);
    }

    checks = 0;
    const lostResult = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      lock: {
        async verify() {
          checks += 1;
          return checks <= 3;
        },
      },
    });
    expect(checks).toBe(4);
    expect(lostResult.failure?.code).toBe("run_lock_lost");
    expect(lostResult.report.deleted).toEqual({
      plans: [PLAN_A],
      archiveDirectories: [archiveRelative],
      privateRefs: [`refs/mini-agent/delegation/${PLAN_A}/apply-1/pre`],
    });
    expect(hasRef(`refs/mini-agent/delegation/${PLAN_A}/apply-1/pre`)).toBe(
      false,
    );
    expect(hasRef(`refs/mini-agent/delegation/${PLAN_A}/baseline`)).toBe(true);
  });

  it("stops worktree deletion on Run lock loss before archiving or deleting refs", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      twoImplementerRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const worktreeA = `.mini-agent/worktrees/${PLAN_A}/node-impl-a/attempt-1`;
    const worktreeB = `.mini-agent/worktrees/${PLAN_A}/node-impl-b/attempt-1`;
    await writeArtifact(`${worktreeA}/file.txt`, "a");
    await writeArtifact(`${worktreeB}/file.txt`, "b");
    const archiveRelative = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archiveRelative}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, head]);

    let checks = 0;
    const removed: string[] = [];
    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      includeWorktrees: true,
      lock: {
        async verify() {
          checks += 1;
          return checks <= 2;
        },
      },
      removeWorktree: async (worktree) => {
        removed.push(worktree.relativePath);
        await rm(worktree.path, { recursive: true, force: true });
      },
    });

    expect(checks).toBe(3);
    expect(removed).toEqual([worktreeA]);
    expect(result.failure?.code).toBe("run_lock_lost");
    expect(result.report.deleted).toEqual({
      plans: [PLAN_A],
      archiveDirectories: [],
      privateRefs: [],
      worktrees: [worktreeA],
    });
    expect(
      await pathExists(path.join(workspace, ...worktreeA.split("/"))),
    ).toBe(false);
    expect(
      await pathExists(path.join(workspace, ...worktreeB.split("/"))),
    ).toBe(true);
    expect(
      await pathExists(path.join(workspace, ...archiveRelative.split("/"))),
    ).toBe(true);
    expect(hasRef(ref)).toBe(true);
  });

  it("keeps dry-run read-only and matches apply eligibility and deletion inventory", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      implementerRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const worktreeRelative = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    const worktreeAbsolute = await createRealWorktree(worktreeRelative);
    const archiveRelative = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archiveRelative}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, head]);
    const sessionBefore = await readFile(sessionPath, "utf8");

    const dryRun = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      includeWorktrees: true,
    });
    expect(dryRun.applied).toBe(false);
    expect(dryRun.deleted).toBeUndefined();
    expect(dryRun.plans[0]).toMatchObject({ eligible: true, reasons: [] });
    expect(dryRun.plans[0]?.archive.directory).toBe(archiveRelative);
    expect(dryRun.plans[0]?.privateRefs).toEqual([ref]);
    expect(dryRun.plans[0]?.worktrees).toEqual([
      expect.objectContaining({
        path: worktreeRelative,
        exists: true,
        reclaimable: true,
      }),
    ]);
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(
      await pathExists(path.join(workspace, ...archiveRelative.split("/"))),
    ).toBe(true);
    expect(await pathExists(worktreeAbsolute)).toBe(true);
    expect(hasRef(ref)).toBe(true);
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);

    const applied = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(applied.report.deleted).toEqual({
      plans: [PLAN_A],
      archiveDirectories: [archiveRelative],
      privateRefs: [ref],
      worktrees: [worktreeRelative],
    });
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
  });

  it("ignores forged worktree facts and derives deletion paths from the validated plan", async () => {
    const outside = await writeArtifact(
      ".mini-agent/worktrees/escape-target/keep.txt",
      "keep\n",
    );
    const sessionPath = await writeSession(
      "one.jsonl",
      "session-one",
      implementerRecords(PLAN_A, "2026-01-01T00:00:00Z", {
        worktreePath: "../../../escape-target",
      }),
    );
    const report = await buildGraphGcReport({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      includeWorktrees: true,
    });
    expect(report.plans[0]?.eligible).toBe(false);
    expect(report.plans[0]?.worktrees).toEqual([]);

    const result = await applyGraphGc({
      workspaceRoot: workspace,
      sessionPaths: [sessionPath],
      planId: PLAN_A,
      includeWorktrees: true,
      lock: allowLock(),
    });
    expect(result.report.deleted?.plans).toEqual([]);
    expect(
      await readFile(
        path.join(
          workspace,
          ".mini-agent",
          "worktrees",
          "escape-target",
          "keep.txt",
        ),
        "utf8",
      ),
    ).toBe("keep\n");
    expect(await readFile(outside, "utf8")).toBe("keep\n");
  });
});
