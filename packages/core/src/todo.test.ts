import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { todoWriteTool } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "./events.js";
import type { RunExecutionContext } from "./execution-context.js";
import { type AgentOptions, runAgent as runAgentCore } from "./loop.js";
import { createPermissionPolicy } from "./permissions.js";
import type { TodoItem } from "./types.js";

type FlatAgentOptions = RunExecutionContext & Omit<AgentOptions, "execution">;

/** Lets each case keep one flat options literal. */
function runAgent(
  prompt: string,
  options: FlatAgentOptions,
): ReturnType<typeof runAgentCore> {
  const {
    tools,
    sessionId,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
    ...execution
  } = options;
  return runAgentCore(prompt, {
    execution,
    tools,
    sessionId,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
  });
}

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-todo-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("todo_write", () => {
  it("emits and records the todo list", async () => {
    const todos: TodoItem[] = [
      { content: "write code", status: "in_progress" },
      { content: "run tests", status: "pending" },
    ];
    const updates: TodoItem[][] = [];
    const events: AgentEvent[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "todo_write",
            arguments: { todos },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("plan the work", {
      provider,
      model: "test-model",
      tools: [todoWriteTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      onEvent: (event) => events.push(event),
      onTodoUpdated: (items) => updates.push(items),
    });

    expect(result.reason).toBe("completed");
    expect(updates).toEqual([todos]);

    const todoEvent = events.find((event) => event.type === "todo_updated");
    expect(todoEvent).toMatchObject({ type: "todo_updated", todos });
    expect(events.some((event) => event.type === "approval_requested")).toBe(
      false,
    );

    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string } | undefined;
    expect(toolPart?.content).toContain("2 todo");
  });

  it("rejects more than one in_progress item", async () => {
    const events: AgentEvent[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "todo_write",
            arguments: {
              todos: [
                { content: "first", status: "in_progress" },
                { content: "second", status: "in_progress" },
              ],
            },
          },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("plan", {
      provider,
      model: "test-model",
      tools: [todoWriteTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      onEvent: (event) => events.push(event),
    });

    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string; isError: boolean } | undefined;
    expect(toolPart?.isError).toBe(true);
    expect(toolPart?.content).toMatch(/at most one/i);
    expect(events.some((event) => event.type === "todo_updated")).toBe(false);
  });

  it("replaces the previous todo list", async () => {
    const first: TodoItem[] = [{ content: "first", status: "in_progress" }];
    const second: TodoItem[] = [
      { content: "second", status: "pending" },
      { content: "first", status: "completed" },
    ];
    const updates: TodoItem[][] = [];
    const events: AgentEvent[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "call_1", name: "todo_write", arguments: { todos: first } },
        ],
      },
      {
        toolCalls: [
          { id: "call_2", name: "todo_write", arguments: { todos: second } },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("plan", {
      provider,
      model: "test-model",
      tools: [todoWriteTool],
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      onEvent: (event) => events.push(event),
      onTodoUpdated: (items) => updates.push(items),
    });

    expect(result.reason).toBe("completed");
    expect(updates).toEqual([first, second]);
    const todoEvents = events.filter((event) => event.type === "todo_updated");
    expect(todoEvents).toHaveLength(2);
    expect(todoEvents.at(-1)).toMatchObject({ todos: second });
  });
});
