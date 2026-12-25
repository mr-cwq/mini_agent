import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  type AgentRunResult,
  ApprovalRuleStore,
  CheckpointManager,
  Compaction,
  createEmptyCapabilityDescriptor,
  createPermissionPolicy,
  createProviderIdentity,
  type LLMProvider,
  type Message,
  type ProviderEvent,
  type ProviderRequest,
  SessionStore,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  defineProviderAdapter,
  FakeProvider,
  type ModelProfile,
  OPENAI_COMPATIBLE_CAPABILITIES,
  ProviderExecutionRuntime,
  ProviderFactory,
  ResilientProvider,
  resolveProviderAuthStrategy,
} from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig } from "./config.js";
import {
  createRunExecutionContext,
  createRunSession,
  loadRuntime,
  providerIdentityForRuntime,
  type Runtime,
  type RunView,
} from "./runtime.js";
import { makeLegacyRuntimeConfig, makeRuntimeConfig } from "./test-support.js";

const config: RuntimeConfig = makeLegacyRuntimeConfig(
  {
    main: {
      baseURL: "https://example.com/v1",
      model: "test-model",
      apiKeyEnv: "TEST_KEY",
    },
  },
  { orchestrator: "main" },
);

const profile: ModelProfile = {
  connection: "main",
  model: "test-model",
};

/** Routes orchestrator requests (which expose `task`) away from subagents. */
class RoutedProvider implements LLMProvider {
  readonly name = "routed";

  constructor(
    readonly parent: FakeProvider,
    readonly subagent: FakeProvider,
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const target = request.tools.some((tool) => tool.name === "task")
      ? this.parent
      : this.subagent;
    return target.stream(request);
  }
}

let workspace: string;

async function readRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function openAiTextResponse(text: string): Response {
  const chunk = JSON.stringify({
    choices: [{ delta: { content: text }, finish_reason: "stop" }],
  });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Stubs fetch for OpenAI-compatible requests and records parsed JSON bodies. */
function stubOpenAiFetch(
  responder: (body: Record<string, unknown>, call: number) => Response,
): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      bodies.push(body);
      return responder(body, bodies.length);
    }),
  );
  return bodies;
}

function openAiChatMessages(
  body: Record<string, unknown> | undefined,
): Array<{ role: string; content: string }> {
  const messages = body?.messages;
  return Array.isArray(messages)
    ? (messages as Array<{ role: string; content: string }>)
    : [];
}

async function createRuntime(
  provider: LLMProvider,
  sessionStore?: SessionStore,
  runtimeConfig: RuntimeConfig = config,
): Promise<Runtime> {
  return {
    cwd: workspace,
    config: runtimeConfig,
    profileName: "main",
    profile,
    provider,
    permissions: createPermissionPolicy(runtimeConfig.permissions),
    system: "test",
    approvalRules: await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    ),
    checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
    sessionDirectory: path.join(workspace, ".mini-agent", "sessions"),
    ...(sessionStore === undefined ? {} : { sessionStore }),
    warnings: [],
  };
}

async function createStore(meta?: {
  model?: string;
  profile?: string;
}): Promise<SessionStore> {
  return SessionStore.create(path.join(workspace, ".mini-agent", "sessions"), {
    model: meta?.model ?? profile.model,
    profile: meta?.profile ?? "main",
    permissionMode: config.permissions,
    workspaceRoot: workspace,
    cwd: workspace,
  });
}

async function configureWorkspace(model: string): Promise<void> {
  await configureWorkspaceConfig({
    models: {
      main: {
        baseURL: "https://example.com/v1",
        model,
        apiKeyEnv: "TEST_KEY",
      },
    },
    roles: { orchestrator: "main" },
    permissions: "ask",
  });
}

async function configureWorkspaceConfig(
  configValue: Record<string, unknown>,
): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    JSON.stringify(configValue),
    "utf8",
  );
}

function textMessage(role: "user" | "assistant", text: string) {
  return { role, parts: [{ type: "text" as const, text }] };
}

function planArguments(nodes: unknown[]) {
  return { protocolVersion: 1, nodes };
}

function submitTurn(summary: string) {
  return {
    toolCalls: [
      {
        id: `call_submit_${summary}`,
        name: "submit_result",
        arguments: { summary, findings: [`${summary} finding`] },
      },
    ],
  };
}

const SCAN = {
  id: "scan",
  type: "explore",
  prompt: "Scan.",
  dependsOn: [],
};

/** Discovers a tool result part by the call that produced it. */
function toolResultFor(
  result: AgentRunResult,
  toolCallId: string,
): { content: string; isError: boolean } | undefined {
  for (const message of result.messages) {
    for (const part of message.parts) {
      if (part.type === "tool_result" && part.toolCallId === toolCallId) {
        return part;
      }
    }
  }
  return undefined;
}

function delegationRecords(
  records: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const types = new Set([
    "plan_started",
    "plan_rejected",
    "node_ready",
    "node_started",
    "node_finished",
    "graph_finished",
  ]);
  return records.filter((record) => types.has(String(record.type)));
}

