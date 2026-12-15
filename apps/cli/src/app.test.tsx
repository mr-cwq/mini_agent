import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApprovalRuleStore,
  CheckpointManager,
  Compaction,
  createPermissionPolicy,
  type LLMProvider,
  type Message,
  type MiniAgentConfig,
  type ModelProfile,
  SessionStore,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "./runtime.js";
import { App } from "./tui.js";

const mainProfile: ModelProfile = {
  provider: "openai-compatible",
  baseURL: "https://example.com/v1",
  model: "main-model",
  apiKeyEnv: "APP_TEST_KEY",
};

const cheapProfile: ModelProfile = {
  provider: "openai-compatible",
  baseURL: "https://example.com/v2",
  model: "cheap-model",
  apiKeyEnv: "APP_TEST_KEY",
};

let workspace: string;
let sessions: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-app-"));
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

async function createStore(meta?: {
  model?: string;
  profile?: string;
}): Promise<SessionStore> {
  return SessionStore.create(sessions, {
    model: meta?.model ?? mainProfile.model,
    profile: meta?.profile ?? "main",
    permissionMode: "plan",
    workspaceRoot: workspace,
    cwd: workspace,
  });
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
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  const frame = instance ? output(instance) : "";
  throw new Error(`Timed out waiting for ${description}.\n${frame}`);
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

async function waitForFrame(instance: Instance, needle: string): Promise<void> {
  await waitFor(
    () => (instance.lastFrame() ?? "").includes(needle),
    `frame to contain "${needle}"`,
    instance,
  );
}

async function submitInput(instance: Instance, text: string): Promise<void> {
  instance.stdin.write(text);
  await delay();
  instance.stdin.write("\r");
  await delay();
}

async function readRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForRunEnd(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const records = await readRecords(filePath);
    if (records.some((record) => record.type === "run_end")) {
      return records;
    }
    await delay(10);
  }
  throw new Error("Timed out waiting for a run_end record.");
}

function textMessage(role: "user" | "assistant", text: string): Message {
  return { role, parts: [{ type: "text", text }] };
}

