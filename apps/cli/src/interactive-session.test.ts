import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentRunResult,
  ApprovalRuleStore,
  CheckpointManager,
  Compaction,
  createEmptyCapabilityDescriptor,
  createPermissionPolicy,
  createProviderIdentity,
  type LLMProvider,
  type Message,
  SessionStore,
  type Usage,
} from "@mini-agent/core";
import {
  createProviderCredentialService,
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  FakeProvider,
  type ModelProfile,
  type ProviderCredentialService,
  ProviderExecutionRuntime,
  ProviderKeychainError,
  ResilientProvider,
} from "@mini-agent/providers";
import { FakeProviderKeychainBackend } from "@mini-agent/providers/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig } from "./config.js";
import {
  createInteractiveSession,
  replaceSystemPromptBase,
  type SessionContext,
  sessionContextAfterRun,
} from "./interactive-session.js";
import type { Runtime } from "./runtime.js";
import { parseSlashCommand, type SlashCommand } from "./slash.js";
import { makeLegacyRuntimeConfig } from "./test-support.js";

const mainProfile: ModelProfile = {
  connection: "main",
  model: "main-model",
};

const cheapProfile: ModelProfile = {
  connection: "cheap",
  model: "cheap-model",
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

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  const base = makeLegacyRuntimeConfig(
    {
      main: {
        baseURL: "https://example.com/v1",
        model: "main-model",
        apiKeyEnv: "INTERACTIVE_TEST_KEY",
      },
      cheap: {
        baseURL: "https://example.com/v2",
        model: "cheap-model",
        apiKeyEnv: "INTERACTIVE_TEST_KEY",
      },
    },
    {},
    {
      maxSteps: 5,
      permissions: "plan",
      compaction: { threshold: 0.8, keepMessages: 2 },
      subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
    },
  );
  return { ...base, ...overrides };
}

interface RuntimeOptions {
  provider: LLMProvider;
  config?: RuntimeConfig;
  profileName?: string;
  sessionStore?: SessionStore;
  compaction?: Compaction;
  initialMessages?: Message[];
  initialSystem?: string;
  credentialService?: ProviderCredentialService;
}

async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const config = options.config ?? makeConfig();
  const profileName = options.profileName ?? "main";
  const profile = config.models[profileName] ?? mainProfile;
  const credentialService =
    options.credentialService ??
    createProviderCredentialService({
      env: process.env,
      keychainBackend: new FakeProviderKeychainBackend(),
    });

  return {
    cwd: workspace,
    config,
    profileName,
    profile,
    provider: options.provider,
    credentialService,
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

async function createStore(meta?: {
  model?: string;
  profile?: string;
  workspaceRoot?: string;
}): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model: meta?.model ?? mainProfile.model,
    profile: meta?.profile ?? "main",
    permissionMode: "plan",
    workspaceRoot: meta?.workspaceRoot ?? workspace,
    cwd: workspace,
  });
}

