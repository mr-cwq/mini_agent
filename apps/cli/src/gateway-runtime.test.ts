import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  type AgentRunResult,
  type Message,
  ProviderError,
  readSessionFile,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRuntimeScriptedHarness,
  RUNTIME_TEST_ADAPTER_ID,
  RUNTIME_TEST_CREDENTIAL_ENV,
  type RuntimeScriptedHarness,
  scriptedError,
  scriptedText,
} from "./gateway-test-support.js";
import { createInteractiveSession } from "./interactive-session.js";
import { createRenderer } from "./render.js";
import {
  createRunExecutionContext,
  createRunSession,
  createRuntimeRunScope,
  loadRuntime,
  type Runtime,
} from "./runtime.js";
import { parseSlashCommand, type SlashCommand } from "./slash.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-gateway-runtime-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function providerEntry() {
  return {
    adapter: RUNTIME_TEST_ADAPTER_ID,
    baseURL: "https://example.com/v1",
    apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
  };
}

async function writeConfig(value: Record<string, unknown>): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    JSON.stringify(value),
    "utf8",
  );
}

async function loadTestRuntime(
  harness: RuntimeScriptedHarness,
  options: { modelProfile?: string; persistSession?: boolean } = {},
): Promise<Runtime> {
  return loadRuntime({
    cwd: workspace,
    persistSession: options.persistSession === true,
    registry: harness.registry,
    credentialService: harness.credentialService,
    ...(options.modelProfile !== undefined
      ? { modelProfile: options.modelProfile }
      : {}),
  });
}

async function readSessionRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function providerTraceEvents(
  events: readonly AgentEvent[],
): Array<Extract<AgentEvent, { type: "provider_attempt_trace" }>> {
  return events.filter(
    (event): event is Extract<AgentEvent, { type: "provider_attempt_trace" }> =>
      event.type === "provider_attempt_trace",
  );
}

function command(input: string): SlashCommand {
  const parsed = parseSlashCommand(input);
  if (!parsed) {
    throw new Error(`Not a slash command: ${input}`);
  }
  return parsed;
}

function finalAssistantText(result: AgentRunResult): string {
  for (let index = result.messages.length - 1; index >= 0; index -= 1) {
    const message = result.messages[index];
    if (message?.role !== "assistant") {
      continue;
    }
    const text = message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (text !== "") {
      return text;
    }
  }
  return "";
}

const SUMMARY = {
  goal: "summarized",
  decisions: [],
  files: [],
  pending: [],
  errors: [],
};

function serverFailure(message: string, status = 500): ProviderError {
  return new ProviderError(message, {
    category: "server",
    retryable: false,
    status,
  });
}

