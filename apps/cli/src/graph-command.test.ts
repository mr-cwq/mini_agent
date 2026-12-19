import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TranscriptIndex } from "@mini-agent/core";
import { ConfigError, type GraphResult, type Usage } from "@mini-agent/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type GraphCommandIO,
  type GraphListOutput,
  type GraphShowOutput,
  graphListCommand,
  graphShowCommand,
  parseGraphOutputFormat,
  parseGraphResumeOutputFormat,
  registerGraphCommands,
} from "./graph-command.js";

const PLAN_A = "plan_0123456789ABCDEFGHJKMNPQRS";
const PLAN_B = "plan_0123456789ABCDEFGHJKMNPQRT";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

let workspace: string;
let sessionsDir: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-graph-"));
  sessionsDir = path.join(workspace, ".mini-agent", "sessions");
  await mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 12, 16, 0, 0, seconds)).toISOString();
}

function base(planId: string, seq: number, attempt = 1) {
  return {
    recordVersion: 1 as const,
    planId,
    graphAttempt: attempt,
    graphSeq: seq,
    at: at(seq),
  };
}

function planStarted(planId: string) {
  return {
    ...base(planId, 1),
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
  };
}

function nodeStarted(
  planId: string,
  seq: number,
  nodeId: string,
  attempt = 1,
  graphAttempt = 1,
) {
  return {
    ...base(planId, seq, graphAttempt),
    type: "node_started",
    nodeId,
    attempt,
    subagentType: nodeId === "report" ? "reviewer" : "explore",
    kind: "read-only",
    resumed: attempt > 1,
    startedAt: at(seq),
  };
}

function nodeFinished(
  planId: string,
  seq: number,
  nodeId: string,
  status: "completed" | "failed",
) {
  return {
    ...base(planId, seq),
    type: "node_finished",
    nodeId,
    attempt: 1,
    status,
    usage: USAGE,
    startedAt: at(seq - 1),
    finishedAt: at(seq),
    durationMs: 1_000,
    ...(status === "completed"
      ? {
          envelope: {
            status: "completed" as const,
            summary: `done ${nodeId}`,
            findings: [`${nodeId} finding`],
          },
        }
      : { error: { code: "subagent_error", message: `${nodeId} failed` } }),
  };
}

function counts(completed: number) {
  return {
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
      not_applicable: 2,
      pending: 0,
      running: 0,
      applied: 0,
      conflict: 0,
      failed: 0,
      skipped: 0,
    },
  };
}

function interruptedRecords(planId: string) {
  return [
    planStarted(planId),
    nodeStarted(planId, 2, "scan"),
    nodeFinished(planId, 3, "scan", "completed"),
  ];
}

function completedRecords(planId: string) {
  return [
    planStarted(planId),
    nodeStarted(planId, 2, "scan"),
    nodeFinished(planId, 3, "scan", "completed"),
    nodeStarted(planId, 4, "report"),
    nodeFinished(planId, 5, "report", "completed"),
    {
      ...base(planId, 6),
      type: "graph_finished",
      status: "completed",
      counts: { total: 2, ...counts(2) },
      usage: {
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
      },
      startedAt: at(1),
      finishedAt: at(6),
      durationMs: 5_000,
      summary: `Plan ${planId}: completed`,
    },
  ];
}

