import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  type ApprovalRequest,
  type ApprovalResolution,
  ApprovalRuleStore,
  CheckpointManager,
  type CheckpointOutcome,
  createPermissionPolicy,
  DelegationRuntime,
  type LLMProvider,
  type Message,
  type ProviderEvent,
  type ProviderRequest,
  type RunExecutionContext,
  runAgent,
  SUBAGENT_TYPES,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createImplementerTools } from "./implementer.js";
import { createReadOnlyTools } from "./read-only.js";
import { taskTool } from "./task.js";
import { writeFileTool } from "./write-file.js";

/**
 * Routes parent turns and subagent turns to separate scripted providers. The
 * parent is the only agent whose tool set contains `task`.
 */
class RoutedProvider implements LLMProvider {
  readonly name = "routed";

  constructor(
    readonly parent: FakeProvider,
    readonly subagent: LLMProvider,
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const target = request.tools.some((tool) => tool.name === "task")
      ? this.parent
      : this.subagent;
    return target.stream(request);
  }
}

/**
 * Measures how many child runs are active at once and whether a writable
 * implementer ever overlaps a read-only delegation.
 */
class ConcurrencyProbe implements LLMProvider {
  readonly name = "concurrency-probe";
  maxReadOnly = 0;
  maxImplementer = 0;
  overlap = false;
  private activeReadOnly = 0;
  private activeImplementer = 0;

  constructor(private readonly inner: LLMProvider) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const kind = request.tools.some((tool) => tool.name === "write_file")
      ? "implementer"
      : "read-only";
    return this.probe(kind, request);
  }

  private async *probe(
    kind: "read-only" | "implementer",
    request: ProviderRequest,
  ): AsyncIterable<ProviderEvent> {
    if (kind === "implementer") {
      if (this.activeReadOnly > 0 || this.activeImplementer > 0) {
        this.overlap = true;
      }
      this.activeImplementer += 1;
      this.maxImplementer = Math.max(
        this.maxImplementer,
        this.activeImplementer,
      );
    } else {
      if (this.activeImplementer > 0) {
        this.overlap = true;
      }
      this.activeReadOnly += 1;
      this.maxReadOnly = Math.max(this.maxReadOnly, this.activeReadOnly);
    }

    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      yield* this.inner.stream(request);
    } finally {
      if (kind === "implementer") {
        this.activeImplementer -= 1;
      } else {
        this.activeReadOnly -= 1;
      }
    }
  }
}

let workspace: string;

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-task-"));
  await mkdir(path.join(workspace, "src"));
  await writeFile(
    path.join(workspace, "src", "a.ts"),
    "export const needle = 1;\n",
  );
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

interface Harness {
  provider: RoutedProvider;
  events: AgentEvent[];
  messages: Message[];
}

function harness(
  parentTurns: FakeProvider,
  subagentTurns: LLMProvider,
): Harness {
  return {
    provider: new RoutedProvider(parentTurns, subagentTurns),
    events: [],
    messages: [],
  };
}

type OptionOverrides = Partial<RunExecutionContext> & {
  tools?: Parameters<typeof runAgent>[1]["tools"];
  system?: string;
  sessionId?: string;
  initialMessages?: Message[];
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  onMessage?: (message: Message) => void;
  approvalAttribution?: Parameters<typeof runAgent>[1]["approvalAttribution"];
  onApprovalResolved?: Parameters<typeof runAgent>[1]["onApprovalResolved"];
  onCheckpointCreated?: Parameters<typeof runAgent>[1]["onCheckpointCreated"];
};

