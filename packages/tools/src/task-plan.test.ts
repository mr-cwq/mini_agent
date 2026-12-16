import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  createPermissionPolicy,
  DelegationRuntime,
  type GraphRecord,
  type LLMProvider,
  type Message,
  type ProviderEvent,
  type ProviderRequest,
  type RunExecutionContext,
  runAgent,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskPlanTool } from "./task-plan.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-plan-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** Routes parent turns (task_plan is present) to their own scripted provider. */
class RoutedProvider implements LLMProvider {
  readonly name = "routed";

  constructor(
    readonly parent: FakeProvider,
    readonly subagent: LLMProvider,
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const target = request.tools.some((tool) => tool.name === "task_plan")
      ? this.parent
      : this.subagent;
    return target.stream(request);
  }
}

/** Holds the first subagent turn until released, keeping a graph active. */
class GatedSubagent implements LLMProvider {
  readonly name = "gated-subagent";
  readonly started: Promise<void>;
  requests = 0;
  private releaseGate!: () => void;
  private resolveStarted!: () => void;
  private readonly gate: Promise<void>;

  constructor() {
    this.gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
    this.started = new Promise<void>((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  release(): void {
    this.releaseGate();
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests += 1;
    this.resolveStarted();
    await this.gate;
    yield* new FakeProvider([submitTurn("gated")]).stream(request);
  }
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

function planArguments(nodes: unknown[], protocolVersion = 1) {
  return { protocolVersion, nodes };
}

const SCAN = {
  id: "scan",
  type: "explore",
  prompt: "Scan.",
  dependsOn: [],
};
const SUMMARIZE = {
  id: "summarize",
  type: "reviewer",
  prompt: "Summarize.",
  dependsOn: ["scan"],
};

interface Harness {
  provider: RoutedProvider;
  records: GraphRecord[];
}

function harness(parent: FakeProvider, subagent: LLMProvider): Harness {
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

async function readJsonl(filePath: string): Promise<Record<string, unknown>[]> {
  const content = await readFile(filePath, "utf8");
  return content
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function directContext(runtime: DelegationRuntime) {
  const signal = new AbortController().signal;
  const execution: RunExecutionContext = {
    provider: new FakeProvider([]),
    model: "test-model",
    permissions: createPermissionPolicy("ask"),
    workspaceRoot: workspace,
  };
  return {
    workspaceRoot: workspace,
    signal,
    sessionId: "session_1",
    toolCallId: "call_plan",
    delegation: { execution, signal, runtime, emit: () => undefined },
  };
}

describe("task_plan tool", () => {
  it("runs a two-node plan in dependency order and reports plan order", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([SUMMARIZE, SCAN]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      submitTurn("scanned"),
      submitTurn("summarized"),
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const toolResult = toolResultFor(result.messages, "call_plan");

    expect(toolResult?.isError).toBe(false);
    const graph = JSON.parse(toolResult?.content ?? "{}") as {
      planId: string;
      status: string;
      counts: { total: number; nodes: { completed: number } };
      nodes: Array<{
        id: string;
        status: string;
        transcriptPath: string;
        envelope: { summary: string };
      }>;
    };
    expect(graph.planId).toMatch(/^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(graph.status).toBe("completed");
    expect(graph.counts).toMatchObject({ total: 2, nodes: { completed: 2 } });
    expect(graph.nodes.map((node) => node.id)).toEqual(["summarize", "scan"]);
    expect(graph.nodes.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(graph.nodes[0]?.envelope.summary).toBe("summarized");
    expect(graph.nodes[1]?.envelope.summary).toBe("scanned");

    // Dependency order, not plan order, drives execution.
    expect(subagent.requests).toHaveLength(2);
    expect(subagent.requests[0]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "Scan." }] },
    ]);
    expect(subagent.requests[1]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "Summarize." }] },
    ]);
    expect(subagent.requests[0]?.tools.map((tool) => tool.name)).not.toContain(
      "task_plan",
    );

    expect(graph.nodes[1]?.transcriptPath).toBe(
      `.mini-agent/subagents/session_1/${graph.planId}/scan/attempt-1.jsonl`,
    );
    const transcript = await readJsonl(
      path.join(
        workspace,
        ".mini-agent",
        "subagents",
        "session_1",
        graph.planId,
        "scan",
        "attempt-1.jsonl",
      ),
    );
    expect(transcript[0]).toMatchObject({
      type: "subagent_start",
      planId: graph.planId,
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
    });
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "completed", summary: "scanned" },
    });

