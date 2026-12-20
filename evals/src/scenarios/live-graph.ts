import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  type AgentRunResult,
  type ApprovalRequest,
  type Approver,
  addUsage,
  createPermissionPolicy,
  type GraphRecord,
  type LLMProvider,
  PLAN_LIMITS,
  type ProviderEvent,
  type ProviderRequest,
  runAgent,
  SessionStore,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { expectNoErrors } from "../assertions.ts";
import { git } from "../git.ts";
import { graphResult } from "../graph-view.ts";
import {
  createLiveProvider,
  type LiveEnvironment,
  requireLiveEnvironment,
} from "../live.ts";
import { scriptedProvider, toolTurn } from "../provider.ts";
import type { EvalScenario, ScenarioContext } from "../scenario.ts";
import {
  allowOnceApprover,
  lastAssistantText,
  sanitizeLiveError,
} from "./live-support.ts";

const SESSION_ID = "live-graph";
const PLAN_TOOL_CALL_ID = "call_live_graph_plan";
const PARENT_PROMPT =
  "Run the fixed live graph plan, then summarize the graph outcome in one or two sentences.";
const PARENT_SYSTEM =
  "You are the orchestrator for a fixed live graph evaluation. The harness already issued the task_plan call. After the task_plan tool result arrives, summarize the graph outcome in one or two sentences and do not call any tools.";

export const LIVE_GRAPH_GREETING = "hello from the live graph";

const EXPLORE_A_PROMPT =
  "Read docs/alpha.md and report what the ALPHA marker says. Call submit_result with a short summary, findings, and files_touched listing docs/alpha.md.";
const EXPLORE_B_PROMPT =
  "Read docs/beta.md and report what the BETA marker says. Call submit_result with a short summary, findings, and files_touched listing docs/beta.md.";
const IMPLEMENTER_C_PROMPT = `Update src/greeting.ts so its greeting value is exactly "${LIVE_GRAPH_GREETING}". Read the file first if needed, then edit or write it. Call submit_result with a short summary, findings, and files_touched listing src/greeting.ts.`;
const REVIEWER_D_PROMPT = `Review the landed src/greeting.ts. Read the file and confirm the greeting value is exactly "${LIVE_GRAPH_GREETING}". Call submit_result with a short summary, findings, and files_touched listing src/greeting.ts.`;

/** Fixed EVAL-02 plan: two parallel explores, a dependent implementer, and a reviewer. */
export const LIVE_GRAPH_PLAN = {
  protocolVersion: 1,
  nodes: [
    {
      id: "explore-a",
      type: "explore",
      prompt: EXPLORE_A_PROMPT,
      dependsOn: [],
    },
    {
      id: "explore-b",
      type: "explore",
      prompt: EXPLORE_B_PROMPT,
      dependsOn: [],
    },
    {
      id: "implementer-c",
      type: "implementer",
      prompt: IMPLEMENTER_C_PROMPT,
      dependsOn: ["explore-a"],
    },
    {
      id: "reviewer-d",
      type: "reviewer",
      prompt: REVIEWER_D_PROMPT,
      dependsOn: ["implementer-c"],
    },
  ],
} as const;

/**
 * Replaces provider errors with a message that carries no endpoint or upstream
 * response body. Live graph nodes and the final parent synthesis both use it.
 */
export class SanitizingLiveProvider implements LLMProvider {
  readonly name: string;
  private readonly inner: LLMProvider;

  constructor(inner: LLMProvider) {
    this.inner = inner;
    this.name = inner.name;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    try {
      yield* this.inner.stream(request);
    } catch (error) {
      throw sanitizeLiveError(error);
    }
  }
}

/**
 * Emits the fixed `task_plan` call on the first turn and delegates every later
 * parent turn (the final synthesis) to the real live provider.
 */
export class ScriptedPlanParentProvider implements LLMProvider {
  readonly name = "live-graph-parent";
  liveCalls = 0;
  private scriptedTurn = true;
  private readonly scripted = scriptedProvider(
    toolTurn("task_plan", LIVE_GRAPH_PLAN, PLAN_TOOL_CALL_ID),
  );
  private readonly live: LLMProvider;

  constructor(live: LLMProvider) {
    this.live = live;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    if (this.scriptedTurn) {
      this.scriptedTurn = false;
      yield* this.scripted.stream(request);
      return;
    }
    this.liveCalls += 1;
    yield* this.live.stream(request);
  }
}

