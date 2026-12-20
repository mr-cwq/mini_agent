import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  createPermissionPolicy,
  type GraphRecord,
  type LLMProvider,
  type Message,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  type RunExecutionContext,
  runAgent,
} from "@mini-agent/core";
import {
  createResilientProvider,
  FakeProvider,
  type FakeTurn,
} from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskPlanTool } from "./task-plan.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-plan-faults-"));
  await mkdir(path.join(workspace, "src"));
  await writeFile(
    path.join(workspace, "src", "a.ts"),
    "export const needle = 1;\n",
  );
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

class RoutedProvider implements LLMProvider {
  readonly name = "routed";

  constructor(
    readonly parent: LLMProvider,
    readonly subagent: LLMProvider,
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const target = request.tools.some((tool) => tool.name === "task_plan")
      ? this.parent
      : this.subagent;
    return target.stream(request);
  }
}

class PartialOutputErrorProvider implements LLMProvider {
  readonly name = "partial-output-error";
  requests = 0;

  async *stream(_request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests += 1;
    yield { type: "text_delta", text: "partial answer before failure" };
    throw new ProviderError("stream broke after partial output", {
      category: "server",
      retryable: true,
      status: 503,
    });
  }
}

const SCAN = {
  id: "scan",
  type: "explore",
  prompt: "Scan.",
  dependsOn: [],
};
const AFTER = {
  id: "after",
  type: "reviewer",
  prompt: "After.",
  dependsOn: ["scan"],
};

interface ParsedNode {
  id: string;
  status: string;
  error?: { code: string; message?: string } | null;
  blockedBy?: string[];
  reason?: string;
}

interface ParsedGraph {
  planId: string;
  status: string;
  nodes: ParsedNode[];
}

interface Harness {
  provider: RoutedProvider;
  records: GraphRecord[];
}

function submitTurn(summary = "Recovered"): FakeTurn {
  return {
    toolCalls: [
      {
        id: "call_submit",
        name: "submit_result",
        arguments: { summary, findings: ["src/a.ts contains the needle"] },
      },
    ],
  };
}

function listDirTurn(index: number): FakeTurn {
  return {
    toolCalls: [
      {
        id: `call_list_${index}`,
        name: "list_dir",
        arguments: { path: "." },
      },
    ],
  };
}

function parentFor(nodes: readonly unknown[]): FakeProvider {
  return new FakeProvider([
    {
      toolCalls: [
        {
          id: "call_plan",
          name: "task_plan",
          arguments: { protocolVersion: 1, nodes },
        },
      ],
    },
    { text: "parent done" },
  ]);
}

function harness(parent: LLMProvider, subagent: LLMProvider): Harness {
  return {
    provider: new RoutedProvider(parent, subagent),
    records: [],
  };
}

function options(
  test: Harness,
  execution: Partial<RunExecutionContext> = {},
): Parameters<typeof runAgent>[1] {
  return {
    execution: {
      provider: test.provider,
      model: "test-model",
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      ...execution,
    },
    tools: [taskPlanTool],
    system: "parent system",
    sessionId: "session_1",
    onEvent: (_event: AgentEvent) => undefined,
    onMessage: (_message: Message) => undefined,
    onDelegationRecord: async (record) => {
      test.records.push(record as GraphRecord);
    },
  };
}

function graphFrom(messages: readonly Message[]): ParsedGraph {
  for (const message of messages) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "tool_result" && part.toolCallId === "call_plan") {
        return JSON.parse(part.content) as ParsedGraph;
      }
    }
  }
  throw new Error("missing task_plan tool result");
}

function toolResults(messages: readonly Message[]) {
  const results: Array<{ content: string; isError: boolean }> = [];
  for (const message of messages) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "tool_result") {
        results.push({ content: part.content, isError: part.isError });
      }
    }
  }
  return results;
}

