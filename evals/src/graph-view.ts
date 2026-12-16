import assert from "node:assert/strict";
import type { AgentEvent, GraphRecord, GraphResult } from "@mini-agent/core";

/** Reads the accepted Graph result from a `task_plan` tool result event. */
export function graphResult(
  events: readonly AgentEvent[],
  toolCallId: string,
): GraphResult {
  const result = events.find(
    (event) => event.type === "tool_result" && event.toolCallId === toolCallId,
  );
  assert.ok(result && result.type === "tool_result", "missing plan result");
  assert.equal(result.isError, false);
  return JSON.parse(result.content) as GraphResult;
}

export function startedNodeIds(records: readonly GraphRecord[]): string[] {
  return records.flatMap((record) =>
    record.type === "node_started" ? [record.nodeId] : [],
  );
}

export interface FinishedNode {
  nodeId: string;
  status: string;
  reason: string | undefined;
}

export function finishedNodes(records: readonly GraphRecord[]): FinishedNode[] {
  return records.flatMap((record) =>
    record.type === "node_finished"
      ? [
          {
            nodeId: record.nodeId,
            status: record.status,
            reason: record.reason,
          },
        ]
      : [],
  );
}
