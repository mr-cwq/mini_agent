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
import {
  ApprovalRuleStore,
  acquireRunLock,
  CheckpointManager,
  countGraphStatuses,
  createPermissionPolicy,
  emptyUsage,
  type GraphRecord,
  type IsolationMode,
  type LiveGraphStatus,
  type LLMProvider,
  type MiniAgentConfig,
  type ModelProfile,
  type NodeEnvelope,
  type NodeError,
  type NodeStatus,
  type PermissionMode,
  type PlanStartedNode,
  type RecordedNodeStatus,
  SessionStore,
  type SubagentType,
  type Usage,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GraphCommandIO, graphResumeCommand } from "./graph-command.js";
import type { Runtime, RuntimeOptions } from "./runtime.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const OLD_START = "2026-12-15T10:00:00.000Z";
const OLD_FINISH = "2026-12-15T10:00:01.234Z";
const PROFILE: ModelProfile = {
  provider: "openai-compatible",
  baseURL: "https://example.com/v1",
  model: "test-model",
  apiKeyEnv: "TEST_KEY",
};

const NODES: PlanStartedNode[] = [
  { id: "scan", type: "explore", dependsOn: [], prompt: "Scan." },
  {
    id: "report",
    type: "reviewer",
    dependsOn: ["scan"],
    prompt: "Report.",
  },
  {
    id: "extra",
    type: "explore",
    dependsOn: ["report"],
    prompt: "Extra.",
  },
];

const SINGLE = [NODES[0] as PlanStartedNode];
const PAIR = NODES.slice(0, 2);
const IMPLEMENTER: PlanStartedNode[] = [
  { id: "build", type: "implementer", dependsOn: [], prompt: "Build." },
];

let workspace: string;
let sessionsDir: string;
let lockPath: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-resume-cli-"));
  sessionsDir = path.join(workspace, ".mini-agent", "sessions");
  lockPath = path.join(workspace, ".mini-agent", "run.lock");
  await mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(tick: number): string {
  return new Date(
    Date.parse("2026-12-15T00:00:00.000Z") + tick * 1_000,
  ).toISOString();
}

interface PlanOptions {
  permissionMode?: PermissionMode;
  isolationMode?: IsolationMode;
  isolationSource?: string;
  budgets?: { tokens: number; timeMs: number };
  warnings?: string[];
}

interface FinishedOptions {
  usage?: Usage;
  startedAt?: string | null;
  finishedAt?: string;
  durationMs?: number;
  envelope?: NodeEnvelope;
  error?: NodeError;
  reason?: string;
  transcriptPath?: string;
}

class GraphRecords {
  readonly records: GraphRecord[] = [];
  private seq = 1;
  private attempt = 1;
  private tick = 1;

  constructor(private readonly planId = PLAN_ID) {}

  private now(): string {
    return at(this.tick++);
  }

  private envelope() {
    const graphSeq = this.seq;
    this.seq += 1;
    return {
      recordVersion: 1 as const,
      planId: this.planId,
      graphAttempt: this.attempt,
      graphSeq,
      at: this.now(),
    };
  }

  planStarted(nodes: PlanStartedNode[] = SINGLE, options: PlanOptions = {}) {
    this.attempt = 1;
    this.records.push({
      ...this.envelope(),
      type: "plan_started",
      protocolVersion: 1,
      permissionMode: options.permissionMode ?? "ask",
      isolationMode: options.isolationMode ?? "none",
      ...(options.isolationSource !== undefined
        ? { isolationSource: options.isolationSource }
        : {}),
      ...(options.warnings !== undefined
        ? { warnings: [...options.warnings] }
        : {}),
      budgets: options.budgets ?? { tokens: 500_000, timeMs: 1_800_000 },
      nodes,
    });
    return this;
  }

  planRejected() {
    this.records.push({
      ...this.envelope(),
      type: "plan_rejected",
      stage: "validation",
      errors: [{ code: "plan_empty", message: "Plan has no nodes." }],
    });
    return this;
  }