function initializeGitRepository(workspace: string): void {
  try {
    git(workspace, ["init", "-q"]);
  } catch (error) {
    throw new Error(
      `live-graph requires git on PATH: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  git(workspace, ["config", "user.email", "eval@example.com"]);
  git(workspace, ["config", "user.name", "Eval User"]);
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-qm", "initial"]);
}

/**
 * Runs the fixed EVAL-02 graph with the supplied provider. The scenario passes
 * a real OpenAI-compatible provider; tests may pass a scripted provider to
 * exercise the scenario mechanics without network access.
 */
export async function executeLiveGraph(
  context: ScenarioContext,
  environment: LiveEnvironment,
  liveProvider: LLMProvider,
): Promise<void> {
  initializeGitRepository(context.workspace);

  const sessions = path.join(context.workspace, ".mini-agent", "sessions");
  const store = await SessionStore.create(sessions, {
    model: environment.model,
    profile: "live-eval",
    permissionMode: "ask",
    workspaceRoot: context.workspace,
    cwd: context.workspace,
  });

  const parentProvider = new ScriptedPlanParentProvider(liveProvider);
  const approvalRequests: ApprovalRequest[] = [];
  const approver: Approver = {
    async request(request) {
      approvalRequests.push(request);
      return allowOnceApprover.request(request);
    },
  };
  const events: AgentEvent[] = [];
  let run: AgentRunResult;
  try {
    run = await runAgent(PARENT_PROMPT, {
      execution: {
        provider: parentProvider,
        model: environment.model,
        subagentProvider: liveProvider,
        subagentModel: environment.model,
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: context.workspace,
        approver,
        checkpoint: {
          async createCheckpoint() {
            return {
              checkpointId: "cp_live_graph",
              complete: true,
              fileCount: 0,
              bytes: 0,
            };
          },
        },
        maxSteps: 6,
      },
      tools: createBuiltinTools(),
      system: PARENT_SYSTEM,
      sessionId: SESSION_ID,
      onEvent: (event) => events.push(event),
      onDelegationRecord: async (record) => {
        await store.recordDelegation(record as GraphRecord);
      },
    });
  } catch (error) {
    throw sanitizeLiveError(error);
  }

  const graph = graphResult(events, PLAN_TOOL_CALL_ID);
  context.reportUsage(addUsage(run.usage, graph.usage));

  assert.equal(run.reason, "completed");
  expectNoErrors(events);
  assert.ok(
    parentProvider.liveCalls > 0,
    "Expected the final parent synthesis to use the live provider.",
  );
  assert.ok(
    lastAssistantText(run.messages).trim().length > 0,
    "Expected the live parent synthesis to produce text.",
  );
  assert.equal(graph.protocolVersion, 1);
  assert.match(graph.planId, /^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
  const nodeSummary = graph.nodes
    .map((node) => {
      const error =
        node.error !== null
          ? ` error=${node.error.code}:${node.error.message}`
          : "";
      const applyReason =
        node.apply.reason !== undefined
          ? ` applyReason=${node.apply.reason}`
          : "";
      return `${node.id}:${node.status}(${node.apply.status})${error}${applyReason}`;
    })
    .join("; ");
  assert.equal(
    graph.status,
    "completed",
    `Graph status was not completed: ${nodeSummary}`,
  );
  assert.deepEqual(
    graph.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      status: node.status,
      apply: node.apply.status,
    })),
    [
      {
        id: "explore-a",
        type: "explore",
        status: "completed",
        apply: "not_applicable",
      },
      {
        id: "explore-b",
        type: "explore",
        status: "completed",
        apply: "not_applicable",
      },
      {
        id: "implementer-c",
        type: "implementer",
        status: "completed",
        apply: "applied",
      },
      {
        id: "reviewer-d",
        type: "reviewer",
        status: "completed",
        apply: "not_applicable",
      },
    ],
  );
  assert.equal(graph.counts.total, 4);
  assert.equal(graph.counts.nodes.completed, 4);
  assert.equal(graph.counts.apply.applied, 1);

  const implementer = graph.nodes[2];
  assert.ok(implementer);
  assert.equal(implementer.id, "implementer-c");
  assert.equal(implementer.apply.error, null);
  assert.equal(implementer.apply.conflictRef, null);
  assert.equal(
    implementer.transcriptPath,
    `.mini-agent/delegation/${graph.planId}/node-implementer-c/attempt-1/transcript.jsonl`,
  );

  for (const node of graph.nodes) {
    assert.ok(node.transcriptPath, `Missing transcript for ${node.id}.`);
    const transcriptFile = path.join(
      context.workspace,
      ...node.transcriptPath.split("/"),
    );
    const info = await stat(transcriptFile).catch(() => undefined);
    assert.ok(info?.isFile(), `Missing transcript file for ${node.id}.`);
  }

  const graphBytes = Buffer.byteLength(JSON.stringify(graph), "utf8");
  assert.ok(
    graphBytes <= PLAN_LIMITS.maxGraphResultBytes,
    `Graph result (${graphBytes} bytes) exceeds the ${PLAN_LIMITS.maxGraphResultBytes}-byte cap.`,
  );
  for (const node of graph.nodes) {
    const nodeBytes = Buffer.byteLength(JSON.stringify(node), "utf8");
    assert.ok(
      nodeBytes <= PLAN_LIMITS.maxNodeResultBytes,
      `Node ${node.id} (${nodeBytes} bytes) exceeds the ${PLAN_LIMITS.maxNodeResultBytes}-byte cap.`,
    );
  }

  const greeting = await readFile(
    path.join(context.workspace, "src", "greeting.ts"),
    "utf8",
  );
  assert.match(
    greeting,
    new RegExp(`greeting\\s*=\\s*["']${LIVE_GRAPH_GREETING}["']`),
  );
  assert.ok(
    approvalRequests.some((request) => request.preview.kind === "apply"),
    "Expected ask mode to request approval for the implementer apply.",
  );
}

/**
 * EVAL-02: runs the fixed four-node graph against a real OpenAI-compatible
 * provider. The parent's plan call is scripted to keep the plan immutable;
 * all child executions and the final parent synthesis use the live provider.
 * Manual only: run with `pnpm eval:live --scenario live-graph`.
 */
export const liveGraphScenario: EvalScenario = {
  name: "live-graph",
  fixture: "live-graph",
  live: true,
  async run(context) {
    const environment = requireLiveEnvironment();
    const liveProvider = new SanitizingLiveProvider(
      await createLiveProvider(environment, {
        connection: "live-eval",
        policy: { retry: { maxAttempts: 1 } },
      }),
    );
    await executeLiveGraph(context, environment, liveProvider);
  },
};