describe("task_plan failure injection", () => {
  it("F-05 fails a node after retryable provider errors exhaust attempts and blocks dependents", async () => {
    const parent = parentFor([SCAN, AFTER]);
    const subagentImpl = new FakeProvider([
      {
        error: { message: "rate limited", retryable: true, status: 429 },
      },
      {
        error: {
          message: "service unavailable",
          retryable: false,
          status: 503,
        },
      },
    ]);
    const subagent = createResilientProvider(subagentImpl, {
      connection: "subagent",
      policy: {
        retry: { maxAttempts: 2, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const graph = graphFrom(result.messages);

    expect(subagentImpl.requests).toHaveLength(2);
    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "subagent_error" },
    });
    expect(graph.nodes[0]?.error?.message).toContain("service unavailable");
    expect(graph.nodes[1]).toMatchObject({
      id: "after",
      status: "blocked",
      blockedBy: ["scan"],
    });
    expect(
      test.records.find(
        (record) =>
          record.type === "node_finished" && record.nodeId === "after",
      ),
    ).toMatchObject({ status: "blocked", reason: "upstream_failed" });
    expect(test.records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "node_finished",
      "graph_finished",
    ]);
    expect(test.records.at(-1)).toMatchObject({
      type: "graph_finished",
      status: "failed",
    });
  });

  it("F-05 does not retry a retryable provider error after partial output", async () => {
    const parent = parentFor([SCAN]);
    const subagentImpl = new PartialOutputErrorProvider();
    const subagent = createResilientProvider(subagentImpl, {
      connection: "subagent",
      policy: {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const graph = graphFrom(result.messages);

    expect(subagentImpl.requests).toBe(1);
    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "subagent_error" },
    });
    expect(graph.nodes[0]?.error?.message).toContain(
      "stream broke after partial output",
    );
  });

  it("F-05 does not retry a non-retryable authentication failure", async () => {
    const parent = parentFor([SCAN, AFTER]);
    const subagentImpl = new FakeProvider([
      {
        error: {
          message: "invalid credentials",
          retryable: false,
          status: 401,
        },
      },
    ]);
    const subagent = createResilientProvider(subagentImpl, {
      connection: "subagent",
      policy: {
        retry: { maxAttempts: 5, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const graph = graphFrom(result.messages);

    expect(subagentImpl.requests).toHaveLength(1);
    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "subagent_error" },
    });
    expect(graph.nodes[0]?.error?.message).toContain("invalid credentials");
    expect(graph.nodes[1]).toMatchObject({
      id: "after",
      status: "blocked",
      blockedBy: ["scan"],
    });
  });

  it("F-06 feeds a failing child tool back without failing the node", async () => {
    const parent = parentFor([SCAN]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_read_missing",
            name: "read_file",
            arguments: { path: "missing.txt" },
          },
        ],
      },
      submitTurn("Recovered"),
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const graph = graphFrom(result.messages);

    expect(subagent.requests).toHaveLength(2);
    const secondRequest = subagent.requests[1];
    expect(secondRequest).toBeDefined();
    const failedTool = toolResults(secondRequest?.messages ?? []).find(
      (entry) => entry.isError,
    );
    expect(failedTool).toBeDefined();
    expect(failedTool?.content).toContain("missing.txt");
    expect(graph.status).toBe("completed");
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "completed",
      error: null,
    });
  });

  it("F-07 bounds a child that never submits and reports missing_subagent_result", async () => {
    const parent = parentFor([SCAN]);
    const subagent = new FakeProvider([
      listDirTurn(1),
      listDirTurn(2),
      listDirTurn(3),
      listDirTurn(4),
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test, { maxSteps: 2 }));
    const graph = graphFrom(result.messages);

    expect(subagent.requests).toHaveLength(3);
    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "missing_subagent_result" },
    });
  });

  it("F-07 rejects an invalid submit_result and fails the node after the reminder", async () => {
    const parent = parentFor([SCAN]);
    const subagent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_bad_submit",
            name: "submit_result",
            arguments: { summary: 42 },
          },
        ],
      },
      { text: "no submission" },
      { text: "still no submission" },
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const graph = graphFrom(result.messages);

    expect(subagent.requests).toHaveLength(3);
    const secondRequest = subagent.requests[1];
    expect(secondRequest).toBeDefined();
    expect(
      toolResults(secondRequest?.messages ?? []).some((entry) => entry.isError),
    ).toBe(true);
    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      id: "scan",
      status: "failed",
      error: { code: "missing_subagent_result" },
    });
  });
});