    expect(test.records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_started",
      "node_finished",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(test.records.map((record) => record.graphSeq)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(test.records.every((record) => record.planId === graph.planId)).toBe(
      true,
    );
  });

  it("returns a rejection with the plan id and runs no node", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([
              SCAN,
              { ...SCAN, prompt: "Scan again." },
            ]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const toolResult = toolResultFor(result.messages, "call_plan");
    const envelope = JSON.parse(toolResult?.content ?? "{}") as {
      planId: string;
      status: string;
      errors: Array<{ code: string }>;
    };

    expect(toolResult?.isError).toBe(true);
    expect(envelope.planId).toMatch(/^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(envelope.status).toBe("rejected");
    expect(envelope.errors[0]?.code).toBe("duplicate_node_id");
    expect(subagent.requests).toHaveLength(0);
    // #74 owns the plan_rejected record; no node or graph record may exist.
    expectNoNodeOrGraphRecords(test.records);
  });

  it("keeps shape errors generic and writes no protocol result", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: {
              protocolVersion: 1,
              planId: "plan_model_supplied",
              nodes: [SCAN],
            },
          },
        ],
      },
      { text: "parent done" },
    ]);
    const test = harness(parent, new FakeProvider([]));

    const result = await runAgent("delegate", options(test));
    const toolResult = toolResultFor(result.messages, "call_plan");

    expect(toolResult?.isError).toBe(true);
    expect(toolResult?.content).toContain("Invalid arguments for task_plan");
    expect(toolResult?.content).not.toContain('"rejected"');
    expect(test.records).toEqual([]);
  });

  it("rejects implementer plans in plan mode before any node", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([
              SCAN,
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
    const subagent = new FakeProvider([]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, { permissions: createPermissionPolicy("plan") }),
    );
    const envelope = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as { planId: string; status: string; errors: Array<{ code: string }> };

    expect(envelope.status).toBe("rejected");
    expect(envelope.planId).toMatch(/^plan_/);
    expect(envelope.errors.map((error) => error.code)).toContain(
      "plan_mode_implementer_forbidden",
    );
    expect(subagent.requests).toHaveLength(0);
    // #74 owns the plan_rejected record; no node or graph record may exist.
    expectNoNodeOrGraphRecords(test.records);
  });

  it("rejects implementers with isolation_unavailable until isolation ships", async () => {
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
    const subagent = new FakeProvider([]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const envelope = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      errors: Array<{
        code: string;
        details: { reason: string; nodeIds: string[] };
      }>;
    };

    expect(envelope.status).toBe("rejected");
    expect(envelope.planId).toMatch(/^plan_/);
    expect(envelope.errors[0]).toMatchObject({
      code: "isolation_unavailable",
      details: {
        reason: "worktree_isolation_unavailable",
        nodeIds: ["change"],
      },
    });
    expect(subagent.requests).toHaveLength(0);
    // #74 owns the plan_rejected record; no node or graph record may exist.
    expectNoNodeOrGraphRecords(test.records);
  });

  it("rejects a second simultaneous graph without queueing it", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan_1",
            name: "task_plan",
            arguments: planArguments([SCAN]),
          },
          {
            id: "call_plan_2",
            name: "task_plan",
            arguments: planArguments([SUMMARIZE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new GatedSubagent();
    const test = harness(parent, subagent);

    const running = runAgent("delegate", options(test));
    // By the time the first node reaches its provider, the second call has
    // already been refused; releasing now lets the active graph finish.
    await subagent.started;
    subagent.release();
    const result = await running;

    const first = toolResultFor(result.messages, "call_plan_1");
    const second = toolResultFor(result.messages, "call_plan_2");

    expect(first?.isError).toBe(false);
    const graph = JSON.parse(first?.content ?? "{}") as {
      planId: string;
      status: string;
    };
    expect(graph.status).toBe("completed");

    expect(second?.isError).toBe(true);
    const rejection = JSON.parse(second?.content ?? "{}") as {
      planId: null;
      status: string;
      errors: Array<{ code: string; details: { activePlanId: string } }>;
    };
    expect(rejection).toMatchObject({ status: "rejected", planId: null });
    expect(rejection.errors[0]).toMatchObject({
      code: "graph_already_active",
      details: { activePlanId: graph.planId },
    });
    expect(subagent.requests).toBe(1);
  });

  it("releases the lease after a rejection so a later plan can run", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_bad",
            name: "task_plan",
            arguments: planArguments([SCAN, { ...SCAN }]),
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_good",
            name: "task_plan",
            arguments: planArguments([SCAN]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([submitTurn("scanned")]);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));

    expect(toolResultFor(result.messages, "call_bad")?.isError).toBe(true);
    expect(toolResultFor(result.messages, "call_good")?.isError).toBe(false);
    expect(subagent.requests).toHaveLength(1);
  });

  it("runs a read-only plan in plan mode", async () => {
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
    const test = harness(parent, new FakeProvider([submitTurn("scanned")]));

    const result = await runAgent(
      "delegate",
      options(test, { permissions: createPermissionPolicy("plan") }),
    );

    const toolResult = toolResultFor(result.messages, "call_plan");
    expect(toolResult?.isError).toBe(false);
    expect(JSON.parse(toolResult?.content ?? "{}")).toMatchObject({
      status: "completed",
    });
  });

  it("rejects a call without a delegation context", async () => {
    const result = await taskPlanTool.execute(planArguments([SCAN]), {
      workspaceRoot: workspace,
      signal: new AbortController().signal,
    });

    const envelope = JSON.parse(result.content) as {
      planId: null;
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.isError).toBe(true);
    expect(envelope).toMatchObject({ planId: null, status: "rejected" });
    expect(envelope.errors[0]?.code).toBe("delegation_unavailable");
  });

  it("rejects a nested call from a subagent Run", async () => {
    const result = await taskPlanTool.execute(
      planArguments([SCAN]),
      directContext(new DelegationRuntime({ depth: 1 })),
    );

    const envelope = JSON.parse(result.content) as {
      planId: null;
      errors: Array<{ code: string }>;
    };
    expect(envelope.planId).toBeNull();
    expect(envelope.errors[0]?.code).toBe("nested_delegation_forbidden");
  });

  it("reports the active plan id while the lease is held", async () => {
    const runtime = new DelegationRuntime();
    const activePlanId = "plan_0123456789ABCDEFGHJKMNPQRS";
    expect(runtime.tryAcquireGraph(activePlanId)).toBe(true);

    const result = await taskPlanTool.execute(
      planArguments([SCAN]),
      directContext(runtime),
    );

    const envelope = JSON.parse(result.content) as {
      planId: null;
      errors: Array<{ code: string; details: { activePlanId: string } }>;
    };
    expect(envelope.planId).toBeNull();
    expect(envelope.errors[0]).toMatchObject({
      code: "graph_already_active",
      details: { activePlanId },
    });
  });
});

const GRAPH_RECORD_TYPES = new Set<string>([
  "plan_started",
  "node_started",
  "node_finished",
  "graph_finished",
]);

/** #74 owns the plan_rejected record; no node or graph record may exist here. */
function expectNoNodeOrGraphRecords(records: GraphRecord[]): void {
  expect(
    records.filter((record) => GRAPH_RECORD_TYPES.has(record.type)),
  ).toEqual([]);
}