async function readRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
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
      "cheap",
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

  it("switches models through the runtime execution pipeline by default", async () => {
    const runtime = await createRuntime({ provider: new FakeProvider([]) });
    const executionRuntime = new ProviderExecutionRuntime();
    runtime.executionRuntime = executionRuntime;
    const previousKey = process.env.INTERACTIVE_TEST_KEY;
    process.env.INTERACTIVE_TEST_KEY = "test-key";
    try {
      const session = createInteractiveSession({ runtime });
      const result = await session.executeCommand(command("/model cheap"));

      expect(result.messages[0]).toBe("model: cheap (cheap-model).");
      expect(runtime.provider).toBeInstanceOf(ResilientProvider);
      const wrapped = runtime.provider as ResilientProvider;
      expect(wrapped.runtime).toBe(executionRuntime);
      expect(wrapped.connection).toBe("cheap");
      expect(wrapped.policy).toEqual(DEFAULT_PROVIDER_EXECUTION_POLICY);
      expect(wrapped.name).toBe("openai-compatible");
    } finally {
      if (previousKey === undefined) {
        delete process.env.INTERACTIVE_TEST_KEY;
      } else {
        process.env.INTERACTIVE_TEST_KEY = previousKey;
      }
    }
  });

  it("reports model switch credential failures without changing state", async () => {
    const runtime = await createRuntime({ provider: new FakeProvider([]) });
    const previousKey = process.env.INTERACTIVE_TEST_KEY;
    delete process.env.INTERACTIVE_TEST_KEY;
    try {
      const session = createInteractiveSession({ runtime });
      const result = await session.executeCommand(command("/model cheap"));
      expect(result.messages[0]).toContain("INTERACTIVE_TEST_KEY");
      expect(result.messages[0]).toMatch(/model:/);
      expect(session.snapshot().profileName).toBe("main");
      expect(runtime.profileName).toBe("main");
      expect(runtime.profile.model).toBe("main-model");
    } finally {
      if (previousKey !== undefined) {
        process.env.INTERACTIVE_TEST_KEY = previousKey;
      }
    }
  });

  it("switches models through the credential service without leaking secrets", async () => {
    const backend = new FakeProviderKeychainBackend({
      credentials: { cheap: "keychain-secret" },
    });
    const runtime = await createRuntime({ provider: new FakeProvider([]) });
    runtime.credentialService = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });
    const executionRuntime = new ProviderExecutionRuntime();
    runtime.executionRuntime = executionRuntime;
    const session = createInteractiveSession({ runtime });

    const switched = await session.executeCommand(command("/model cheap"));
    expect(switched.messages[0]).toBe("model: cheap (cheap-model).");
    expect(backend.calls).toEqual([{ operation: "get", account: "cheap" }]);
    const switchedProvider = runtime.provider as ResilientProvider;
    expect(switchedProvider.connection).toBe("cheap");
    expect(switchedProvider.runtime).toBe(executionRuntime);

    const secret = "sk-live-secret-1234567890";
    const failingRuntime = await createRuntime({
      provider: new FakeProvider([]),
    });
    failingRuntime.credentialService = createProviderCredentialService({
      env: {},
      keychainBackend: new FakeProviderKeychainBackend({
        failure: new ProviderKeychainError(
          "failed",
          `Keychain failed with ${secret}.`,
        ),
      }),
    });
    const failingSession = createInteractiveSession({
      runtime: failingRuntime,
    });
    const failed = await failingSession.executeCommand(command("/model cheap"));
    expect(failed.messages[0]).toContain("model:");
    expect(failed.messages[0]).not.toContain(secret);
    expect(failed.messages[0]).toMatch(/OS keychain lookup failed/i);
    expect(failingRuntime.profileName).toBe("main");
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
    const summary = {
      goal: "finish",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    const compaction = new Compaction({
      provider: new FakeProvider([
        { text: JSON.stringify(summary), delayMs: 200 },
      ]),
      model: "compact-model",
      keepMessages: 1,
    });
    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      compaction,
      initialMessages: Array.from({ length: 3 }, (_, index) =>
        textMessage("user", `message ${index}`),
      ),
    });
    const session = createInteractiveSession({ runtime });

    const inFlight = session.executeCommand(command("/compact"));
    await delay(0);

    const submitted = await session.submit("go", {
      signal: new AbortController().signal,
    });
    expect(submitted).toEqual({ kind: "ignored" });
    expect(session.snapshot().commandBusy).toBe(true);

    await inFlight;
    expect(session.snapshot().commandBusy).toBe(false);
  });
});

