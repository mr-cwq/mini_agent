import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentRunResult,
  ApprovalRuleStore,
  CheckpointManager,
  Compaction,
  createPermissionPolicy,
  type LLMProvider,
  type Message,
  type MiniAgentConfig,
  type ModelProfile,
  SessionStore,
  type Usage,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInteractiveSession,
  replaceSystemPromptBase,
  type SessionContext,
  sessionContextAfterRun,
} from "./interactive-session.js";
import type { Runtime } from "./runtime.js";
import { parseSlashCommand, type SlashCommand } from "./slash.js";

const mainProfile: ModelProfile = {
  provider: "openai-compatible",
  baseURL: "https://example.com/v1",
  model: "main-model",
  apiKeyEnv: "INTERACTIVE_TEST_KEY",
};

const cheapProfile: ModelProfile = {
  provider: "openai-compatible",
  baseURL: "https://example.com/v2",
  model: "cheap-model",
  apiKeyEnv: "INTERACTIVE_TEST_KEY",
};

let workspace: string;
let sessions: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-session-"));
  sessions = path.join(workspace, ".mini-agent", "sessions");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function makeConfig(overrides: Partial<MiniAgentConfig> = {}): MiniAgentConfig {
  return {
    models: { main: mainProfile, cheap: cheapProfile },
    roles: {},
    maxSteps: 5,
    permissions: "plan",
    compaction: { threshold: 0.8, keepMessages: 2 },
    subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
    ...overrides,
  };
}

interface RuntimeOptions {
  provider: LLMProvider;
  config?: MiniAgentConfig;
  profileName?: string;
  sessionStore?: SessionStore;
  compaction?: Compaction;
  initialMessages?: Message[];
  initialSystem?: string;
}

async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const config = options.config ?? makeConfig();
  const profileName = options.profileName ?? "main";
  const profile = config.models[profileName] ?? mainProfile;

  return {
    cwd: workspace,
    config,
    profileName,
    profile,
    provider: options.provider,
    permissions: createPermissionPolicy({ mode: config.permissions }),
    system: "base system",
    approvalRules: await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    ),
    checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
    sessionDirectory: sessions,
    ...(options.sessionStore === undefined
      ? {}
      : { sessionStore: options.sessionStore }),
    ...(options.compaction === undefined
      ? {}
      : { compaction: options.compaction }),
    ...(options.initialMessages === undefined
      ? {}
      : { initialMessages: options.initialMessages }),
    ...(options.initialSystem === undefined
      ? {}
      : { initialSystem: options.initialSystem }),
    warnings: [],
  };
}

async function createStore(): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model: mainProfile.model,
    profile: "main",
    permissionMode: "plan",
    workspaceRoot: workspace,
    cwd: workspace,
  });
}

function command(input: string): SlashCommand {
  const parsed = parseSlashCommand(input);
  if (!parsed) {
    throw new Error(`Not a slash command: ${input}`);
  }
  return parsed;
}

function textMessage(role: "user" | "assistant", text: string): Message {
  return { role, parts: [{ type: "text", text }] };
}

