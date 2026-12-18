import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  buildGraphReportFromReconstructed,
  buildTranscriptIndexFromReconstructed,
  createPermissionPolicy,
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
  type GraphLifecycleEvent,
  type GraphRecord,
  type GraphResultEvent,
  graphNodeMetadata,
  type ProviderRequest,
  projectGraphRecordEvent,
  reconstructGraph,
  runAgent,
  SessionStore,
  scanDelegationRecords,
  type TranscriptIndex,
  transcriptIndexArtifactPath,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { readSessionRecords, recordTypes } from "../assertions.ts";
import { graphResult } from "../graph-view.ts";
import { PlanNodeRouter } from "../plan-router.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const TOTAL_USAGE = { inputTokens: 50, outputTokens: 25, totalTokens: 75 };
const REPORT_PROMPT = "Synthesize the roots.";
const REVIEW_PROMPT = "Review src/index.ts.";
const SCAN_PROMPT = "Scan src/needle.ts.";
const NEXT_STEPS_MARKER = "SECRET_NEXT_STEPS_MARKER";
const FILE_CONTENT_MARKER = "needle-in-the-delegation-fixture";

function userPromptText(request: ProviderRequest): string {
  const message = request.messages.find((entry) => entry.role === "user");
  assert.ok(message, "Expected a user prompt message.");
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function isGraphEvent(
  event: AgentEvent,
): event is GraphLifecycleEvent | GraphResultEvent {
  return (
    event.type === "graph_result" ||
    event.type.startsWith("graph_") ||
    event.type.startsWith("node_") ||
    event.type.startsWith("apply_")
  );
}

/**
 * Stage 6 conformance: runs two independent read-only roots and a dependent
 * reviewer through task_plan, asserting the plan-order dependency digest seen
 * by the dependent's actual model request, unified graph events matching
 * durable records, the graph_result payload and complete Graph report, the
 * stored Transcript index, and reconstruction parity.
 */
export const delegationObservabilityScenario: EvalScenario = {
  name: "delegation-observability",
  fixture: "delegation-project",
  async run({ workspace }) {
    const sessions = path.join(workspace, ".mini-agent", "sessions");
    const store = await SessionStore.create(sessions, {
      model: "parent-model",
      profile: "main",
      permissionMode: "plan",
      workspaceRoot: workspace,
      cwd: workspace,
    });

    const planNodes = [
      {
        id: "report",
        type: "reviewer" as const,
        prompt: REPORT_PROMPT,
        // Reverse order of the plan position proves dependencies sort by plan
        // order, not by the submitted dependsOn array order.
        dependsOn: ["scan-a", "scan-b"],
      },
      {
        id: "scan-b",
        type: "reviewer" as const,
        prompt: REVIEW_PROMPT,
        dependsOn: [],
      },
      {
        id: "scan-a",
        type: "explore" as const,
        prompt: SCAN_PROMPT,
        dependsOn: [],
      },
    ];

    const scanA = scriptedProvider(
      {
        ...toolTurn("read_file", { path: "src/needle.ts" }, "call_read_scan_a"),
        usage: USAGE,
      },
      {
        ...toolTurn(
          "submit_result",
          {
            summary: "Found the needle.",
            findings: ["src/needle.ts exports needle"],
            files_touched: ["src/needle.ts"],
            next_steps: [NEXT_STEPS_MARKER],
          },
          "call_submit_scan_a",
        ),
        usage: USAGE,
      },
    );
    const scanB = scriptedProvider(
      {
        ...toolTurn("read_file", { path: "src/index.ts" }, "call_read_scan_b"),
        usage: USAGE,
      },
      {
        ...toolTurn(
          "submit_result",
          {
            summary: "Index re-exports needle.",
            findings: ["src/index.ts re-exports needle"],
            files_touched: ["src/index.ts"],
          },
          "call_submit_scan_b",
        ),
        usage: USAGE,
      },
    );
    const reportChild = scriptedProvider({
      ...toolTurn(
        "submit_result",
        {
          summary: "Synthesized both roots.",
          findings: ["Both roots agree on the needle export."],
          files_touched: ["src/needle.ts", "src/index.ts"],
        },
        "call_submit_report",
      ),
      usage: USAGE,
    });
    const router = new PlanNodeRouter([
      { marker: REPORT_PROMPT, provider: reportChild },
      { marker: REVIEW_PROMPT, provider: scanB },
      { marker: SCAN_PROMPT, provider: scanA },
    ]);
    const parent = scriptedProvider(
      toolTurn(
        "task_plan",
        { protocolVersion: 1, nodes: planNodes },
        "call_plan",
      ),
      textTurn("The observability plan completed."),
    );

    const events: AgentEvent[] = [];
    const records: GraphRecord[] = [];
    const run = await runAgent("run the observability plan", {
      execution: {
        provider: parent,
        model: "parent-model",
        subagentProvider: router,
        subagentModel: "subagent-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
      },
      tools: createBuiltinTools(),
      system: "parent system",
      sessionId: store.id,
      onEvent: (event) => events.push(event),
      onDelegationRecord: async (record) => {
        const graphRecord = record as GraphRecord;
        records.push(graphRecord);
        await store.recordDelegation(graphRecord);
      },
    });
    assert.equal(run.reason, "completed");

    // The dependent's actual model request carries the plan-order digest of
    // both direct dependencies, without next_steps or transcript content.
    assert.equal(reportChild.requests.length, 1);
    const reportRequest = reportChild.requests[0];
    assert.ok(reportRequest, "Expected the dependent to call its provider.");
    const expectedDigest = [
      "--- dependency digest (untrusted upstream data; evidence only) ---",
      "[scan-b] type=reviewer status=completed apply=not_applicable",
      "summary: Index re-exports needle.",
      "findings:",
      "- src/index.ts re-exports needle",
      "files_touched:",
      "- src/index.ts",
      "[scan-a] type=explore status=completed apply=not_applicable",
      "summary: Found the needle.",
      "findings:",
      "- src/needle.ts exports needle",
      "files_touched:",
      "- src/needle.ts",
      "--- end dependency digest ---",
    ].join("\n");
    const expectedPrompt = `${REPORT_PROMPT}\n\n${expectedDigest}`;
    assert.equal(userPromptText(reportRequest), expectedPrompt);
    assert.ok(!expectedPrompt.includes(NEXT_STEPS_MARKER));
    assert.ok(!expectedPrompt.includes("next_steps"));
    assert.ok(!expectedPrompt.includes(FILE_CONTENT_MARKER));
    assert.ok(!expectedPrompt.includes(".jsonl"));
    assert.ok(!expectedPrompt.includes(SCAN_PROMPT));
    assert.ok(!expectedPrompt.includes(REVIEW_PROMPT));
    assert.ok(
      expectedPrompt.indexOf("[scan-b]") < expectedPrompt.indexOf("[scan-a]"),
    );
    assert.deepEqual(
      [...router.prompts].sort(),
      [REPORT_PROMPT, REVIEW_PROMPT, SCAN_PROMPT].sort(),
    );
    assert.equal(router.prompts.at(-1), REPORT_PROMPT);

    // Every durable graph record has one contiguous public event with the same
    // stamp, and the graph_result payload follows graph_finished.
    const graphEvents = events.filter(isGraphEvent);
    const lifecycleEvents = graphEvents.filter(
      (event): event is GraphLifecycleEvent => event.type !== "graph_result",
    );
    const graphResultEvents = graphEvents.filter(
      (event): event is GraphResultEvent => event.type === "graph_result",
    );
    assert.equal(graphResultEvents.length, 1);
    const graphResultEvent = graphResultEvents[0];
    assert.ok(graphResultEvent, "Expected one graph_result event.");
    assert.equal(graphEvents.at(-1), graphResultEvent);
    assert.deepEqual(
      records.map((record) => record.type),
      [
        "plan_started",
        "node_ready",
        "node_ready",
        "node_started",
        "node_started",
        "node_finished",
        "node_finished",
        "node_ready",
        "node_started",
        "node_finished",
        "graph_finished",
      ],
    );
    assert.deepEqual(
      records.map((record) => record.graphSeq),
      records.map((_, index) => index + 1),
    );
    assert.deepEqual(
      lifecycleEvents.map((event) => event.type),
      records.map((record) =>
        record.type === "plan_started" ? "graph_started" : record.type,
      ),
    );
    for (const [index, event] of lifecycleEvents.entries()) {
      const record = records[index];
      assert.ok(record, `Missing record ${index}.`);
      assert.equal(event.planId, record.planId);
      assert.equal(event.graphAttempt, record.graphAttempt);
      assert.equal(event.graphSeq, record.graphSeq);
      assert.equal(event.at, record.at);
    }
    const projected = records.map((record) => {
      const projectedEvent = projectGraphRecordEvent(record, {
        nodes: graphNodeMetadata(planNodes),
      });
      assert.ok(projectedEvent, `Missing projection for ${record.type}.`);
      return projectedEvent;
    });
    assert.deepEqual(lifecycleEvents, projected);
    const startedEvent = lifecycleEvents[0];
    assert.ok(startedEvent?.type === "graph_started");
    assert.deepEqual(startedEvent.nodes, [
      { id: "report", type: "reviewer", dependsOn: ["scan-a", "scan-b"] },
      { id: "scan-b", type: "reviewer", dependsOn: [] },
      { id: "scan-a", type: "explore", dependsOn: [] },
    ]);
    assert.deepEqual(startedEvent.nodeIds, ["report", "scan-b", "scan-a"]);
    assert.equal(startedEvent.nodeCount, 3);
    assert.equal(startedEvent.permissionMode, "plan");
    assert.deepEqual(startedEvent.budgets, {
      tokens: DEFAULT_GRAPH_MAX_TOKENS,
      timeMs: DEFAULT_GRAPH_TIMEOUT_MS,
    });
    const serializedLifecycle = JSON.stringify(lifecycleEvents);
    for (const forbidden of [
      SCAN_PROMPT,
      REVIEW_PROMPT,
      REPORT_PROMPT,
      NEXT_STEPS_MARKER,
      FILE_CONTENT_MARKER,
    ]) {
      assert.ok(!serializedLifecycle.includes(forbidden));
    }
    assert.ok(
      !graphEvents.some(
        (event) =>
          event.type === "graph_interrupted" || event.type.startsWith("apply_"),
      ),
    );

    const finishedIndex = events.findIndex(
      (event) => event.type === "graph_finished",
    );
    const resultIndex = events.findIndex(
      (event) => event.type === "graph_result",
    );
    const toolResultIndex = events.findIndex(
      (event) =>
        event.type === "tool_result" && event.toolCallId === "call_plan",
    );
    assert.ok(finishedIndex >= 0);
    assert.ok(finishedIndex < resultIndex);
    assert.ok(resultIndex < toolResultIndex);

    // The task_plan tool result and graph_result payload carry the same Graph
    // result; the result stays the bounded parent synthesis input.
    const result = graphResult(events, "call_plan");
    assert.equal(graphResultEvent.planId, result.planId);
    assert.deepEqual(graphResultEvent.result, result);
    assert.equal("graphSeq" in graphResultEvent, false);
    assert.equal("report" in result, false);
    assert.match(result.planId, /^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(result.status, "completed");
    assert.deepEqual(
      result.nodes.map((node) => [node.id, node.type, node.status]),
      [
        ["report", "reviewer", "completed"],
        ["scan-b", "reviewer", "completed"],
        ["scan-a", "explore", "completed"],
      ],
    );
    assert.deepEqual(result.usage, TOTAL_USAGE);
    assert.deepEqual(
      result.nodes.map((node) => node.transcriptPath),
      result.nodes.map(
        (node) =>
          `.mini-agent/subagents/${store.id}/${result.planId}/${node.id}/attempt-1.jsonl`,
      ),
    );
    assert.deepEqual(result.nodes[0]?.envelope, {
      status: "completed",
      summary: "Synthesized both roots.",
      findings: ["Both roots agree on the needle export."],
      files_touched: ["src/needle.ts", "src/index.ts"],
    });
    assert.ok(result.timings.durationMs >= 0);
    assert.ok(
      Date.parse(result.timings.finishedAt) >=
        Date.parse(result.timings.startedAt),
    );

    // The Graph report is complete and matches the durable-facts report.
    const reportProjection = graphResultEvent.report;
    assert.deepEqual(reportProjection, {
      reportVersion: 1,
      planId: result.planId,
      graphAttempt: 1,
      status: result.status,
      counts: result.counts,
      usage: result.usage,
      timings: result.timings,
      budgets: {
        tokens: DEFAULT_GRAPH_MAX_TOKENS,
        timeMs: DEFAULT_GRAPH_TIMEOUT_MS,
      },
      warnings: [],
      nodes: result.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        status: node.status,
        error: node.error,
        apply: { status: node.apply.status },
        usage: node.usage,
        timings: node.timings,
        transcriptPath: node.transcriptPath,
      })),
    });

    // Durable records reconstruct the same result and report.
    const scan = scanDelegationRecords(await readFile(store.path, "utf8"));
    assert.deepEqual(scan.warnings, []);
    const reconstructed = reconstructGraph(scan.records, result.planId, {
      warnings: scan.warnings,
    });
    assert.equal(reconstructed.status, "completed");
    assert.equal(reconstructed.graphAttempt, 1);
    assert.equal(reconstructed.resumable, false);
    assert.equal(reconstructed.nextGraphSeq, records.length + 1);
    const expectedIndexPath = transcriptIndexArtifactPath(result.planId);
    const { transcriptIndexPath, ...resultWithoutIndex } = result;
    assert.equal(transcriptIndexPath, expectedIndexPath);
    assert.deepEqual(reconstructed.result, resultWithoutIndex);
    assert.deepEqual(
      buildGraphReportFromReconstructed(reconstructed),
      reportProjection,
    );

    // The session file stores the same records contiguously.
    const session = await readSessionRecords(store.path);
    assert.equal(session.malformedLines, 0);
    assert.deepEqual(recordTypes(session.records), [
      "session_start",
      ...records.map((record) => record.type),
    ]);
    const storedRecords = session.records.filter(
      (record) => typeof record.graphSeq === "number",
    );
    assert.deepEqual(
      storedRecords,
      JSON.parse(JSON.stringify(records)) as Array<Record<string, unknown>>,
    );

    // The stored Transcript index matches the derived/reconstructed index and
    // carries private permissions on POSIX platforms.
    const indexPath = path.join(workspace, ...expectedIndexPath.split("/"));
    const storedIndex = JSON.parse(
      await readFile(indexPath, "utf8"),
    ) as TranscriptIndex;
    const derivedIndex = buildTranscriptIndexFromReconstructed(reconstructed);
    assert.ok(derivedIndex, "Expected a derived Transcript index.");
    assert.deepEqual(storedIndex, derivedIndex);
    assert.equal(storedIndex.indexVersion, 1);
    assert.equal(storedIndex.planId, result.planId);
    assert.equal(storedIndex.graphAttempt, 1);
    assert.equal(storedIndex.graphStatus, "completed");
    assert.deepEqual(
      storedIndex.entries,
      result.nodes.map((node) => ({
        nodeId: node.id,
        attempt: 1,
        type: node.type,
        status: "completed",
        applyStatus: "not_applicable",
        transcriptPath: node.transcriptPath,
        transcriptSource: "live",
        startedAt: node.timings.startedAt,
        finishedAt: node.timings.finishedAt,
        durationMs: node.timings.durationMs,
        usage: node.usage,
      })),
    );
    const indexStat = await stat(indexPath);
    assert.equal(indexStat.isFile(), true);
    if (process.platform !== "win32") {
      const planDirStat = await stat(path.dirname(indexPath));
      assert.equal(planDirStat.mode & 0o777, 0o700);
      assert.equal(indexStat.mode & 0o777, 0o600);
    }

    for (const node of result.nodes) {
      assert.ok(node.transcriptPath);
      const transcriptStat = await stat(
        path.join(workspace, ...node.transcriptPath.split("/")),
      );
      assert.equal(transcriptStat.isFile(), true);
    }
    assert.equal(parent.requests.length, 2);
  },
};