describe("gateway-backed CLI runtime", () => {
  it("runs role launches through a gateway scope with candidate rewriting and profile defaults", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("fallback answer"),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
      models: {
        primary: {
          connection: "primary",
          model: "primary-model",
          temperature: 0.1,
          maxOutputTokens: 100,
          generation: { topP: 0.5, stop: ["END"] },
        },
        backup: {
          connection: "backup",
          model: "backup-model",
          temperature: 0.9,
          maxOutputTokens: 200,
          generation: { topP: 0.8 },
        },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });

    const runtime = await loadTestRuntime(harness);
    expect(runtime.modelGateway).toBeDefined();
    const scope = createRuntimeRunScope(runtime);
    expect(scope.gatewayRun).toBeDefined();
    expect(scope.baseline).toMatchObject({
      profileName: "primary",
      model: "primary-model",
      connectionName: "primary",
    });
    expect(scope.execution.model).toBe("primary-model");
    expect(scope.execution.provider).not.toBe(runtime.provider);
    expect(scope.execution.temperature).toBeUndefined();
    expect(scope.execution.maxOutputTokens).toBeUndefined();
    expect(scope.execution.generation).toBeUndefined();

    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
    });
    expect(result.reason).toBe("completed");
    expect(finalAssistantText(result)).toBe("fallback answer");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
    ]);
    const primaryRequest = harness.calls[0]?.request;
    expect(primaryRequest).toMatchObject({
      model: "primary-model",
      temperature: 0.1,
      maxOutputTokens: 100,
      generation: { topP: 0.5, stop: ["END"] },
    });
    const backupRequest = harness.calls[1]?.request;
    expect(backupRequest).toMatchObject({
      model: "backup-model",
      temperature: 0.9,
      maxOutputTokens: 200,
      generation: { topP: 0.8 },
    });

    // Direct execution-context construction also opens a fresh Run scope.
    expect(createRunExecutionContext(runtime).provider).not.toBe(
      scope.execution.provider,
    );
  });

  it("starts a fresh gateway scope and reset pins for every interactive prompt", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("backup answer"),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });

    const runtime = await loadTestRuntime(harness);
    const session = createInteractiveSession({ runtime });
    const signal = new AbortController().signal;

    const first = await session.run("one", { signal });
    const second = await session.run("two", { signal });

    expect(first.reason).toBe("completed");
    expect(second.reason).toBe("completed");
    // A pinned backup would be retried first on prompt two; a fresh scope
    // starts from primary again.
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
      "primary-model",
      "backup-model",
    ]);
  });

  it("uses a no-fallback explicit profile for --model and /model with gateway defaults", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("backup answer"),
        "chosen-model": scriptedText("chosen answer"),
      },
    });
    await writeConfig({
      providers: {
        primary: providerEntry(),
        backup: providerEntry(),
        chosen: providerEntry(),
      },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
        chosen: {
          connection: "chosen",
          model: "chosen-model",
          contextWindow: 64_000,
          temperature: 0.4,
          maxOutputTokens: 50,
          generation: { topP: 0.7 },
        },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });

    const explicitRuntime = await loadTestRuntime(harness, {
      modelProfile: "chosen",
    });
    expect(explicitRuntime.explicitModelProfile).toBe("chosen");
    const explicitScope = createRuntimeRunScope(explicitRuntime);
    expect(explicitScope.baseline).toMatchObject({
      profileName: "chosen",
      model: "chosen-model",
      connectionName: "chosen",
    });
    expect(explicitScope.compaction?.contextWindow).toBe(64_000);

    const explicitResult = await createRunSession(explicitRuntime).run("hi", {
      signal: new AbortController().signal,
    });
    expect(finalAssistantText(explicitResult)).toBe("chosen answer");
    expect(harness.calls.map((call) => call.model)).toEqual(["chosen-model"]);
    expect(harness.calls[0]?.request).toMatchObject({
      model: "chosen-model",
      temperature: 0.4,
      maxOutputTokens: 50,
      generation: { topP: 0.7 },
    });

    const interactiveCallsBefore = harness.calls.length;
    const runtime = await loadTestRuntime(harness);
    const session = createInteractiveSession({ runtime });
    const switchToChosen = await session.executeCommand(
      command("/model chosen"),
    );
    expect(switchToChosen.messages[0]).toBe("model: chosen (chosen-model).");
    expect(runtime.explicitModelProfile).toBe("chosen");
    expect(runtime.compaction?.contextWindow).toBe(64_000);

    const chosenRun = await session.run("chosen prompt", {
      signal: new AbortController().signal,
    });
    expect(finalAssistantText(chosenRun)).toBe("chosen answer");
    expect(
      harness.calls.slice(interactiveCallsBefore).map((c) => c.model),
    ).toEqual(["chosen-model"]);

    const switchToPrimary = await session.executeCommand(
      command("/model primary"),
    );
    expect(switchToPrimary.messages[0]).toBe("model: primary (primary-model).");
    expect(runtime.explicitModelProfile).toBe("primary");
    await expect(
      session.run("should fail", { signal: new AbortController().signal }),
    ).rejects.toThrow(/profile "primary"/);
    expect(
      harness.calls.filter((call) => call.model === "backup-model"),
    ).toHaveLength(0);
    expect(harness.calls.at(-1)?.model).toBe("primary-model");
  });

  it("compacts with the minimum static role window and compact-role candidate defaults", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedText("done"),
        "backup-model": scriptedText("done"),
        "narrow-model": scriptedText("done"),
        "compactA-model": scriptedError(serverFailure("compact a down", 503)),
        "compactB-model": scriptedText(JSON.stringify(SUMMARY)),
      },
    });
    await writeConfig({
      providers: {
        primary: providerEntry(),
        backup: providerEntry(),
        narrow: providerEntry(),
        compactA: providerEntry(),
        compactB: providerEntry(),
      },
      models: {
        primary: {
          connection: "primary",
          model: "primary-model",
          contextWindow: 40_000,
          temperature: 0.1,
        },
        backup: {
          connection: "backup",
          model: "backup-model",
          contextWindow: 24_000,
          temperature: 0.2,
        },
        narrow: {
          connection: "narrow",
          model: "narrow-model",
          contextWindow: 4_000,
          temperature: 0.3,
          capabilityOverrides: { tools: false },
        },
        compactA: {
          connection: "compactA",
          model: "compactA-model",
          temperature: 0.25,
        },
        compactB: {
          connection: "compactB",
          model: "compactB-model",
          temperature: 0.75,
        },
      },
      roles: {
        orchestrator: {
          candidates: ["primary", "backup", "narrow"],
          require: ["tools"],
        },
        compact: { candidates: ["compactA", "compactB"] },
        subagent: { candidates: ["primary"] },
      },
      compaction: { threshold: 0.1, keepMessages: 2 },
      permissions: "ask",
    });

    const runtime = await loadTestRuntime(harness);
    const scope = createRuntimeRunScope(runtime);
    expect(runtime.compaction?.contextWindow).toBe(24_000);
    expect(scope.compaction?.contextWindow).toBe(24_000);
    expect(runtime.compaction?.threshold).toBe(0.1);
    // Non-gateway direct behavior is unchanged: profile options are only
    // pre-baked on legacy execution contexts.
    const legacy = {
      ...runtime,
      modelGateway: undefined,
    };
    expect(createRunExecutionContext(legacy).temperature).toBe(0.1);

    const initialMessages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "old one" }] },
      { role: "assistant", parts: [{ type: "text", text: "old two" }] },
      { role: "user", parts: [{ type: "text", text: "recent" }] },
    ];
    runtime.initialMessages = initialMessages;

    const firstSession = createInteractiveSession({ runtime });
    const firstCompact = await firstSession.executeCommand(command("/compact"));
    expect(firstCompact.messages[0]).toContain("compact: summarized 1 message");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "compactA-model",
      "compactB-model",
    ]);
    expect(harness.calls[0]?.request).toMatchObject({
      model: "compactA-model",
      temperature: 0.25,
    });
    expect(harness.calls[1]?.request).toMatchObject({
      model: "compactB-model",
      temperature: 0.75,
    });
    expect(harness.calls[1]?.request.maxOutputTokens).toBeUndefined();

    // A second standalone `/compact` opens another fresh scope, so the pin
    // gained by compactB does not skip compactA.
    const secondSession = createInteractiveSession({ runtime });
    await secondSession.executeCommand(command("/compact"));
    expect(harness.calls.map((call) => call.model)).toEqual([
      "compactA-model",
      "compactB-model",
      "compactA-model",
      "compactB-model",
    ]);
  });

  it("shares the run scope with delegated subagents and uses the subagent role", async () => {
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
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "main-model": (request) => parent.stream(request),
        "subagentA-model": scriptedError(serverFailure("subagent a down")),
        "subagentB-model": (request) =>
          new FakeProvider([
            {
              toolCalls: [
                {
                  id: "call_submit",
                  name: "submit_result",
                  arguments: { summary: "found", findings: ["needle"] },
                },
              ],
            },
          ]).stream(request),
      },
    });
    await writeConfig({
      providers: {
        primary: providerEntry(),
        backup: providerEntry(),
      },
      models: {
        main: {
          connection: "primary",
          model: "main-model",
          temperature: 0.1,
          maxOutputTokens: 90,
        },
        subagentA: {
          connection: "primary",
          model: "subagentA-model",
          temperature: 0.2,
          maxOutputTokens: 111,
        },
        subagentB: {
          connection: "backup",
          model: "subagentB-model",
          temperature: 0.8,
          maxOutputTokens: 222,
        },
      },
      roles: {
        orchestrator: { candidates: ["main"] },
        subagent: { candidates: ["subagentA", "subagentB"] },
      },
      permissions: "ask",
    });

    const runtime = await loadTestRuntime(harness);
    const result = await createRunSession(runtime).run("delegate", {
      signal: new AbortController().signal,
    });

    expect(result.reason).toBe("completed");
    expect(finalAssistantText(result)).toBe("parent done");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "main-model",
      "subagentA-model",
      "subagentB-model",
      "main-model",
    ]);
    expect(harness.calls[0]?.request).toMatchObject({
      model: "main-model",
      temperature: 0.1,
      maxOutputTokens: 90,
    });
    expect(harness.calls[1]?.request).toMatchObject({
      model: "subagentA-model",
      temperature: 0.2,
      maxOutputTokens: 111,
    });
    expect(harness.calls[2]?.request).toMatchObject({
      model: "subagentB-model",
      temperature: 0.8,
      maxOutputTokens: 222,
    });
    let toolResultContent: string | undefined;
    for (const message of result.messages) {
      for (const part of message.parts) {
        if (part.type === "tool_result" && part.toolCallId === "call_task") {
          toolResultContent = part.content;
        }
      }
    }
    expect(toolResultContent).toContain("found");
  });

  it("projects opaque metadata per candidate and rewrites model through RunSession", async () => {
    const entryPrimary = {
      adapter: RUNTIME_TEST_ADAPTER_ID,
      model: "primary-model",
      connection: "primary",
      data: { from: "primary" },
    };
    const entryBackup = {
      adapter: RUNTIME_TEST_ADAPTER_ID,
      model: "backup-model",
      connection: "backup",
      data: { from: "backup" },
    };
    const foreign = {
      adapter: "other.adapter",
      model: "primary-model",
      connection: "primary",
      data: { from: "foreign" },
    };
    const original: Message[] = [
      {
        role: "user",
        parts: [{ type: "text", text: "hello" }],
        providerMetadata: [entryPrimary, entryBackup, foreign],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "primary reasoning",
            providerMetadata: [entryPrimary],
          },
          {
            type: "reasoning",
            text: "backup reasoning",
            providerMetadata: [entryBackup],
          },
          { type: "text", text: "visible" },
        ],
      },
    ];
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("from backup"),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });

    const runtime = await loadTestRuntime(harness);
    const result = await createRunSession(runtime).run("continue", {
      signal: new AbortController().signal,
      initialMessages: original,
    });

    expect(finalAssistantText(result)).toBe("from backup");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
    ]);
    const primaryRequest = harness.calls[0]?.request;
    const backupRequest = harness.calls[1]?.request;
    expect(primaryRequest?.messages[0]?.providerMetadata).toEqual([
      entryPrimary,
    ]);
    expect(principalParts(primaryRequest)).toEqual([
      {
        type: "reasoning",
        text: "primary reasoning",
        providerMetadata: [entryPrimary],
      },
      { type: "text", text: "visible" },
    ]);
    expect(backupRequest?.messages[0]?.providerMetadata).toEqual([entryBackup]);
    expect(principalParts(backupRequest)).toEqual([
      {
        type: "reasoning",
        text: "backup reasoning",
        providerMetadata: [entryBackup],
      },
      { type: "text", text: "visible" },
    ]);
    expect(original[0]?.providerMetadata).toEqual([
      entryPrimary,
      entryBackup,
      foreign,
    ]);
  });

  it("records orchestrator attempt traces in the session and emits trace events", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("backup answer", {
          usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        }),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness, { persistSession: true });
    const store = runtime.sessionStore;
    if (store === undefined) {
      throw new Error("Expected a persisted session store.");
    }

    const events: AgentEvent[] = [];
    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    const traces = providerTraceEvents(events);
    expect(traces).toHaveLength(1);
    const trace = traces[0]?.trace;
    expect(trace).toMatchObject({
      role: "orchestrator",
      outcome: "success",
      attemptCount: 2,
      filtered: [],
    });
    expect(trace?.attempts[0]).toMatchObject({
      profile: "primary",
      connection: "primary",
      adapter: RUNTIME_TEST_ADAPTER_ID,
      model: "primary-model",
      outcome: "error",
      category: "server",
      status: 500,
      decision: "fallback",
    });
    expect(trace?.attempts[1]).toMatchObject({
      profile: "backup",
      connection: "backup",
      model: "backup-model",
      outcome: "success",
      decision: "completed",
    });

    const records = await readSessionRecords(store.path);
    const traceRecords = records.filter(
      (record) => record.type === "provider_attempt_trace",
    );
    expect(traceRecords).toHaveLength(1);
    expect(traceRecords[0]?.trace).toEqual(trace);
    expect(JSON.stringify(traceRecords[0])).not.toContain("primary down");
    expect(JSON.stringify(traceRecords[0])).not.toContain("hello");

    const loaded = await readSessionFile(store.path);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.session.warnings).toEqual([]);
      expect(
        loaded.session.messages.some((message) => message.role === "assistant"),
      ).toBe(true);
    }
  });

  it("records and emits traces for delegated subagent calls through the run scope", async () => {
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
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "main-model": (request) => parent.stream(request),
        "subagentA-model": scriptedError(serverFailure("subagent a down")),
        "subagentB-model": (request) =>
          new FakeProvider([
            {
              toolCalls: [
                {
                  id: "call_submit",
                  name: "submit_result",
                  arguments: { summary: "found", findings: ["needle"] },
                },
              ],
            },
          ]).stream(request),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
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
    });
    const runtime = await loadTestRuntime(harness, { persistSession: true });
    const store = runtime.sessionStore;
    if (store === undefined) {
      throw new Error("Expected a persisted session store.");
    }

    const events: AgentEvent[] = [];
    const result = await createRunSession(runtime).run("delegate", {
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    expect(finalAssistantText(result)).toBe("parent done");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "main-model",
      "subagentA-model",
      "subagentB-model",
      "main-model",
    ]);
    const traces = providerTraceEvents(events);
    expect(traces).toHaveLength(3);
    expect(traces.map((event) => event.trace.role)).toEqual([
      "orchestrator",
      "subagent",
      "orchestrator",
    ]);
    expect(traces[1]?.trace).toMatchObject({
      outcome: "success",
      attemptCount: 2,
    });
    expect(traces[1]?.trace.attempts).toEqual([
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

    const records = await readSessionRecords(store.path);
    const traceRecords = records.filter(
      (record) => record.type === "provider_attempt_trace",
    );
    expect(traceRecords).toHaveLength(3);
    expect(
      traceRecords.map((record) => (record.trace as { role?: string }).role),
    ).toEqual(["orchestrator", "subagent", "orchestrator"]);
    const loaded = await readSessionFile(store.path);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.session.warnings).toEqual([]);
    }
  });

  it("records and emits traces for standalone /compact through its fresh scope", async () => {
    const summary = {
      goal: "summarized",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "main-model": scriptedText("unused"),
        "compactA-model": scriptedError(serverFailure("compact a down", 503)),
        "compactB-model": scriptedText(JSON.stringify(summary), {
          usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
        }),
      },
    });
    await writeConfig({
      providers: {
        main: providerEntry(),
        compactA: providerEntry(),
        compactB: providerEntry(),
      },
      models: {
        main: { connection: "main", model: "main-model" },
        compactA: { connection: "compactA", model: "compactA-model" },
        compactB: { connection: "compactB", model: "compactB-model" },
      },
      roles: {
        orchestrator: { candidates: ["main"] },
        compact: { candidates: ["compactA", "compactB"] },
      },
      compaction: { threshold: 0.1, keepMessages: 2 },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness, { persistSession: true });
    runtime.initialMessages = [
      { role: "user", parts: [{ type: "text", text: "old one" }] },
      { role: "assistant", parts: [{ type: "text", text: "old two" }] },
      { role: "user", parts: [{ type: "text", text: "recent" }] },
    ];
    const store = runtime.sessionStore;
    if (store === undefined) {
      throw new Error("Expected a persisted session store.");
    }
    const events: AgentEvent[] = [];
    const session = createInteractiveSession({ runtime });

    const compactResult = await session.executeCommand(command("/compact"), {
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    });

    expect(compactResult.messages[0]).toContain(
      "compact: summarized 1 message",
    );
    expect(harness.calls.map((call) => call.model)).toEqual([
      "compactA-model",
      "compactB-model",
    ]);
    const traces = providerTraceEvents(events);
    expect(traces).toHaveLength(1);
    expect(traces[0]?.trace).toMatchObject({
      role: "compact",
      outcome: "success",
      attemptCount: 2,
    });
    expect(traces[0]?.trace.attempts).toEqual([
      expect.objectContaining({
        profile: "compactA",
        decision: "fallback",
        outcome: "error",
      }),
      expect.objectContaining({
        profile: "compactB",
        decision: "completed",
        outcome: "success",
      }),
    ]);

    await session.flush();
    const records = await readSessionRecords(store.path);
    const traceRecords = records.filter(
      (record) => record.type === "provider_attempt_trace",
    );
    expect(traceRecords).toHaveLength(1);
    expect(traceRecords[0]?.trace).toEqual(traces[0]?.trace);
    const loaded = await readSessionFile(store.path);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.session.warnings).toEqual([]);
    }
  });

  it("records automatic in-run compaction and orchestrator traces through one run scope", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "main-model": scriptedText("answer", {
          usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
        }),
        "compact-model": scriptedText(JSON.stringify(SUMMARY), {
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
        }),
      },
    });
    await writeConfig({
      providers: {
        main: providerEntry(),
        compact: providerEntry(),
      },
      models: {
        main: {
          connection: "main",
          model: "main-model",
          contextWindow: 20_000,
        },
        compact: {
          connection: "compact",
          model: "compact-model",
          contextWindow: 20_000,
        },
      },
      roles: {
        orchestrator: { candidates: ["main"] },
        compact: { candidates: ["compact"] },
      },
      compaction: { threshold: 0.0001, keepMessages: 2 },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness, { persistSession: true });
    runtime.system = "system context ".repeat(200);
    const initialMessages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "old one" }] },
      { role: "assistant", parts: [{ type: "text", text: "old two" }] },
      { role: "user", parts: [{ type: "text", text: "old three" }] },
      { role: "assistant", parts: [{ type: "text", text: "old four" }] },
    ];
    const store = runtime.sessionStore;
    if (store === undefined) {
      throw new Error("Expected a persisted session store.");
    }

    const events: AgentEvent[] = [];
    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
      initialMessages,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    expect(finalAssistantText(result)).toBe("answer");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "compact-model",
      "main-model",
    ]);
    const traces = providerTraceEvents(events);
    expect(traces.map((event) => event.trace.role)).toEqual([
      "compact",
      "orchestrator",
    ]);
    expect(traces.every((event) => event.trace.outcome === "success")).toBe(
      true,
    );
    const records = await readSessionRecords(store.path);
    expect(records.some((record) => record.type === "compaction")).toBe(true);
    expect(
      records.filter((record) => record.type === "provider_attempt_trace"),
    ).toHaveLength(2);
    const loaded = await readSessionFile(store.path);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.session.warnings).toEqual([]);
    }
  });

  it("keeps a completed run when trace persistence fails", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: { "main-model": scriptedText("still done") },
    });
    await writeConfig({
      providers: { main: providerEntry() },
      models: { main: { connection: "main", model: "main-model" } },
      roles: { orchestrator: { candidates: ["main"] } },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness, { persistSession: true });
    const store = runtime.sessionStore;
    if (store === undefined) {
      throw new Error("Expected a persisted session store.");
    }
    const failing = vi
      .spyOn(store, "recordProviderAttemptTrace")
      .mockRejectedValue(new Error("disk full"));
    const events: AgentEvent[] = [];

    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    expect(finalAssistantText(result)).toBe("still done");
    expect(failing).toHaveBeenCalledTimes(1);
    expect(providerTraceEvents(events)).toHaveLength(1);
    const records = await readSessionRecords(store.path);
    expect(records.at(-1)).toMatchObject({
      type: "run_end",
      reason: "completed",
    });
  });

  it("streams normalized attempt traces through the stream-json renderer", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("backup answer"),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness);
    let stdout = "";
    let stderr = "";
    const renderer = createRenderer("stream-json", {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });

    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
      onEvent: (event) => renderer.event(event),
    });
    renderer.finish(result);

    expect(stderr).toBe("");
    const lines = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const traceLines = lines.filter(
      (line) => line.type === "provider_attempt_trace",
    );
    expect(traceLines).toHaveLength(1);
    const trace = traceLines[0]?.trace as Record<string, unknown>;
    expect(trace).toMatchObject({
      role: "orchestrator",
      outcome: "success",
      attemptCount: 2,
    });
    expect(trace).not.toHaveProperty("prompt");
    expect(JSON.stringify(trace)).not.toContain("primary down");
    expect(stdout).not.toContain("primary down");
  });

  it("keeps text output quiet for normal calls and reports anomalous fallbacks", async () => {
    const normalHarness = createRuntimeScriptedHarness({
      behaviors: { "main-model": scriptedText("quiet ok") },
    });
    await writeConfig({
      providers: { main: providerEntry() },
      models: { main: { connection: "main", model: "main-model" } },
      roles: { orchestrator: { candidates: ["main"] } },
      permissions: "ask",
    });
    const normalRuntime = await loadTestRuntime(normalHarness);
    let normalOut = "";
    let normalErr = "";
    const normalRenderer = createRenderer("text", {
      stdout: (text) => {
        normalOut += text;
      },
      stderr: (text) => {
        normalErr += text;
      },
    });
    const normalResult = await createRunSession(normalRuntime).run("hello", {
      signal: new AbortController().signal,
      onEvent: (event) => normalRenderer.event(event),
    });
    normalRenderer.finish(normalResult);
    expect(normalOut).toContain("quiet ok");
    expect(normalErr).not.toContain("[provider]");

    const fallbackHarness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("fallback ok"),
      },
    });
    await writeConfig({
      providers: { primary: providerEntry(), backup: providerEntry() },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });
    const fallbackRuntime = await loadTestRuntime(fallbackHarness);
    let fallbackOut = "";
    let fallbackErr = "";
    const fallbackRenderer = createRenderer("text", {
      stdout: (text) => {
        fallbackOut += text;
      },
      stderr: (text) => {
        fallbackErr += text;
      },
    });
    const fallbackResult = await createRunSession(fallbackRuntime).run(
      "hello",
      {
        signal: new AbortController().signal,
        onEvent: (event) => fallbackRenderer.event(event),
      },
    );
    fallbackRenderer.finish(fallbackResult);
    expect(fallbackOut).toContain("fallback ok");
    expect(fallbackErr).toContain("[provider] ");
    expect(fallbackErr).toContain("outcome=success attempts=2");
    expect(fallbackErr).toContain("decision=completed");
    expect(fallbackErr).not.toContain("primary down");
  });
});

function principalParts(request: { messages: Message[] } | undefined) {
  return request?.messages[1]?.parts;
}