function delay(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

describe("interactive Session commands", () => {
  it("shows help and unknown-command help without starting a run", async () => {
    const provider = new FakeProvider([]);
    const runtime = await createRuntime({ provider });
    const session = createInteractiveSession({ runtime });

    const help = await session.executeCommand(command("/help"));
    expect(help).toMatchObject({ handled: true, ignored: false });
    expect(help.messages[0]).toContain("Slash commands:");
    expect(help.messages[0]).toContain("/resume");

    const unknown = await session.executeCommand(command("/wat"));
    expect(unknown.messages[0]).toContain("Unknown command /wat.");
    expect(unknown.messages[0]).toContain("Slash commands:");
    expect(provider.requests).toHaveLength(0);
  });

  it("switches only the orchestrator profile and follows its context window", async () => {
    const initialProvider = new FakeProvider([{ text: "initial" }]);
    const nextProvider = new FakeProvider([{ text: "after switch" }]);
    const subagentProvider = new FakeProvider([]);
    const compactProvider = new FakeProvider([]);
    const compaction = new Compaction({
      provider: compactProvider,
      model: "compact-model",
      keepMessages: 2,
    });
    const config = makeConfig({
      models: {
        main: mainProfile,
        cheap: { ...cheapProfile, contextWindow: 2_000 },
      },
    });
    const runtime = {
      ...(await createRuntime({
        provider: initialProvider,
        config,
        compaction,
      })),
      subagentProvider,
    };
    const createProvider = vi.fn(() => nextProvider);
    const session = createInteractiveSession({ runtime, createProvider });

    const result = await session.executeCommand(command("/model cheap"));

    expect(result.messages[0]).toBe("model: cheap (cheap-model).");
    expect(createProvider).toHaveBeenCalledWith(
      expect.objectContaining({ model: "cheap-model" }),
    );
    expect(runtime.profileName).toBe("cheap");
    expect(runtime.profile.model).toBe("cheap-model");
    expect(runtime.provider).toBe(nextProvider);
    expect(runtime.subagentProvider).toBe(subagentProvider);
    expect(runtime.compaction).not.toBe(compaction);
    expect(runtime.compaction?.contextWindow).toBe(2_000);
    expect(runtime.compaction?.keepMessages).toBe(2);
    expect(session.snapshot()).toMatchObject({
      profileName: "cheap",
      profile: expect.objectContaining({ model: "cheap-model" }),
    });

    await session.run("go", { signal: new AbortController().signal });
    expect(nextProvider.requests).toHaveLength(1);
    expect(initialProvider.requests).toHaveLength(0);
  });

  it("lists profiles and reports unknown profiles without changing state", async () => {
    const runtime = await createRuntime({ provider: new FakeProvider([]) });
    const session = createInteractiveSession({ runtime });

    const listed = await session.executeCommand(command("/model"));
    expect(listed.messages[0]).toBe(
      "Model profiles: main, cheap (current: main).",
    );

    const missing = await session.executeCommand(command("/model missing"));
    expect(missing.messages[0]).toContain('Unknown model profile "missing"');
    expect(session.snapshot().profileName).toBe("main");
    expect(runtime.profileName).toBe("main");
  });

  it("rebuilds the system prompt for a permission mode and keeps the summary", async () => {
    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      initialSystem: "old base\n\n## Compaction summary\nGoal: keep me",
    });
    const session = createInteractiveSession({ runtime });

    const listed = await session.executeCommand(command("/permissions"));
    expect(listed.messages[0]).toBe(
      "Permission mode: plan. Choices: plan, ask, auto.",
    );

    const switched = await session.executeCommand(command("/permissions auto"));
    expect(switched.messages[0]).toBe("permissions: auto.");
    expect(session.snapshot().mode).toBe("auto");
    expect(runtime.permissions.mode).toBe("auto");
    expect(runtime.config.permissions).toBe("auto");
    expect(runtime.system).toContain("Permission mode: auto");
    expect(runtime.system).toContain("## Compaction summary");
    expect(runtime.system).toContain("Goal: keep me");
    expect(runtime.initialSystem).toBe(runtime.system);

    const invalid = await session.executeCommand(command("/permissions nope"));
    expect(invalid.messages[0]).toContain('unknown mode "nope"');
    expect(session.snapshot().mode).toBe("auto");
    expect(runtime.permissions.mode).toBe("auto");
  });

  it("gates commands while a run is active", async () => {
    const provider = new FakeProvider([{ text: "late", delayMs: 10_000 }]);
    const runtime = await createRuntime({ provider });
    const session = createInteractiveSession({ runtime });
    const controller = new AbortController();

    const running = session.run("hello", { signal: controller.signal });
    await waitFor(() => provider.requests.length === 1, "the run to start");

    const ignored = await session.executeCommand(command("/help"));
    expect(ignored).toEqual({
      handled: false,
      ignored: true,
      messages: [],
    });

    const submitted = await session.submit("/help", {
      signal: controller.signal,
    });
    expect(submitted).toEqual({ kind: "ignored" });

    controller.abort();
    await running;
    expect(session.snapshot().running).toBe(false);
  });

  it("gates prompts while a command is in flight", async () => {
    const runtime = await createRuntime({ provider: new FakeProvider([]) });
    const session = createInteractiveSession({ runtime });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const inFlight = session.executeCommand(command("/compact"), {
      onDeferredCommand: () => gate,
    });
    await delay(0);

    const submitted = await session.submit("go", {
      signal: new AbortController().signal,
    });
    expect(submitted).toEqual({ kind: "ignored" });
    expect(session.snapshot().commandBusy).toBe(true);

    release();
    await inFlight;
    expect(session.snapshot().commandBusy).toBe(false);
  });
});