  nodeStarted(nodeId: string, attempt: number, type: SubagentType = "explore") {
    this.records.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt,
      subagentType: type,
      kind: type === "implementer" ? "implementer" : "read-only",
      resumed: attempt > 1,
      startedAt: OLD_START,
    });
    return this;
  }

  nodeFinished(
    nodeId: string,
    attempt: number,
    status: RecordedNodeStatus,
    options: FinishedOptions = {},
  ) {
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
      ...(options.envelope !== undefined ? { envelope: options.envelope } : {}),
      ...(options.error !== undefined ? { error: options.error } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.transcriptPath !== undefined
        ? { transcriptPath: options.transcriptPath }
        : {}),
    });
    return this;
  }

  graphFinished(
    status: LiveGraphStatus,
    nodeStatuses: readonly NodeStatus[],
    usage: Usage,
  ) {
    this.records.push({
      ...this.envelope(),
      type: "graph_finished",
      status,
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
      summary: `Plan ${this.planId}: ${status}.`,
    });
    return this;
  }
}

async function writeSession(
  sessionId: string,
  records: readonly unknown[],
  header: {
    model?: string;
    profile?: string;
    workspaceRoot?: string;
  } = {},
): Promise<string> {
  const filePath = path.join(sessionsDir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "session_start",
      id: sessionId,
      createdAt: at(0),
      model: header.model ?? PROFILE.model,
      profile: header.profile ?? "main",
      permissionMode: "ask",
      workspaceRoot: header.workspaceRoot ?? workspace,
    }),
    ...records.map((record) => JSON.stringify(record)),
  ];
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

async function readJsonl(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface RuntimeConfigOverrides {
  permissions?: PermissionMode;
  nonGitImplementers?: MiniAgentConfig["delegation"]["nonGitImplementers"];
  graphMaxTokens?: number;
  graphTimeoutMs?: number;
  subagentMaxTokens?: number;
  subagentTimeoutMs?: number;
}

async function makeRuntime(
  provider: LLMProvider,
  store: SessionStore,
  overrides: RuntimeConfigOverrides = {},
): Promise<Runtime> {
  const config: MiniAgentConfig = {
    models: {},
    roles: {},
    maxSteps: 5,
    permissions: overrides.permissions ?? "ask",
    compaction: { threshold: 0.8, keepMessages: 6 },
    subagents: {
      maxTokens: overrides.subagentMaxTokens ?? 100_000,
      timeoutMs: overrides.subagentTimeoutMs ?? 600_000,
    },
    delegation: {
      nonGitImplementers: overrides.nonGitImplementers ?? "reject",
      graphMaxTokens: overrides.graphMaxTokens ?? 500_000,
      graphTimeoutMs: overrides.graphTimeoutMs ?? 1_800_000,
    },
  };
  return {
    cwd: workspace,
    config,
    profileName: "main",
    profile: PROFILE,
    provider,
    subagentProvider: provider,
    subagentModel: PROFILE.model,
    permissions: createPermissionPolicy(config.permissions),
    system: "test",
    approvalRules: await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    ),
    checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
    sessionDirectory: sessionsDir,
    sessionStore: store,
    warnings: [],
  };
}

async function configureWorkspace(model: string): Promise<void> {
  await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
  await writeFile(
    path.join(workspace, ".mini-agent", "config.json"),
    JSON.stringify({
      models: {
        main: {
          baseURL: "https://example.com/v1",
          model,
          apiKeyEnv: "TEST_KEY",
        },
      },
      roles: { orchestrator: "main" },
      permissions: "ask",
    }),
    "utf8",
  );
}

async function withTestKey<T>(action: () => Promise<T>): Promise<T> {
  const previous = process.env.TEST_KEY;
  process.env.TEST_KEY = "test-secret";
  try {
    return await action();
  } finally {
    if (previous === undefined) {
      delete process.env.TEST_KEY;
    } else {
      process.env.TEST_KEY = previous;
    }
  }
}

