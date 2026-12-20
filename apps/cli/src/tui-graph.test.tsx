import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApprovalRuleStore,
  CheckpointManager,
  createPermissionPolicy,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  type GraphRecord,
  type LLMProvider,
  type MiniAgentConfig,
  type PlanStartedNode,
  SessionStore,
  type Usage,
} from "@mini-agent/core";
import { FakeProvider, type ModelProfile } from "@mini-agent/providers";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeConfig } from "./config.js";
import type { Runtime } from "./runtime.js";
import { makeRuntimeConfig } from "./test-support.js";
import { App } from "./tui.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const PROFILE: ModelProfile = {
  connection: "main",
  model: "test-model",
};
const SCAN_NODE: PlanStartedNode = {
  id: "scan",
  type: "explore",
  dependsOn: [],
  prompt: "Scan.",
};
const REPORT_NODE: PlanStartedNode = {
  id: "report",
  type: "reviewer",
  dependsOn: ["scan"],
  prompt: "Report.",
};
const BUILD_NODE: PlanStartedNode = {
  id: "build",
  type: "implementer",
  dependsOn: [],
  prompt: "Build.",
};

let workspace: string;
let sessions: string;
let lockPath: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-tui-graph-"));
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

function graphRecord(
  seq: number,
  body: Record<string, unknown>,
  attempt = 1,
): GraphRecord {
  return {
    recordVersion: 1,
    planId: PLAN_ID,
    graphAttempt: attempt,
    graphSeq: seq,
    at: at(seq),
    ...body,
  } as GraphRecord;
}

function planStarted(
  seq: number,
  nodes: PlanStartedNode[],
  options: {
    permissionMode?: MiniAgentConfig["permissions"];
    isolationMode?: "none" | "serial-unisolated" | "worktree";
  } = {},
): GraphRecord {
  return graphRecord(seq, {
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: options.permissionMode ?? "ask",
    isolationMode: options.isolationMode ?? "none",
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes,
  });
}

async function createStore(): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model: PROFILE.model,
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
        apiKeyEnv: "TUI_GRAPH_TEST_KEY",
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
    system: "base system",
    approvalRules: await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    ),
    checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
    sessionDirectory: sessions,
    ...(store === undefined ? {} : { sessionStore: store }),
    warnings: [],
  };
}

async function recordSimpleInterrupted(
  store: SessionStore,
  nodes: PlanStartedNode[] = [SCAN_NODE],
  options: {
    permissionMode?: MiniAgentConfig["permissions"];
    isolationMode?: "none" | "serial-unisolated" | "worktree";
  } = {},
): Promise<void> {
  await store.recordDelegation(planStarted(1, nodes, options));
}