describe("App slash commands", () => {
  it("ignores slash commands while a run is active", async () => {
    const provider = new FakeProvider([{ text: "late", delayMs: 10_000 }]);
    const runtime = await createRuntime({ provider });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "hello");
    await waitFor(
      () => provider.requests.length === 1,
      "the run to start",
      instance,
    );

    await submitInput(instance, "/help");
    await delay(25);

    expect(output(instance)).not.toContain("Slash commands:");
    expect(provider.requests).toHaveLength(1);

    instance.stdin.write("\u0003");
    await waitForOutput(instance, "cancelled");
    instance.unmount();
  });

  it("shows help for /help and for unknown commands without starting a run", async () => {
    const provider = new FakeProvider([{ text: "unused" }]);
    const runtime = await createRuntime({ provider });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/help");
    await waitForOutput(instance, "Slash commands:");
    expect(output(instance)).toContain("/resume");

    await submitInput(instance, "/wat");
    await waitForOutput(instance, "Unknown command /wat.");
    expect(provider.requests).toHaveLength(0);
    instance.unmount();
  });

  it("switches the orchestrator profile, keeps other roles, and records the run", async () => {
    const initialProvider = new FakeProvider([{ text: "initial" }]);
    const nextProvider = new FakeProvider([{ text: "after switch" }]);
    const subagentProvider = new FakeProvider([]);
    const compaction = new Compaction({
      provider: new FakeProvider([]),
      model: "compact-model",
      keepMessages: 2,
    });
    const store = await createStore();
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
        sessionStore: store,
        compaction,
      })),
      subagentProvider,
    };
    const createProvider = vi.fn(() => nextProvider);
    const instance = render(
      <App runtime={runtime} createProvider={createProvider} />,
    );
    await delay(10);

    await submitInput(instance, "/model cheap");
    await waitForOutput(instance, "model: cheap (cheap-model).");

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
    await waitForFrame(instance, "cheap · plan");

    await submitInput(instance, "/model");
    await waitForOutput(
      instance,
      "Model profiles: main, cheap (current: cheap).",
    );

    await submitInput(instance, "/model missing");
    await waitForOutput(instance, 'Unknown model profile "missing"');
    expect(runtime.profileName).toBe("cheap");

    await submitInput(instance, "go");
    await waitForOutput(instance, "after switch");

    const records = await waitForRunEnd(store.path);
    const runStart = records.find((record) => record.type === "run_start");
    expect(runStart).toMatchObject({ profile: "cheap", model: "cheap-model" });
    instance.unmount();
  });

  it("switches the permission mode for later runs and updates the status bar", async () => {
    const runtime = await createRuntime({
      provider: new FakeProvider([{ text: "ok" }]),
      initialSystem: "old base\n\n## Compaction summary\nGoal: keep me",
    });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/permissions");
    await waitForOutput(
      instance,
      "Permission mode: plan. Choices: plan, ask, auto.",
    );

    await submitInput(instance, "/permissions auto");
    await waitForOutput(instance, "permissions: auto.");

    expect(runtime.permissions.mode).toBe("auto");
    expect(runtime.config.permissions).toBe("auto");
    expect(runtime.system).toContain("Permission mode: auto");
    expect(runtime.system).toContain("## Compaction summary");
    expect(runtime.system).toContain("Goal: keep me");
    expect(runtime.initialSystem).toBe(runtime.system);
    await waitForFrame(instance, "main · auto");

    await submitInput(instance, "/permissions nope");
    await waitForOutput(instance, 'unknown mode "nope"');
    expect(runtime.permissions.mode).toBe("auto");
    instance.unmount();
  });

  it("lists recent sessions, loads one, and rebinds the recorder", async () => {
    const currentStore = await createStore();
    const loadedStore = await createStore();
    await loadedStore.recordMessage(textMessage("user", "prior prompt"));
    await loadedStore.recordMessage(textMessage("assistant", "prior answer"));

    const provider = new FakeProvider([{ text: "continued answer" }]);
    const runtime = await createRuntime({
      provider,
      sessionStore: currentStore,
    });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/resume");
    await waitForOutput(instance, "Recent sessions:");
    expect(output(instance)).toContain(loadedStore.id.slice(0, 8));

    await submitInput(instance, `/resume ${loadedStore.id}`);
    await waitForOutput(
      instance,
      `resumed session ${loadedStore.id.slice(0, 8)}`,
    );
    expect(runtime.sessionStore?.id).toBe(loadedStore.id);
    await waitForFrame(instance, loadedStore.id.slice(0, 8));

    await submitInput(instance, "continue");
    await waitForOutput(instance, "continued answer");

    expect(provider.requests[0]?.messages).toEqual([
      textMessage("user", "prior prompt"),
      textMessage("assistant", "prior answer"),
      textMessage("user", "continue"),
    ]);

    const records = await waitForRunEnd(loadedStore.path);
    expect(
      records.filter((record) => record.type === "message").length,
    ).toBeGreaterThanOrEqual(4);
    expect(records.some((record) => record.type === "run_start")).toBe(true);
    instance.unmount();
  });

  it("refuses a session with a model mismatch and changes nothing", async () => {
    const currentStore = await createStore();
    const mismatchedStore = await createStore({ model: "other-model" });
    await mismatchedStore.recordMessage(textMessage("user", "should not load"));

    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      sessionStore: currentStore,
    });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, `/resume ${mismatchedStore.id}`);
    await waitForOutput(instance, "resume:");
    await waitForOutput(instance, "mismatch");

    expect(runtime.sessionStore?.id).toBe(currentStore.id);
    expect(output(instance)).not.toContain("should not load");
    instance.unmount();
  });

  it("compacts the conversation, records the event, and continues from kept messages", async () => {
    const summary = {
      goal: "finish",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    const compactProvider = new FakeProvider([
      { text: JSON.stringify(summary) },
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
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/compact");
    await waitForOutput(instance, "compact: summarized 3 message(s), kept 2");

    expect(compactProvider.requests).toHaveLength(1);
    const records = await readRecords(store.path);
    const event = records.find((record) => record.type === "compaction");
    expect(event).toMatchObject({ coveredCount: 3, summary });
    expect(event?.keptMessages).toHaveLength(2);

    await submitInput(instance, "continue");
    await waitForOutput(instance, "answer after compact");
    await waitForRunEnd(store.path);
    expect(provider.requests[0]?.messages).toEqual([
      textMessage("user", "message 3"),
      textMessage("user", "message 4"),
      textMessage("user", "continue"),
    ]);
    instance.unmount();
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
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/compact");
    await waitForOutput(instance, "compact: nothing to compact.");

    expect(compactProvider.requests).toHaveLength(0);
    const records = await readRecords(store.path);
    expect(records.some((record) => record.type === "compaction")).toBe(false);
    instance.unmount();
  });

  it("reports a failed compaction", async () => {
    const compaction = new Compaction({
      provider: new FakeProvider([
        { error: { message: "summary exploded", retryable: false } },
      ]),
      model: "compact-model",
      keepMessages: 2,
    });
    const runtime = await createRuntime({
      provider: new FakeProvider([]),
      compaction,
      initialMessages: Array.from({ length: 4 }, (_, index) =>
        textMessage("user", `message ${index}`),
      ),
    });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/compact");
    await waitForOutput(instance, "compact failed:");
    await waitForOutput(instance, "summary exploded");
    instance.unmount();
  });

  it("ignores a prompt while another command is still running", async () => {
    const summary = {
      goal: "finish",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    const compactProvider = new FakeProvider([
      { text: JSON.stringify(summary), delayMs: 200 },
    ]);
    const compaction = new Compaction({
      provider: compactProvider,
      model: "compact-model",
      keepMessages: 1,
    });
    const provider = new FakeProvider([{ text: "should not run" }]);
    const runtime = await createRuntime({
      provider,
      sessionStore: await createStore(),
      compaction,
      initialMessages: Array.from({ length: 3 }, (_, index) =>
        textMessage("user", `message ${index}`),
      ),
    });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/compact");
    await submitInput(instance, "go");
    await waitForOutput(instance, "compact: summarized");
    await delay(25);

    expect(provider.requests).toHaveLength(0);
    expect(output(instance)).not.toContain("should not run");
    instance.unmount();
  });

  it("resumes a session from a path containing spaces", async () => {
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
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "/resume my sessions/prior.jsonl");
    await waitForOutput(instance, "resumed session");

    expect(runtime.sessionStore?.path).toBe(spacedPath);

    await submitInput(instance, "continue");
    await waitForOutput(instance, "continued answer");
    await waitForRunEnd(spacedPath);
    expect(provider.requests[0]?.messages).toEqual([
      textMessage("user", "prior prompt"),
      textMessage("user", "continue"),
    ]);
    instance.unmount();
  });
});

describe("App run recording", () => {
  it("records the same run facts as the headless Run interface", async () => {
    const provider = new FakeProvider([{ text: "hello there" }]);
    const store = await createStore();
    const runtime = await createRuntime({ provider, sessionStore: store });
    const instance = render(<App runtime={runtime} />);
    await delay(10);

    await submitInput(instance, "hi");
    await waitForOutput(instance, "hello there");

    // runtime.test.ts asserts this exact sequence for the headless path.
    const records = await waitForRunEnd(store.path);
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
    instance.unmount();
  });
});
