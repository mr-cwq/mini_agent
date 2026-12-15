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
  createPermissionPolicy,
  type LLMProvider,
  type Message,
  type ProviderEvent,
  type ProviderRequest,
  runAgent,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskTool } from "./task.js";

/**
 * Routes parent turns and subagent turns to separate scripted providers. The
 * parent is the only agent whose tool set contains `task`.
 */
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
  subagentTurns: FakeProvider,
): Harness {
  return {
    provider: new RoutedProvider(parentTurns, subagentTurns),
    events: [],
    messages: [],
  };
}

function options(test: Harness) {
  return {
    provider: test.provider,
    model: "test-model",
    tools: [taskTool],
    permissions: createPermissionPolicy("plan"),
    workspaceRoot: workspace,
    system: "parent system",
    sessionId: "session_1",
    onEvent: (event: AgentEvent) => test.events.push(event),
    onMessage: (message: Message) => test.messages.push(message),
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

  it("returns a structured error when the subagent never submits a result", async () => {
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
    const subagent = new FakeProvider([{ text: "I found nothing." }]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(result.reason).toBe("completed");
    expect(subagent.requests).toHaveLength(1);
    const taskResult = toolResultFor(result.messages, "call_task");
    expect(taskResult).toMatchObject({ isError: true });
    const envelope = JSON.parse(taskResult?.content ?? "{}");
    expect(envelope).toMatchObject({
      status: "error",
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(envelope.error).toContain("submit_result");
    await expect(
      readTranscript("session_1", "call_task"),
    ).resolves.toBeTruthy();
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
});
