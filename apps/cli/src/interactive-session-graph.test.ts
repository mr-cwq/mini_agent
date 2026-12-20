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
import {
  type AgentEvent,
  type ApprovalRequest,
  ApprovalRuleStore,
  acquireRunLock,
  CheckpointManager,
  createPermissionPolicy,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  type GraphRecord,
  type LLMProvider,
  type MiniAgentConfig,
  type PlanStartedNode,
  type ReconstructedGraph,
  SessionStore,
  type Usage,
} from "@mini-agent/core";
import { FakeProvider, type ModelProfile } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeConfig } from "./config.js";
import { createInteractiveSession } from "./interactive-session.js";
import type { Runtime } from "./runtime.js";
import { parseSlashCommand, type SlashCommand } from "./slash.js";
import { makeRuntimeConfig } from "./test-support.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const PROFILE: ModelProfile = {
  connection: "main",
  model: "test-model",
};

const READ_NODE: PlanStartedNode = {
  id: "scan",
  type: "explore",
  dependsOn: [],
  prompt: "Scan.",
};
const IMPLEMENTER_NODE: PlanStartedNode = {
  id: "build",
  type: "implementer",
  dependsOn: [],
  prompt: "Build.",
};
const WORKTREE_BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};

let workspace: string;
let sessions: string;
let lockPath: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-session-graph-"));
  sessions = path.join(workspace, ".mini-agent", "sessions");
  lockPath = path.join(workspace, ".mini-agent", "run.lock");
  await mkdir(sessions, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function at(seconds: number): string {
  return new Date(
    Date.parse("2026-12-15T10:00:00.000Z") + seconds * 1_000,
  ).toISOString();
}

function command(input: string): SlashCommand {
  const parsed = parseSlashCommand(input);
  if (!parsed) {
    throw new Error(`Not a slash command: ${input}`);
  }
  return parsed;
}

async function createStore(model = PROFILE.model): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model,
    profile: "main",
    permissionMode: "ask",
    workspaceRoot: workspace,
    cwd: workspace,
  });
}