describe("interactive Session resume", () => {
  it("lists recent sessions and reports when there are none", async () => {
    const emptyRuntime = await createRuntime({
      provider: new FakeProvider([]),
    });
    const emptySession = createInteractiveSession({ runtime: emptyRuntime });

    const none = await emptySession.executeCommand(command("/resume"));
    expect(none).toEqual({
      handled: true,
      ignored: false,
      messages: ["Recent sessions: (none)"],
    });

    const store = await createStore();
    await store.recordMessage(textMessage("user", "prior prompt"));
    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: store,
    });
    const session = createInteractiveSession({ runtime });

    const listed = await session.executeCommand(command("/resume"));
    expect(listed.handled).toBe(true);
    expect(listed.messages[0]).toContain("Recent sessions:");
    expect(listed.messages[0]).toContain(store.id.slice(0, 8));
    expect(listed.rebuildTranscript).toBeUndefined();
  });

  it("loads a session by id, replaces the context, and rebinds the recorder", async () => {
    const loadedUsage: Usage = {
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
    };
    const currentStore = await createStore();
    const loadedStore = await createStore();
    await loadedStore.recordMessage(textMessage("user", "prior prompt"));
    await loadedStore.recordMessage(textMessage("assistant", "prior answer"));
    await loadedStore.recordUsage(loadedUsage);

    const provider = new FakeProvider([{ text: "continued answer" }]);
    const runtime = await createRuntime({
      provider,
      sessionStore: currentStore,
    });
    const session = createInteractiveSession({ runtime });

    const resumed = await session.executeCommand(
      command(`/resume ${loadedStore.id}`),
    );

    expect(resumed.messages[0]).toBe(
      `resumed session ${loadedStore.id.slice(0, 8)} (2 message(s)).`,
    );
    expect(resumed.rebuildTranscript).toBe(true);
    expect(session.context().messages).toEqual([
      textMessage("user", "prior prompt"),
      textMessage("assistant", "prior answer"),
    ]);
    expect(session.snapshot()).toMatchObject({
      sessionId: loadedStore.id,
      usage: loadedUsage,
    });
    expect(runtime.sessionStore?.id).toBe(loadedStore.id);
    expect(runtime.initialSystem).toBe(runtime.system);

    await session.run("continue", {
      signal: new AbortController().signal,
    });
    await session.flush();

    expect(provider.requests[0]?.messages).toEqual([
      textMessage("user", "prior prompt"),
      textMessage("assistant", "prior answer"),
      textMessage("user", "continue"),
    ]);
    const records = await readRecords(loadedStore.path);
    expect(
      records.filter((record) => record.type === "message").length,
    ).toBeGreaterThanOrEqual(4);
    expect(records.some((record) => record.type === "run_start")).toBe(true);
  });

  it("loads a session from a path containing spaces", async () => {
    const currentStore = await createStore();
    const target = await createStore();
    await target.recordMessage(textMessage("user", "prior prompt"));

    const spacedDirectory = path.join(workspace, "my sessions");
    await mkdir(spacedDirectory, { recursive: true });
    const spacedPath = path.join(spacedDirectory, "prior.jsonl");
    await writeFile(spacedPath, await readFile(target.path, "utf8"));

    const provider = new FakeProvider([{ text: "continued answer" }]);
    const runtime = await createRuntime({
      provider,
      sessionStore: currentStore,
    });
    const session = createInteractiveSession({ runtime });

    const resumed = await session.executeCommand(
      command('/resume "my sessions/prior.jsonl"'),
    );

    expect(resumed.rebuildTranscript).toBe(true);
    expect(runtime.sessionStore?.path).toBe(spacedPath);
    expect(session.context().messages).toEqual([
      textMessage("user", "prior prompt"),
    ]);

    await session.run("continue", {
      signal: new AbortController().signal,
    });
    expect(provider.requests[0]?.messages).toEqual([
      textMessage("user", "prior prompt"),
      textMessage("user", "continue"),
    ]);
  });

  it("refuses a model mismatch and changes nothing", async () => {
    const currentStore = await createStore();
    const mismatchedStore = await createStore({ model: "other-model" });
    await mismatchedStore.recordMessage(textMessage("user", "should not load"));

    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: currentStore,
    });
    const session = createInteractiveSession({ runtime });
    const before = session.context();

    const resumed = await session.executeCommand(
      command(`/resume ${mismatchedStore.id}`),
    );

    expect(resumed.messages[0]).toContain("resume:");
    expect(resumed.messages[0]).toContain("mismatch");
    expect(resumed.rebuildTranscript).toBeUndefined();
    expect(session.context()).toBe(before);
    expect(session.snapshot().sessionId).toBe(currentStore.id);
    expect(runtime.sessionStore?.id).toBe(currentStore.id);
  });

  it("refuses a profile mismatch and changes nothing", async () => {
    const currentStore = await createStore();
    const mismatchedStore = await createStore({ profile: "cheap" });
    await mismatchedStore.recordMessage(textMessage("user", "should not load"));

    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: currentStore,
    });
    const session = createInteractiveSession({ runtime });
    const before = session.context();

    const resumed = await session.executeCommand(
      command(`/resume ${mismatchedStore.id}`),
    );

    expect(resumed.messages[0]).toContain("resume:");
    expect(resumed.messages[0]).toContain("mismatch");
    expect(session.context()).toBe(before);
    expect(runtime.sessionStore?.id).toBe(currentStore.id);
  });

  it("refuses a workspace mismatch and changes nothing", async () => {
    const currentStore = await createStore();
    const otherStore = await createStore({
      workspaceRoot: path.join(workspace, "other-workspace"),
    });
    await otherStore.recordMessage(textMessage("user", "should not load"));

    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: currentStore,
    });
    const session = createInteractiveSession({ runtime });

    const resumed = await session.executeCommand(
      command(`/resume ${otherStore.id}`),
    );

    expect(resumed.messages[0]).toContain("resume:");
    expect(resumed.messages[0]).toContain("workspace");
    expect(resumed.rebuildTranscript).toBeUndefined();
    expect(session.snapshot().sessionId).toBe(currentStore.id);
    expect(runtime.sessionStore?.id).toBe(currentStore.id);
  });

  it("refuses a provider identity mismatch and changes nothing", async () => {
    const currentStore = await createStore();
    const capabilities = createEmptyCapabilityDescriptor();
    capabilities.streaming = true;
    const mismatchedStore = await SessionStore.create(sessions, {
      model: mainProfile.model,
      profile: "main",
      permissionMode: "plan",
      workspaceRoot: workspace,
      cwd: workspace,
      provider: createProviderIdentity({
        connection: "main",
        adapter: "fake",
        model: mainProfile.model,
        capabilities,
      }),
    });
    await mismatchedStore.recordMessage(textMessage("user", "should not load"));

    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: currentStore,
    });
    const session = createInteractiveSession({ runtime });
    const before = session.context();

    const resumed = await session.executeCommand(
      command(`/resume ${mismatchedStore.id}`),
    );

    expect(resumed.messages[0]).toContain("resume:");
    expect(resumed.messages[0]).toContain("provider capability fingerprint");
    expect(resumed.rebuildTranscript).toBeUndefined();
    expect(session.context()).toBe(before);
    expect(session.snapshot().sessionId).toBe(currentStore.id);
    expect(runtime.sessionStore?.id).toBe(currentStore.id);
  });

  it("lists a future format session with its warning", async () => {
    await mkdir(sessions, { recursive: true });
    const futurePath = path.join(sessions, "future.jsonl");
    await writeFile(
      futurePath,
      `${JSON.stringify({
        type: "session_start",
        formatVersion: 3,
        id: "future-session-id",
        createdAt: "2026-12-16T00:00:00.000Z",
        model: mainProfile.model,
        profile: "main",
        workspaceRoot: workspace,
      })}\n`,
      "utf8",
    );
    const runtime = await createRuntime({ provider: new FakeProvider([]) });
    const session = createInteractiveSession({ runtime });

    const listed = await session.executeCommand(command("/resume"));

    expect(listed.messages[0]).toContain("Recent sessions:");
    expect(listed.messages[0]).toContain("future-s");
    expect(listed.messages[0]).toContain(
      "Unsupported session format version 3",
    );
  });
});