function options(
  test: Harness,
  overrides: OptionOverrides = {},
): Parameters<typeof runAgent>[1] {
  const {
    tools,
    system,
    sessionId,
    initialMessages,
    signal,
    onEvent,
    onMessage,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    ...execution
  } = overrides;

  return {
    execution: {
      provider: test.provider,
      model: "test-model",
      permissions: createPermissionPolicy("plan"),
      workspaceRoot: workspace,
      ...execution,
    },
    tools: tools ?? [taskTool],
    system: system ?? "parent system",
    sessionId: sessionId ?? "session_1",
    ...(initialMessages !== undefined ? { initialMessages } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(approvalAttribution !== undefined ? { approvalAttribution } : {}),
    ...(onApprovalResolved !== undefined ? { onApprovalResolved } : {}),
    ...(onCheckpointCreated !== undefined ? { onCheckpointCreated } : {}),
    onEvent: onEvent ?? ((event: AgentEvent) => test.events.push(event)),
    onMessage: onMessage ?? ((message: Message) => test.messages.push(message)),
  };
}

function toolResultFor(messages: Message[], toolCallId: string) {
  for (const message of messages) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "tool_result" && part.toolCallId === toolCallId) {
        return part;
      }
    }
  }
  return undefined;
}

async function readTranscript(
  sessionId: string,
  toolCallId: string,
): Promise<Array<Record<string, unknown>>> {
  const filePath = path.join(
    workspace,
    ".mini-agent",
    "subagents",
    sessionId,
    `${toolCallId}.jsonl`,
  );
  const content = await readFile(filePath, "utf8");
  return content
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("task tool", () => {
  it("delegates to a fresh explore subagent and records its transcript", async () => {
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
        toolCalls: [
          {
            id: "call_read",
            name: "read_file",
            arguments: { path: "src/a.ts" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: {
              summary: "Found the needle.",
              findings: ["src/a.ts contains the needle"],
              files_touched: ["src/a.ts"],
              next_steps: ["none"],
            },
          },
        ],
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    expect(parent.requests).toHaveLength(2);
    expect(subagent.requests).toHaveLength(2);

    // Fresh context: the subagent sees only the delegation prompt.
    expect(subagent.requests[0]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "Find the needle." }] },
    ]);
    expect(subagent.requests[0]?.system).toContain("explore");

    // Filtered, read-only tool set plus the result tool. No orchestration tools.
    const toolNames = subagent.requests[0]?.tools.map((tool) => tool.name);
    expect(toolNames?.sort()).toEqual([
      "glob",
      "grep",
      "list_dir",
      "read_file",
      "repo_map",
      "submit_result",
    ]);
    expect(toolNames).not.toContain("task");
    expect(toolNames).not.toContain("write_file");
    expect(toolNames).not.toContain("shell");
    expect(toolNames).not.toContain("todo_write");

    // The parent only sees the task call and its result.
    const parentMessages = parent.requests[1]?.messages ?? [];
    expect(parentMessages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(
      parentMessages.some((message) =>
        message.parts.some(
          (part) =>
            part.type === "tool_result" && part.toolCallId === "call_read",
        ),
      ),
    ).toBe(false);
    expect(test.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);

    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: false });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toEqual({
      status: "completed",
      summary: "Found the needle.",
      findings: ["src/a.ts contains the needle"],
      files_touched: ["src/a.ts"],
      next_steps: ["none"],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.map((record) => record.type)).toEqual([
      "subagent_start",
      "message",
      "usage",
      "message",
      "message",
      "usage",
      "message",
      "message",
      "subagent_result",
    ]);
    expect(transcript[0]).toMatchObject({
      type: "subagent_start",
      prompt: "Find the needle.",
    });
    expect(transcript[1]).toMatchObject({
      type: "message",
      message: {
        role: "user",
        parts: [{ type: "text", text: "Find the needle." }],
      },
    });

    const progress = test.events.filter(
      (event) => event.type === "subagent_event",
    );
    expect(progress.map((event) => event.phase)).toContain("started");
    expect(progress.map((event) => event.phase)).toContain("tool_call");
    expect(progress.map((event) => event.phase)).toContain("completed");
    expect(
      progress.some(
        (event) =>
          event.type === "subagent_event" &&
          event.message.includes("read_file"),
      ),
    ).toBe(true);
  });

  it("builds parent and child Runs from one execution context", async () => {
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
    const execution: RunExecutionContext = {
      provider: parent,
      model: "parent-model",
      subagentProvider: subagent,
      subagentModel: "subagent-model",
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      subagentBudget: { maxTokens: 100, timeoutMs: 10_000 },
    };

    const result = await runAgent("delegate", {
      execution,
      tools: [taskTool],
      sessionId: "session_execution",
    });

    // The parent Run used the context's provider and model.
    expect(result.reason).toBe("completed");
    expect(parent.requests.map((request) => request.model)).toEqual([
      "parent-model",
      "parent-model",
    ]);

    // The child Run selected its provider and model, and enforced its budget,
    // from the same execution context.
    expect(subagent.requests).toHaveLength(1);
    expect(subagent.requests[0]?.model).toBe("subagent-model");
    expect(subagent.requests[0]?.system).toContain("Permission mode: ask");

    const envelope = JSON.parse(
      toolResultFor(result.messages, "call_task")?.content ?? "{}",
    );
    expect(envelope).toMatchObject({
      status: "budget_exceeded",
      summary: "Partial finding.",
      findings: [],
    });
  });

  it("rejects an invalid submit_result and keeps the subagent running", async () => {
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
        toolCalls: [
          {
            id: "call_bad",
            name: "submit_result",
            arguments: { summary: "Missing findings." },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_good",
            name: "submit_result",
            arguments: { summary: "Done.", findings: [] },
          },
        ],
      },
    ]);
    const test = harness(parent, subagent);

    await runAgent("delegate", options(test));

    expect(subagent.requests).toHaveLength(2);
    const secondRequestMessages = subagent.requests[1]?.messages ?? [];
    const errorResult = toolResultFor(secondRequestMessages, "call_bad");
    expect(errorResult).toMatchObject({ isError: true });
    expect(errorResult?.content).toContain(
      "Invalid arguments for submit_result",
    );
  });

  it("reminds once when the subagent never submits a result, then errors", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      { text: "I found nothing." },
      { text: "Still nothing to report." },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(2);

    const reminderMessages = subagent.requests[1]?.messages ?? [];
    expect(reminderMessages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    const reminder = reminderMessages[2]?.parts[0];
    expect(reminder?.type === "text" ? reminder.text : "").toContain(
      "submit_result",
    );

    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: true });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "error",
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(envelope.error).toContain("submit_result");

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.map((record) => record.type)).toEqual([
      "subagent_start",
      "message",
      "usage",
      "message",
      "message",
      "usage",
      "message",
      "subagent_result",
    ]);
    expect(transcript[4]).toMatchObject({
      type: "message",
      message: {
        role: "user",
        parts: [
          { type: "text", text: expect.stringContaining("submit_result") },
        ],
      },
    });
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "error" },
    });
  });

  it("completes when the subagent submits after the one reminder", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      { text: "I am still working." },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: {
              summary: "Found it after the reminder.",
              findings: ["src/a.ts contains the needle"],
            },
          },
        ],
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(2);
    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: false });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "completed",
      summary: "Found it after the reminder.",
      findings: ["src/a.ts contains the needle"],
    });
  });

  it("stops a subagent that exceeds its token budget and returns a partial result", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        text: "Partial finding before the budget ran out.",
        usage: { inputTokens: 90, outputTokens: 60, totalTokens: 150 },
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        subagentBudget: { maxTokens: 100, timeoutMs: 10_000 },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(1);
    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: true });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "budget_exceeded",
      summary: "Partial finding before the budget ran out.",
      findings: [],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.some((record) => record.type === "usage")).toBe(true);
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "budget_exceeded" },
    });
  });

  it("stops a subagent that exceeds its wall-clock budget", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      { text: "This response arrives too late.", delayMs: 5_000 },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        subagentBudget: { maxTokens: 100_000, timeoutMs: 50 },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(1);
    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: true });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "budget_exceeded",
      findings: [],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(envelope.summary).toContain("time budget");

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "budget_exceeded" },
    });
  });

  it("returns an error envelope when the subagent throws", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      { error: { message: "subagent exploded", retryable: false } },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: true });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "error",
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(envelope.error).toContain("subagent exploded");

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "error" },
    });
  });

  it("cancels the subagent when the parent run is cancelled", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      { text: "This response should be cancelled.", delayMs: 5_000 },
    ]);
    const test = harness(parent, subagent);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);

    try {
      const result = await runAgent(
        "delegate",
        options(test, { signal: controller.signal }),
      );

      expect(result.reason).toBe("cancelled");
      expect(subagent.requests).toHaveLength(1);
      const taskResult = toolResultFor(result.messages, "call_task");
      const envelope = JSON.parse(taskResult?.content ?? "{}");
      expect(envelope).toMatchObject({
        status: "cancelled",
        transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
      });
      expect(envelope.error).toContain("cancel");
    } finally {
      clearTimeout(timer);
    }

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "cancelled" },
    });
  });

  it("reports an unrelated subagent abort as an error, not a missing result", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "explore", prompt: "Look around." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent: LLMProvider = {
      name: "aborting",
      async *stream() {
        yield* [] as ProviderEvent[];
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    };
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    const taskResult = toolResultFor(result.messages, "call_task");
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(taskResult).toMatchObject({ isError: true });
    expect(envelope).toMatchObject({ status: "error" });
    expect(envelope.error).toMatch(/cancelled/i);
  });

  it("does not write a transcript when session persistence is disabled", async () => {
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
        toolCalls: [
          {
            id: "call_result",
            name: "submit_result",
            arguments: {
              summary: "Found it.",
              findings: ["src/a.ts contains the needle"],
            },
          },
        ],
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", {
      ...options(test),
      sessionId: undefined,
    });

    const taskResult = toolResultFor(result.messages, "call_task");
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "completed",
      summary: "Found it.",
    });
    expect(envelope.transcriptPath).toBeUndefined();
    await expect(
      readdir(path.join(workspace, ".mini-agent", "subagents")),
    ).rejects.toThrow();
  });

  it("accepts every wired subagent type and rejects unknown types", () => {
    for (const type of SUBAGENT_TYPES) {
      expect(
        taskTool.schema.safeParse({ type, prompt: "Inspect the repo." })
          .success,
      ).toBe(true);
    }
    expect(
      taskTool.schema.safeParse({ type: "unknown", prompt: "Write it." })
        .success,
    ).toBe(false);
  });

  it.each(["reviewer", "planner"] as const)(
    "routes a %s delegation with its own prompt, tools, and transcript",
    async (type) => {
      const parent = new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_task",
              name: "task",
              arguments: { type, prompt: `Handle the ${type} work.` },
            },
          ],
        },
        { text: "parent done" },
      ]);
      const subagent = new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_read",
              name: "read_file",
              arguments: { path: "src/a.ts" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_submit",
              name: "submit_result",
              arguments: {
                summary: `${type} result.`,
                findings: ["src/a.ts is relevant"],
                files_touched: ["src/a.ts"],
                next_steps: [`follow up on ${type}`],
              },
            },
          ],
        },
      ]);
      const test = harness(parent, subagent);

      const result = await runAgent("delegate", options(test));

      expect(result.reason).toBe("completed");
      expect(subagent.requests).toHaveLength(2);

      // Type routing selects the type-specific prompt with interpolation.
      const system = subagent.requests[0]?.system ?? "";
      expect(system).toContain(`# mini-agent ${type} subagent`);
      expect(system).toContain(workspace);
      expect(system).toContain("Permission mode: plan");
      expect(system).not.toContain("# mini-agent explore subagent");

      // Exactly the shared read-only tools plus submit_result.
      const expectedTools = [
        ...createReadOnlyTools().map((tool) => tool.name),
        "submit_result",
      ].sort();
      const toolNames = subagent.requests[0]?.tools.map((tool) => tool.name);
      expect(toolNames?.sort()).toEqual(expectedTools);
      for (const forbidden of [
        "task",
        "write_file",
        "edit_file",
        "shell",
        "todo_write",
      ]) {
        expect(toolNames).not.toContain(forbidden);
      }

      // Same result envelope as explore.
      const taskResult = toolResultFor(result.messages, "call_task");
      expect(taskResult).toMatchObject({ isError: false });
      const envelope = JSON.parse(taskResult?.content ?? "{}");
      expect(envelope).toMatchObject({
        status: "completed",
        summary: `${type} result.`,
        findings: ["src/a.ts is relevant"],
        files_touched: ["src/a.ts"],
        next_steps: [`follow up on ${type}`],
        transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
      });

      // The transcript records the actual subagent type.
      const transcript = await readTranscript("session_1", "call_task");
      expect(transcript[0]).toMatchObject({
        type: "subagent_start",
        subagentType: type,
        prompt: `Handle the ${type} work.`,
      });
      expect(transcript.at(-1)).toMatchObject({
        type: "subagent_result",
        result: { status: "completed" },
      });
    },
  );

  it("routes an implementer with writable tools and attributed approvals", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "implementer", prompt: "Write src/b.ts." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "src/b.ts", content: "export const b = 2;\n" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: {
              summary: "Wrote src/b.ts.",
              findings: ["src/b.ts now exports b"],
              files_touched: ["src/b.ts"],
            },
          },
        ],
      },
    ]);
    const approvals: ApprovalRequest[] = [];
    const resolutions: ApprovalResolution[] = [];
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        permissions: createPermissionPolicy("ask"),
        approver: {
          async request(request) {
            approvals.push(request);
            return { scope: "once" };
          },
        },
        onApprovalResolved: (resolution) => resolutions.push(resolution),
      }),
    );

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(2);

    const system = subagent.requests[0]?.system ?? "";
    expect(system).toContain("# mini-agent implementer subagent");
    expect(system).toContain("Permission mode: ask");

    const expectedTools = [
      ...createImplementerTools().map((tool) => tool.name),
      "submit_result",
    ].sort();
    const toolNames = subagent.requests[0]?.tools.map((tool) => tool.name);
    expect(toolNames?.sort()).toEqual(expectedTools);
    expect(toolNames).toContain("write_file");
    expect(toolNames).toContain("edit_file");
    expect(toolNames).toContain("shell");
    expect(toolNames).not.toContain("todo_write");
    expect(toolNames).not.toContain("task");

    await expect(
      readFile(path.join(workspace, "src", "b.ts"), "utf8"),
    ).resolves.toBe("export const b = 2;\n");

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      toolName: "write_file",
      subagent: { type: "implementer", taskCallId: "call_task" },
    });
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({
      outcome: "allowed",
      request: {
        toolName: "write_file",
        subagent: { type: "implementer", taskCallId: "call_task" },
      },
    });

    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: false });
    expect(JSON.parse(taskResult?.content ?? "{}")).toMatchObject({
      status: "completed",
      summary: "Wrote src/b.ts.",
    });
    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript[0]).toMatchObject({
      type: "subagent_start",
      subagentType: "implementer",
    });
  });

  it("inherits the parent approval rules for implementer writes", async () => {
    const rules = await ApprovalRuleStore.load();
    rules.addSessionRule({ match: "path", value: "src/d.ts" });
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "implementer", prompt: "Write src/d.ts." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "src/d.ts", content: "export const d = 4;\n" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "Wrote src/d.ts.", findings: [] },
          },
        ],
      },
    ]);
    const approvals: ApprovalRequest[] = [];
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        permissions: createPermissionPolicy("ask"),
        approvalRules: rules,
        approver: {
          async request(request) {
            approvals.push(request);
            return { scope: "once" };
          },
        },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(approvals).toHaveLength(0);
    await expect(
      readFile(path.join(workspace, "src", "d.ts"), "utf8"),
    ).resolves.toBe("export const d = 4;\n");
  });

  it("inherits the parent permission mode for implementer writes", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "implementer", prompt: "Write src/c.ts." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "src/c.ts", content: "export const c = 3;\n" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "Could not write.", findings: [] },
          },
        ],
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "src", "c.ts"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const transcript = JSON.stringify(
      await readTranscript("session_1", "call_task"),
    );
    expect(transcript).toContain("blocked in plan mode");
  });

  it("shares one checkpoint between the orchestrator and an implementer", async () => {
    const checkpoints = new CheckpointManager({ workspaceRoot: workspace });
    const created: CheckpointOutcome[] = [];
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "implementer", prompt: "Write src/sub.ts." },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_parent_write",
            name: "write_file",
            arguments: {
              path: "src/parent.ts",
              content: "export const parent = true;\n",
            },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: {
              path: "src/sub.ts",
              content: "export const sub = true;\n",
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "Wrote src/sub.ts.", findings: [] },
          },
        ],
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        tools: [taskTool, writeFileTool],
        permissions: createPermissionPolicy("auto"),
        checkpoint: checkpoints,
        onCheckpointCreated: (outcome) => created.push(outcome),
      }),
    );

    expect(result.reason).toBe("completed");
    expect(created).toHaveLength(1);

    const checkpointsOnDisk = (
      await readdir(path.join(workspace, ".mini-agent", "checkpoints"))
    ).filter((name) => name.startsWith("cp_"));
    expect(checkpointsOnDisk).toHaveLength(1);

    await expect(
      readFile(path.join(workspace, "src", "sub.ts"), "utf8"),
    ).resolves.toBe("export const sub = true;\n");
    await expect(
      readFile(path.join(workspace, "src", "parent.ts"), "utf8"),
    ).resolves.toBe("export const parent = true;\n");

    const checkpointId = created[0]?.checkpointId;
    expect(checkpointId).toBeDefined();
    await checkpoints.restore(checkpointId as string);

    await expect(
      readFile(path.join(workspace, "src", "sub.ts"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(path.join(workspace, "src", "parent.ts"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("caps concurrent read-only delegations at three", async () => {
    const submitTurns = Array.from({ length: 8 }, (_, index) => ({
      toolCalls: [
        {
          id: `call_submit_${index}`,
          name: "submit_result",
          arguments: { summary: "done", findings: [] },
        },
      ],
    }));
    const probe = new ConcurrencyProbe(new FakeProvider(submitTurns));
    const parent = new FakeProvider([
      {
        toolCalls: Array.from({ length: 4 }, (_, index) => ({
          id: `call_task_${index}`,
          name: "task",
          arguments: { type: "explore", prompt: `Find ${index}.` },
        })),
      },
      { text: "parent done" },
    ]);
    const test = harness(parent, probe);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    expect(probe.maxReadOnly).toBe(3);
  });

  it("keeps implementer delegations exclusive", async () => {
    const submitTurns = Array.from({ length: 8 }, (_, index) => ({
      toolCalls: [
        {
          id: `call_submit_${index}`,
          name: "submit_result",
          arguments: { summary: "done", findings: [] },
        },
      ],
    }));
    const probe = new ConcurrencyProbe(new FakeProvider(submitTurns));
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_readonly",
            name: "task",
            arguments: { type: "explore", prompt: "Find something." },
          },
          {
            id: "call_impl_1",
            name: "task",
            arguments: { type: "implementer", prompt: "Change one thing." },
          },
          {
            id: "call_impl_2",
            name: "task",
            arguments: { type: "implementer", prompt: "Change another thing." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const test = harness(parent, probe);

    const result = await runAgent(
      "delegate",
      options(test, {
        permissions: createPermissionPolicy("ask"),
        approver: {
          async request() {
            return { scope: "once" };
          },
        },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(probe.maxImplementer).toBe(1);
    expect(probe.overlap).toBe(false);
  });

  it("returns a cancelled envelope when the parent aborts a queued delegation", async () => {
    const runtime = new DelegationRuntime();
    const blockerSignal = new AbortController().signal;
    let releaseBlocker!: () => void;
    const blocker = runtime.run(
      "exclusive",
      async () => {
        await new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
      },
      blockerSignal,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const pending = taskTool.execute(
      { type: "implementer", prompt: "Write something." },
      {
        workspaceRoot: workspace,
        signal: controller.signal,
        sessionId: "session_queued",
        toolCallId: "call_queued",
        delegation: {
          execution: {
            provider: new FakeProvider([]),
            model: "test-model",
            permissions: createPermissionPolicy("plan"),
            workspaceRoot: workspace,
          },
          signal: controller.signal,
          emit: (event) => events.push(event),
          runtime,
        },
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error("parent cancelled"));
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({
      status: "cancelled",
      error: "Subagent cancelled because the parent run was cancelled.",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent_event",
        phase: "error",
      }),
    );

    const transcript = await readTranscript("session_queued", "call_queued");
    expect(transcript.map((record) => record.type)).toEqual([
      "subagent_start",
      "subagent_result",
    ]);
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "cancelled" },
    });

    releaseBlocker();
    await blocker;
  });

  it("applies the shared budget envelope to a planner delegation", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: { type: "planner", prompt: "Plan the change." },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      {
        text: "Partial plan before the budget ran out.",
        usage: { inputTokens: 90, outputTokens: 60, totalTokens: 150 },
      },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        subagentBudget: { maxTokens: 100, timeoutMs: 10_000 },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(1);
    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: true });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "budget_exceeded",
      summary: "Partial plan before the budget ran out.",
      findings: [],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
  });

  it.skipIf(!gitAvailable)(
    "keeps task implementers in the parent workspace inside a git repository",
    async () => {
      execFileSync("git", ["init", "-q", workspace], { windowsHide: true });
      execFileSync(
        "git",
        ["-C", workspace, "config", "user.email", "test@example.com"],
        { windowsHide: true },
      );
      execFileSync("git", ["-C", workspace, "config", "user.name", "Test"], {
        windowsHide: true,
      });
      execFileSync("git", ["-C", workspace, "add", "-A"], {
        windowsHide: true,
      });
      execFileSync("git", ["-C", workspace, "commit", "-qm", "initial"], {
        windowsHide: true,
      });
      const parent = new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_task",
              name: "task",
              arguments: { type: "implementer", prompt: "Write src/e.ts." },
            },
          ],
        },
        { text: "parent done" },
      ]);
      const subagent = new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_write",
              name: "write_file",
              arguments: {
                path: "src/e.ts",
                content: "export const e = 5;\n",
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_submit",
              name: "submit_result",
              arguments: { summary: "Wrote src/e.ts.", findings: [] },
            },
          ],
        },
      ]);
      const test = harness(parent, subagent);

      const result = await runAgent(
        "delegate",
        options(test, {
          permissions: createPermissionPolicy("ask"),
          approver: {
            async request() {
              return { scope: "once" };
            },
          },
        }),
      );

      expect(result.reason).toBe("completed");
      await expect(
        readFile(path.join(workspace, "src", "e.ts"), "utf8"),
      ).resolves.toBe("export const e = 5;\n");
      await expect(
        readdir(path.join(workspace, ".mini-agent", "worktrees")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
    30_000,
  );
});