describe("interactive Session status and runs", () => {
  it("reports session, profile, mode, usage, and status from one snapshot", async () => {
    const usage: Usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
    const provider = new FakeProvider([{ text: "answer", usage }]);
    const store = await createStore();
    const runtime = await createRuntime({ provider, sessionStore: store });
    const session = createInteractiveSession({ runtime });

    expect(session.snapshot()).toMatchObject({
      sessionId: store.id,
      profileName: "main",
      mode: "plan",
      status: "ready",
      running: false,
      commandBusy: false,
    });
    expect(session.snapshot().usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });

    const snapshots: ReturnType<typeof session.snapshot>[] = [];
    session.subscribe((snapshot) => snapshots.push(snapshot));

    const result = await session.run("hi", {
      signal: new AbortController().signal,
    });

    expect(result.reason).toBe("completed");
    expect(snapshots.some((snapshot) => snapshot.running)).toBe(true);
    expect(snapshots.some((snapshot) => snapshot.status === "running")).toBe(
      true,
    );
    expect(session.snapshot()).toMatchObject({
      sessionId: store.id,
      profileName: "main",
      mode: "plan",
      status: "completed",
      running: false,
      usage,
    });
  });

  it("carries completed context across runs and drops cancelled context", async () => {
    const provider = new FakeProvider([
      { text: "first" },
      { text: "second" },
      { text: "late", delayMs: 10_000 },
      { text: "after" },
    ]);
    const runtime = await createRuntime({ provider });
    const session = createInteractiveSession({ runtime });
    const controller = new AbortController();

    await session.run("one", { signal: new AbortController().signal });
    await session.run("two", { signal: new AbortController().signal });
    expect(provider.requests[1]?.messages).toEqual([
      textMessage("user", "one"),
      textMessage("assistant", "first"),
      textMessage("user", "two"),
    ]);

    const cancelled = session.run("three", { signal: controller.signal });
    await waitFor(
      () => provider.requests.length === 3,
      "the cancelled run to start",
    );
    controller.abort();
    expect((await cancelled).reason).toBe("cancelled");
    expect(session.snapshot().status).toBe("cancelled");

    await session.run("four", { signal: new AbortController().signal });
    expect(provider.requests[3]?.messages).toEqual([
      textMessage("user", "one"),
      textMessage("assistant", "first"),
      textMessage("user", "two"),
      textMessage("assistant", "second"),
      textMessage("user", "four"),
    ]);
  });

  it("flushes recorded run facts through the Run interface", async () => {
    const provider = new FakeProvider([{ text: "recorded" }]);
    const store = await createStore();
    const runtime = await createRuntime({ provider, sessionStore: store });
    const session = createInteractiveSession({ runtime });

    await session.run("hi", { signal: new AbortController().signal });
    await session.flush();

    const records = (await readFile(store.path, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string });
    expect(records.map((record) => record.type)).toEqual([
      "session_start",
      "run_start",
      "message",
      "usage",
      "message",
      "run_end",
    ]);
  });
});

describe("session context helpers", () => {
  const previous: SessionContext = {
    messages: [
      { role: "user", parts: [{ type: "text", text: "first" }] },
      { role: "assistant", parts: [{ type: "text", text: "answer" }] },
    ],
    system: "base system",
  };
  const usage: Usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

  it("commits the messages and system of a completed run", () => {
    const messages: Message[] = [
      ...previous.messages,
      { role: "user", parts: [{ type: "text", text: "second" }] },
    ];
    const result: AgentRunResult = {
      messages,
      reason: "completed",
      usage,
      system: "compacted system",
    };

    expect(sessionContextAfterRun(previous, result)).toEqual({
      messages,
      system: "compacted system",
    });
  });

  it("keeps the previous conversation when a run is cancelled", () => {
    const result: AgentRunResult = {
      messages: [
        ...previous.messages,
        { role: "user", parts: [{ type: "text", text: "partial" }] },
      ],
      reason: "cancelled",
      usage,
    };

    expect(sessionContextAfterRun(previous, result)).toBe(previous);
  });

  it("keeps the previous conversation when a run stops at max steps", () => {
    const result: AgentRunResult = {
      messages: [
        ...previous.messages,
        { role: "user", parts: [{ type: "text", text: "partial" }] },
      ],
      reason: "max_steps",
      usage,
    };

    expect(sessionContextAfterRun(previous, result)).toBe(previous);
  });

  it("replaces a base prompt without inventing a summary", () => {
    expect(replaceSystemPromptBase("old base", "new base")).toBe("new base");
    expect(replaceSystemPromptBase(undefined, "new base")).toBe("new base");
  });

  it("keeps an existing compaction summary below the new base", () => {
    expect(
      replaceSystemPromptBase(
        "old base\n\n## Compaction summary\nGoal: keep me",
        "new base",
      ),
    ).toBe("new base\n\n## Compaction summary\nGoal: keep me");
  });
});