function submitTurn(summary = "done", usage?: Usage) {
  return {
    toolCalls: [
      {
        id: `call_submit_${summary}`,
        name: "submit_result",
        arguments: { summary, findings: [`${summary} finding`] },
      },
    ],
    ...(usage ? { usage } : {}),
  };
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

async function injectedResume(
  planId: string,
  sessionId: string,
  provider: LLMProvider,
  options: {
    config?: RuntimeConfigOverrides;
    cancel?: boolean;
    force?: boolean;
    outputFormat?: "json" | "text";
  } = {},
) {
  const store = (await SessionStore.load(sessionsDir, sessionId)).store;
  const runtime = await makeRuntime(provider, store, options.config ?? {});
  const output = capture({
    outputFormat: options.outputFormat ?? "json",
  });
  const loadCalls: RuntimeOptions[] = [];
  const result = await graphResumeCommand(planId, {
    ...output.io,
    session: sessionId,
    ...(options.cancel ? { cancel: true } : {}),
    ...(options.force ? { force: true } : {}),
    loadRuntime: async (runtimeOptions) => {
      loadCalls.push(runtimeOptions);
      return runtime;
    },
  });
  return { result, loadCalls, ...output };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function directoryEntries(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

describe("graph resume", () => {
  it("resumes a read-only graph, prints the result, and appends only graph records", async () => {
    const filePath = await writeSession(
      "session-ok",
      new GraphRecords()
        .planStarted(PAIR)
        .nodeStarted("scan", 1)
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_234,
          envelope: { status: "completed", summary: "scan done" },
        })
        .nodeStarted("report", 1, "reviewer").records,
    );
    const provider = new FakeProvider([
      submitTurn("reported", {
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
      }),
    ]);

    const run = await injectedResume(PLAN_ID, "session-ok", provider);

    expect(run.loadCalls).toHaveLength(1);
    expect(run.loadCalls[0]).toMatchObject({
      cwd: workspace,
      persistSession: true,
      resume: "session-ok",
    });
    expect(run.result.status).toBe("completed");
    expect(run.result.planId).toBe(PLAN_ID);
    expect(run.result.usage).toEqual({
      inputTokens: 30,
      outputTokens: 15,
      totalTokens: 45,
    });
    const byId = new Map(run.result.nodes.map((node) => [node.id, node]));
    expect(byId.get("scan")).toMatchObject({
      status: "completed",
      usage: USAGE,
      timings: {
        startedAt: OLD_START,
        finishedAt: OLD_FINISH,
        durationMs: 1_234,
      },
      envelope: { status: "completed", summary: "scan done" },
    });
    expect(byId.get("report")).toMatchObject({
      status: "completed",
      envelope: { summary: "reported" },
    });
    expect(byId.get("report")?.transcriptPath).toMatch(
      /report[\\/]attempt-2\.jsonl$/,
    );
    expect(JSON.parse(run.stdout())).toEqual(run.result);

    // The completed node never runs again: only the interrupted report did.
    expect(provider.requests).toHaveLength(1);
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain("Report.");
    expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain(
      "Scan.",
    );

    const lines = await readJsonl(filePath);
    expect(lines.map((line) => line.type)).toEqual([
      "session_start",
      "plan_started",
      "node_started",
      "node_finished",
      "node_started",
      "graph_resumed",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(lines[5]).toMatchObject({
      type: "graph_resumed",
      graphSeq: 5,
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
    expect(lines[6]).toMatchObject({
      type: "node_started",
      nodeId: "report",
      attempt: 2,
      resumed: true,
      graphSeq: 6,
      graphAttempt: 2,
    });
    expect(lines[8]).toMatchObject({
      type: "graph_finished",
      status: "completed",
      graphAttempt: 2,
      graphSeq: 8,
    });
    const allowed = new Set([
      "session_start",
      "plan_started",
      "node_started",
      "node_finished",
      "graph_resumed",
      "graph_finished",
    ]);
    expect(lines.every((line) => allowed.has(String(line.type)))).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("finalizes cancelled on --cancel without starting nodes", async () => {
    const filePath = await writeSession(
      "session-cancel",
      new GraphRecords()
        .planStarted(NODES)
        .nodeStarted("scan", 1)
        .nodeFinished("scan", 1, "completed", { usage: USAGE })
        .nodeStarted("report", 1, "reviewer").records,
    );
    const provider = new FakeProvider([]);

    const run = await injectedResume(PLAN_ID, "session-cancel", provider, {
      cancel: true,
      outputFormat: "text",
    });

    expect(run.result.status).toBe("cancelled");
    expect(provider.requests).toEqual([]);
    const byId = new Map(run.result.nodes.map((node) => [node.id, node]));
    expect(byId.get("scan")?.status).toBe("completed");
    expect(byId.get("report")?.status).toBe("interrupted");
    expect(byId.get("extra")?.status).toBe("cancelled");
    expect(run.stdout()).toContain(`Plan ${PLAN_ID}: cancelled`);
    expect(run.stdout()).toContain("report (reviewer): interrupted");
    expect(run.stdout()).toContain("extra (explore): cancelled");

    const lines = await readJsonl(filePath);
    expect(lines.map((line) => line.type)).toEqual([
      "session_start",
      "plan_started",
      "node_started",
      "node_finished",
      "node_started",
      "graph_resumed",
      "node_finished",
      "graph_finished",
    ]);
    expect(lines[5]).toMatchObject({
      type: "graph_resumed",
      graphAttempt: 2,
      resumeAction: "cancel",
    });
    expect(lines[6]).toMatchObject({
      type: "node_finished",
      nodeId: "extra",
      attempt: 1,
      status: "cancelled",
    });
    expect(lines[7]).toMatchObject({
      type: "graph_finished",
      status: "cancelled",
    });
    expect(
      lines.some(
        (line) => line.type === "node_started" && line.graphAttempt === 2,
      ),
    ).toBe(false);
    expect(
      await directoryEntries(
        path.join(workspace, ".mini-agent", "checkpoints"),
      ),
    ).toEqual([]);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("refuses terminal, rejected, corrupt, unsupported, and missing plans", async () => {
    const fixtures: Array<[string, readonly unknown[], string]> = [
      [
        "terminal",
        new GraphRecords()
          .planStarted(SINGLE)
          .nodeStarted("scan", 1)
          .nodeFinished("scan", 1, "completed", {
            usage: USAGE,
            startedAt: OLD_START,
            finishedAt: OLD_FINISH,
            envelope: { status: "completed", summary: "done" },
          })
          .graphFinished("completed", ["completed"], USAGE).records,
        "graph_not_resumable",
      ],
      [
        "rejected",
        new GraphRecords().planRejected().records,
        "graph_not_resumable",
      ],
      [
        "corrupt",
        new GraphRecords()
          .planStarted(SINGLE)
          .nodeFinished("scan", 1, "completed", {
            startedAt: null,
            usage: USAGE,
          }).records,
        "graph_not_resumable",
      ],
      [
        "unsupported",
        [
          {
            recordVersion: 2,
            planId: PLAN_ID,
            graphAttempt: 1,
            graphSeq: 1,
            at: OLD_START,
            type: "plan_started",
          },
        ],
        "record_schema_unsupported",
      ],
      ["missing", [], "graph_not_resumable"],
    ];

    for (const [name, records, expectedCode] of fixtures) {
      const sessionId = `session-refuse-${name}`;
      const filePath = await writeSession(sessionId, records);
      const before = await readFile(filePath, "utf8");
      const provider = new FakeProvider([]);

      await expect(
        injectedResume(PLAN_ID, sessionId, provider),
      ).rejects.toMatchObject({
        name: "GraphResumeCommandError",
        code: expectedCode,
        planId: PLAN_ID,
      });
      expect(provider.requests).toEqual([]);
      expect(await readFile(filePath, "utf8")).toBe(before);
      expect(await fileExists(lockPath)).toBe(false);
    }
  });

  it("refuses while a live Run lock is held and leaves that lock intact", async () => {
    const filePath = await writeSession(
      "session-locked",
      new GraphRecords().planStarted(SINGLE).records,
    );
    const before = await readFile(filePath, "utf8");
    const provider = new FakeProvider([]);
    const store = (await SessionStore.load(sessionsDir, "session-locked"))
      .store;
    const runtime = await makeRuntime(provider, store);
    const output = capture();
    const lock = await acquireRunLock(workspace);

    try {
      await expect(
        graphResumeCommand(PLAN_ID, {
          ...output.io,
          session: "session-locked",
          loadRuntime: async () => runtime,
        }),
      ).rejects.toMatchObject({
        name: "GraphResumeCommandError",
        code: "graph_lock_held",
        planId: PLAN_ID,
      });

      expect(await lock.verify()).toBe(true);
      expect(provider.requests).toEqual([]);
      expect(await readFile(filePath, "utf8")).toBe(before);
    } finally {
      await lock.release();
    }
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("refuses implementers under plan permission and allows read-only plans", async () => {
    const implementerSession = await writeSession(
      "session-plan-implementer",
      new GraphRecords().planStarted(IMPLEMENTER, {
        permissionMode: "plan",
        isolationMode: "serial-unisolated",
      }).records,
    );
    const implementerBefore = await readFile(implementerSession, "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume(PLAN_ID, "session-plan-implementer", provider, {
        config: { nonGitImplementers: "serial-unisolated" },
      }),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "graph_not_resumable",
      planId: PLAN_ID,
    });
    expect(provider.requests).toEqual([]);
    expect(await readFile(implementerSession, "utf8")).toBe(implementerBefore);
    expect(await fileExists(lockPath)).toBe(false);

    await writeSession(
      "session-current-plan-implementer",
      new GraphRecords().planStarted(IMPLEMENTER, {
        permissionMode: "ask",
        isolationMode: "serial-unisolated",
      }).records,
    );
    const currentPlanProvider = new FakeProvider([]);

    await expect(
      injectedResume(
        PLAN_ID,
        "session-current-plan-implementer",
        currentPlanProvider,
        {
          config: {
            permissions: "plan",
            nonGitImplementers: "serial-unisolated",
          },
        },
      ),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "graph_not_resumable",
      planId: PLAN_ID,
      message: expect.stringMatching(/plan mode/i),
    });
    expect(currentPlanProvider.requests).toEqual([]);
    expect(await fileExists(lockPath)).toBe(false);

    await writeSession(
      "session-plan-readonly",
      new GraphRecords().planStarted(SINGLE, { permissionMode: "plan" })
        .records,
    );
    const readOnlyProvider = new FakeProvider([submitTurn("planned")]);
    const readOnly = await injectedResume(
      PLAN_ID,
      "session-plan-readonly",
      readOnlyProvider,
    );
    expect(readOnly.result.status).toBe("completed");
    expect(readOnlyProvider.requests).toHaveLength(1);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("finalizes cancel resumes without re-validating isolation or permission", async () => {
    await writeSession(
      "session-cancel-changed-config",
      new GraphRecords().planStarted(IMPLEMENTER, {
        permissionMode: "plan",
        isolationMode: "serial-unisolated",
      }).records,
    );
    const provider = new FakeProvider([]);

    const run = await injectedResume(
      PLAN_ID,
      "session-cancel-changed-config",
      provider,
      {
        cancel: true,
        config: {
          permissions: "plan",
          nonGitImplementers: "reject",
        },
      },
    );

    expect(run.result.status).toBe("cancelled");
    expect(provider.requests).toEqual([]);
    expect(run.result.nodes[0]?.status).toBe("cancelled");
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("re-validates the recorded isolation mode against current config", async () => {
    await writeSession(
      "session-isolation",
      new GraphRecords().planStarted(IMPLEMENTER, {
        isolationMode: "serial-unisolated",
        isolationSource: "delegation.nonGitImplementers",
      }).records,
    );
    const blockedProvider = new FakeProvider([]);
    const blockedStore = (
      await SessionStore.load(sessionsDir, "session-isolation")
    ).store;
    const blockedRuntime = await makeRuntime(blockedProvider, blockedStore, {
      nonGitImplementers: "reject",
    });
    const blockedOutput = capture();

    await expect(
      graphResumeCommand(PLAN_ID, {
        ...blockedOutput.io,
        session: "session-isolation",
        loadRuntime: async () => blockedRuntime,
      }),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      planId: PLAN_ID,
    });
    expect(blockedProvider.requests).toEqual([]);
    expect(await fileExists(lockPath)).toBe(false);

    const allowedProvider = new FakeProvider([submitTurn("built")]);
    const allowed = await injectedResume(
      PLAN_ID,
      "session-isolation",
      allowedProvider,
      { config: { nonGitImplementers: "serial-unisolated" } },
    );
    expect(allowed.result.status).toBe("completed");
    expect(allowedProvider.requests).toHaveLength(1);
    expect(allowed.result.nodes[0]?.status).toBe("completed");
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("denies state changes in headless ask mode without creating checkpoints", async () => {
    await writeSession(
      "session-ask",
      new GraphRecords().planStarted(IMPLEMENTER, {
        permissionMode: "ask",
        isolationMode: "serial-unisolated",
      }).records,
    );
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "out.txt", content: "changed" },
          },
        ],
      },
      submitTurn("after denial", USAGE),
    ]);

    const run = await injectedResume(PLAN_ID, "session-ask", provider, {
      config: { nonGitImplementers: "serial-unisolated" },
    });

    expect(run.result.status).toBe("completed");
    expect(run.result.nodes[0]?.status).toBe("completed");
    expect(provider.requests).toHaveLength(2);
    expect(JSON.stringify(provider.requests[1]?.messages)).toMatch(
      /requires approval|approval handler|denied/i,
    );
    expect(await fileExists(path.join(workspace, "out.txt"))).toBe(false);
    expect(
      await directoryEntries(
        path.join(workspace, ".mini-agent", "checkpoints"),
      ),
    ).toEqual([]);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("follows the current runtime permission mode for approvals and checkpoints", async () => {
    await writeSession(
      "session-auto",
      new GraphRecords().planStarted(IMPLEMENTER, {
        // The recorded mode is ask, but the current runtime is auto.
        permissionMode: "ask",
        isolationMode: "serial-unisolated",
      }).records,
    );
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "out.txt", content: "changed" },
          },
        ],
      },
      submitTurn("changed", USAGE),
    ]);

    const run = await injectedResume(PLAN_ID, "session-auto", provider, {
      config: {
        permissions: "auto",
        nonGitImplementers: "serial-unisolated",
      },
    });

    expect(run.result.status).toBe("completed");
    expect(await readFile(path.join(workspace, "out.txt"), "utf8")).toBe(
      "changed",
    );
    const checkpoints = await directoryEntries(
      path.join(workspace, ".mini-agent", "checkpoints"),
    );
    expect(checkpoints.some((name) => name.startsWith("cp_"))).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);

    await writeSession(
      "session-recorded-auto",
      new GraphRecords().planStarted(IMPLEMENTER, {
        // The recorded mode is auto, but the runtime is headless ask.
        permissionMode: "auto",
        isolationMode: "serial-unisolated",
      }).records,
    );
    const deniedProvider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write_denied",
            name: "write_file",
            arguments: { path: "denied.txt", content: "blocked" },
          },
        ],
      },
      submitTurn("after denial", USAGE),
    ]);
    const denied = await injectedResume(
      PLAN_ID,
      "session-recorded-auto",
      deniedProvider,
      {
        config: {
          permissions: "ask",
          nonGitImplementers: "serial-unisolated",
        },
      },
    );

    expect(denied.result.status).toBe("completed");
    expect(deniedProvider.requests).toHaveLength(2);
    expect(JSON.stringify(deniedProvider.requests[1]?.messages)).toMatch(
      /requires approval|approval handler|denied/i,
    );
    expect(await fileExists(path.join(workspace, "denied.txt"))).toBe(false);
    expect(
      await directoryEntries(
        path.join(workspace, ".mini-agent", "checkpoints"),
      ),
    ).toEqual(checkpoints);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("uses recorded budgets with the current runtime node allowance", async () => {
    const nodes: PlanStartedNode[] = [
      { id: "a", type: "explore", dependsOn: [], prompt: "A." },
      { id: "b", type: "explore", dependsOn: [], prompt: "B." },
    ];
    const filePath = await writeSession(
      "session-budget",
      new GraphRecords()
        .planStarted(nodes, { budgets: { tokens: 100, timeMs: 1_800_000 } })
        .nodeStarted("a", 1)
        .nodeFinished("a", 1, "completed", {
          usage: { inputTokens: 80, outputTokens: 0, totalTokens: 80 },
        }).records,
    );
    const provider = new FakeProvider([]);

    const run = await injectedResume(PLAN_ID, "session-budget", provider, {
      config: {
        graphMaxTokens: 1_000_000,
        subagentMaxTokens: 30,
        subagentTimeoutMs: 600_000,
      },
    });

    expect(provider.requests).toEqual([]);
    expect(run.result.status).toBe("partial");
    const byId = new Map(run.result.nodes.map((node) => [node.id, node]));
    expect(byId.get("b")).toMatchObject({
      status: "budget_exceeded",
      error: {
        code: "graph_budget_exceeded",
        details: { dimension: "tokens" },
      },
    });
    const lines = await readJsonl(filePath);
    expect(lines.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "partial",
    });
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("stops before graph_finished and exits with run_lock_lost when the lock disappears", async () => {
    const filePath = await writeSession(
      "session-lock-loss",
      new GraphRecords().planStarted(SINGLE).records,
    );
    const store = (await SessionStore.load(sessionsDir, "session-lock-loss"))
      .store;
    const fake = new FakeProvider([submitTurn("done", USAGE)]);
    let streamCalls = 0;
    const provider: LLMProvider = {
      name: "lock-loss",
      stream(request) {
        streamCalls += 1;
        return (async function* () {
          await rm(lockPath, { force: true });
          yield* fake.stream(request);
        })();
      },
    };
    const runtime = await makeRuntime(provider, store);
    const output = capture();

    await expect(
      graphResumeCommand(PLAN_ID, {
        ...output.io,
        session: "session-lock-loss",
        loadRuntime: async () => runtime,
      }),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "run_lock_lost",
      planId: PLAN_ID,
    });

    expect(streamCalls).toBe(1);
    const lines = await readJsonl(filePath);
    expect(lines.map((line) => line.type)).toEqual([
      "session_start",
      "plan_started",
      "graph_resumed",
      "node_started",
      "node_finished",
    ]);
    expect(lines.some((line) => line.type === "graph_finished")).toBe(false);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("refuses with session_not_durable when the session append fails", async () => {
    await writeSession(
      "session-not-durable",
      new GraphRecords().planStarted(SINGLE).records,
    );
    const store = (await SessionStore.load(sessionsDir, "session-not-durable"))
      .store;
    const provider = new FakeProvider([submitTurn("done", USAGE)]);
    const runtime = await makeRuntime(provider, store);
    const spy = vi
      .spyOn(store, "recordDelegation")
      .mockRejectedValue(new Error("disk full"));
    const output = capture();

    try {
      await expect(
        graphResumeCommand(PLAN_ID, {
          ...output.io,
          session: "session-not-durable",
          loadRuntime: async () => runtime,
        }),
      ).rejects.toMatchObject({
        name: "GraphResumeCommandError",
        code: "session_not_durable",
        planId: PLAN_ID,
      });
      expect(provider.requests).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("passes the session dir, model profile, and force to the runtime loader", async () => {
    await writeSession(
      "session-options",
      new GraphRecords().planStarted(SINGLE).records,
    );
    const store = (await SessionStore.load(sessionsDir, "session-options"))
      .store;
    const provider = new FakeProvider([submitTurn("done", USAGE)]);
    const runtime = await makeRuntime(provider, store);
    const output = capture();
    const loadCalls: RuntimeOptions[] = [];

    await graphResumeCommand(PLAN_ID, {
      ...output.io,
      session: "session-options",
      sessionDir: "custom-sessions",
      modelProfile: "other",
      force: true,
      loadRuntime: async (runtimeOptions) => {
        loadCalls.push(runtimeOptions);
        return runtime;
      },
    });

    expect(loadCalls).toEqual([
      {
        cwd: workspace,
        persistSession: true,
        resume: "session-options",
        sessionDir: "custom-sessions",
        modelProfile: "other",
        force: true,
      },
    ]);
  });

  it("applies the session mismatch rule and resumes with --force", async () => {
    await configureWorkspace("current-model");
    const filePath = await writeSession(
      "session-mismatch",
      new GraphRecords()
        .planStarted(SINGLE)
        .nodeStarted("scan", 1)
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          envelope: { status: "completed", summary: "scan done" },
        }).records,
      {
        model: "old-model",
        workspaceRoot: path.join(workspace, "other-workspace"),
      },
    );

    await withTestKey(async () => {
      const rejectedOutput = capture();
      await expect(
        graphResumeCommand(PLAN_ID, {
          ...rejectedOutput.io,
          session: "session-mismatch",
        }),
      ).rejects.toMatchObject({
        name: "GraphResumeCommandError",
        code: "session_mismatch",
        planId: PLAN_ID,
      });
      expect(await fileExists(lockPath)).toBe(false);

      const forcedOutput = capture();
      const result = await graphResumeCommand(PLAN_ID, {
        ...forcedOutput.io,
        session: "session-mismatch",
        force: true,
      });
      expect(result.status).toBe("completed");
      expect(forcedOutput.stderr()).toMatch(/mismatch/i);
      const lines = await readJsonl(filePath);
      expect(lines.map((line) => line.type)).toEqual([
        "session_start",
        "plan_started",
        "node_started",
        "node_finished",
        "graph_resumed",
        "graph_finished",
      ]);
      expect(lines.some((line) => line.type === "run_start")).toBe(false);
      expect(lines.some((line) => line.type === "run_end")).toBe(false);
      expect(await fileExists(lockPath)).toBe(false);
    });
  });
});