describe("interactive Session compaction", () => {
  const summary = {
    goal: "finish",
    decisions: [],
    files: [],
    pending: [],
    errors: [],
  };

  it("compacts, records the event, and continues from kept messages", async () => {
    const compactUsage: Usage = {
      inputTokens: 5,
      outputTokens: 4,
      totalTokens: 9,
    };
    const compactProvider = new FakeProvider([
      { text: JSON.stringify(summary), usage: compactUsage },
    ]);
    const compaction = new Compaction({
      provider: compactProvider,
      model: "compact-model",
      contextWindow: 1000,
      threshold: 0.8,
      keepMessages: 2,
    });
    const initialMessages: Message[] = Array.from({ length: 5 }, (_, index) =>
      textMessage("user", `message ${index}`),
    );
    const provider = new FakeProvider([{ text: "answer after compact" }]);
    const store = await createStore();
    const runtime = await createRuntime({
      provider,
      sessionStore: store,
      compaction,
      initialMessages,
    });
    const session = createInteractiveSession({ runtime });
    const statuses: string[] = [];
    session.subscribe((snapshot) => statuses.push(snapshot.status));

    const result = await session.executeCommand(command("/compact"));

    expect(result.messages[0]).toBe(
      "compact: summarized 3 message(s), kept 2; in 5 out 4 tokens.",
    );
    expect(statuses).toContain("compacting");
    expect(session.context().messages).toEqual([
      textMessage("user", "message 3"),
      textMessage("user", "message 4"),
    ]);
    expect(session.context().system).toContain("## Compaction summary");
    expect(session.context().system).toContain("Goal: finish");
    expect(runtime.initialSystem).toBe(session.context().system);
    expect(session.snapshot()).toMatchObject({
      status: "ready",
      usage: compactUsage,
    });

    const records = await readRecords(store.path);
    const event = records.find((record) => record.type === "compaction");
    expect(event).toMatchObject({ coveredCount: 3, summary });
    expect(event?.keptMessages).toHaveLength(2);

    await session.run("continue", {
      signal: new AbortController().signal,
    });
    expect(provider.requests[0]?.messages).toEqual([
      textMessage("user", "message 3"),
      textMessage("user", "message 4"),
      textMessage("user", "continue"),
    ]);
  });

  it("reports when there is nothing to compact", async () => {
    const compactProvider = new FakeProvider([]);
    const compaction = new Compaction({
      provider: compactProvider,
      model: "compact-model",
      keepMessages: 6,
    });
    const store = await createStore();
    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: store,
      compaction,
      initialMessages: [textMessage("user", "only one")],
    });
    const session = createInteractiveSession({ runtime });

    const result = await session.executeCommand(command("/compact"));

    expect(result.messages).toEqual(["compact: nothing to compact."]);
    expect(result.rebuildTranscript).toBeUndefined();
    expect(compactProvider.requests).toHaveLength(0);
    expect(session.context().messages).toEqual([
      textMessage("user", "only one"),
    ]);
    const records = await readRecords(store.path);
    expect(records.some((record) => record.type === "compaction")).toBe(false);
  });

  it("reports a failed compaction and keeps the context", async () => {
    const compaction = new Compaction({
      provider: new FakeProvider([
        { error: { message: "summary exploded", retryable: false } },
      ]),
      model: "compact-model",
      keepMessages: 2,
    });
    const initialMessages: Message[] = Array.from({ length: 4 }, (_, index) =>
      textMessage("user", `message ${index}`),
    );
    const store = await createStore();
    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: store,
      compaction,
      initialMessages,
    });
    const session = createInteractiveSession({ runtime });

    const result = await session.executeCommand(command("/compact"));

    expect(result.messages[0]).toContain("compact failed:");
    expect(result.messages[0]).toContain("summary exploded");
    expect(session.context().messages).toEqual(initialMessages);
    expect(session.snapshot().status).toBe("ready");
    const records = await readRecords(store.path);
    expect(records.some((record) => record.type === "compaction")).toBe(false);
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