/** Runs one prompt through the Run interface and settles its recordings. */
async function runOnce(
  runtime: Runtime,
  prompt: string,
  view: Partial<RunView> = {},
): Promise<AgentRunResult> {
  const runSession = createRunSession(runtime);
  const result = await runSession.run(prompt, {
    signal: new AbortController().signal,
    ...view,
  });
  await runSession.flush();
  return result;
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-runtime-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("createRunSession", () => {
  it("runs the shared agent wiring against a runtime", async () => {
    const events: AgentEvent[] = [];
    const runtime = await createRuntime(
      new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_1",
              name: "write_file",
              arguments: { path: "wired.txt", content: "ok" },
            },
          ],
        },
        { text: "done" },
      ]),
    );

    const result = await runOnce(runtime, "write", {
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "wired.txt"), "utf8"),
    ).resolves.toBe("ok");
    expect(
      events.some(
        (event) => event.type === "text_delta" && event.text === "done",
      ),
    ).toBe(true);
  });

  it("passes configured subagent budgets through to the task tool", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Find the needle." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        text: "Partial finding.",
        usage: { inputTokens: 90, outputTokens: 60, totalTokens: 150 },
      },
    ]);
    const runtime = await createRuntime(
      new RoutedProvider(parent, subagent),
      undefined,
      {
        ...config,
        subagents: { maxTokens: 100, timeoutMs: 600_000 },
      },
    );

    const result = await runOnce(runtime, "delegate");

    expect(result.reason).toBe("completed");
    const toolResult = result.messages
      .flatMap((message) => message.parts)
      .find(
        (part) =>
          part.type === "tool_result" && part.toolCallId === "call_task",
      );
    const envelope = JSON.parse(
      toolResult?.type === "tool_result" ? toolResult.content : "{}",
    );
    expect(envelope).toMatchObject({
      status: "budget_exceeded",
      summary: "Partial finding.",
    });
  });

  it("uses the system prompt supplied by the caller", async () => {
    const provider = new FakeProvider([{ text: "ok" }]);
    const runtime = await createRuntime(provider);

    await runOnce(runtime, "hello", { system: "compacted system" });

    expect(provider.requests[0]?.system).toBe("compacted system");
  });

  it("continues a session and records one run pair per run", async () => {
    const store = await createStore();
    const provider = new FakeProvider([
      { text: "first answer" },
      { text: "second answer" },
    ]);
    const runtime = await createRuntime(provider, store);

    const first = await runOnce(runtime, "first prompt");
    await runOnce(runtime, "second prompt", {
      initialMessages: first.messages,
    });

    expect(provider.requests[1]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "first prompt" }] },
      { role: "assistant", parts: [{ type: "text", text: "first answer" }] },
      { role: "user", parts: [{ type: "text", text: "second prompt" }] },
    ]);

    const records = await readRecords(store.path);

    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "usage",
      "message",
      "run_end",
      "run_start",
      "message",
      "usage",
      "message",
      "run_end",
    ]);
    expect(
      records.filter((record) => record.type === "run_start"),
    ).toHaveLength(2);
    expect(records.filter((record) => record.type === "run_end")).toHaveLength(
      2,
    );
    expect(records[1]).toMatchObject({
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
    });
    expect(records[5]).toMatchObject({ reason: "completed" });
    expect(records.some((record) => record.type === "session_end")).toBe(false);
  });

  it("writes provider identity on each run_start and recomputes it after a profile change", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([{ text: "first" }]),
      store,
    );

    await runOnce(runtime, "one");

    runtime.profileName = "cheap";
    runtime.profile = { ...profile, model: "switched-model" };
    runtime.provider = new FakeProvider([{ text: "second" }]);

    await runOnce(runtime, "two");

    const records = await readRecords(store.path);
    const runStarts = records.filter((record) => record.type === "run_start");
    expect(runStarts).toHaveLength(2);
    expect(runStarts[0]).toMatchObject({
      profile: "main",
      model: profile.model,
      provider: providerIdentityForRuntime(
        new FakeProvider([]),
        "main",
        profile.model,
      ),
    });
    expect(runStarts[1]).toMatchObject({
      profile: "cheap",
      model: "switched-model",
      provider: providerIdentityForRuntime(
        new FakeProvider([]),
        "cheap",
        "switched-model",
      ),
    });
  });

  it("persists compaction events in the session", async () => {
    const store = await createStore();
    const summary = {
      goal: "finish the feature",
      decisions: ["keep it additive"],
      files: ["apps/cli/src/runtime.ts"],
      pending: ["tests"],
      errors: [],
    };
    const initialMessages: Message[] = [
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [
          { type: "text" as const, text: `old ${index} ${"x".repeat(1000)}` },
        ],
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [{ type: "text" as const, text: `recent ${index}` }],
      })),
    ];
    const orchestrator = new FakeProvider([{ text: "done" }]);
    const compactProvider = new FakeProvider([
      { text: JSON.stringify(summary) },
    ]);
    const base = await createRuntime(orchestrator, store);
    const runtime: Runtime = {
      ...base,
      compaction: new Compaction({
        provider: compactProvider,
        model: "compact-model",
        contextWindow: 1000,
        threshold: 0.8,
        keepMessages: 6,
      }),
    };
    const events: AgentEvent[] = [];

    const result = await runOnce(runtime, "go", {
      initialMessages,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    expect(events.some((event) => event.type === "compaction")).toBe(true);
    expect(compactProvider.requests[0]?.model).toBe("compact-model");

    const records = await readRecords(store.path);
    const compactionRecord = records.find(
      (record) => record.type === "compaction",
    );
    expect(compactionRecord).toMatchObject({
      coveredCount: 3,
      summary,
    });
    expect(compactionRecord?.keptMessages).toHaveLength(6);
  });

  it("records an error run end when a run fails", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([{ error: { message: "boom", retryable: false } }]),
      store,
    );

    await expect(runOnce(runtime, "fail")).rejects.toThrow("boom");

    const records = await readRecords(store.path);
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "error",
    });
    expect(String(records.at(-1)?.error)).toContain("boom");
  });

  it("records a cancelled run with its partial messages", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([{ text: "late", delayMs: 10_000 }]),
      store,
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20);

    try {
      const result = await runOnce(runtime, "cancel me", {
        signal: controller.signal,
      });
      expect(result.reason).toBe("cancelled");
    } finally {
      clearTimeout(timer);
    }

    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "run_end",
    ]);
    expect(records[2]).toMatchObject({
      type: "message",
      message: {
        role: "user",
        parts: [{ type: "text", text: "cancel me" }],
      },
    });
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "cancelled",
    });
  });

  it("records run boundaries, messages, and usage for one run", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([{ text: "hello there" }]),
      store,
    );

    const result = await runOnce(runtime, "hi");

    expect(result.reason).toBe("completed");
    // The TUI path asserts this same sequence, so both adapters record alike.
    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "usage",
      "message",
      "run_end",
    ]);
    expect(records[2]).toMatchObject({
      message: {
        role: "user",
        parts: [{ type: "text", text: "hi" }],
      },
    });
    expect(records[4]).toMatchObject({
      message: {
        role: "assistant",
        parts: [{ type: "text", text: "hello there" }],
      },
    });
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "completed",
    });
  });

  it("records approvals, todos, and checkpoints without caller wiring", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_todo",
              name: "todo_write",
              arguments: {
                todos: [{ content: "ship it", status: "completed" }],
              },
            },
            {
              id: "call_write",
              name: "write_file",
              arguments: { path: "recorded.txt", content: "ok" },
            },
          ],
        },
        { text: "done" },
      ]),
      store,
    );

    const result = await runOnce(runtime, "record", {
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
    });

    expect(result.reason).toBe("completed");
    const records = await readRecords(store.path);
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "usage",
      "message",
      "todo",
      "approval",
      "checkpoint",
      "message",
      "usage",
      "message",
      "run_end",
    ]);
    expect(records.find((record) => record.type === "approval")).toMatchObject({
      toolName: "write_file",
      outcome: "allowed",
      scope: "once",
    });
    expect(records.find((record) => record.type === "todo")?.todos).toEqual([
      { content: "ship it", status: "completed" },
    ]);
    expect(
      records.find((record) => record.type === "checkpoint"),
    ).toMatchObject({ complete: true });
  });

  it("keeps a completed run when a recording write fails", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([{ text: "still done" }]),
      store,
    );
    const failing = vi
      .spyOn(store, "recordMessage")
      .mockRejectedValue(new Error("disk full"));

    const result = await runOnce(runtime, "hello");

    expect(result.reason).toBe("completed");
    expect(failing).toHaveBeenCalled();
    const records = await readRecords(store.path);
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "completed",
    });
  });

  it("awaits pending writes before the run resolves", async () => {
    const store = await createStore();
    const runtime = await createRuntime(
      new FakeProvider([{ text: "waited" }]),
      store,
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(store, "recordMessage").mockImplementation(() => gate);

    let settled = false;
    const pending = runOnce(runtime, "hello").then((result) => {
      settled = true;
      return result;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);

    release();
    const result = await pending;
    expect(result.reason).toBe("completed");
  });

  it("records the graph lifecycle in the session before the run ends", async () => {
    const store = await createStore();
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([SCAN]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([submitTurn("scanned")]);
    const runtime = await createRuntime(
      new RoutedProvider(parent, subagent),
      store,
    );

    const result = await runOnce(runtime, "delegate");
    expect(result.reason).toBe("completed");

    const records = await readRecords(store.path);
    const delegation = delegationRecords(records);
    expect(delegation.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(delegation.map((record) => record.graphSeq)).toEqual([
      1, 2, 3, 4, 5,
    ]);

    const planId = delegation[0]?.planId;
    expect(planId).toMatch(/^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(delegation[0]).toMatchObject({
      type: "plan_started",
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
    });
    for (const record of delegation) {
      expect(record).toMatchObject({
        recordVersion: 1,
        planId,
        graphAttempt: 1,
      });
      expect(Number.isNaN(Date.parse(String(record.at)))).toBe(false);
    }

    // The record sink is wired to the session queue and flushed with the run.
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "completed",
    });
    const graphFinishedIndex = records.findIndex(
      (record) => record.type === "graph_finished",
    );
    expect(graphFinishedIndex).toBeGreaterThanOrEqual(0);
    expect(graphFinishedIndex).toBeLessThan(records.length - 1);
  });

  it("passes the configured non-git implementer policy to a plan", async () => {
    const store = await createStore();
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([
              {
                id: "change",
                type: "implementer",
                prompt: "Change it.",
                dependsOn: [],
              },
            ]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([submitTurn("changed")]);
    const runtime = await createRuntime(
      new RoutedProvider(parent, subagent),
      store,
      {
        ...config,
        delegation: {
          ...config.delegation,
          nonGitImplementers: "serial-unisolated",
        },
      },
    );

    const result = await runOnce(runtime, "delegate");
    const graph = JSON.parse(
      toolResultFor(result, "call_plan")?.content ?? "{}",
    ) as { status: string; warnings?: string[] };

    expect(graph.status).toBe("completed");
    expect(graph.warnings?.[0]).toContain("non-git workspace opt-in");

    const records = await readRecords(store.path);
    expect(
      records.find((record) => record.type === "plan_started"),
    ).toMatchObject({
      isolationMode: "serial-unisolated",
      isolationSource: "delegation.nonGitImplementers",
    });
  });

  it("writes no delegation records without a session store", async () => {
    const spy = vi.spyOn(SessionStore.prototype, "recordDelegation");
    try {
      const parent = new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_plan",
              name: "task_plan",
              arguments: planArguments([SCAN]),
            },
          ],
        },
        { text: "parent done" },
      ]);
      const subagent = new FakeProvider([submitTurn("scanned")]);
      const runtime = await createRuntime(new RoutedProvider(parent, subagent));

      const result = await runOnce(runtime, "delegate");

      expect(result.reason).toBe("completed");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("fails a graph closed when a delegation append fails", async () => {
    const store = await createStore();
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([SCAN]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([submitTurn("scanned")]);
    const runtime = await createRuntime(
      new RoutedProvider(parent, subagent),
      store,
    );
    const failing = vi
      .spyOn(store, "recordDelegation")
      .mockRejectedValue(new Error("disk full"));

    const result = await runOnce(runtime, "delegate");

    // The parent Run still completes with a tool error for the graph.
    expect(result.reason).toBe("completed");
    expect(failing).toHaveBeenCalledTimes(1);

    const toolResult = toolResultFor(result, "call_plan");
    expect(toolResult?.isError).toBe(true);
    expect(JSON.parse(toolResult?.content ?? "{}")).toMatchObject({
      status: "error",
      code: "session_not_durable",
      planId: expect.stringMatching(/^plan_/),
    });
    const records = await readRecords(store.path);
    expect(records.some((record) => record.type === "plan_started")).toBe(
      false,
    );
    expect(records.some((record) => record.type === "graph_finished")).toBe(
      false,
    );
  });
});

describe("loadRuntime provider execution pipeline", () => {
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

  it("reuses one wrapped provider for same-profile roles and one execution runtime", async () => {
    await configureWorkspaceConfig({
      models: {
        main: {
          baseURL: "https://example.com/v1",
          model: "main-model",
          apiKeyEnv: "TEST_KEY",
        },
      },
      roles: { orchestrator: "main", compact: "main", subagent: "main" },
      permissions: "ask",
    });

    await withTestKey(async () => {
      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
      });

      expect(runtime.executionRuntime).toBeInstanceOf(ProviderExecutionRuntime);
      expect(runtime.provider).toBeInstanceOf(ResilientProvider);
      const wrapped = runtime.provider as ResilientProvider;
      expect(wrapped.runtime).toBe(runtime.executionRuntime);
      expect(wrapped.connection).toBe("main");
      expect(wrapped.policy).toEqual(DEFAULT_PROVIDER_EXECUTION_POLICY);
      expect(wrapped.name).toBe("openai-compatible");
      expect(wrapped.capabilities).toEqual(OPENAI_COMPATIBLE_CAPABILITIES);
      expect(runtime.subagentProvider).toBe(runtime.provider);
    });
  });

  it("shares one execution runtime across different profile connections", async () => {
    await configureWorkspaceConfig({
      models: {
        main: {
          baseURL: "https://example.com/v1",
          model: "main-model",
          apiKeyEnv: "TEST_KEY",
        },
        worker: {
          baseURL: "https://example.com/v2",
          model: "worker-model",
          apiKeyEnv: "TEST_KEY",
        },
      },
      roles: { orchestrator: "main", compact: "worker", subagent: "worker" },
      permissions: "ask",
    });

    await withTestKey(async () => {
      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
      });

      expect(runtime.provider).toBeInstanceOf(ResilientProvider);
      expect(runtime.subagentProvider).toBeInstanceOf(ResilientProvider);
      const mainProvider = runtime.provider as ResilientProvider;
      const workerProvider = runtime.subagentProvider as ResilientProvider;
      expect(mainProvider).not.toBe(workerProvider);
      expect(mainProvider.connection).toBe("main");
      expect(workerProvider.connection).toBe("worker");
      expect(mainProvider.runtime).toBe(runtime.executionRuntime);
      expect(workerProvider.runtime).toBe(runtime.executionRuntime);
      expect(mainProvider.policy).toEqual(DEFAULT_PROVIDER_EXECUTION_POLICY);
      expect(workerProvider.policy).toEqual(DEFAULT_PROVIDER_EXECUTION_POLICY);
    });
  });

  it("wraps the compact-role provider through the shared execution pipeline", async () => {
    await configureWorkspaceConfig({
      models: {
        main: {
          baseURL: "https://example.com/v1",
          model: "main-model",
          apiKeyEnv: "TEST_KEY",
          contextWindow: 10_000,
        },
        worker: {
          baseURL: "https://example.com/v2",
          model: "worker-model",
          apiKeyEnv: "TEST_KEY",
        },
      },
      roles: { orchestrator: "main", compact: "worker", subagent: "main" },
      compaction: { threshold: 0.1, keepMessages: 2 },
      permissions: "ask",
    });
    const summary = {
      goal: "compact through the wrapper",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    let workerCalls = 0;
    const requests = stubOpenAiFetch((body) => {
      if (body.model === "worker-model") {
        workerCalls += 1;
        if (workerCalls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        return openAiTextResponse(JSON.stringify(summary));
      }
      return openAiTextResponse("done");
    });

    try {
      await withTestKey(async () => {
        const runtime = await loadRuntime({
          cwd: workspace,
          persistSession: false,
        });
        const events: AgentEvent[] = [];
        const initialMessages: Message[] = [
          ...Array.from({ length: 4 }, (_, index) => ({
            role: "user" as const,
            parts: [
              {
                type: "text" as const,
                text: `old ${index} ${"x".repeat(1000)}`,
              },
            ],
          })),
          ...Array.from({ length: 4 }, (_, index) => ({
            role: "user" as const,
            parts: [{ type: "text" as const, text: `recent ${index}` }],
          })),
        ];

        const result = await runOnce(runtime, "go", {
          initialMessages,
          onEvent: (event) => events.push(event),
        });

        expect(result.reason).toBe("completed");
        expect(events.some((event) => event.type === "compaction")).toBe(true);
        // The compact role went through the gateway's shared pipeline: one
        // rate-limited attempt retried before the summary; orchestrator calls
        // use the main candidate model.
        expect(workerCalls).toBe(2);
        expect(
          requests.filter((body) => body.model === "worker-model"),
        ).toHaveLength(2);
        expect(requests.some((body) => body.model === "main-model")).toBe(true);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("creates isolated execution state without a shared runtime", async () => {
    const env = { TEST_KEY: "test-secret" };
    const directConfig = makeRuntimeConfig({
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          apiKeyEnv: "TEST_KEY",
        },
      },
      models: { main: profile },
    });
    const first = await new ProviderFactory({
      config: directConfig,
      env,
    }).createProvider("main");
    const second = await new ProviderFactory({
      config: directConfig,
      env,
    }).createProvider("main");

    expect(first).toBeInstanceOf(ResilientProvider);
    expect(second).toBeInstanceOf(ResilientProvider);
    expect(first.runtime).not.toBe(second.runtime);
    expect(first.connection).toBe("main");
    expect(first.policy).toEqual(DEFAULT_PROVIDER_EXECUTION_POLICY);
    expect(first.name).toBe("openai-compatible");
    expect(first.capabilities).toEqual(OPENAI_COMPATIBLE_CAPABILITIES);

    const shared = new ProviderExecutionRuntime();
    const sharedFactory = new ProviderFactory({
      config: directConfig,
      env,
      executionRuntime: shared,
    });
    const sharedFirst = await sharedFactory.createProvider("main");
    const sharedSecond = await sharedFactory.createProvider("main");
    expect(sharedFirst.runtime).toBe(shared);
    expect(sharedSecond.runtime).toBe(shared);
    expect(sharedFirst.connection).toBe("main");
  });
});

describe("loadRuntime canonical provider config", () => {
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

  it("uses canonical connection identity, connection policy, and effective capabilities", async () => {
    await configureWorkspaceConfig({
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          apiKeyEnv: "TEST_KEY",
          headers: { "X-Trace": "1" },
          retry: { maxAttempts: 5 },
          limits: { maxConcurrent: 2, rateLimit: null },
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "main-model",
          capabilityOverrides: { tools: false },
          generation: { topP: 0.5, stop: ["END"] },
        },
        worker: { connection: "primary", model: "worker-model" },
      },
      roles: {
        orchestrator: { candidates: ["main"] },
        subagent: { candidates: ["worker"] },
      },
      permissions: "ask",
    });

    await withTestKey(async () => {
      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: true,
      });
      expect(runtime.profileName).toBe("main");
      expect(runtime.connectionName).toBe("primary");
      expect(runtime.profile.model).toBe("main-model");
      expect(runtime.warnings).toEqual([]);

      const wrapped = runtime.provider as ResilientProvider;
      expect(wrapped).toBeInstanceOf(ResilientProvider);
      expect(wrapped.connection).toBe("primary");
      expect(wrapped.runtime).toBe(runtime.executionRuntime);
      expect(wrapped.policy.retry.maxAttempts).toBe(5);
      expect(wrapped.policy.limits).toEqual({
        maxConcurrent: 2,
        maxQueued: DEFAULT_PROVIDER_EXECUTION_POLICY.limits.maxQueued,
        rateLimit: null,
      });
      expect(wrapped.policy.timeouts).toEqual(
        DEFAULT_PROVIDER_EXECUTION_POLICY.timeouts,
      );
      expect(wrapped.capabilities).toMatchObject({
        streaming: true,
        tools: false,
        inputModalities: { text: true },
      });
      expect(createRunExecutionContext(runtime).generation).toBeUndefined();

      const subagent = runtime.subagentProvider as ResilientProvider;
      expect(subagent).toBeInstanceOf(ResilientProvider);
      expect(subagent).not.toBe(wrapped);
      expect(subagent.connection).toBe("primary");
      expect(subagent.runtime).toBe(runtime.executionRuntime);
      expect(subagent.policy).toEqual(wrapped.policy);
      expect(subagent.capabilities?.tools).toBe(true);

      const records = await readRecords(runtime.sessionStore?.path ?? "");
      expect(records[0]).toMatchObject({
        type: "session_start",
        provider: createProviderIdentity({
          connection: "primary",
          adapter: "openai-compatible",
          model: "main-model",
          capabilities: wrapped.capabilities as NonNullable<
            ResilientProvider["capabilities"]
          >,
        }),
      });
    });
  });

  it("filters role candidates by require while explicit model selection bypasses it", async () => {
    await configureWorkspaceConfig({
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://example.com/v1",
          apiKeyEnv: "TEST_KEY",
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "main-model",
          capabilityOverrides: { tools: false },
        },
        rich: { connection: "primary", model: "rich-model" },
      },
      roles: {
        orchestrator: { candidates: ["main", "rich"], require: ["tools"] },
      },
      permissions: "ask",
    });

    await withTestKey(async () => {
      const roleRuntime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
      });
      expect(roleRuntime.profileName).toBe("rich");
      expect(roleRuntime.profile.model).toBe("rich-model");
      expect(roleRuntime.connectionName).toBe("primary");
      expect(roleRuntime.provider.capabilities?.tools).toBe(true);

      const explicitRuntime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
        modelProfile: "main",
      });
      expect(explicitRuntime.profileName).toBe("main");
      expect(explicitRuntime.profile.model).toBe("main-model");
      expect(explicitRuntime.provider.capabilities?.tools).toBe(false);
    });
  });

  it("surfaces legacy normalization warnings through runtime warnings", async () => {
    await configureWorkspace(profile.model);
    await withTestKey(async () => {
      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
      });
      expect(
        runtime.warnings.some(
          (warning) =>
            warning.includes("legacy_profile_normalized") &&
            warning.includes("models.main"),
        ),
      ).toBe(true);
      expect(runtime.warnings.join("\n")).not.toContain("test-secret");
      expect(runtime.configWarnings).toContainEqual(
        expect.objectContaining({
          code: "legacy_profile_normalized",
          path: "models.main",
        }),
      );
    });
  });
  it("uses an explicitly injected adapter registry and keeps built-ins otherwise", async () => {
    await configureWorkspaceConfig({
      providers: {
        custom: {
          adapter: "acme.runtime",
          baseURL: "https://custom.example/v1",
          apiKeyEnv: "TEST_KEY",
        },
        builtin: {
          adapter: "openai-compatible",
          baseURL: "https://builtin.example/v1",
          apiKeyEnv: "TEST_KEY",
        },
      },
      models: {
        main: { connection: "custom", model: "custom-model" },
      },
      roles: { orchestrator: "main", compact: "main", subagent: "main" },
      permissions: "ask",
    });

    const capabilities = createEmptyCapabilityDescriptor();
    capabilities.streaming = true;
    const adapter = defineProviderAdapter<Record<string, never>>({
      id: "acme.runtime",
      defaultCredentialEnv: "TEST_KEY",
      defaultCapabilities: capabilities,
      validateFields(raw, context) {
        const issues = Object.keys(raw).map((key) => ({
          path: `${context.path}.${key}`,
          message: `Unknown field "${key}".`,
        }));
        return issues.length > 0
          ? { ok: false, issues }
          : { ok: true, value: {} };
      },
      resolveAuth() {
        const bearer = resolveProviderAuthStrategy("bearer");
        if (bearer === undefined) {
          throw new Error("Bearer auth strategy is unavailable.");
        }
        return { ok: true, value: bearer };
      },
      createProvider(input) {
        return new FakeProvider([{ text: "custom runtime" }], {
          name: "acme.runtime",
          capabilities: input.capabilities ?? capabilities,
        });
      },
    });
    const registry = createDefaultProviderRegistry();
    registry.register(adapter);

    await withTestKey(async () => {
      const customRuntime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
        registry,
      });
      expect(customRuntime.registry).toBe(registry);
      expect(customRuntime.providerFactory?.registry).toBe(registry);
      expect(customRuntime.provider.name).toBe("acme.runtime");
      expect(customRuntime.connectionName).toBe("custom");

      await configureWorkspaceConfig({
        providers: {
          builtin: {
            adapter: "openai-compatible",
            baseURL: "https://builtin.example/v1",
            apiKeyEnv: "TEST_KEY",
          },
        },
        models: {
          main: { connection: "builtin", model: "builtin-model" },
        },
        roles: { orchestrator: "main", compact: "main", subagent: "main" },
        permissions: "ask",
      });
      const defaultRuntime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
      });
      expect(defaultRuntime.registry).not.toBe(registry);
      expect(defaultRuntime.registry?.has("openai-compatible")).toBe(true);
      expect(defaultRuntime.provider.name).toBe("openai-compatible");
    });
  });
});

