import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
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
  captureBaseline,
  countGraphStatuses,
  createPermissionPolicy,
  createProviderIdentity,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  emptyUsage,
  type GraphRecord,
  type IsolationMode,
  type LiveGraphStatus,
  type LLMProvider,
  type MiniAgentConfig,
  type NodeEnvelope,
  type NodeError,
  type NodeStatus,
  type PermissionMode,
  type PlanStartedNode,
  ProviderError,
  type ProviderIdentity,
  type RecordedNodeStatus,
  reconstructGraph,
  SessionStore,
  type SubagentType,
  scanDelegationRecords,
  type Usage,
  WorktreeIsolation,
} from "@mini-agent/core";
import { FakeProvider, type ModelProfile } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig } from "./config.js";
import {
  createRuntimeScriptedHarness,
  RUNTIME_TEST_ADAPTER_ID,
  RUNTIME_TEST_CREDENTIAL_ENV,
  runtimeTestCapabilities,
  scriptedError,
} from "./gateway-test-support.js";
import {
  type GraphCommandIO,
  type GraphResumeOutputFormat,
  graphResumeCommand,
} from "./graph-command.js";
import { resumeSessionGraph } from "./graph-resume-core.js";
import {
  loadRuntime as loadCliRuntime,
  type Runtime,
  type RuntimeOptions,
} from "./runtime.js";
import { makeRuntimeConfig } from "./test-support.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const OLD_START = "2026-12-15T10:00:00.000Z";
const OLD_FINISH = "2026-12-15T10:00:01.234Z";
const PROFILE: ModelProfile = {
  connection: "main",
  model: "test-model",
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
const BUILD = IMPLEMENTER[0] as PlanStartedNode;
const SCAN = NODES[0] as PlanStartedNode;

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

const SYNTHETIC_BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};

interface WorktreeFacts {
  path: string;
  nodeBaselineTree: string;
  baselineFingerprint: string;
}

function worktreePath(nodeId: string, attempt: number): string {
  return `.mini-agent/worktrees/${PLAN_ID}/node-${nodeId}/attempt-${attempt}`;
}

function worktreeFacts(
  nodeId: string,
  attempt: number,
  baseline: { tree: string; fingerprint: string },
): WorktreeFacts {
  return {
    path: worktreePath(nodeId, attempt),
    nodeBaselineTree: baseline.tree,
    baselineFingerprint: baseline.fingerprint,
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
  }).trimEnd();
}

async function initGitRepo(): Promise<void> {
  execFileSync("git", ["init", "-q", workspace], { windowsHide: true });
  git(workspace, ["config", "user.email", "test@example.com"]);
  git(workspace, ["config", "user.name", "Test User"]);
  await mkdir(path.join(workspace, "src"), { recursive: true });
  await writeFile(
    path.join(workspace, "src", "a.ts"),
    "export const a = 1;\n",
    "utf8",
  );
  await writeFile(path.join(workspace, ".env"), "TOKEN=old\n", "utf8");
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-qm", "initial"]);
}

function gitRef(refName: string): string | undefined {
  try {
    return git(workspace, ["rev-parse", "--verify", "--quiet", refName]);
  } catch {
    return undefined;
  }
}

