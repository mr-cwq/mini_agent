import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ConfigError,
  type GraphGcReport,
  type RunLock,
  type Usage,
} from "@mini-agent/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerGraphCommands } from "./graph-command.js";
import {
  GraphGcCommandError,
  type GraphGcCommandIO,
  graphGcCommand,
  parseGraphGcOutputFormat,
} from "./graph-gc-command.js";

const PLAN_A = "plan_0123456789ABCDEFGHJKMNPQRS";
const PLAN_B = "plan_0123456789ABCDEFGHJKMNPQRT";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};

let workspace: string;
let sessionsDir: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-graph-gc-"));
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

function completedRecords(planId: string, timestamp: string): unknown[] {
  return [
    {
      ...base(planId, 1, timestamp),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "ask",
      isolationMode: "none",
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes: [{ id: "scan", type: "explore", dependsOn: [], prompt: "Scan." }],
    },
    {
      ...base(planId, 2, timestamp),
      type: "node_started",
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
      kind: "read-only",
      resumed: false,
      startedAt: at(timestamp),
    },
    {
      ...base(planId, 3, timestamp),
      type: "node_finished",
      nodeId: "scan",
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(timestamp),
      finishedAt: at(timestamp),
      durationMs: 0,
      envelope: { status: "completed", summary: "done" },
    },
    {
      ...base(planId, 4, timestamp),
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
      startedAt: at(timestamp),
      finishedAt: at(timestamp),
      durationMs: 0,
      summary: `Plan ${planId}: completed`,
    },
  ];
}

function worktreeRecords(planId: string, timestamp: string): unknown[] {
  const worktree = {
    path: `.mini-agent/worktrees/${planId}/node-impl/attempt-1`,
    nodeBaselineTree: BASELINE.tree,
    baselineFingerprint: BASELINE.fingerprint,
  };
  return [
    {
      ...base(planId, 1, timestamp),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: "ask",
      isolationMode: "worktree",
      baseline: BASELINE,
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      nodes: [
        { id: "impl", type: "implementer", dependsOn: [], prompt: "Do it." },
      ],
    },
    {
      ...base(planId, 2, timestamp),
      type: "node_started",
      nodeId: "impl",
      attempt: 1,
      subagentType: "implementer",
      kind: "implementer",
      resumed: false,
      startedAt: at(timestamp),
      worktree,
    },
    {
      ...base(planId, 3, timestamp),
      type: "node_finished",
      nodeId: "impl",
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(timestamp),
      finishedAt: at(timestamp),
      durationMs: 0,
      envelope: { status: "completed", summary: "done" },
      worktreePreserved: true,
    },
    {
      ...base(planId, 4, timestamp),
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
      startedAt: at(timestamp),
      finishedAt: at(timestamp),
      durationMs: 0,
      summary: `Plan ${planId}: completed`,
    },
  ];
}