async function writeSession(
  fileName: string,
  sessionId: string,
  records: readonly unknown[],
  extraLines: readonly string[] = [],
): Promise<string> {
  const filePath = path.join(sessionsDir, fileName);
  const lines = [
    JSON.stringify({
      type: "session_start",
      id: sessionId,
      createdAt: at(0),
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
    }),
    ...records.map((record) => JSON.stringify(record)),
    ...extraLines,
  ];
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

function capture(overrides: Partial<GraphCommandIO> = {}): {
  io: GraphCommandIO;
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("graph show", () => {
  it("emits the stable JSON shape for an interrupted graph without a lock", async () => {
    await writeSession("one.jsonl", "session-one", interruptedRecords(PLAN_A));
    const output = capture();

    await graphShowCommand(PLAN_A, {
      ...output.io,
      session: "session-one",
    });

    const shown = JSON.parse(output.stdout()) as GraphShowOutput;
    expect(shown).toMatchObject({
      graphAttempt: 1,
      resumable: true,
      resumeAction: "continue",
    });
    expect(shown).not.toHaveProperty("liveRun");
    const result = shown.result as GraphResult;
    expect(result).toMatchObject({
      protocolVersion: 1,
      planId: PLAN_A,
      status: "interrupted",
      counts: {
        total: 2,
        nodes: {
          pending: 0,
          ready: 0,
          running: 0,
          completed: 1,
          interrupted: 1,
        },
      },
    });
    expect(result.nodes[0]).toMatchObject({
      id: "scan",
      status: "completed",
      apply: { status: "not_applicable" },
      usage: USAGE,
      timings: {
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
      },
      envelope: { status: "completed", summary: "done scan" },
    });
    expect(result.nodes[1]).toMatchObject({
      id: "report",
      status: "interrupted",
      apply: { status: "not_applicable" },
      error: { code: "interrupted" },
    });

    // Offline inspection takes no Run lock and needs no provider config.
    expect(
      await fileExists(path.join(workspace, ".mini-agent", "run.lock")),
    ).toBe(false);
  });

  it("shows worktree evidence for reconstructed implementer nodes", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const worktree = {
      path: `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    };
    await writeSession("worktree.jsonl", "session-worktree", [
      {
        ...base(PLAN_A, 1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "worktree",
        baseline,
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          {
            id: "impl",
            type: "implementer",
            dependsOn: [],
            prompt: "Implement.",
          },
        ],
      },
      {
        ...base(PLAN_A, 2),
        type: "node_started",
        nodeId: "impl",
        attempt: 1,
        subagentType: "implementer",
        kind: "implementer",
        resumed: false,
        startedAt: at(2),
        worktree,
      },
    ]);
    const output = capture();

    await graphShowCommand(PLAN_A, {
      ...output.io,
      session: "session-worktree",
    });

    const shown = JSON.parse(output.stdout()) as GraphShowOutput;
    expect(shown.result).toMatchObject({
      planId: PLAN_A,
      status: "interrupted",
      nodes: [
        {
          id: "impl",
          status: "interrupted",
          transcriptPath: null,
          worktree: {
            path: worktree.path,
            baselineFingerprint: baseline.fingerprint,
            status: "preserved",
          },
        },
      ],
    });

    const listed = capture();
    await graphListCommand({
      ...listed.io,
      session: "session-worktree",
    });
    expect(
      (JSON.parse(listed.stdout()) as GraphListOutput).plans[0],
    ).toMatchObject({
      planId: PLAN_A,
      status: "interrupted",
      resumable: true,
    });
  });

  it("shows an interrupted running apply as pending without reading the workspace", async () => {
    const baseline = {
      tree: "b".repeat(40),
      fingerprint: `bl1-${"c".repeat(64)}`,
    };
    const worktree = {
      path: `.mini-agent/worktrees/${PLAN_A}/node-impl/attempt-1`,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    };
    const patchRef = `.mini-agent/delegation/${PLAN_A}/node-impl/attempt-1/apply-1/change.patch`;
    await writeSession("apply-pending.jsonl", "session-apply-pending", [
      {
        ...base(PLAN_A, 1),
        type: "plan_started",
        protocolVersion: 1,
        permissionMode: "ask",
        isolationMode: "worktree",
        applyMode: "pending",
        baseline,
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        nodes: [
          {
            id: "impl",
            type: "implementer",
            dependsOn: [],
            prompt: "Implement.",
          },
        ],
      },
      {
        ...base(PLAN_A, 2),
        type: "node_started",
        nodeId: "impl",
        attempt: 1,
        subagentType: "implementer",
        kind: "implementer",
        resumed: false,
        startedAt: at(2),
        worktree,
      },
      {
        ...base(PLAN_A, 3),
        type: "node_finished",
        nodeId: "impl",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        envelope: { status: "completed", summary: "done", findings: [] },
        applyStatus: "pending",
        worktreePreserved: true,
      },
      {
        ...base(PLAN_A, 4),
        type: "apply_started",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        applySequence: 1,
        patchRef,
        preFingerprint: baseline.fingerprint,
        approval: { required: false },
        safetyCheckpointId: "cp_parent",
      },
      {
        ...base(PLAN_A, 5),
        type: "apply_prepared",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: "apply_0123456789ABCDEFGHJKMNPQRS",
        applySequence: 1,
        preTree: baseline.tree,
        preFingerprint: baseline.fingerprint,
        mergedTree: "d".repeat(40),
        postFingerprint: `bl1-${"e".repeat(64)}`,
        patchHash: `sha256-${"f".repeat(64)}`,
        filesChanged: 1,
      },
    ]);
    const output = capture();

    await graphShowCommand(PLAN_A, {
      ...output.io,
      session: "session-apply-pending",
    });

    const shown = JSON.parse(output.stdout()) as GraphShowOutput;
    expect(shown).toMatchObject({
      resumable: true,
      result: {
        status: "interrupted",
        nodes: [
          {
            id: "impl",
            status: "completed",
            apply: { status: "pending", error: null, conflictRef: null },
            worktree: {
              path: worktree.path,
              baselineFingerprint: baseline.fingerprint,
              status: "preserved",
            },
          },
        ],
        counts: { apply: { pending: 1 } },
      },
    });

    const text = capture({ outputFormat: "text" });
    await graphShowCommand(PLAN_A, {
      ...text.io,
      session: "session-apply-pending",
    });
    expect(text.stdout()).toContain("apply=pending");
  });

  it("renders text and resolves a session by prefix or path", async () => {
    const filePath = await writeSession(
      "one.jsonl",
      "session-one",
      interruptedRecords(PLAN_A),
    );
    const byPrefix = capture({ outputFormat: "text" });

    await graphShowCommand(PLAN_A, {
      ...byPrefix.io,
      session: "session-one",
    });
    expect(byPrefix.stdout()).toContain(`Plan ${PLAN_A}: interrupted`);
    expect(byPrefix.stdout()).toContain("Resumable: yes");
    expect(byPrefix.stdout()).toContain("scan (explore): completed");
    expect(byPrefix.stdout()).toContain("report (reviewer): interrupted");
    expect(byPrefix.stdout()).toContain("Graph report:");
    expect(byPrefix.stdout()).toContain("Budgets:");

    const byPath = capture({ outputFormat: "json" });
    await graphShowCommand(PLAN_A, {
      ...byPath.io,
      session: filePath,
    });
    const shown = JSON.parse(byPath.stdout()) as GraphShowOutput;
    expect(shown.result).toMatchObject({
      planId: PLAN_A,
      status: "interrupted",
    });
    expect(shown.report).toMatchObject({
      reportVersion: 1,
      planId: PLAN_A,
      graphAttempt: 1,
      status: "interrupted",
    });
    expect(shown.transcriptIndex).toEqual({
      indexVersion: 1,
      planId: PLAN_A,
      graphAttempt: 1,
      graphStatus: "interrupted",
      entries: [
        {
          nodeId: "scan",
          attempt: 1,
          type: "explore",
          status: "completed",
          applyStatus: "not_applicable",
          transcriptPath: null,
          transcriptSource: "none",
          startedAt: at(2),
          finishedAt: at(3),
          durationMs: 1_000,
          usage: USAGE,
        },
      ],
    } satisfies TranscriptIndex);
    expect(byPrefix.stdout()).toContain((shown.result as GraphResult).summary);
    expect(byPrefix.stdout()).toContain("Transcript index:");
    expect(byPrefix.stdout()).toContain(
      "scan (explore) attempt=1: completed; apply=not_applicable; source=none",
    );
  });

  it("TI-02 exposes derived transcript sources and handles old sessions null-safely", async () => {
    const livePath = `.mini-agent/subagents/session-one/${PLAN_A}/scan/attempt-1.jsonl`;
    const records = interruptedRecords(PLAN_A).map((record) => {
      if (
        record.type === "node_finished" &&
        "nodeId" in record &&
        record.nodeId === "scan"
      ) {
        return { ...record, transcriptPath: livePath };
      }
      return record;
    });
    await writeSession("evidence.jsonl", "session-evidence", records);
    const output = capture();

    await graphShowCommand(PLAN_A, {
      ...output.io,
      session: "session-evidence",
    });

    const shown = JSON.parse(output.stdout()) as GraphShowOutput;
    expect(shown.report).toBeDefined();
    expect(shown.transcriptIndex?.entries[0]).toMatchObject({
      nodeId: "scan",
      attempt: 1,
      transcriptPath: livePath,
      transcriptSource: "live",
    });
    expect(shown.transcriptIndex?.entries[0]).not.toHaveProperty(
      "liveTranscriptPath",
    );

    await writeSession("old.jsonl", "session-old", interruptedRecords(PLAN_A));
    const oldOutput = capture();
    await graphShowCommand(PLAN_A, {
      ...oldOutput.io,
      session: "session-old",
    });
    const oldShown = JSON.parse(oldOutput.stdout()) as GraphShowOutput;
    expect(oldShown.transcriptIndex?.entries[0]).toMatchObject({
      transcriptPath: null,
      transcriptSource: "none",
    });
    expect(oldShown.report).toBeDefined();

    const rejected = capture();
    await writeSession("rejected-index.jsonl", "session-rejected-index", [
      {
        ...base(PLAN_A, 1),
        type: "plan_rejected",
        stage: "validation",
        errors: [
          { code: "plan_empty", message: "A plan must contain a node." },
        ],
      },
    ]);
    await graphShowCommand(PLAN_A, {
      ...rejected.io,
      session: "session-rejected-index",
    });
    const rejectedShown = JSON.parse(rejected.stdout()) as GraphShowOutput;
    expect(rejectedShown).not.toHaveProperty("transcriptIndex");
    expect(rejectedShown).not.toHaveProperty("report");
  });

  it("reports rejected, unsupported, and missing plans with stable envelopes", async () => {
    await writeSession("rejected.jsonl", "session-rejected", [
      {
        ...base(PLAN_A, 1),
        type: "plan_rejected",
        stage: "validation",
        errors: [
          { code: "plan_empty", message: "A plan must contain a node." },
        ],
      },
    ]);
    await writeSession("unsupported.jsonl", "session-unsupported", [
      {
        ...base(PLAN_A, 1),
        recordVersion: 2,
        type: "plan_started",
      },
    ]);
    await writeSession(
      "interrupted.jsonl",
      "session-interrupted",
      interruptedRecords(PLAN_A),
    );

    const rejectedOutput = capture();
    await graphShowCommand(PLAN_A, {
      ...rejectedOutput.io,
      session: "session-rejected",
    });
    expect(JSON.parse(rejectedOutput.stdout())).toMatchObject({
      graphAttempt: 1,
      resumable: false,
      resumeAction: "continue",
      result: {
        protocolVersion: 1,
        planId: PLAN_A,
        status: "rejected",
        errors: [{ code: "plan_empty" }],
      },
    });

    const unsupportedOutput = capture();
    await graphShowCommand(PLAN_A, {
      ...unsupportedOutput.io,
      session: "session-unsupported",
    });
    expect(JSON.parse(unsupportedOutput.stdout())).toMatchObject({
      resumable: false,
      result: { status: "unsupported", planId: PLAN_A, recordVersion: 2 },
    });

    const noneOutput = capture();
    await graphShowCommand("plan_0123456789ABCDEFGHJKMNPQRX", {
      ...noneOutput.io,
      session: "session-interrupted",
    });
    expect(JSON.parse(noneOutput.stdout())).toMatchObject({
      graphAttempt: 0,
      resumable: false,
      result: {
        status: "none",
        planId: "plan_0123456789ABCDEFGHJKMNPQRX",
      },
    });
  });

  it("carries scan warnings and stays resumable on a torn tail", async () => {
    await writeSession(
      "torn.jsonl",
      "session-torn",
      interruptedRecords(PLAN_A),
      [`{"type":"node_started","recordVersion":1,"planId":"${PLAN_A}",`],
    );
    const output = capture();

    await graphShowCommand(PLAN_A, {
      ...output.io,
      session: "session-torn",
    });

    const shown = JSON.parse(output.stdout()) as GraphShowOutput;
    expect(shown).toMatchObject({ resumable: true });
    const result = shown.result as GraphResult;
    expect(result.status).toBe("interrupted");
    expect(result.warnings?.join("\n")).toMatch(/malformed/i);
  });

  it("adds a liveRun hint without relabeling the status or touching the lock", async () => {
    await writeSession("one.jsonl", "session-one", interruptedRecords(PLAN_A));
    const lockPath = path.join(workspace, ".mini-agent", "run.lock");
    const lockBody = `${JSON.stringify({
      pid: process.pid,
      startedAt: at(0),
    })}\n`;
    await writeFile(lockPath, lockBody, "utf8");

    const jsonOutput = capture();
    await graphShowCommand(PLAN_A, {
      ...jsonOutput.io,
      session: "session-one",
    });
    const shown = JSON.parse(jsonOutput.stdout()) as GraphShowOutput;
    expect(shown.liveRun).toBe(true);
    expect((shown.result as GraphResult).status).toBe("interrupted");
    expect(await readFile(lockPath, "utf8")).toBe(lockBody);

    const textOutput = capture({ outputFormat: "text" });
    await graphShowCommand(PLAN_A, {
      ...textOutput.io,
      session: "session-one",
    });
    expect(textOutput.stdout()).toMatch(/live run/i);
  });
});

describe("graph list", () => {
  it("summarizes plans across sessions and filters with --session", async () => {
    await writeSession("one.jsonl", "session-one", interruptedRecords(PLAN_A));
    const completedPath = await writeSession(
      "two.jsonl",
      "session-two",
      completedRecords(PLAN_B),
    );
    const onePath = path.join(sessionsDir, "one.jsonl");

    const all = capture();
    await graphListCommand(all.io);
    const listed = JSON.parse(all.stdout()) as GraphListOutput;

    expect(listed.plans).toEqual([
      {
        planId: PLAN_A,
        status: "interrupted",
        graphAttempt: 1,
        resumable: true,
        resumeAction: "continue",
        sessionPath: onePath,
      },
      {
        planId: PLAN_B,
        status: "completed",
        graphAttempt: 1,
        resumable: false,
        resumeAction: "continue",
        sessionPath: completedPath,
      },
    ]);
    expect(listed).not.toHaveProperty("liveRun");

    const single = capture();
    await graphListCommand({ ...single.io, session: "session-two" });
    expect((JSON.parse(single.stdout()) as GraphListOutput).plans).toEqual([
      {
        planId: PLAN_B,
        status: "completed",
        graphAttempt: 1,
        resumable: false,
        resumeAction: "continue",
        sessionPath: completedPath,
      },
    ]);

    const text = capture({ outputFormat: "text" });
    await graphListCommand(text.io);
    expect(text.stdout()).toContain(
      `${PLAN_A} status=interrupted attempt=1 resumable=yes action=continue`,
    );
    expect(text.stdout()).toContain(
      `${PLAN_B} status=completed attempt=1 resumable=no action=continue`,
    );
  });

  it("reports an empty directory and a live lock without relabeling", async () => {
    await rm(sessionsDir, { recursive: true, force: true });

    const empty = capture();
    await graphListCommand(empty.io);
    expect(JSON.parse(empty.stdout())).toEqual({ plans: [] });

    await mkdir(sessionsDir, { recursive: true });
    await writeSession("one.jsonl", "session-one", interruptedRecords(PLAN_A));
    const lockPath = path.join(workspace, ".mini-agent", "run.lock");
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, startedAt: at(0) })}\n`,
      "utf8",
    );

    const live = capture();
    await graphListCommand(live.io);
    const listed = JSON.parse(live.stdout()) as GraphListOutput;
    expect(listed.liveRun).toBe(true);
    expect(listed.plans[0]).toMatchObject({
      planId: PLAN_A,
      status: "interrupted",
    });
    expect(await fileExists(lockPath)).toBe(true);
  });
});

describe("graph command session directory", () => {
  it("honours a relative --session-dir for list and show", async () => {
    const customDir = path.join(workspace, "custom-sessions");
    await mkdir(customDir, { recursive: true });
    const sessionPath = path.join(customDir, "custom.jsonl");
    const sessionStart = {
      type: "session_start",
      id: "session-custom",
      createdAt: at(0),
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
    };
    await writeFile(
      sessionPath,
      `${[
        JSON.stringify(sessionStart),
        ...interruptedRecords(PLAN_A).map((record) => JSON.stringify(record)),
      ].join("\n")}\n`,
      "utf8",
    );

    const listed = capture();
    await graphListCommand({ ...listed.io, sessionDir: "custom-sessions" });
    expect(
      (JSON.parse(listed.stdout()) as GraphListOutput).plans,
    ).toMatchObject([{ planId: PLAN_A, status: "interrupted", sessionPath }]);

    const shown = capture();
    await graphShowCommand(PLAN_A, {
      ...shown.io,
      sessionDir: "custom-sessions",
      session: "session-custom",
    });
    expect(
      (JSON.parse(shown.stdout()) as GraphShowOutput).result,
    ).toMatchObject({ planId: PLAN_A, status: "interrupted" });
  });
});

describe("graph command registration", () => {
  it("registers list, show, resume, rollback, and gc under graph with text/json formats only", () => {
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
    expect(parseGraphOutputFormat("json")).toBe("json");
    expect(parseGraphOutputFormat("text")).toBe("text");
    expect(() => parseGraphOutputFormat("stream-json")).toThrow(ConfigError);
    expect(parseGraphResumeOutputFormat("stream-json")).toBe("stream-json");
    expect(parseGraphResumeOutputFormat("json")).toBe("json");
    expect(() => parseGraphResumeOutputFormat("yaml")).toThrow(ConfigError);
  });
});