function writeTurn(filePath: string, content: string, usage?: Usage) {
  return {
    toolCalls: [
      {
        id: `call_write_${filePath}`,
        name: "write_file",
        arguments: { path: filePath, content },
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

interface PlanOptions {
  permissionMode?: PermissionMode;
  isolationMode?: IsolationMode;
  isolationSource?: string;
  baseline?: { tree: string; fingerprint: string };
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
  liveTranscriptPath?: string;
  worktreePreserved?: boolean;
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
      ...(options.baseline !== undefined
        ? { baseline: { ...options.baseline } }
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

  nodeStarted(
    nodeId: string,
    attempt: number,
    type: SubagentType = "explore",
    options: { worktree?: WorktreeFacts } = {},
  ) {
    this.records.push({
      ...this.envelope(),
      type: "node_started",
      nodeId,
      attempt,
      subagentType: type,
      kind: type === "implementer" ? "implementer" : "read-only",
      resumed: attempt > 1,
      startedAt: OLD_START,
      ...(options.worktree !== undefined ? { worktree: options.worktree } : {}),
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
      ...(options.liveTranscriptPath !== undefined
        ? { liveTranscriptPath: options.liveTranscriptPath }
        : {}),
      ...(options.worktreePreserved !== undefined
        ? { worktreePreserved: options.worktreePreserved }
        : {}),
    });
    return this;
  }

  cancelRequested() {
    this.records.push({
      ...this.envelope(),
      type: "cancel_requested",
      source: "user",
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
    provider?: ProviderIdentity;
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
      ...(header.provider === undefined
        ? {}
        : { formatVersion: 2, provider: header.provider }),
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

async function graphRecordsFromSession(
  filePath: string,
): Promise<GraphRecord[]> {
  const content = await readFile(filePath, "utf8");
  return scanDelegationRecords(content).records as GraphRecord[];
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
  const config: RuntimeConfig = makeRuntimeConfig({
    providers: {
      main: {
        adapter: "openai-compatible",
        baseURL: "https://example.com/v1",
        apiKeyEnv: "TEST_KEY",
      },
    },
    models: { main: PROFILE },
    app: {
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
        applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
        applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
      },
    },
  });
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

async function configureGatewayWorkspace(
  candidates: readonly string[],
): Promise<void> {
  await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
  await writeFile(
    path.join(workspace, ".mini-agent", "config.json"),
    JSON.stringify({
      providers: {
        primary: {
          adapter: RUNTIME_TEST_ADAPTER_ID,
          baseURL: "https://example.com/v1",
          apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
        },
        backup: {
          adapter: RUNTIME_TEST_ADAPTER_ID,
          baseURL: "https://example.com/v2",
          apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
        },
      },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: [...candidates] } },
      permissions: "ask",
    }),
    "utf8",
  );
}

function gatewayPrimaryIdentity(): ProviderIdentity {
  return createProviderIdentity({
    connection: "primary",
    adapter: RUNTIME_TEST_ADAPTER_ID,
    model: "primary-model",
    capabilities: runtimeTestCapabilities(),
  });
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

type CaptureIO = Omit<GraphCommandIO, "outputFormat"> & {
  outputFormat: GraphResumeOutputFormat;
};

function capture(overrides: Partial<CaptureIO> = {}): {
  io: CaptureIO;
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
    outputFormat?: GraphResumeOutputFormat;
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
      "node_ready",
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
      type: "node_ready",
      nodeId: "report",
      attempt: 2,
      graphSeq: 6,
      graphAttempt: 2,
    });
    expect(lines[7]).toMatchObject({
      type: "node_started",
      nodeId: "report",
      attempt: 2,
      resumed: true,
      graphSeq: 7,
      graphAttempt: 2,
    });
    expect(lines[9]).toMatchObject({
      type: "graph_finished",
      status: "completed",
      graphAttempt: 2,
      graphSeq: 9,
    });
    const allowed = new Set([
      "session_start",
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_resumed",
      "graph_finished",
    ]);
    expect(lines.every((line) => allowed.has(String(line.type)))).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("records and emits provider attempt traces for resumed gateway graph nodes", async () => {
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "config.json"),
      JSON.stringify({
        providers: {
          primary: {
            adapter: RUNTIME_TEST_ADAPTER_ID,
            baseURL: "https://example.com/v1",
            apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
          },
          backup: {
            adapter: RUNTIME_TEST_ADAPTER_ID,
            baseURL: "https://example.com/v2",
            apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
          },
        },
        models: {
          main: { connection: "primary", model: "main-model" },
          subagentA: { connection: "primary", model: "subagentA-model" },
          subagentB: { connection: "backup", model: "subagentB-model" },
        },
        roles: {
          orchestrator: { candidates: ["main"] },
          subagent: { candidates: ["subagentA", "subagentB"] },
        },
        permissions: "ask",
      }),
      "utf8",
    );
    const sessionPath = await writeSession(
      "session-gateway-trace",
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
      { model: "main-model", profile: "main" },
    );
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "subagentA-model": scriptedError(
          new ProviderError("subagent a down", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "subagentB-model": (request) =>
          new FakeProvider([submitTurn("reported", USAGE)]).stream(request),
      },
    });
    let stdout = "";
    let stderr = "";

    const result = await graphResumeCommand(PLAN_ID, {
      cwd: workspace,
      session: "session-gateway-trace",
      outputFormat: "stream-json",
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      loadRuntime: async (runtimeOptions) =>
        loadCliRuntime({
          ...runtimeOptions,
          registry: harness.registry,
          credentialService: harness.credentialService,
        }),
    });

    expect(stderr).toBe("");
    expect(result.status).toBe("completed");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "subagentA-model",
      "subagentB-model",
    ]);
    const lines = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const traceLines = lines.filter(
      (line) => line.type === "provider_attempt_trace",
    );
    expect(traceLines).toHaveLength(1);
    const trace = traceLines[0]?.trace as {
      role?: string;
      outcome: string;
      attemptCount: number;
      attempts: Array<{ profile: string; decision: string; outcome: string }>;
    };
    expect(trace).toMatchObject({
      role: "subagent",
      outcome: "success",
      attemptCount: 2,
    });
    expect(trace.attempts).toEqual([
      expect.objectContaining({
        profile: "subagentA",
        decision: "fallback",
        outcome: "error",
      }),
      expect.objectContaining({
        profile: "subagentB",
        decision: "completed",
        outcome: "success",
      }),
    ]);

    const records = await readJsonl(sessionPath);
    const traceRecords = records.filter(
      (record) => record.type === "provider_attempt_trace",
    );
    expect(traceRecords).toHaveLength(1);
    expect(traceRecords[0]?.trace).toEqual(trace);

    const textSessionPath = await writeSession(
      "session-gateway-trace-text",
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
      { model: "main-model", profile: "main" },
    );
    const textHarness = createRuntimeScriptedHarness({
      behaviors: {
        "subagentA-model": scriptedError(
          new ProviderError("subagent a down", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "subagentB-model": (request) =>
          new FakeProvider([submitTurn("reported", USAGE)]).stream(request),
      },
    });
    let textStdout = "";
    let textStderr = "";
    await graphResumeCommand(PLAN_ID, {
      cwd: workspace,
      session: "session-gateway-trace-text",
      outputFormat: "text",
      stdout: (text) => {
        textStdout += text;
      },
      stderr: (text) => {
        textStderr += text;
      },
      loadRuntime: async (runtimeOptions) =>
        loadCliRuntime({
          ...runtimeOptions,
          registry: textHarness.registry,
          credentialService: textHarness.credentialService,
        }),
    });
    expect(textStdout).toContain(`Plan ${PLAN_ID}: completed`);
    expect(textStderr).toContain("[provider] call_");
    expect(textStderr).toContain("outcome=success attempts=2");
    expect(textStderr).toContain("model=subagentB-model");
    expect(
      (await readJsonl(textSessionPath)).filter(
        (record) => record.type === "provider_attempt_trace",
      ),
    ).toHaveLength(1);
  });

  it("runs resumed nodes through the subagent role of one gateway scope with candidate defaults", async () => {
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "config.json"),
      JSON.stringify({
        providers: {
          primary: {
            adapter: RUNTIME_TEST_ADAPTER_ID,
            baseURL: "https://example.com/v1",
            apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
          },
          backup: {
            adapter: RUNTIME_TEST_ADAPTER_ID,
            baseURL: "https://example.com/v2",
            apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
          },
        },
        models: {
          main: { connection: "primary", model: "main-model" },
          subagentA: {
            connection: "primary",
            model: "subagentA-model",
            contextWindow: 32_000,
            temperature: 0.2,
            maxOutputTokens: 111,
          },
          subagentB: {
            connection: "backup",
            model: "subagentB-model",
            contextWindow: 16_000,
            temperature: 0.8,
            maxOutputTokens: 222,
          },
        },
        roles: {
          orchestrator: { candidates: ["main"] },
          subagent: { candidates: ["subagentA", "subagentB"] },
        },
        permissions: "ask",
      }),
      "utf8",
    );
    await writeSession(
      "session-gateway",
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
      { model: "main-model", profile: "main" },
    );
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "subagentA-model": scriptedError(
          new ProviderError("subagent a down", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "subagentB-model": (request) =>
          new FakeProvider([submitTurn("reported", USAGE)]).stream(request),
      },
    });
    let stdout = "";
    let stderr = "";

    const result = await graphResumeCommand(PLAN_ID, {
      cwd: workspace,
      session: "session-gateway",
      outputFormat: "json",
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      loadRuntime: async (runtimeOptions) =>
        loadCliRuntime({
          ...runtimeOptions,
          registry: harness.registry,
          credentialService: harness.credentialService,
        }),
    });

    expect(stderr).toBe("");
    expect(result.status).toBe("completed");
    expect(JSON.parse(stdout)).toEqual(result);
    expect(result.nodes.find((node) => node.id === "report")?.status).toBe(
      "completed",
    );
    expect(harness.calls.map((call) => call.model)).toEqual([
      "subagentA-model",
      "subagentB-model",
    ]);
    expect(harness.calls[0]?.request).toMatchObject({
      model: "subagentA-model",
      temperature: 0.2,
      maxOutputTokens: 111,
    });
    expect(harness.calls[1]?.request).toMatchObject({
      model: "subagentB-model",
      temperature: 0.8,
      maxOutputTokens: 222,
    });
  });

  it("validates role-baseline identity on graph resume and continues with --force", async () => {
    await configureGatewayWorkspace(["backup", "primary"]);
    const filePath = await writeSession(
      "session-gateway-identity",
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
      {
        model: "primary-model",
        profile: "primary",
        provider: gatewayPrimaryIdentity(),
      },
    );
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "backup-model": (request) =>
          new FakeProvider([submitTurn("reported", USAGE)]).stream(request),
      },
    });
    const loadRuntime = async (runtimeOptions: RuntimeOptions) =>
      loadCliRuntime({
        ...runtimeOptions,
        registry: harness.registry,
        credentialService: harness.credentialService,
      });
    let rejectedOut = "";
    let rejectedErr = "";

    await expect(
      graphResumeCommand(PLAN_ID, {
        cwd: workspace,
        session: "session-gateway-identity",
        outputFormat: "json",
        stdout: (text) => {
          rejectedOut += text;
        },
        stderr: (text) => {
          rejectedErr += text;
        },
        loadRuntime,
      }),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "session_mismatch",
      planId: PLAN_ID,
    });
    expect(rejectedOut).toBe("");
    expect(rejectedErr).toBe("");
    expect(harness.calls).toEqual([]);
    expect(await fileExists(lockPath)).toBe(false);

    let stdout = "";
    let stderr = "";
    const result = await graphResumeCommand(PLAN_ID, {
      cwd: workspace,
      session: "session-gateway-identity",
      outputFormat: "json",
      force: true,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      loadRuntime,
    });

    expect(result.status).toBe("completed");
    expect(JSON.parse(stdout)).toEqual(result);
    expect(stderr).toMatch(/despite mismatch/i);
    expect(stderr).toContain("profile primary does not match backup");
    expect(harness.calls.map((call) => call.model)).toEqual(["backup-model"]);
    const lines = await readJsonl(filePath);
    expect(lines.map((line) => line.type)).toContain("graph_resumed");
  });

  it("verifies the current configuration baseline in resumeSessionGraph and honors force", async () => {
    await configureGatewayWorkspace(["primary", "backup"]);
    await writeSession(
      "session-verify-identity",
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
      {
        model: "primary-model",
        profile: "primary",
        provider: gatewayPrimaryIdentity(),
      },
    );
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "backup-model": (request) =>
          new FakeProvider([submitTurn("reported", USAGE)]).stream(request),
      },
    });
    const store = (
      await SessionStore.load(sessionsDir, "session-verify-identity")
    ).store;
    await configureGatewayWorkspace(["backup", "primary"]);
    const changedRuntime = await loadCliRuntime({
      cwd: workspace,
      persistSession: false,
      registry: harness.registry,
      credentialService: harness.credentialService,
    });

    await expect(
      resumeSessionGraph({
        runtime: changedRuntime,
        store,
        planId: PLAN_ID,
        verifySession: true,
      }),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "session_mismatch",
      planId: PLAN_ID,
    });
    expect(harness.calls).toEqual([]);

    const warnings: string[] = [];
    const resumed = await resumeSessionGraph({
      runtime: changedRuntime,
      store,
      planId: PLAN_ID,
      verifySession: true,
      force: true,
      onWarning: (warning) => warnings.push(warning),
    });

    expect(resumed.result.status).toBe("completed");
    expect(warnings.join("\n")).toMatch(/despite mismatch/i);
    expect(warnings.join("\n")).toContain(
      "profile primary does not match backup",
    );
    expect(harness.calls.map((call) => call.model)).toEqual(["backup-model"]);
  });

  it("EV-05 emits graph events and graph_result for graph resume stream-json", async () => {
    await writeSession(
      "session-stream-json",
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

    const run = await injectedResume(PLAN_ID, "session-stream-json", provider, {
      outputFormat: "stream-json",
    });

    expect(run.result.status).toBe("completed");
    const lines = run
      .stdout()
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.type)).toEqual([
      "graph_resumed",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
      "graph_result",
    ]);
    expect(lines[0]).toMatchObject({
      type: "graph_resumed",
      planId: PLAN_ID,
      graphAttempt: 2,
      graphSeq: 5,
      priorGraphAttempt: 1,
      resumeAction: "continue",
      nodeIds: ["scan", "report"],
      nodeCount: 2,
    });
    expect(lines.slice(0, 5).map((line) => line.graphSeq)).toEqual([
      5, 6, 7, 8, 9,
    ]);
    expect(lines.slice(0, 5).map((line) => line.graphAttempt)).toEqual([
      2, 2, 2, 2, 2,
    ]);
    expect(lines.at(-1)).toMatchObject({
      type: "graph_result",
      planId: PLAN_ID,
      result: run.result,
      report: {
        reportVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 2,
        status: "completed",
      },
    });
    expect(lines.at(-1)).not.toHaveProperty("graphSeq");
    expect(JSON.stringify(lines)).not.toContain('"type":"result"');
    expect(run.stderr()).toBe("");
  });

  it("EV-06 writes compact lifecycle and report lines to stderr in text mode", async () => {
    await writeSession(
      "session-text-events",
      new GraphRecords()
        .planStarted(SINGLE)
        .nodeStarted("scan", 1)
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_234,
          envelope: { status: "completed", summary: "scan done" },
        }).records,
    );
    const provider = new FakeProvider([]);

    const run = await injectedResume(PLAN_ID, "session-text-events", provider, {
      outputFormat: "text",
    });

    expect(run.result.status).toBe("completed");
    expect(run.stderr()).toContain(`[graph] resumed ${PLAN_ID} attempt=2`);
    expect(run.stderr()).toContain("[graph] finished");
    expect(run.stderr()).toContain("[graph] report");
    expect(run.stderr()).toContain("status=completed");
    expect(run.stdout()).toContain(`Plan ${PLAN_ID}: completed`);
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
    expect(run.stdout()).toContain("Graph report:");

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
    const types = lines.map((line) => line.type);
    // Lock loss may land during the child stream or after its settled
    // node_finished append; both leave the same prefix and never finalize.
    expect(types.slice(0, 5)).toEqual([
      "session_start",
      "plan_started",
      "graph_resumed",
      "node_ready",
      "node_started",
    ]);
    expect(
      types.every((type) =>
        [
          "session_start",
          "plan_started",
          "graph_resumed",
          "node_ready",
          "node_started",
          "node_finished",
        ].includes(String(type)),
      ),
    ).toBe(true);
    expect(
      types.filter((type) => type === "node_finished").length,
    ).toBeLessThanOrEqual(1);
    expect(types).not.toContain("graph_finished");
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
  it("refuses an invalid baseline before graph_resumed or any node start", async () => {
    await initGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    const filePath = await writeSession(
      "session-bad-baseline",
      new GraphRecords()
        .planStarted([BUILD], {
          isolationMode: "worktree",
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, baseline),
        }).records,
    );
    const before = await readFile(filePath, "utf8");
    await writeFile(path.join(workspace, ".env"), "TOKEN=new\n", "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume(PLAN_ID, "session-bad-baseline", provider),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      planId: PLAN_ID,
      reason: "baseline_incomplete",
      message: expect.stringMatching(/baseline_incomplete/),
    });

    expect(provider.requests).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(before);
    expect(
      await fileExists(path.join(workspace, worktreePath("build", 2))),
    ).toBe(false);
    expect(await readdir(path.join(workspace, ".mini-agent", "tmp"))).toEqual(
      [],
    );
    expect(await fileExists(lockPath)).toBe(false);
  }, 30_000);

  it("refuses an unborn repository with reason baseline_unborn", async () => {
    execFileSync("git", ["init", "-q", workspace], { windowsHide: true });
    const filePath = await writeSession(
      "session-unborn",
      new GraphRecords()
        .planStarted([BUILD], {
          isolationMode: "worktree",
          baseline: SYNTHETIC_BASELINE,
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, SYNTHETIC_BASELINE),
        }).records,
    );
    const before = await readFile(filePath, "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume(PLAN_ID, "session-unborn", provider),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      reason: "baseline_unborn",
      message: expect.stringMatching(/baseline_unborn/),
    });

    expect(provider.requests).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(before);
    expect(
      await fileExists(path.join(workspace, ".mini-agent", "worktrees")),
    ).toBe(false);
  });

  it("refuses a non-git workspace with a specific reason", async () => {
    const filePath = await writeSession(
      "session-non-git",
      new GraphRecords()
        .planStarted([BUILD], {
          isolationMode: "worktree",
          baseline: SYNTHETIC_BASELINE,
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, SYNTHETIC_BASELINE),
        }).records,
    );
    const before = await readFile(filePath, "utf8");
    const provider = new FakeProvider([]);

    await expect(
      injectedResume(PLAN_ID, "session-non-git", provider),
    ).rejects.toMatchObject({
      name: "GraphResumeCommandError",
      code: "isolation_unavailable",
      reason: "non_git_workspace",
      message: expect.stringMatching(/non_git_workspace/),
    });

    expect(provider.requests).toEqual([]);
    await expect(readFile(filePath, "utf8")).resolves.toBe(before);
    expect(
      await fileExists(path.join(workspace, ".mini-agent", "worktrees")),
    ).toBe(false);
  });

  it("runs a fresh attempt worktree from a fresh node baseline and preserves the old worktree", async () => {
    await initGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    const sessionId = "session-fresh-attempt";
    const oldIsolation = new WorktreeIsolation({ workspaceRoot: workspace });
    const oldPrepared = await oldIsolation.prepare({
      planId: PLAN_ID,
      nodeId: "build",
      type: "implementer",
      prompt: "Build.",
      attempt: 1,
      sessionId,
      signal: new AbortController().signal,
    });
    const oldRoot = oldPrepared?.executionRoot;
    if (!oldRoot) {
      throw new Error("expected old worktree preparation");
    }
    await writeFile(
      path.join(oldRoot, "old-change.txt"),
      "old change\n",
      "utf8",
    );
    await writeFile(
      path.join(workspace, "fresh.txt"),
      "fresh baseline\n",
      "utf8",
    );
    const filePath = await writeSession(
      sessionId,
      new GraphRecords()
        .planStarted([SCAN, BUILD], {
          permissionMode: "auto",
          isolationMode: "worktree",
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        })
        .nodeStarted("scan", 1, "explore")
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_000,
          envelope: { status: "completed", summary: "scanned" },
          transcriptPath:
            ".mini-agent/subagents/session-fresh-attempt/placeholder.jsonl",
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, baseline),
        }).records,
    );
    const beforeContent = await readFile(filePath, "utf8");
    const beforeScan = scanDelegationRecords(beforeContent);
    const beforeReconstructed = reconstructGraph(beforeScan.records, PLAN_ID, {
      warnings: beforeScan.warnings,
    });
    expect(beforeReconstructed).toMatchObject({
      status: "interrupted",
      resumable: true,
    });
    expect(
      beforeReconstructed.nodes?.find((node) => node.id === "build"),
    ).toMatchObject({
      status: "interrupted",
      attempt: 1,
      worktree: {
        path: worktreePath("build", 1),
        status: "preserved",
      },
    });
    const oldRef = gitRef(
      `refs/mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/baseline`,
    );
    expect(oldRef).toBe(baseline.tree);
    const provider = new FakeProvider([
      writeTurn("resumed.txt", "resumed\n", {
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
      }),
      submitTurn("resumed build", {
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      }),
    ]);

    const run = await injectedResume(PLAN_ID, sessionId, provider, {
      config: { permissions: "auto" },
    });

    expect(run.result.status).toBe("completed");
    expect(run.result.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
    const build = run.result.nodes.find((node) => node.id === "build");
    expect(build).toMatchObject({
      status: "completed",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`,
      worktree: {
        path: worktreePath("build", 2),
        status: "preserved",
      },
    });
    expect(run.result.warnings).toBeUndefined();

    // Old attempt stays untouched in place; its changes are never reused.
    await expect(
      readFile(path.join(oldRoot, "old-change.txt"), "utf8"),
    ).resolves.toBe("old change\n");
    expect(await fileExists(path.join(oldRoot, "fresh.txt"))).toBe(false);
    expect(await fileExists(path.join(oldRoot, "resumed.txt"))).toBe(false);

    // Fresh attempt runs in a new worktree from a fresh node baseline.
    const canonicalWorkspace = await realpath(workspace);
    const newRoot = path.join(
      canonicalWorkspace,
      ...worktreePath("build", 2).split("/"),
    );
    await expect(
      readFile(path.join(newRoot, "fresh.txt"), "utf8"),
    ).resolves.toMatch(/^fresh baseline\r?\n$/);
    await expect(
      readFile(path.join(newRoot, "resumed.txt"), "utf8"),
    ).resolves.toBe("resumed\n");
    expect(await fileExists(path.join(newRoot, "old-change.txt"))).toBe(false);
    expect(await fileExists(path.join(workspace, "resumed.txt"))).toBe(false);

    const newRef = gitRef(
      `refs/mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/baseline`,
    );
    expect(newRef).toBeDefined();
    expect(newRef).not.toBe(baseline.tree);
    expect(
      gitRef(
        `refs/mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/baseline`,
      ),
    ).toBe(oldRef);
    expect(
      gitRef(`refs/mini-agent/delegation/${PLAN_ID}/baseline`),
    ).toBeUndefined();
    expect(
      await fileExists(
        path.join(
          workspace,
          ".mini-agent",
          "delegation",
          PLAN_ID,
          "baseline.json",
        ),
      ),
    ).toBe(false);

    const records = await graphRecordsFromSession(filePath);
    expect(
      records.filter((record) => record.type === "plan_started"),
    ).toHaveLength(1);
    expect(
      records.find((record) => record.type === "graph_resumed"),
    ).toMatchObject({
      graphAttempt: 2,
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "build" &&
          record.attempt === 2,
      ),
    ).toMatchObject({
      graphAttempt: 2,
      resumed: true,
      worktree: { path: worktreePath("build", 2) },
    });
    expect(
      records.find(
        (record) =>
          record.type === "node_finished" &&
          record.nodeId === "build" &&
          record.attempt === 2,
      ),
    ).toMatchObject({
      status: "completed",
      worktreePreserved: true,
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`,
    });
    expect(records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "completed",
    });

    const content = await readFile(filePath, "utf8");
    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });
    expect(scan.warnings).toEqual([]);
    expect(reconstructed).toMatchObject({
      status: "completed",
      graphAttempt: 2,
    });
    const reconstructedBuild = reconstructed.nodes?.find(
      (node) => node.id === "build",
    );
    expect(reconstructedBuild).toMatchObject({
      status: "completed",
      attempt: 2,
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-2/transcript.jsonl`,
      worktree: {
        path: worktreePath("build", 2),
        status: "preserved",
      },
    });
  }, 30_000);

  it("warns without blocking when the old interrupted worktree is missing", async () => {
    await initGitRepo();
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    const sessionId = "session-missing-old";
    const filePath = await writeSession(
      sessionId,
      new GraphRecords()
        .planStarted([BUILD], {
          permissionMode: "auto",
          isolationMode: "worktree",
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, baseline),
        }).records,
    );
    expect(
      await fileExists(path.join(workspace, worktreePath("build", 1))),
    ).toBe(false);
    const provider = new FakeProvider([
      writeTurn("resumed.txt", "resumed\n"),
      submitTurn("resumed build"),
    ]);

    const run = await injectedResume(PLAN_ID, sessionId, provider, {
      config: { permissions: "auto" },
    });

    expect(run.result.status).toBe("completed");
    expect(
      run.result.warnings?.some(
        (warning) =>
          warning.includes('node "build"') &&
          warning.includes(worktreePath("build", 1)) &&
          /missing/i.test(warning),
      ),
    ).toBe(true);
    expect(run.stderr()).toMatch(/\[warning\].*missing/i);
    expect(
      await fileExists(path.join(workspace, worktreePath("build", 1))),
    ).toBe(false);
    const newRoot = path.join(
      await realpath(workspace),
      ...worktreePath("build", 2).split("/"),
    );
    await expect(
      readFile(path.join(newRoot, "resumed.txt"), "utf8"),
    ).resolves.toBe("resumed\n");
    const records = await graphRecordsFromSession(filePath);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "build" &&
          record.attempt === 2,
      ),
    ).toBe(true);
    expect(
      records.find((record) => record.type === "graph_resumed"),
    ).toMatchObject({ warnings: run.result.warnings });
    const content = await readFile(filePath, "utf8");
    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, PLAN_ID, {
      warnings: scan.warnings,
    });
    expect(
      reconstructed.warnings.some((warning) => /missing/i.test(warning)),
    ).toBe(true);
    const reconstructedResult = reconstructed.result;
    if (!("nodes" in reconstructedResult)) {
      throw new Error("expected a Graph result");
    }
    expect(
      reconstructedResult.warnings?.some((warning) => /missing/i.test(warning)),
    ).toBe(true);
  }, 30_000);

  it("skips isolation validation for cancel resumes", async () => {
    for (const sessionId of [
      "session-cancel-wt",
      "session-durable-cancel-wt",
    ]) {
      const records = new GraphRecords().planStarted([BUILD], {
        isolationMode: "worktree",
        baseline: SYNTHETIC_BASELINE,
      });
      if (sessionId.includes("durable")) {
        records.cancelRequested();
      }
      await writeSession(sessionId, records.records);
      const provider = new FakeProvider([]);
      const run = await injectedResume(PLAN_ID, sessionId, provider, {
        cancel: sessionId === "session-cancel-wt" ? true : undefined,
        config: { nonGitImplementers: "reject" },
      });

      expect(run.result.status).toBe("cancelled");
      expect(provider.requests).toEqual([]);
      expect(
        await fileExists(path.join(workspace, ".mini-agent", "worktrees")),
      ).toBe(false);
      expect(await fileExists(lockPath)).toBe(false);
    }
  });

  it("skips isolation validation when only read-only work remains", async () => {
    const sessionId = "session-readonly-only";
    const filePath = await writeSession(
      sessionId,
      new GraphRecords()
        .planStarted(
          [
            SCAN,
            BUILD,
            {
              id: "report",
              type: "reviewer",
              dependsOn: ["build"],
              prompt: "Report.",
            },
          ],
          {
            permissionMode: "ask",
            isolationMode: "worktree",
            baseline: SYNTHETIC_BASELINE,
          },
        )
        .nodeStarted("scan", 1, "explore")
        .nodeFinished("scan", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_000,
          envelope: { status: "completed", summary: "scanned" },
        })
        .nodeStarted("build", 1, "implementer", {
          worktree: worktreeFacts("build", 1, SYNTHETIC_BASELINE),
        })
        .nodeFinished("build", 1, "completed", {
          usage: USAGE,
          startedAt: OLD_START,
          finishedAt: OLD_FINISH,
          durationMs: 1_000,
          envelope: { status: "completed", summary: "built" },
          transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/transcript.jsonl`,
          liveTranscriptPath: `${worktreePath("build", 1)}/.mini-agent/subagents/${sessionId}/${PLAN_ID}/build/attempt-1.jsonl`,
          worktreePreserved: true,
        }).records,
    );
    const provider = new FakeProvider([
      submitTurn("reviewed", {
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
      }),
    ]);

    // The workspace is not a git repository and the config rejects non-git
    // implementers; only read-only work remains, so validation must be skipped.
    const run = await injectedResume(PLAN_ID, sessionId, provider, {
      config: { nonGitImplementers: "reject" },
    });

    expect(run.result.status).toBe("completed");
    expect(provider.requests).toHaveLength(1);
    const byId = new Map(run.result.nodes.map((node) => [node.id, node]));
    expect(byId.get("build")).toMatchObject({
      status: "completed",
      transcriptPath: `.mini-agent/delegation/${PLAN_ID}/node-build/attempt-1/transcript.jsonl`,
      worktree: {
        path: worktreePath("build", 1),
        status: "preserved",
      },
    });
    expect(byId.get("report")).toMatchObject({ status: "completed" });
    expect(run.result.usage).toEqual({
      inputTokens: 23,
      outputTokens: 12,
      totalTokens: 35,
    });
    expect(
      await fileExists(path.join(workspace, ".mini-agent", "worktrees")),
    ).toBe(false);
    const records = await graphRecordsFromSession(filePath);
    expect(
      records.filter((record) => record.type === "plan_started"),
    ).toHaveLength(1);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "report" &&
          record.attempt === 1,
      ),
    ).toBe(true);
    expect(
      records.some(
        (record) =>
          record.type === "node_started" &&
          record.nodeId === "build" &&
          record.attempt > 1,
      ),
    ).toBe(false);
  });
});