async function writeSession(
  directory: string,
  fileName: string,
  sessionId: string,
  records: readonly unknown[],
): Promise<string> {
  const filePath = path.join(directory, fileName);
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

function capture(overrides: Partial<GraphGcCommandIO> = {}): {
  io: GraphGcCommandIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      cwd: workspace,
      outputFormat: "json",
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      ...overrides,
    },
    stdout: () => out,
    stderr: () => err,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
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
  await writeArtifact("README.md", "# test\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "initial"]);
  return git(["rev-parse", "HEAD"]);
}

function hasRef(ref: string): boolean {
  try {
    git(["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

async function createRealWorktree(relativePosix: string): Promise<string> {
  const absolute = path.join(workspace, ...relativePosix.split("/"));
  await mkdir(path.dirname(absolute), { recursive: true });
  const head = git(["rev-parse", "HEAD"]);
  git(["worktree", "add", "--detach", absolute, head]);
  return absolute;
}

describe("graph gc command", () => {
  it("emits a stable JSON dry-run report without mutating sessions or artifacts", async () => {
    const sessionPath = await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archive = await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );
    const sessionBefore = await readFile(sessionPath, "utf8");
    const archiveBefore = await readFile(archive, "utf8");
    const output = capture();

    const returned = await graphGcCommand(output.io);

    const parsed = JSON.parse(output.stdout()) as GraphGcReport;
    expect(parsed).toEqual(returned);
    expect(parsed.gcVersion).toBe(1);
    expect(parsed.applied).toBe(false);
    expect(parsed.filters).toEqual({});
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0]).toMatchObject({
      planId: PLAN_A,
      status: "completed",
      eligible: true,
      reasons: [],
      sessionPath,
    });
    expect(parsed.plans[0]?.archive).toMatchObject({
      directory: `.mini-agent/delegation/${PLAN_A}`,
      exists: true,
      fileCount: 1,
      bytes: 3,
    });
    expect(parsed.plans[0]?.transcriptIndex).toEqual({
      path: `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      exists: true,
      bytes: 3,
    });
    expect(parsed.totals).toMatchObject({
      plans: 1,
      eligiblePlans: 1,
      archiveFiles: 1,
      archiveBytes: 3,
      bytes: 3,
    });
    expect(parsed).not.toHaveProperty("liveRun");
    expect(output.stdout().endsWith("\n")).toBe(true);
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(await readFile(archive, "utf8")).toBe(archiveBefore);
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("scans all sessions by default and narrows with --session", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );
    const secondPath = await writeSession(
      sessionsDir,
      "two.jsonl",
      "session-two",
      completedRecords(PLAN_B, "2026-01-02T00:00:00Z"),
    );

    const all = capture();
    await graphGcCommand(all.io);
    const allReport = JSON.parse(all.stdout()) as GraphGcReport;
    expect(allReport.plans.map((plan) => plan.planId)).toEqual([
      PLAN_A,
      PLAN_B,
    ]);

    const single = capture();
    await graphGcCommand({ ...single.io, session: "session-two" });
    const singleReport = JSON.parse(single.stdout()) as GraphGcReport;
    expect(singleReport.filters).toEqual({ session: "session-two" });
    expect(singleReport.plans).toHaveLength(1);
    expect(singleReport.plans[0]).toMatchObject({
      planId: PLAN_B,
      sessionPath: secondPath,
    });
    // A plan recorded in another session is not an unrecorded orphan.
    expect(
      singleReport.warnings.some(
        (warning) =>
          warning.includes("Unrecorded orphan") && warning.includes(PLAN_A),
      ),
    ).toBe(false);
  });

  it("applies --plan and --older-than filters and rejects invalid values", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    await writeSession(
      sessionsDir,
      "two.jsonl",
      "session-two",
      completedRecords(PLAN_B, "2026-01-09T00:00:00Z"),
    );

    const byPlan = capture();
    await graphGcCommand({ ...byPlan.io, planId: PLAN_B });
    expect(
      (JSON.parse(byPlan.stdout()) as GraphGcReport).plans.map(
        (plan) => plan.planId,
      ),
    ).toEqual([PLAN_B]);

    const older = capture();
    await graphGcCommand({
      ...older.io,
      olderThanDays: "2",
      now: "2026-01-10T00:00:00Z",
    });
    const olderReport = JSON.parse(older.stdout()) as GraphGcReport;
    expect(olderReport.filters).toEqual({
      olderThanDays: 2,
      cutoff: at("2026-01-08T00:00:00Z"),
    });
    const byId = new Map(olderReport.plans.map((plan) => [plan.planId, plan]));
    expect(byId.get(PLAN_A)?.eligible).toBe(true);
    expect(byId.get(PLAN_B)).toMatchObject({
      eligible: false,
      reasons: ["newer_than_cutoff"],
    });

    const missing = capture();
    await graphGcCommand({ ...missing.io, planId: PLAN_A });
    expect(missing.stdout()).toContain(PLAN_A);

    await expect(
      graphGcCommand({ ...capture().io, olderThanDays: "1.5" }),
    ).rejects.toThrow(ConfigError);
    await expect(
      graphGcCommand({ ...capture().io, olderThanDays: "-1" }),
    ).rejects.toThrow(ConfigError);
    await expect(
      graphGcCommand({ ...capture().io, olderThanDays: "100000001" }),
    ).rejects.toThrow(/maximum supported value is 100000000 days/);
  });

  it("reports a live Run lock as a hint without acquiring or changing it", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const lockPath = path.join(workspace, ".mini-agent", "run.lock");
    const lockBody = `${JSON.stringify({
      pid: process.pid,
      startedAt: at("2026-01-01T00:00:00Z"),
    })}\n`;
    await writeFile(lockPath, lockBody, "utf8");

    const jsonOutput = capture();
    await graphGcCommand(jsonOutput.io);
    const report = JSON.parse(jsonOutput.stdout()) as GraphGcReport;
    expect(report.liveRun).toBe(true);
    expect(report.plans[0]?.eligible).toBe(true);
    expect(await readFile(lockPath, "utf8")).toBe(lockBody);

    const textOutput = capture({ outputFormat: "text" });
    await graphGcCommand(textOutput.io);
    expect(textOutput.stdout()).toMatch(/live run/i);
    expect(await readFile(lockPath, "utf8")).toBe(lockBody);
  });

  it("renders a deterministic text dry-run report", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/node-scan/attempt-1/transcript.jsonl`,
      "transcript",
    );

    const output = capture({ outputFormat: "text" });
    await graphGcCommand(output.io);

    expect(output.stdout()).toContain(
      "Delegation Graph GC: dry-run (gcVersion=1)",
    );
    expect(output.stdout()).toContain(
      `Plan ${PLAN_A}: status=completed attempt=1 eligible=yes`,
    );
    expect(output.stdout()).toContain(
      `Archive: 1 files, 10 bytes (.mini-agent/delegation/${PLAN_A})`,
    );
    expect(output.stdout()).toContain(
      "Transcript index: .mini-agent/delegation/" +
        `${PLAN_A}/transcript-index.json (missing)`,
    );
    expect(output.stdout()).toContain(
      "Totals: plans=1 eligible=1 archiveFiles=1 archiveBytes=10",
    );
    expect(output.stdout().endsWith("\n")).toBe(true);
  });

  it("honours a relative --session-dir and reports no plans for an empty directory", async () => {
    const customDir = path.join(workspace, "custom-sessions");
    await mkdir(customDir, { recursive: true });
    await writeSession(
      customDir,
      "custom.jsonl",
      "session-custom",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );

    const custom = capture();
    await graphGcCommand({
      ...custom.io,
      sessionDir: "custom-sessions",
      session: "session-custom",
    });
    const report = JSON.parse(custom.stdout()) as GraphGcReport;
    expect(report.plans[0]).toMatchObject({
      planId: PLAN_A,
      sessionPath: path.join(customDir, "custom.jsonl"),
    });

    const empty = capture();
    await graphGcCommand({ ...empty.io, sessionDir: "empty-sessions" });
    expect(JSON.parse(empty.stdout())).toMatchObject({
      gcVersion: 1,
      applied: false,
      plans: [],
      warnings: [],
    });

    const text = capture({
      outputFormat: "text",
      sessionDir: "empty-sessions",
    });
    await graphGcCommand(text.io);
    expect(text.stdout()).toContain("No delegation plans found.");
  });

  it("rejects unsupported output formats and registers gc with the expected options", () => {
    expect(parseGraphGcOutputFormat("text")).toBe("text");
    expect(parseGraphGcOutputFormat("json")).toBe("json");
    expect(() => parseGraphGcOutputFormat("stream-json")).toThrow(ConfigError);

    const program = new Command()
      .name("mini-agent")
      .option("--output-format <format>", "text")
      .option("--session-dir <dir>");
    registerGraphCommands(program);

    const graph = program.commands.find(
      (command) => command.name() === "graph",
    );
    expect(graph?.commands.map((command) => command.name())).toEqual([
      "list",
      "show",
      "resume",
      "rollback",
      "gc",
    ]);
    const gc = graph?.commands.find((command) => command.name() === "gc");
    expect(gc?.options.map((option) => option.long)).toEqual([
      "--session",
      "--plan",
      "--older-than",
      "--apply",
      "--include-worktrees",
    ]);
  });
});

describe("graph gc --apply", () => {
  it("acquires the Run lock, deletes selected archives and private refs, and releases the lock", async () => {
    const head = await initGitRepo();
    const sessionPath = await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archive = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archive}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, head]);
    const sessionBefore = await readFile(sessionPath, "utf8");
    const output = capture();

    const returned = await graphGcCommand({
      ...output.io,
      planId: PLAN_A,
      apply: true,
    });

    const parsed = JSON.parse(output.stdout()) as GraphGcReport;
    expect(parsed).toEqual(returned);
    expect(parsed).toMatchObject({
      gcVersion: 1,
      applied: true,
      filters: { planId: PLAN_A },
      deleted: {
        plans: [PLAN_A],
        archiveDirectories: [archive],
        privateRefs: [ref],
      },
    });
    expect(parsed.errors).toBeUndefined();
    expect(await pathExists(path.join(workspace, ...archive.split("/")))).toBe(
      false,
    );
    expect(hasRef(ref)).toBe(false);
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("renders applied results in text output", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );
    const output = capture({ outputFormat: "text" });

    await graphGcCommand({ ...output.io, planId: PLAN_A, apply: true });

    expect(output.stdout()).toContain(
      "Delegation Graph GC: applied (gcVersion=1)",
    );
    expect(output.stdout()).toContain(
      "Deleted: plans=1 archiveDirectories=1 privateRefs=0",
    );
    expect(output.stdout()).not.toContain("Errors:");
  });

  it("requires an explicit selector for --apply and does not acquire the lock", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archive = await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );

    await expect(
      graphGcCommand({ ...capture().io, apply: true }),
    ).rejects.toThrow(ConfigError);
    await expect(
      graphGcCommand({
        ...capture().io,
        apply: true,
        olderThanDays: "-1",
      }),
    ).rejects.toThrow(ConfigError);
    expect(await pathExists(archive)).toBe(true);
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("refuses a live Run lock without deleting artifacts", async () => {
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archive = await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );
    const lockPath = path.join(workspace, ".mini-agent", "run.lock");
    const lockBody = `${JSON.stringify({
      pid: process.pid,
      startedAt: at("2026-01-01T00:00:00Z"),
      token: "held",
    })}\n`;
    await writeFile(lockPath, lockBody, "utf8");

    await expect(
      graphGcCommand({ ...capture().io, planId: PLAN_A, apply: true }),
    ).rejects.toMatchObject({
      name: "GraphGcCommandError",
      code: "graph_lock_held",
    });
    expect(await readFile(lockPath, "utf8")).toBe(lockBody);
    expect(await pathExists(archive)).toBe(true);
  });

  it("stops deletion on Run lock loss, emits the partial report, and exits non-zero", async () => {
    const head = await initGitRepo();
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archive = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archive}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, head]);

    let checks = 0;
    let released = false;
    const lock: RunLock = {
      async verify() {
        checks += 1;
        return checks <= 2;
      },
      async release() {
        released = true;
      },
    };
    const output = capture({ outputFormat: "text" });
    let caught: unknown;
    try {
      await graphGcCommand({
        ...output.io,
        planId: PLAN_A,
        apply: true,
        acquireLock: async () => lock,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GraphGcCommandError);
    expect(caught).toMatchObject({ code: "run_lock_lost" });
    expect(released).toBe(true);
    expect(output.stdout()).toContain("Delegation Graph GC: applied");
    expect(output.stdout()).toContain(
      "Deleted: plans=1 archiveDirectories=1 privateRefs=0",
    );
    expect(output.stdout()).toContain(
      "- The workspace Run lock was lost during Graph GC.",
    );
    expect(await pathExists(path.join(workspace, ...archive.split("/")))).toBe(
      false,
    );
    expect(hasRef(ref)).toBe(true);
  });

  it("deletes nothing when the lock is already lost and still releases it", async () => {
    const head = await initGitRepo();
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const archive = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archive}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, head]);

    let released = false;
    const lock: RunLock = {
      async verify() {
        return false;
      },
      async release() {
        released = true;
      },
    };
    const output = capture();
    let caught: unknown;
    try {
      await graphGcCommand({
        ...output.io,
        planId: PLAN_A,
        apply: true,
        acquireLock: async () => lock,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GraphGcCommandError);
    expect(caught).toMatchObject({ code: "run_lock_lost" });
    expect(released).toBe(true);
    const parsed = JSON.parse(output.stdout()) as GraphGcReport;
    expect(parsed.applied).toBe(true);
    expect(parsed.deleted).toEqual({
      plans: [],
      archiveDirectories: [],
      privateRefs: [],
    });
    expect(parsed.errors).toEqual([
      "The workspace Run lock was lost during Graph GC.",
    ]);
    expect(await pathExists(path.join(workspace, ...archive.split("/")))).toBe(
      true,
    );
    expect(hasRef(ref)).toBe(true);
  });

  it("applies --older-than only to eligible plans older than the cutoff", async () => {
    await writeSession(
      sessionsDir,
      "old.jsonl",
      "session-old",
      completedRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    await writeSession(
      sessionsDir,
      "recent.jsonl",
      "session-recent",
      completedRecords(PLAN_B, "2026-01-09T00:00:00Z"),
    );
    const archiveA = `.mini-agent/delegation/${PLAN_A}`;
    const archiveB = `.mini-agent/delegation/${PLAN_B}`;
    await writeArtifact(`${archiveA}/transcript-index.json`, "{}\n");
    await writeArtifact(`${archiveB}/transcript-index.json`, "{}\n");
    const output = capture();

    const report = await graphGcCommand({
      ...output.io,
      apply: true,
      olderThanDays: "2",
      now: "2026-01-10T00:00:00Z",
    });

    expect(report).toMatchObject({
      applied: true,
      filters: {
        olderThanDays: 2,
        cutoff: at("2026-01-08T00:00:00Z"),
      },
      deleted: {
        plans: [PLAN_A],
        archiveDirectories: [archiveA],
        privateRefs: [],
      },
    });
    expect(await pathExists(path.join(workspace, ...archiveA.split("/")))).toBe(
      false,
    );
    expect(await pathExists(path.join(workspace, ...archiveB.split("/")))).toBe(
      true,
    );
    expect(report.plans.find((plan) => plan.planId === PLAN_B)).toMatchObject({
      eligible: false,
      reasons: ["newer_than_cutoff"],
    });
  });
});

