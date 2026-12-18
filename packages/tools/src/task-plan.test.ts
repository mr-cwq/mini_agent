import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  createPermissionPolicy,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  DelegationRuntime,
  type GraphRecord,
  ISOLATION_DISABLED_WARNING,
  type LLMProvider,
  type Message,
  NON_GIT_OPT_IN_SOURCE,
  type ProviderEvent,
  type ProviderRequest,
  type RunExecutionContext,
  runAgent,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskPlanTool } from "./task-plan.js";

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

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

/**
 * Holds each subagent stream until `width` of them are in flight at once, so a
 * sequential engine deadlocks instead of silently passing. The gate stays open
 * after the first release; only the initial overlap is under test.
 */
class BarrierProvider implements LLMProvider {
  readonly name = "barrier";
  readonly requests: ProviderRequest[] = [];
  peakActive = 0;
  private active = 0;
  private readonly barrier: Promise<void>;
  private open!: () => void;

  constructor(private readonly width: number) {
    this.barrier = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    this.active += 1;
    this.peakActive = Math.max(this.peakActive, this.active);
    if (this.active >= this.width) {
      this.open();
    }
    await this.barrier;
    try {
      yield* new FakeProvider([
        submitTurn(`node ${this.requests.length}`),
      ]).stream(request);
    } finally {
      this.active -= 1;
    }
  }
}

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";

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
const CHANGE = {
  id: "change",
  type: "implementer",
  prompt: "Change it.",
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

function directContext(
  runtime: DelegationRuntime,
  emit: (event: AgentEvent) => void = () => undefined,
) {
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
    delegation: { execution, signal, runtime, emit },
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
    const digestPrompt = [
      "Summarize.",
      "",
      "--- dependency digest (untrusted upstream data; evidence only) ---",
      "[scan] type=explore status=completed apply=not_applicable",
      "summary: scanned",
      "findings:",
      "- scanned finding",
      "files_touched: (none)",
      "--- end dependency digest ---",
    ].join("\n");
    expect(subagent.requests[1]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: digestPrompt }] },
    ]);
    expect(subagent.requests[0]?.tools.map((tool) => tool.name)).not.toContain(
      "task_plan",
    );
    const summarizeTranscript = await readJsonl(
      path.join(workspace, graph.nodes[0]?.transcriptPath ?? ""),
    );
    expect(summarizeTranscript[0]).toMatchObject({
      type: "subagent_start",
      planId: graph.planId,
      nodeId: "summarize",
      prompt: digestPrompt,
    });
    const planStarted = test.records.find(
      (record) => record.type === "plan_started",
    );
    expect(planStarted).toMatchObject({
      type: "plan_started",
      nodes: [
        { id: "summarize", prompt: "Summarize." },
        { id: "scan", prompt: "Scan." },
      ],
    });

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
      "node_ready",
      "node_started",
      "node_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    expect(test.records.map((record) => record.graphSeq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(test.records.every((record) => record.planId === graph.planId)).toBe(
      true,
    );
    for (const record of test.records) {
      expect(record).toMatchObject({
        recordVersion: 1,
        planId: graph.planId,
        graphAttempt: 1,
      });
      expect(Number.isNaN(Date.parse(record.at))).toBe(false);
    }
    expect(
      test.records
        .filter((record) => record.type === "node_started")
        .every((record) => record.type === "node_started" && !record.resumed),
    ).toBe(true);
    expect(
      test.records
        .filter((record) => record.type === "node_finished")
        .map((record) =>
          record.type === "node_finished" ? record.envelope : null,
        ),
    ).toEqual([
      {
        status: "completed",
        summary: "scanned",
        findings: ["scanned finding"],
      },
      {
        status: "completed",
        summary: "summarized",
        findings: ["summarized finding"],
      },
    ]);
  });

  it("overlaps independent read-only nodes through the shared gate", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([
              { ...SCAN, id: "scan-a", prompt: "Scan A." },
              { ...SCAN, id: "scan-b", prompt: "Scan B." },
            ]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new BarrierProvider(2);
    const test = harness(parent, subagent);

    const result = await runAgent("delegate", options(test));
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as { status: string; nodes: Array<{ status: string }> };

    expect(graph.status).toBe("completed");
    expect(graph.nodes.map((node) => node.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(subagent.peakActive).toBe(2);
    expect(test.records.map((record) => record.type)).toEqual([
      "plan_started",
      "node_ready",
      "node_ready",
      "node_started",
      "node_started",
      "node_finished",
      "node_finished",
      "graph_finished",
    ]);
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
      warnings?: string[];
    };

    expect(toolResult?.isError).toBe(true);
    expect(envelope.planId).toMatch(/^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(envelope.status).toBe("rejected");
    expect(envelope.errors[0]?.code).toBe("duplicate_node_id");
    expect(envelope.warnings).toBeUndefined();
    expect(subagent.requests).toHaveLength(0);
    // A rejected plan produces only its own record; no node or graph record.
    expect(test.records).toHaveLength(1);
    const rejected = test.records[0];
    expect(rejected).toMatchObject({
      type: "plan_rejected",
      recordVersion: 1,
      planId: envelope.planId,
      graphAttempt: 1,
      graphSeq: 1,
      stage: "validation",
    });
    expect(Number.isNaN(Date.parse(rejected?.at ?? ""))).toBe(false);
    expect(
      rejected?.type === "plan_rejected"
        ? rejected.errors.map((error) => error.code)
        : [],
    ).toEqual(["duplicate_node_id"]);
  });

  it("EV-02 emits graph_rejected for recorded rejections and nothing for control rejections", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([SCAN, { ...SCAN, prompt: "Again." }]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const test = harness(parent, new FakeProvider([]));
    const events: AgentEvent[] = [];
    const result = await runAgent("delegate", {
      ...options(test),
      onEvent: (event) => events.push(event),
    });
    const graphEvents = events.filter((event) =>
      event.type.startsWith("graph_"),
    );
    expect(graphEvents.map((event) => event.type)).toEqual(["graph_rejected"]);
    expect(graphEvents[0]).toMatchObject({
      type: "graph_rejected",
      planId: test.records[0]?.planId,
      graphAttempt: 1,
      graphSeq: 1,
      at: test.records[0]?.at,
      stage: "validation",
    });
    expect(events.some((event) => event.type === "graph_result")).toBe(false);
    const rejectedIndex = events.findIndex(
      (event) => event.type === "graph_rejected",
    );
    const toolResultIndex = events.findIndex(
      (event) =>
        event.type === "tool_result" && event.toolCallId === "call_plan",
    );
    expect(rejectedIndex).toBeGreaterThanOrEqual(0);
    expect(rejectedIndex).toBeLessThan(toolResultIndex);
    expect(toolResultFor(result.messages, "call_plan")?.isError).toBe(true);

    const controlEvents: AgentEvent[] = [];
    const nested = await taskPlanTool.execute(
      planArguments([SCAN]),
      directContext(new DelegationRuntime({ depth: 1 }), (event) =>
        controlEvents.push(event),
      ),
    );
    expect(nested.isError).toBe(true);
    const runtime = new DelegationRuntime({ depth: 0 });
    expect(runtime.tryAcquireGraph(PLAN_ID)).toBe(true);
    const active = await taskPlanTool.execute(
      planArguments([SCAN]),
      directContext(runtime, (event) => controlEvents.push(event)),
    );
    expect(active.isError).toBe(true);
    expect(controlEvents).toEqual([]);
  });

  it("PS-01 exposes only the bounded Graph result to the parent without an automatic synthesis call", async () => {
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
    const events: AgentEvent[] = [];
    const result = await runAgent("delegate", {
      ...options(test),
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    // One parent plan turn, one parent summary turn, and one turn per node:
    // no automatic synthesis model call is added.
    expect(parent.requests).toHaveLength(2);
    expect(subagent.requests).toHaveLength(2);
    const toolResult = toolResultFor(result.messages, "call_plan");
    expect(toolResult?.isError).toBe(false);
    const graph = JSON.parse(toolResult?.content ?? "{}") as {
      planId: string;
      nodes: Array<{
        id: string;
        transcriptPath: string | null;
        envelope: { summary?: string } | null;
      }>;
    };
    expect(graph).not.toHaveProperty("report");
    expect(graph.nodes.map((node) => node.id)).toEqual(["summarize", "scan"]);
    for (const node of graph.nodes) {
      expect(node.envelope).not.toBeNull();
      expect(node.transcriptPath).toBe(
        `.mini-agent/subagents/session_1/${graph.planId}/${node.id}/attempt-1.jsonl`,
      );
    }
    // The parent model sees only the task_plan tool result; the diagnostic
    // report stays on the observer event and never becomes a second payload.
    const followUp = JSON.stringify(parent.requests[1]?.messages ?? []);
    expect(followUp).toContain(graph.planId);
    expect(followUp).toContain("transcriptPath");
    expect(followUp).not.toContain("reportVersion");
    expect(followUp).not.toContain('"report":');
    const graphResult = events.find((event) => event.type === "graph_result");
    expect(graphResult).toMatchObject({
      type: "graph_result",
      planId: graph.planId,
    });
    if (graphResult?.type === "graph_result") {
      expect(graphResult.report.reportVersion).toBe(1);
    }
  });

  it("EV-01 emits graph_result after graph_finished and before each tool_result", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "task_plan",
            arguments: planArguments([SCAN]),
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_2",
            name: "task_plan",
            arguments: planArguments([
              { ...SCAN, id: "scan-2", prompt: "Scan two." },
            ]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      submitTurn("first"),
      submitTurn("second"),
    ]);
    const test = harness(parent, subagent);
    const events: AgentEvent[] = [];
    const result = await runAgent("delegate", {
      ...options(test),
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    const graphResults = events.filter(
      (event) => event.type === "graph_result",
    );
    expect(graphResults).toHaveLength(2);
    const toolResults = events.filter(
      (event) => event.type === "tool_result" && event.name === "task_plan",
    );
    expect(toolResults).toHaveLength(2);
    for (const [index, graphResult] of graphResults.entries()) {
      if (graphResult.type !== "graph_result") {
        throw new Error("expected graph_result");
      }
      const toolResult = toolResults[index];
      if (toolResult?.type !== "tool_result") {
        throw new Error("expected tool_result");
      }
      expect(graphResult).not.toHaveProperty("graphSeq");
      expect(graphResult.planId).toBe(graphResult.result.planId);
      expect(graphResult.report).toMatchObject({
        planId: graphResult.planId,
        graphAttempt: 1,
        status: "completed",
      });
      const parsed = JSON.parse(toolResult.content) as { planId: string };
      expect(parsed.planId).toBe(graphResult.planId);
      expect(graphResult.result).toEqual(parsed);
      const graphResultIndex = events.indexOf(graphResult);
      const toolResultIndex = events.indexOf(toolResult);
      const finishedIndex = events.findIndex(
        (event) =>
          event.type === "graph_finished" &&
          event.planId === graphResult.planId,
      );
      expect(finishedIndex).toBeGreaterThanOrEqual(0);
      expect(finishedIndex).toBeLessThan(graphResultIndex);
      expect(graphResultIndex).toBeLessThan(toolResultIndex);
    }
    expect(new Set(graphResults.map((event) => event.planId)).size).toBe(2);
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
    expect(test.records).toHaveLength(1);
    expect(test.records[0]).toMatchObject({
      type: "plan_rejected",
      planId: envelope.planId,
      stage: "validation",
    });
  });

  it("rejects implementers in a non-git workspace by default", async () => {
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
        reason: "non_git_workspace",
        nodeIds: ["change"],
      },
    });
    expect(subagent.requests).toHaveLength(0);
    expect(test.records).toHaveLength(1);
    expect(test.records[0]).toMatchObject({
      type: "plan_rejected",
      planId: envelope.planId,
      stage: "preflight",
    });
    expect(
      test.records[0]?.type === "plan_rejected"
        ? test.records[0].errors.map((error) => error.code)
        : [],
    ).toEqual(["isolation_unavailable"]);
  });

  it.skipIf(!gitAvailable)(
    "rejects implementers in an unborn git repository before any node",
    async () => {
      execFileSync("git", ["init", "-q", workspace], { windowsHide: true });
      const parent = new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_plan",
              name: "task_plan",
              arguments: planArguments([{ ...CHANGE, dependsOn: [] }]),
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
        status: string;
        errors: Array<{ code: string; details: { reason: string } }>;
      };

      expect(envelope.status).toBe("rejected");
      expect(envelope.errors[0]).toMatchObject({
        code: "isolation_unavailable",
        details: { reason: "baseline_unborn" },
      });
      expect(subagent.requests).toHaveLength(0);
      expect(
        test.records.every((record) => record.type === "plan_rejected"),
      ).toBe(true);
    },
  );

  it("passes configured subagent and graph budgets to the engine", async () => {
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
    const subagent = new FakeProvider([]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        subagentBudget: { maxTokens: 100, timeoutMs: 600_000 },
        delegationPolicy: {
          nonGitImplementers: "reject",
          graphMaxTokens: 50,
          graphTimeoutMs: 1_800_000,
          applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
          applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
        },
      }),
    );
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      status: string;
      nodes: Array<{
        status: string;
        usage: { totalTokens: number };
        timings: { startedAt: string | null };
        error: { code: string; details: { dimension: string } } | null;
      }>;
    };

    expect(graph.status).toBe("failed");
    expect(graph.nodes[0]).toMatchObject({
      status: "budget_exceeded",
      usage: { totalTokens: 0 },
      timings: { startedAt: null },
      error: {
        code: "graph_budget_exceeded",
        details: { dimension: "tokens" },
      },
    });
    expect(subagent.requests).toHaveLength(0);
    expect(test.records[0]).toMatchObject({
      type: "plan_started",
      budgets: { tokens: 50, timeMs: 1_800_000 },
    });
    expect(
      test.records.find(
        (record) => record.type === "node_finished" && record.nodeId === "scan",
      ),
    ).toMatchObject({
      status: "budget_exceeded",
      reason: "graph_tokens",
      startedAt: null,
    });
  });

  it("runs implementers serially with the configured non-git opt-in", async () => {
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments([SCAN, CHANGE]),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const subagent = new FakeProvider([
      submitTurn("scanned"),
      {
        toolCalls: [
          {
            id: "call_write_in_place",
            name: "write_file",
            arguments: { path: "in-place.txt", content: "unisolated\n" },
          },
        ],
      },
      submitTurn("changed"),
    ]);
    const test = harness(parent, subagent);

    const result = await runAgent(
      "delegate",
      options(test, {
        approver: {
          async request() {
            return { scope: "once" };
          },
        },
        delegationPolicy: {
          nonGitImplementers: "serial-unisolated",
          graphMaxTokens: 500_000,
          graphTimeoutMs: 1_800_000,
          applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
          applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
        },
      }),
    );
    const graph = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      status: string;
      nodes: Array<{ id: string; status: string; apply: { status: string } }>;
      warnings?: string[];
    };

    expect(graph.status).toBe("completed");
    expect(graph.nodes.map((node) => node.id)).toEqual(["scan", "change"]);
    expect(graph.nodes[1]).toMatchObject({
      status: "completed",
      apply: { status: "not_applicable" },
    });
    expect(graph.nodes[1]).not.toHaveProperty("worktree");
    expect(graph.warnings).toEqual([
      `${ISOLATION_DISABLED_WARNING} (config: ${NON_GIT_OPT_IN_SOURCE}=serial-unisolated)`,
    ]);

    // The implementer child gets its writable tool set, never orchestration,
    // and writes directly into the parent workspace without worktree state.
    expect(subagent.requests).toHaveLength(3);
    const implementerTools = subagent.requests[1]?.tools.map(
      (tool) => tool.name,
    );
    expect(implementerTools).toContain("write_file");
    expect(implementerTools).not.toContain("task_plan");
    await expect(
      readFile(path.join(workspace, "in-place.txt"), "utf8"),
    ).resolves.toBe("unisolated\n");
    await expect(
      access(path.join(workspace, ".mini-agent", "worktrees")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const changeStarted = test.records.find(
      (record) => record.type === "node_started" && record.nodeId === "change",
    );
    const changeFinished = test.records.find(
      (record) => record.type === "node_finished" && record.nodeId === "change",
    );
    expect(changeStarted).toMatchObject({
      subagentType: "implementer",
      kind: "implementer",
    });
    expect(changeStarted).not.toHaveProperty("worktree");
    expect(changeFinished).not.toHaveProperty("worktreePreserved");

    expect(test.records[0]).toMatchObject({
      type: "plan_started",
      isolationMode: "serial-unisolated",
      isolationSource: NON_GIT_OPT_IN_SOURCE,
      warnings: [
        `${ISOLATION_DISABLED_WARNING} (config: ${NON_GIT_OPT_IN_SOURCE}=serial-unisolated)`,
      ],
    });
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
    // The control rejection has planId null and writes no record.
    expect(test.records.every((record) => record.planId === graph.planId)).toBe(
      true,
    );
    expect(test.records.some((record) => record.type === "plan_rejected")).toBe(
      false,
    );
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

  it.each(["plan", "auto"] as const)(
    "runs a read-only plan in %s mode",
    async (mode) => {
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
        options(test, { permissions: createPermissionPolicy(mode) }),
      );

      const toolResult = toolResultFor(result.messages, "call_plan");
      expect(toolResult?.isError).toBe(false);
      expect(JSON.parse(toolResult?.content ?? "{}")).toMatchObject({
        status: "completed",
      });
    },
  );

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

  it("writes no record for a control rejection even with a sink", async () => {
    const records: GraphRecord[] = [];
    const runtime = new DelegationRuntime({
      recordSink: async (record) => {
        records.push(record as GraphRecord);
      },
    });
    const activePlanId = "plan_0123456789ABCDEFGHJKMNPQRS";
    expect(runtime.tryAcquireGraph(activePlanId)).toBe(true);

    const result = await taskPlanTool.execute(
      planArguments([SCAN]),
      directContext(runtime),
    );

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({
      status: "rejected",
      planId: null,
    });
    expect(records).toEqual([]);
  });

  it("keeps a rejection result when the rejection record write fails", async () => {
    const runtime = new DelegationRuntime({
      recordSink: async () => {
        throw new Error("disk full");
      },
    });

    const result = await taskPlanTool.execute(
      planArguments([SCAN, { ...SCAN }]),
      directContext(runtime),
    );

    const envelope = JSON.parse(result.content) as {
      status: string;
      errors: Array<{ code: string }>;
      warnings?: string[];
    };
    expect(result.isError).toBe(true);
    expect(envelope.status).toBe("rejected");
    expect(envelope.errors[0]?.code).toBe("duplicate_node_id");
    expect(envelope.warnings).toEqual([
      "The plan rejection could not be recorded; the session audit trail is incomplete.",
    ]);
  });

  it("returns session_not_durable when an accepted graph append fails", async () => {
    const provider = new FakeProvider([]);
    const signal = new AbortController().signal;
    const execution: RunExecutionContext = {
      provider,
      model: "test-model",
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
    };
    const runtime = new DelegationRuntime({
      recordSink: async () => {
        throw new Error("disk full");
      },
    });

    const result = await taskPlanTool.execute(planArguments([SCAN]), {
      workspaceRoot: workspace,
      signal,
      sessionId: "session_1",
      toolCallId: "call_plan",
      delegation: { execution, signal, runtime, emit: () => undefined },
    });

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "error",
      code: "session_not_durable",
      planId: expect.stringMatching(/^plan_/),
    });
    expect(typeof body.message).toBe("string");
    expect(provider.requests).toHaveLength(0);
  });

  it("records the complete rejection when the model envelope is capped", async () => {
    const nodes = Array.from({ length: 16 }, (_, nodeIndex) => ({
      id: `n${nodeIndex}`,
      type: "explore",
      prompt: "ok",
      dependsOn: Array.from(
        { length: 64 },
        (_, dependencyIndex) => `missing-${nodeIndex}-${dependencyIndex}`,
      ),
    }));
    const parent = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_plan",
            name: "task_plan",
            arguments: planArguments(nodes),
          },
        ],
      },
      { text: "parent done" },
    ]);
    const test = harness(parent, new FakeProvider([]));

    const result = await runAgent("delegate", options(test));
    const envelope = JSON.parse(
      toolResultFor(result.messages, "call_plan")?.content ?? "{}",
    ) as {
      planId: string;
      errorsOmitted?: number;
      errors: Array<{ code: string }>;
    };

    // 64 unknown dependencies per node plus the plan-level node cap.
    const expectedErrors = 16 * 64 + 1;
    expect(envelope.errorsOmitted).toBeGreaterThan(0);
    expect(envelope.errors.length).toBeLessThan(expectedErrors);

    expect(test.records).toHaveLength(1);
    const rejected = test.records[0];
    expect(rejected).toMatchObject({
      type: "plan_rejected",
      recordVersion: 1,
      planId: envelope.planId,
      graphAttempt: 1,
      graphSeq: 1,
      stage: "validation",
    });
    const recordedErrors =
      rejected?.type === "plan_rejected" ? rejected.errors : [];
    expect(recordedErrors).toHaveLength(expectedErrors);
    expect(recordedErrors[0]?.code).toBe("node_limit_exceeded");
    expect(recordedErrors.at(-1)?.code).toBe("unknown_dependency");
  });
});