async function makeRuntime(
  provider: LLMProvider,
  store: SessionStore | undefined,
  overrides: {
    permissions?: MiniAgentConfig["permissions"];
    nonGitImplementers?: MiniAgentConfig["delegation"]["nonGitImplementers"];
  } = {},
): Promise<Runtime> {
  const config: RuntimeConfig = makeRuntimeConfig({
    providers: {
      main: {
        adapter: "openai-compatible",
        baseURL: "https://example.com/v1",
        apiKeyEnv: "INTERACTIVE_GRAPH_TEST_KEY",
      },
    },
    models: { main: PROFILE },
    app: {
      maxSteps: 5,
      permissions: overrides.permissions ?? "ask",
      compaction: { threshold: 0.8, keepMessages: 6 },
      subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
      delegation: {
        nonGitImplementers: overrides.nonGitImplementers ?? "reject",
        graphMaxTokens: 500_000,
        graphTimeoutMs: 1_800_000,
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
    permissions: createPermissionPolicy({ mode: config.permissions }),
    system: "test",
    approvalRules: await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    ),
    checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
    sessionDirectory: sessions,
    ...(store === undefined ? {} : { sessionStore: store }),
    warnings: [],
  };
}

async function recordInterruptedPlan(
  store: SessionStore,
  nodes: PlanStartedNode[] = [READ_NODE],
  options: {
    planId?: string;
    permissionMode?: MiniAgentConfig["permissions"];
    isolationMode?: "none" | "worktree" | "serial-unisolated";
    baseline?: { tree: string; fingerprint: string };
  } = {},
): Promise<void> {
  const planId = options.planId ?? PLAN_ID;
  const start: GraphRecord = {
    recordVersion: 1,
    planId,
    graphAttempt: 1,
    graphSeq: 1,
    at: at(1),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: options.permissionMode ?? "ask",
    isolationMode: options.isolationMode ?? "none",
    ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes,
  };
  await store.recordDelegation(start);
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

async function recordTypes(store: SessionStore): Promise<string[]> {
  return (await readFile(store.path, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map((record) => String(record.type));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function delay(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

describe("interactive /graph commands", () => {
  it("shows help, lists graphs, and shows a graph from the active session", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const runtime = await makeRuntime(new FakeProvider([]), store);
    const session = createInteractiveSession({ runtime });
    const contextBefore = session.context();
    const snapshotBefore = session.snapshot();

    const help = await session.executeCommand(command("/graph"));
    expect(help).toMatchObject({ handled: true, ignored: false });
    expect(help.messages.join("\n")).toContain("Graph commands:");
    expect(help.messages.join("\n")).toContain(
      "/graph resume <planId> [--cancel]",
    );

    const list = await session.executeCommand(command("/graph list"));
    expect(list.messages.join("\n")).toContain("Delegation graphs:");
    expect(list.messages.join("\n")).toContain(
      `${PLAN_ID} status=interrupted attempt=1 resumable=yes action=continue`,
    );

    const show = await session.executeCommand(
      command(`/graph show ${PLAN_ID}`),
    );
    expect(show.messages.join("\n")).toContain(`Plan ${PLAN_ID}: interrupted`);
    expect(show.messages.join("\n")).toContain("Attempt: 1");
    expect(show.messages.join("\n")).toContain("Resumable: yes (continue)");
    expect(show.messages.join("\n")).toContain("scan (explore): interrupted");

    const missing = await session.executeCommand(
      command("/graph show plan_missing"),
    );
    expect(missing.messages.join("\n")).toContain(
      "No records found for this plan.",
    );

    const invalid = await session.executeCommand(command("/graph show"));
    expect(invalid.messages.join("\n")).toContain("Invalid graph command");

    expect(session.context()).toBe(contextBefore);
    const snapshotAfter = session.snapshot();
    expect(snapshotAfter).toMatchObject({
      sessionId: snapshotBefore.sessionId,
      status: snapshotBefore.status,
      running: false,
      commandBusy: false,
      usage: snapshotBefore.usage,
    });
  });

  it("renders clear lines for missing sessions and session read failures without mutating state", async () => {
    const runtime = await makeRuntime(new FakeProvider([]), undefined);
    const session = createInteractiveSession({ runtime });
    const contextBefore = session.context();

    for (const input of ["/graph list", "/graph show plan_x"]) {
      const result = await session.executeCommand(command(input));
      expect(result.messages.join("\n")).toContain(
        "no active persisted session",
      );
    }
    const resume = await session.executeCommand(
      command("/graph resume plan_x"),
    );
    expect(resume.messages.join("\n")).toContain("session_not_durable");
    expect(session.context()).toBe(contextBefore);
    expect(session.snapshot().running).toBe(false);

    const store = await createStore();
    await recordInterruptedPlan(store);
    const failingRuntime = await makeRuntime(new FakeProvider([]), store);
    const failingSession = createInteractiveSession({
      runtime: failingRuntime,
    });
    await rm(store.path, { force: true });
    const list = await failingSession.executeCommand(command("/graph list"));
    expect(list.messages.join("\n")).toMatch(/^graph list: /);
    const show = await failingSession.executeCommand(
      command(`/graph show ${PLAN_ID}`),
    );
    expect(show.messages.join("\n")).toMatch(/^graph show: /);
    expect(failingSession.snapshot()).toMatchObject({
      running: false,
      commandBusy: false,
      status: "ready",
    });
  });

  it("scans active session graphs and reports scan warnings", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const runtime = await makeRuntime(new FakeProvider([]), store);
    const session = createInteractiveSession({ runtime });

    const first = await session.scanGraphs();
    expect(first.warnings).toEqual([]);
    expect(first.graphs.map((graph) => graph.planId)).toEqual([PLAN_ID]);
    expect(first.graphs[0]?.status).toBe("interrupted");
    expect(first.graphs[0]?.resumable).toBe(true);

    await writeFile(
      store.path,
      `${await readFile(store.path, "utf8")}{broken\n`,
      "utf8",
    );
    const warned = await session.scanGraphs();
    expect(warned.warnings.length).toBeGreaterThan(0);
    expect(warned.graphs[0]?.status).toBe("interrupted");

    const noSession = createInteractiveSession({
      runtime: await makeRuntime(new FakeProvider([]), undefined),
    });
    expect(await noSession.scanGraphs()).toEqual({ graphs: [], warnings: [] });
  });

  it("resumes an interrupted graph, seeds reconstruction, emits events, and appends the summary", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const provider = new FakeProvider([submitTurn("scanned", USAGE)]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });
    const contextBefore = session.context();
    const events: AgentEvent[] = [];
    const seeded: ReconstructedGraph[] = [];

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
      {
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
        onGraphReconstruction: (graph) => seeded.push(graph),
      },
    );

    expect(result.handled).toBe(true);
    expect(result.messages.join("\n")).toContain(`Plan ${PLAN_ID}: completed`);
    expect(provider.requests).toHaveLength(1);
    expect(seeded).toHaveLength(1);
    expect(seeded[0]?.planId).toBe(PLAN_ID);
    expect(events[0]?.type).toBe("graph_resumed");
    expect(events.at(-1)?.type).toBe("graph_result");
    expect(events.some((event) => event.type === "node_finished")).toBe(true);
    expect(session.context()).toBe(contextBefore);
    expect(session.snapshot()).toMatchObject({
      running: false,
      commandBusy: false,
      status: "completed",
    });
    expect(await fileExists(lockPath)).toBe(false);

    const types = await recordTypes(store);
    expect(types).toEqual([
      "session_start",
      "plan_started",
      "graph_resumed",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
  });

  it("finalizes --cancel without starting nodes", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const provider = new FakeProvider([]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });
    const events: AgentEvent[] = [];

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID} --cancel`),
      {
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
    );

    expect(result.messages.join("\n")).toContain(`Plan ${PLAN_ID}: cancelled`);
    expect(provider.requests).toEqual([]);
    expect(events[0]).toMatchObject({
      type: "graph_resumed",
      resumeAction: "cancel",
    });
    expect(events.at(-1)?.type).toBe("graph_result");
    const types = await recordTypes(store);
    expect(types).not.toContain("node_started");
    expect(types.at(-1)).toBe("graph_finished");
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("blocks concurrent input and commands while a resume is active", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const provider = new FakeProvider([
      { ...submitTurn("slow", USAGE), delayMs: 150 },
    ]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });

    const pending = session.submit(`/graph resume ${PLAN_ID}`, {
      signal: new AbortController().signal,
    });
    expect(session.snapshot()).toMatchObject({
      running: true,
      commandBusy: true,
    });
    const concurrentPrompt = await session.submit("hello", {
      signal: new AbortController().signal,
    });
    expect(concurrentPrompt).toEqual({ kind: "ignored" });
    const concurrentCommand = await session.executeCommand(command("/help"));
    expect(concurrentCommand.ignored).toBe(true);

    const result = await pending;
    expect(result.kind).toBe("command");
    expect(session.snapshot()).toMatchObject({
      running: false,
      commandBusy: false,
    });
    expect(provider.requests).toHaveLength(1);
  });

  it("routes implementer approvals through the supplied approver", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store, [IMPLEMENTER_NODE], {
      isolationMode: "serial-unisolated",
    });
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "out.txt", content: "approved" },
          },
        ],
      },
      submitTurn("written", USAGE),
    ]);
    const runtime = await makeRuntime(provider, store, {
      nonGitImplementers: "serial-unisolated",
    });
    const session = createInteractiveSession({ runtime });
    const requests: ApprovalRequest[] = [];

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
      {
        signal: new AbortController().signal,
        approver: {
          request: async (request) => {
            requests.push(request);
            return { scope: "once" };
          },
        },
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolName).toBe("write_file");
    expect(result.messages.join("\n")).toContain(`Plan ${PLAN_ID}: completed`);
    expect(await readFile(path.join(workspace, "out.txt"), "utf8")).toBe(
      "approved",
    );
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("aborts on signal with graph cancellation semantics", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const provider = new FakeProvider([
      { ...submitTurn("never", USAGE), delayMs: 10_000 },
    ]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });
    const controller = new AbortController();
    const events: AgentEvent[] = [];

    const pending = session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
      {
        signal: controller.signal,
        onEvent: (event) => events.push(event),
      },
    );
    await waitFor(
      () => session.snapshot().running && provider.requests.length === 1,
      "resume to start the node",
    );
    controller.abort(new Error("Interrupted by user"));
    const result = await pending;

    expect(result.messages.join("\n")).toContain(`Plan ${PLAN_ID}: cancelled`);
    expect(
      events.some((event) => event.type === "graph_cancel_requested"),
    ).toBe(true);
    expect(events.at(-1)?.type).toBe("graph_result");
    expect(session.snapshot()).toMatchObject({
      running: false,
      commandBusy: false,
      status: "cancelled",
    });
    expect(await fileExists(lockPath)).toBe(false);
  });
});

describe("interactive /graph resume errors", () => {
  it("surfaces graph_not_resumable and leaves the session unchanged", async () => {
    const store = await createStore();
    const provider = new FakeProvider([]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });
    const before = await readFile(store.path, "utf8");

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
    );

    expect(result.messages.join("\n")).toContain("graph_not_resumable");
    expect(await readFile(store.path, "utf8")).toBe(before);
    expect(provider.requests).toEqual([]);
  });

  it("surfaces graph_lock_held and preserves the existing lock", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const provider = new FakeProvider([]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });
    const lock = await acquireRunLock(workspace);
    try {
      const result = await session.executeCommand(
        command(`/graph resume ${PLAN_ID}`),
      );
      expect(result.messages.join("\n")).toContain("graph_lock_held");
      expect(await lock.verify()).toBe(true);
      expect(provider.requests).toEqual([]);
    } finally {
      await lock.release();
    }
  });

  it("surfaces isolation_unavailable for a worktree plan without git", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store, [IMPLEMENTER_NODE], {
      isolationMode: "worktree",
      baseline: WORKTREE_BASELINE,
    });
    const provider = new FakeProvider([]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
    );

    expect(result.messages.join("\n")).toContain("isolation_unavailable");
    expect(result.messages.join("\n")).toContain("non_git_workspace");
    expect(provider.requests).toEqual([]);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("surfaces session_mismatch when the active session header no longer matches", async () => {
    const store = await createStore("other-model");
    await recordInterruptedPlan(store);
    const provider = new FakeProvider([]);
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
    );

    expect(result.messages.join("\n")).toContain("session_mismatch");
    expect(provider.requests).toEqual([]);
    expect(session.snapshot().running).toBe(false);
  });

  it("surfaces run_lock_lost when the lock disappears during the attempt", async () => {
    const store = await createStore();
    await recordInterruptedPlan(store);
    const fake = new FakeProvider([submitTurn("done", USAGE)]);
    let calls = 0;
    const provider: LLMProvider = {
      name: "lock-loss",
      stream(request) {
        calls += 1;
        return (async function* () {
          await rm(lockPath, { force: true });
          yield* fake.stream(request);
        })();
      },
    };
    const runtime = await makeRuntime(provider, store);
    const session = createInteractiveSession({ runtime });

    const result = await session.executeCommand(
      command(`/graph resume ${PLAN_ID}`),
    );

    expect(calls).toBe(1);
    expect(result.messages.join("\n")).toContain("run_lock_lost");
    const types = await recordTypes(store);
    expect(types).not.toContain("graph_finished");
    expect(await fileExists(lockPath)).toBe(false);
    expect(session.snapshot().running).toBe(false);
  });
});