describe("graph gc --include-worktrees", () => {
  it("supports --include-worktrees in dry-run without acquiring the lock or mutating worktrees", async () => {
    await initGitRepo();
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      worktreeRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const worktree = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    const absolute = await createRealWorktree(worktree);
    let acquired = false;
    let released = false;

    const report = await graphGcCommand({
      ...capture().io,
      planId: PLAN_A,
      includeWorktrees: true,
      acquireLock: async () => {
        acquired = true;
        return {
          verify: async () => true,
          release: async () => {
            released = true;
          },
        };
      },
    });
    expect(report.applied).toBe(false);
    expect(report.filters.includeWorktrees).toBe(true);
    expect(report.plans[0]?.worktrees[0]).toMatchObject({
      path: worktree,
      exists: true,
      retained: true,
      reclaimable: true,
    });
    expect(acquired).toBe(false);
    expect(released).toBe(false);
    expect(await pathExists(absolute)).toBe(true);
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("reports reclaimable worktrees in dry-run without deleting them", async () => {
    await initGitRepo();
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      worktreeRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const worktree = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    const absolute = await createRealWorktree(worktree);
    await writeArtifact(`${worktree}/src/change.txt`, "discarded\n");
    await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );
    const output = capture({ outputFormat: "text" });

    const report = await graphGcCommand({
      ...output.io,
      planId: PLAN_A,
      includeWorktrees: true,
    });

    expect(report).toMatchObject({
      gcVersion: 1,
      applied: false,
      filters: { planId: PLAN_A, includeWorktrees: true },
      plans: [
        {
          planId: PLAN_A,
          eligible: true,
          worktrees: [
            {
              path: worktree,
              exists: true,
              retained: true,
              reclaimable: true,
              dirty: true,
            },
          ],
        },
      ],
    });
    expect(output.stdout()).toContain("includeWorktrees=yes");
    expect(output.stdout()).toContain(
      "Worktrees: 1 total, retained=1, reclaimable=1, removed=0",
    );
    expect(output.stdout()).toContain("reclaimable=yes");
    expect(output.stdout()).toContain("dirty=yes");
    expect(await pathExists(absolute)).toBe(true);
    expect(await pathExists(path.join(absolute, "src", "change.txt"))).toBe(
      true,
    );
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("deletes managed preserved worktrees with --apply --include-worktrees", async () => {
    await initGitRepo();
    const sessionPath = await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      worktreeRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const worktree = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    const absolute = await createRealWorktree(worktree);
    await writeArtifact(`${worktree}/src/change.txt`, "discarded\n");
    const archive = `.mini-agent/delegation/${PLAN_A}`;
    await writeArtifact(`${archive}/transcript-index.json`, "{}\n");
    const ref = `refs/mini-agent/delegation/${PLAN_A}/baseline`;
    git(["update-ref", ref, git(["rev-parse", "HEAD"])]);
    const sessionBefore = await readFile(sessionPath, "utf8");
    const output = capture();

    const returned = await graphGcCommand({
      ...output.io,
      planId: PLAN_A,
      apply: true,
      includeWorktrees: true,
    });

    const parsed = JSON.parse(output.stdout()) as GraphGcReport;
    expect(parsed).toEqual(returned);
    expect(parsed).toMatchObject({
      gcVersion: 1,
      applied: true,
      filters: { planId: PLAN_A, includeWorktrees: true },
      deleted: {
        plans: [PLAN_A],
        archiveDirectories: [archive],
        privateRefs: [ref],
        worktrees: [worktree],
      },
      plans: [
        {
          planId: PLAN_A,
          worktrees: [
            {
              path: worktree,
              retained: false,
              removed: true,
            },
          ],
        },
      ],
    });
    expect(parsed.errors).toBeUndefined();
    expect(await pathExists(absolute)).toBe(false);
    expect(
      await pathExists(
        path.join(workspace, ".mini-agent", "worktrees", PLAN_A),
      ),
    ).toBe(false);
    expect(git(["worktree", "list", "--porcelain"])).not.toContain("attempt-1");
    expect(await pathExists(path.join(workspace, ...archive.split("/")))).toBe(
      false,
    );
    expect(hasRef(ref)).toBe(false);
    expect(await readFile(sessionPath, "utf8")).toBe(sessionBefore);
    expect(
      await pathExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("renders applied worktree deletion counts in text output", async () => {
    await initGitRepo();
    await writeSession(
      sessionsDir,
      "one.jsonl",
      "session-one",
      worktreeRecords(PLAN_A, "2026-01-01T00:00:00Z"),
    );
    const worktree = `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`;
    await createRealWorktree(worktree);
    await writeArtifact(
      `.mini-agent/delegation/${PLAN_A}/transcript-index.json`,
      "{}\n",
    );
    const output = capture({ outputFormat: "text" });

    await graphGcCommand({
      ...output.io,
      planId: PLAN_A,
      apply: true,
      includeWorktrees: true,
    });

    expect(output.stdout()).toContain("includeWorktrees=yes");
    expect(output.stdout()).toContain(
      "Worktrees: 1 total, retained=0, reclaimable=0, removed=1",
    );
    expect(output.stdout()).toContain("removed=yes");
    expect(output.stdout()).toContain(
      "Deleted: plans=1 archiveDirectories=1 privateRefs=0 worktrees=1",
    );
  });
});