async function recordSeededInterrupted(store: SessionStore): Promise<void> {
  const transcript =
    ".mini-agent/subagents/session/plan/node-scan/attempt-1.jsonl";
  const records: GraphRecord[] = [
    planStarted(1, [SCAN_NODE, REPORT_NODE]),
    graphRecord(2, {
      type: "node_ready",
      nodeId: "scan",
      attempt: 1,
      dependencyIds: [],
    }),
    graphRecord(3, {
      type: "node_started",
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
      kind: "read-only",
      resumed: false,
      startedAt: at(3),
    }),
    graphRecord(4, {
      type: "node_finished",
      nodeId: "scan",
      attempt: 1,
      status: "completed",
      usage: USAGE,
      startedAt: at(3),
      finishedAt: at(4),
      durationMs: 1_000,
      transcriptPath: transcript,
      envelope: { status: "completed", summary: "scan done" },
      applyStatus: "not_applicable",
    }),
    graphRecord(5, {
      type: "node_ready",
      nodeId: "report",
      attempt: 1,
      dependencyIds: ["scan"],
    }),
    graphRecord(6, {
      type: "node_started",
      nodeId: "report",
      attempt: 1,
      subagentType: "reviewer",
      kind: "read-only",
      resumed: false,
      startedAt: at(6),
    }),
  ];
  for (const record of records) {
    await store.recordDelegation(record);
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

type Instance = ReturnType<typeof render>;

function output(instance: Instance): string {
  return instance.frames.join("\n");
}

function delay(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  description: string,
  instance?: Instance,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  const frame = instance ? output(instance) : "";
  throw new Error(`Timed out waiting for ${description}.\n${frame}`);
}

async function waitForFrame(instance: Instance, needle: string): Promise<void> {
  await waitFor(
    () => (instance.lastFrame() ?? "").includes(needle),
    `frame to contain "${needle}"`,
    instance,
  );
}

async function waitForFrameMissing(
  instance: Instance,
  needle: string,
): Promise<void> {
  await waitFor(
    () => !(instance.lastFrame() ?? "").includes(needle),
    `frame not to contain "${needle}"`,
    instance,
  );
}

async function waitForOutput(
  instance: Instance,
  needle: string,
): Promise<void> {
  await waitFor(
    () => output(instance).includes(needle),
    `output to contain "${needle}"`,
    instance,
  );
}

async function submitInput(instance: Instance, text: string): Promise<void> {
  instance.stdin.write(text);
  await delay();
  instance.stdin.write("\r");
  await delay();
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("TUI graph panel and banner", () => {
  it("EV-06 seeds the panel and banner from an interrupted active session and toggles with Ctrl+G", async () => {
    const store = await createStore();
    await recordSeededInterrupted(store);
    const runtime = await makeRuntime(new FakeProvider([]), store);
    const instance = render(<App runtime={runtime} />);

    await waitForFrame(instance, "Graph plan_012 · attempt 1 · interrupted");
    await waitForFrame(instance, "/graph resume");
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("scan explore status=completed");
    expect(frame).toContain("transcript=");
    expect(frame).toContain("report reviewer status=interrupted");
    expect(frame).toContain("↳ report");
    expect(frame).toContain("tokens 15/500000");

    instance.stdin.write("\u0007");
    await waitForFrameMissing(instance, "Graph plan_012 ·");
    expect(instance.lastFrame() ?? "").not.toContain("report reviewer");
    expect(instance.lastFrame() ?? "").toContain("/graph resume");

    instance.stdin.write("\u0007");
    await waitForFrame(instance, "Graph plan_012 ·");
    instance.unmount();
  });

  it("EV-06 resumes, updates live, freezes with the report summary, and clears the banner", async () => {
    const store = await createStore();
    await recordSeededInterrupted(store);
    const provider = new FakeProvider([
      { ...submitTurn("reported", USAGE), delayMs: 30 },
    ]);
    const runtime = await makeRuntime(provider, store);
    const instance = render(<App runtime={runtime} />);
    await waitForFrame(instance, "Graph plan_012 · attempt 1 · interrupted");

    await submitInput(instance, `/graph resume ${PLAN_ID}`);
    await waitFor(
      () => provider.requests.length === 1,
      "resume to start the report node",
      instance,
    );
    await waitForFrame(instance, "status=running");
    await waitForOutput(instance, `Plan ${PLAN_ID}: completed`);
    await waitFor(
      () => (instance.lastFrame() ?? "").includes("[graph] report"),
      "panel to freeze on graph_result",
      instance,
    );
    const frozen = instance.lastFrame() ?? "";
    expect(frozen).toContain("Graph plan_012 · attempt 2 · completed");
    expect(frozen).toContain("scan explore status=completed");
    expect(frozen).toContain("report reviewer status=completed");
    expect(frozen).toContain("[graph] report");
    expect(frozen).not.toContain("/graph resume");
    expect(await fileExists(lockPath)).toBe(false);
    instance.unmount();
  });

  it("EV-06 routes graph resume approvals through the approval dialog and ignores Ctrl+G while open", async () => {
    const store = await createStore();
    await recordSimpleInterrupted(store, [BUILD_NODE], {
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
    const instance = render(<App runtime={runtime} />);
    await waitForFrame(instance, "Graph plan_012 · attempt 1 · interrupted");

    await submitInput(instance, `/graph resume ${PLAN_ID}`);
    await waitForFrame(instance, "Approval required: write_file");
    const duringApproval = instance.lastFrame() ?? "";
    expect(duringApproval).toContain("Graph plan_012 ·");
    expect(duringApproval).toContain("Approval required: write_file");

    instance.stdin.write("\u0007");
    await delay(30);
    expect(instance.lastFrame() ?? "").toContain(
      "Approval required: write_file",
    );
    expect(instance.lastFrame() ?? "").toContain("Graph plan_012 ·");

    instance.stdin.write("a");
    await waitForOutput(instance, `Plan ${PLAN_ID}: completed`);
    await waitForFrame(instance, "[graph] report");
    expect(await readFile(path.join(workspace, "out.txt"), "utf8")).toBe(
      "approved",
    );
    expect(await fileExists(lockPath)).toBe(false);
    instance.unmount();
  });

  it("EV-06 cancels a resume with Ctrl+C while an approval dialog is open", async () => {
    const store = await createStore();
    await recordSimpleInterrupted(store, [BUILD_NODE], {
      isolationMode: "serial-unisolated",
    });
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "out.txt", content: "blocked" },
          },
        ],
      },
      submitTurn("after denial", USAGE),
    ]);
    const runtime = await makeRuntime(provider, store, {
      nonGitImplementers: "serial-unisolated",
    });
    const instance = render(<App runtime={runtime} />);
    await waitForFrame(instance, "Graph plan_012 · attempt 1 · interrupted");

    await submitInput(instance, `/graph resume ${PLAN_ID}`);
    await waitForFrame(instance, "Approval required: write_file");
    instance.stdin.write("\u0003");
    await waitForOutput(instance, `Plan ${PLAN_ID}: cancelled`);
    await waitForFrame(instance, "status=cancelled");
    expect(await fileExists(path.join(workspace, "out.txt"))).toBe(false);
    expect(await fileExists(lockPath)).toBe(false);
    instance.unmount();
  });

  it("EV-06 shows a non-resumable interrupted banner without a resume hint", async () => {
    const store = await createStore();
    await store.recordDelegation(planStarted(1, [SCAN_NODE]));
    await store.recordDelegation(planStarted(2, [SCAN_NODE]));
    const runtime = await makeRuntime(new FakeProvider([]), store);
    const instance = render(<App runtime={runtime} />);

    await waitForFrame(instance, "interrupted — not resumable");
    expect(instance.lastFrame() ?? "").not.toContain("/graph resume");
    instance.unmount();
  });

  it("EV-06 runs /graph list and /graph show against the active session without mutating it", async () => {
    const store = await createStore();
    await recordSimpleInterrupted(store);
    const before = await readFile(store.path, "utf8");
    const runtime = await makeRuntime(new FakeProvider([]), store);
    const instance = render(<App runtime={runtime} />);
    await waitForFrame(instance, "Graph plan_012 · attempt 1 · interrupted");

    await submitInput(instance, "/graph list");
    await waitForOutput(instance, "Delegation graphs:");
    await waitForOutput(
      instance,
      `${PLAN_ID} status=interrupted attempt=1 resumable=yes action=continue`,
    );

    await submitInput(instance, `/graph show ${PLAN_ID}`);
    await waitForOutput(instance, `Plan ${PLAN_ID}: interrupted`);
    await waitForOutput(instance, "scan (explore): interrupted");
    expect(await readFile(store.path, "utf8")).toBe(before);
    expect(instance.lastFrame() ?? "").toContain("/graph resume");
    expect(instance.lastFrame() ?? "").toContain(
      "Graph plan_012 · attempt 1 · interrupted",
    );
    instance.unmount();
  });

  it("EV-06 rescans after a failed run and surfaces an interrupted graph", async () => {
    const store = await createStore();
    const fake = new FakeProvider([
      { error: { message: "provider crashed", retryable: false } },
    ]);
    const provider: LLMProvider = {
      name: "record-then-fail",
      stream(request) {
        return (async function* () {
          await store.recordDelegation(planStarted(1, [SCAN_NODE]));
          yield* fake.stream(request);
        })();
      },
    };
    const runtime = await makeRuntime(provider, store);
    const instance = render(<App runtime={runtime} />);
    await waitForFrame(instance, "main · ask");

    await submitInput(instance, "go");
    await waitForOutput(instance, "run failed:");
    await waitForFrame(instance, "/graph resume");
    expect(instance.lastFrame() ?? "").toContain(
      "Graph plan_012 · attempt 1 · interrupted",
    );
    instance.unmount();
  });

  it("EV-06 toggles while a resume is running and cancels it with Ctrl+C", async () => {
    const store = await createStore();
    await recordSimpleInterrupted(store);
    const provider = new FakeProvider([
      { ...submitTurn("never", USAGE), delayMs: 10_000 },
    ]);
    const runtime = await makeRuntime(provider, store);
    const instance = render(<App runtime={runtime} />);
    await waitForFrame(instance, "Graph plan_012 · attempt 1 · interrupted");

    await submitInput(instance, `/graph resume ${PLAN_ID}`);
    await waitFor(
      () => provider.requests.length === 1,
      "resume to start the node",
      instance,
    );
    await waitForFrame(instance, "status=running");

    instance.stdin.write("\u0007");
    await waitForFrameMissing(instance, "Graph plan_012 ·");
    instance.stdin.write("\u0007");
    await waitForFrame(instance, "status=running");

    instance.stdin.write("\u0003");
    await waitForOutput(instance, `Plan ${PLAN_ID}: cancelled`);
    await waitForFrame(instance, "status=cancelled");
    expect(instance.lastFrame() ?? "").toContain("[graph] report");
    expect(await fileExists(lockPath)).toBe(false);
    instance.unmount();
  });

  it("EV-06 warns without failing when the start scan cannot read the active session", async () => {
    const store = await createStore();
    const runtime = await makeRuntime(new FakeProvider([]), store);
    await rm(store.path, { force: true });
    const instance = render(<App runtime={runtime} />);

    await waitForOutput(instance, "graph scan warning:");
    expect(instance.lastFrame() ?? "").toContain("main · ask");
    instance.unmount();
  });
});
