import {
  graphNodeTranscriptArchivePath,
  type SubagentType,
} from "../subagent.js";
import type { Usage } from "../types.js";
import { writePrivateArtifactFile } from "./apply-artifacts.js";
import { assertSafePlanId } from "./isolation-paths.js";
import type { ApplyStatus, GraphStatus, NodeStatus } from "./protocol.js";
import {
  isReconstructedGraphResult,
  type ReconstructedGraph,
  type ReconstructedNode,
  reconstructedNodeAttempt,
} from "./reconstruct.js";

export const TRANSCRIPT_INDEX_VERSION = 1;
export const TRANSCRIPT_INDEX_FILENAME = "transcript-index.json";

/** Where an attempt's transcript pointer resolves to. */
export type TranscriptSource = "archive" | "live" | "none";

/** Facts one node attempt contributes to the Transcript index. */
export interface TranscriptIndexAttempt {
  readonly nodeId: string;
  readonly attempt: number;
  readonly type: SubagentType;
  readonly status: NodeStatus;
  readonly applyStatus?: ApplyStatus;
  readonly transcriptPath: string | null;
  readonly liveTranscriptPath?: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly usage: Usage;
}

export interface TranscriptIndexEntry {
  nodeId: string;
  attempt: number;
  type: SubagentType;
  status: NodeStatus;
  applyStatus?: ApplyStatus;
  transcriptPath: string | null;
  liveTranscriptPath?: string;
  transcriptSource: TranscriptSource;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  usage: Usage;
}

/** Ordered transcript pointers and basic facts for one Delegation graph. */
export interface TranscriptIndex {
  indexVersion: typeof TRANSCRIPT_INDEX_VERSION;
  planId: string;
  graphAttempt: number;
  graphStatus: GraphStatus;
  entries: TranscriptIndexEntry[];
}

export interface TranscriptIndexInput {
  planId: string;
  graphAttempt: number;
  graphStatus: GraphStatus;
  /** Node ids in plan order; entries follow it before attempt order. */
  planOrder: readonly string[];
  attempts: readonly TranscriptIndexAttempt[];
}

/** Workspace-relative POSIX path of the plan's convenience index artifact. */
export function transcriptIndexArtifactPath(planId: string): string {
  assertSafePlanId(planId);
  return `.mini-agent/delegation/${planId}/${TRANSCRIPT_INDEX_FILENAME}`;
}

/**
 * Pure projection of every node attempt into the Transcript index. Entries
 * sort by plan order, then attempt; transcript content and apply/conflict
 * pointers never enter the index.
 */
export function buildTranscriptIndex(
  input: TranscriptIndexInput,
): TranscriptIndex {
  const order = new Map(
    input.planOrder.map((nodeId, index) => [nodeId, index]),
  );
  const sorted = [...input.attempts].sort((left, right) => {
    const leftOrder = order.get(left.nodeId) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = order.get(right.nodeId) ?? Number.MAX_SAFE_INTEGER;
    return (
      leftOrder - rightOrder ||
      left.attempt - right.attempt ||
      (left.nodeId < right.nodeId ? -1 : left.nodeId > right.nodeId ? 1 : 0)
    );
  });
  return {
    indexVersion: TRANSCRIPT_INDEX_VERSION,
    planId: input.planId,
    graphAttempt: input.graphAttempt,
    graphStatus: input.graphStatus,
    entries: sorted.map((attempt) => projectEntry(input.planId, attempt)),
  };
}

/**
 * Derives the Transcript index from a reconstructed terminal or interrupted
 * graph. Rejected, unsupported, or record-less plans have no index.
 */
export function buildTranscriptIndexFromReconstructed(
  graph: ReconstructedGraph,
): TranscriptIndex | undefined {
  const { plan, nodes, result } = graph;
  if (!plan || !nodes || !isReconstructedGraphResult(result)) {
    return undefined;
  }
  return buildTranscriptIndex({
    planId: graph.planId,
    graphAttempt: graph.graphAttempt,
    graphStatus: result.status,
    planOrder: plan.nodes.map((node) => node.id),
    attempts: graph.attempts ?? attemptsFromNodes(nodes),
  });
}

function attemptsFromNodes(
  nodes: readonly ReconstructedNode[],
): TranscriptIndexAttempt[] {
  const attempts: TranscriptIndexAttempt[] = [];
  for (const node of nodes) {
    const attempt = reconstructedNodeAttempt(node);
    if (attempt !== undefined) {
      attempts.push(attempt);
    }
  }
  return attempts;
}

function projectEntry(
  planId: string,
  attempt: TranscriptIndexAttempt,
): TranscriptIndexEntry {
  const transcriptPath = attempt.transcriptPath ?? null;
  return {
    nodeId: attempt.nodeId,
    attempt: attempt.attempt,
    type: attempt.type,
    status: attempt.status,
    ...(attempt.applyStatus !== undefined
      ? { applyStatus: attempt.applyStatus }
      : {}),
    transcriptPath,
    ...(attempt.liveTranscriptPath !== undefined
      ? { liveTranscriptPath: attempt.liveTranscriptPath }
      : {}),
    transcriptSource: transcriptSourceFor(
      planId,
      attempt.nodeId,
      attempt.attempt,
      transcriptPath,
    ),
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt,
    durationMs: attempt.durationMs,
    usage: { ...attempt.usage },
  };
}

function transcriptSourceFor(
  planId: string,
  nodeId: string,
  attempt: number,
  transcriptPath: string | null,
): TranscriptSource {
  if (transcriptPath === null || transcriptPath === "") {
    return "none";
  }
  let archivePath: string | undefined;
  try {
    archivePath = graphNodeTranscriptArchivePath(planId, nodeId, attempt);
  } catch {
    archivePath = undefined;
  }
  return archivePath !== undefined && transcriptPath === archivePath
    ? "archive"
    : "live";
}

/**
 * Writes the Transcript index as a private `0600` JSON artifact inside the
 * plan delegation directory using the shared same-directory atomic writer.
 */
export async function writeTranscriptIndexArtifact(
  workspaceRoot: string,
  index: TranscriptIndex,
): Promise<string> {
  const relativePath = transcriptIndexArtifactPath(index.planId);
  await writePrivateArtifactFile(
    workspaceRoot,
    relativePath,
    `${JSON.stringify(index, null, 2)}\n`,
  );
  return relativePath;
}