describe("loadRuntime with resume", () => {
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

  it("resumes a pre-Stage-3 legacy provider identity session without force", async () => {
    await configureWorkspace(profile.model);
    const legacyIdentity = createProviderIdentity({
      connection: "main",
      adapter: "openai-compatible",
      model: profile.model,
      capabilities: OPENAI_COMPATIBLE_CAPABILITIES,
    });
    const store = await SessionStore.create(
      path.join(workspace, ".mini-agent", "sessions"),
      {
        model: profile.model,
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: workspace,
        cwd: workspace,
        provider: legacyIdentity,
      },
    );
    await store.recordMessage(textMessage("user", "prior legacy prompt"));

    await withTestKey(async () => {
      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: true,
        resume: store.id,
      });
      expect(runtime.sessionStore?.id).toBe(store.id);
      expect(runtime.warnings.join("\n")).not.toMatch(/mismatch/i);
      expect(runtime.configWarnings).toContainEqual(
        expect.objectContaining({
          code: "legacy_profile_normalized",
          path: "models.main",
        }),
      );
    });
  });

  it("writes formatVersion 2 and provider identity for new sessions and runs", async () => {
    await configureWorkspace(profile.model);
    const expectedIdentity = createProviderIdentity({
      connection: "main",
      adapter: "openai-compatible",
      model: profile.model,
      capabilities: OPENAI_COMPATIBLE_CAPABILITIES,
    });
    stubOpenAiFetch(() => openAiTextResponse("ok"));

    try {
      await withTestKey(async () => {
        const runtime = await loadRuntime({
          cwd: workspace,
          persistSession: true,
        });
        const store = runtime.sessionStore;
        expect(store).toBeDefined();
        if (store === undefined) {
          throw new Error("expected persisted session");
        }

        await runOnce(runtime, "hello");

        const records = await readRecords(store.path);
        expect(records[0]).toMatchObject({
          type: "session_start",
          formatVersion: 2,
          provider: expectedIdentity,
        });
        const runStart = records.find((record) => record.type === "run_start");
        expect(runStart).toMatchObject({
          profile: "main",
          model: profile.model,
          provider: expectedIdentity,
        });
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requires force when the persisted provider identity differs", async () => {
    await configureWorkspace(profile.model);
    const expectedIdentity = createProviderIdentity({
      connection: "main",
      adapter: "openai-compatible",
      model: profile.model,
      capabilities: OPENAI_COMPATIBLE_CAPABILITIES,
    });
    const store = await SessionStore.create(
      path.join(workspace, ".mini-agent", "sessions"),
      {
        model: profile.model,
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: workspace,
        cwd: workspace,
        provider: createProviderIdentity({
          connection: "main",
          adapter: "openai-compatible",
          model: profile.model,
          capabilities: createEmptyCapabilityDescriptor(),
        }),
      },
    );
    await store.recordMessage(textMessage("user", "prior prompt"));

    await withTestKey(async () => {
      await expect(
        loadRuntime({
          cwd: workspace,
          persistSession: true,
          resume: store.id,
        }),
      ).rejects.toThrow(/provider capability fingerprint/);

      const forced = await loadRuntime({
        cwd: workspace,
        persistSession: true,
        resume: store.id,
        force: true,
      });

      expect(forced.sessionStore?.id).toBe(store.id);
      const warnings = forced.warnings.join("\n");
      expect(warnings).toMatch(/despite mismatch/i);
      expect(warnings).toMatch(/provider capability fingerprint/);
      expect(warnings).toContain(expectedIdentity.capabilityFingerprint);
    });
  });

  it("rejects a future session format version even with force", async () => {
    await configureWorkspace(profile.model);
    const sessionDirectory = path.join(workspace, ".mini-agent", "sessions");
    await mkdir(sessionDirectory, { recursive: true });
    const filePath = path.join(sessionDirectory, "future-v3.jsonl");
    const lines = [
      JSON.stringify({
        type: "session_start",
        formatVersion: 3,
        id: "future-v3-id",
        createdAt: "2026-12-16T00:00:00.000Z",
        model: profile.model,
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: workspace,
        cwd: workspace,
      }),
      JSON.stringify({
        type: "message",
        message: textMessage("user", "must not be read"),
      }),
    ];
    await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    await withTestKey(async () => {
      for (const force of [false, true]) {
        await expect(
          loadRuntime({
            cwd: workspace,
            persistSession: true,
            resume: "future-v3-id",
            ...(force ? { force: true } : {}),
          }),
        ).rejects.toThrow(/unsupported session format version 3/i);
      }
    });
  });

  it("loads prior messages and appends a run to the same session", async () => {
    await configureWorkspace(profile.model);
    const store = await createStore();
    await store.recordMessage(textMessage("user", "first prompt"));
    await store.recordMessage(textMessage("assistant", "first answer"));
    const requests = stubOpenAiFetch(() => openAiTextResponse("second answer"));

    try {
      await withTestKey(async () => {
        const runtime = await loadRuntime({
          cwd: workspace,
          persistSession: true,
          resume: store.id,
        });

        expect(runtime.sessionStore?.id).toBe(store.id);
        expect(runtime.initialMessages).toEqual([
          textMessage("user", "first prompt"),
          textMessage("assistant", "first answer"),
        ]);

        const result = await runOnce(runtime, "second prompt", {
          initialMessages: runtime.initialMessages,
        });

        expect(result.reason).toBe("completed");
        expect(openAiChatMessages(requests[0])).toEqual([
          { role: "system", content: expect.stringContaining("mini-agent") },
          { role: "user", content: "first prompt" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second prompt" },
        ]);

        const records = await readRecords(store.path);
        expect(
          records.filter((record) => record.type === "session_start"),
        ).toHaveLength(1);
        expect(records.at(-1)).toMatchObject({
          type: "run_end",
          reason: "completed",
        });
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a model mismatch unless forced", async () => {
    await configureWorkspace("current-model");
    const store = await createStore({ model: "old-model" });

    await withTestKey(async () => {
      await expect(
        loadRuntime({
          cwd: workspace,
          persistSession: true,
          resume: store.id,
        }),
      ).rejects.toThrow(/mismatch/i);

      const forced = await loadRuntime({
        cwd: workspace,
        persistSession: true,
        resume: store.id,
        force: true,
      });

      expect(forced.sessionStore?.id).toBe(store.id);
      expect(forced.warnings.join("\n")).toMatch(/mismatch/i);
    });
  });

  it("resumes the compacted context without calling the compact model", async () => {
    await configureWorkspace(profile.model);
    const store = await createStore();
    const keptPrompt = textMessage("user", "kept prompt");
    const keptAnswer = textMessage("assistant", "kept answer");
    const kept = [keptPrompt, keptAnswer];
    await store.recordMessage(textMessage("user", "old prompt"));
    await store.recordMessage(keptPrompt);
    await store.recordMessage(keptAnswer);
    await store.recordCompaction({
      summary: {
        goal: "finish the feature",
        decisions: ["stay additive"],
        files: ["packages/core/src/loop.ts"],
        pending: ["tests"],
        errors: [],
      },
      coveredCount: 3,
      keptMessages: kept,
    });
    await store.recordMessage(textMessage("user", "after prompt"));

    const compactSpy = vi.spyOn(Compaction.prototype, "compact");
    const requests = stubOpenAiFetch(() => openAiTextResponse("next answer"));

    try {
      await withTestKey(async () => {
        const runtime = await loadRuntime({
          cwd: workspace,
          persistSession: true,
          resume: store.id,
        });

        expect(compactSpy).not.toHaveBeenCalled();
        expect(runtime.initialMessages).toEqual([
          ...kept,
          textMessage("user", "after prompt"),
        ]);
        expect(runtime.initialSystem).toContain("## Compaction summary");
        expect(runtime.initialSystem).toContain("finish the feature");
        expect(runtime.initialSystem ?? "").toContain(runtime.system);

        await runOnce(runtime, "next prompt", {
          initialMessages: runtime.initialMessages,
        });

        expect(openAiChatMessages(requests[0])).toEqual([
          {
            role: "system",
            content: expect.stringContaining("## Compaction summary"),
          },
          { role: "user", content: "kept prompt" },
          { role: "assistant", content: "kept answer" },
          { role: "user", content: "after prompt" },
          { role: "user", content: "next prompt" },
        ]);
        expect(requests).toHaveLength(1);
      });
    } finally {
      compactSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
