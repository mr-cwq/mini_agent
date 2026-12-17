import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { NonGitImplementerPolicy } from "../config.js";
import type { RunLockGuard } from "../run-lock.js";
import { captureBaseline } from "./baseline.js";
import type { NodeBudgetAllowance } from "./budget.js";
import {
  type DelegationGate,
  type GraphClock,
  type GraphResumeSeedNode,
  runGraph,
} from "./graph-engine.js";
import type { GraphResult } from "./graph-result.js";
import { createAcceptedPlan, type SeedNodeStatus } from "./graph-state.js";
import { describeBaselineCaptureFailure } from "./isolation.js";
import {
  WorktreeError,
  worktreeAbsolutePath,
  worktreeRelativePath,
} from "./isolation-paths.js";
import type { NodeExecutor, NodeIsolation } from "./node-executor.js";
import {
  ISOLATION_REASONS,
  preflightPlan,
  type RepositoryProbe,
} from "./preflight.js";
import type { NodeStatus } from "./protocol.js";
import { TERMINAL_NODE_STATUSES } from "./protocol.js";
import type { ReconstructedGraph, ReconstructedNode } from "./reconstruct.js";
import type { GraphRecordSink } from "./records.js";

/** The stable refusal code for a graph that cannot be resumed. */
export const GRAPH_NOT_RESUMABLE = "graph_not_resumable" as const;

/** The refusal code for records written by a newer record schema. */
export const RECORD_SCHEMA_UNSUPPORTED = "record_schema_unsupported" as const;

export type GraphResumeRefusalCode =
  typeof GRAPH_NOT_RESUMABLE | typeof RECORD_SCHEMA_UNSUPPORTED;

export class GraphResumeError extends Error {
  readonly code: GraphResumeRefusalCode;
  readonly planId: string;

  constructor(
    planId: string,
    message: string,
    code: GraphResumeRefusalCode = GRAPH_NOT_RESUMABLE,
  ) {
    super(message);
    this.name = "GraphResumeError";
    this.code = code;
    this.planId = planId;
  }
}

export interface ResumeGraphOptions {
  /** Reconstruction of the interrupted plan; the only source of prior state. */
  reconstruction: ReconstructedGraph;
  executor: NodeExecutor;
  signal: AbortSignal;
  gate: DelegationGate;
  /** Worktree isolation service required to resume pending implementers. */
  isolation?: NodeIsolation;
  /** Additional audit warnings from resume validation (e.g. missing worktrees). */
  resumeWarnings?: readonly string[];
  clock?: GraphClock;
  sessionId?: string;
  recordSink?: GraphRecordSink;
  /** Current runtime per-node allowance; subagent defaults apply when omitted. */
  nodeAllowance?: NodeBudgetAllowance;
  /** Finalize as cancelled without starting nodes, even if records say continue. */
  cancel?: boolean;
  /** Workspace Run lock verified before the attempt, each admission, and finalization. */
  lock?: RunLockGuard;
}

/** Implementer nodes that still need an attempt when the graph resumes. */
export function pendingImplementerNodes(
  graph: ReconstructedGraph,
): readonly ReconstructedNode[] {
  const plan = graph.plan;
  const nodes = graph.nodes;
  if (!plan || !nodes) {
    return [];
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return plan.nodes
    .filter((node) => node.type === "implementer")
    .map((node) => byId.get(node.id))
    .filter(
      (node): node is ReconstructedNode =>
        node !== undefined && node.status === "interrupted",
    );
}

export interface ResumeIsolationValidationOptions {
  readonly reconstruction: ReconstructedGraph;
  readonly workspaceRoot: string;
  readonly policy: NonGitImplementerPolicy;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  /** Repository probe seam; defaults to the real git probe. */
  readonly probe?: RepositoryProbe;
}

export type ResumeIsolationValidationOutcome =
  | {
      readonly ok: true;
      /** False when only read-only work remains and isolation is skipped. */
      readonly required: boolean;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

/**
 * Validates repository isolation capability without writing records or
 * artifacts before `graph_resumed`. Worktree-mode plans with pending
 * implementers also run a full, non-persisted baseline capture and verify the
 * next attempt's worktree path budget. Missing old interrupted worktrees are
 * audit warnings, never blockers.
 */
export async function validateResumeIsolation(
  options: ResumeIsolationValidationOptions,
): Promise<ResumeIsolationValidationOutcome> {
  const graph = options.reconstruction;
  const plan = graph.plan;
  const nodes = graph.nodes;
  if (!plan || !nodes) {
    throw new GraphResumeError(graph.planId, graphNotResumableMessage(graph));
  }
  const pending = pendingImplementerNodes(graph);
  if (pending.length === 0) {
    return { ok: true, required: false, warnings: [] };
  }

  if (plan.isolationMode === "worktree") {
    const preflight = await preflightPlan({
      nodes: plan.nodes,
      workspaceRoot: options.workspaceRoot,
      policy: "reject",
      ...(options.probe ? { probe: options.probe } : {}),
    });
    if (!preflight.ok) {
      const issue = preflight.issues[0];
      const reason =
        typeof issue?.details?.reason === "string"
          ? issue.details.reason
          : ISOLATION_REASONS.worktreeUnavailable;
      return {
        ok: false,
        reason,
        message: `Delegation graph ${graph.planId} cannot be resumed: ${
          issue?.message ?? "worktree isolation is unavailable"
        } (${reason}).`,
        ...(issue?.details !== undefined ? { details: issue.details } : {}),
      };
    }
    if (preflight.isolationMode !== "worktree") {
      return {
        ok: false,
        reason: ISOLATION_REASONS.worktreeUnavailable,
        message: `Delegation graph ${graph.planId} cannot be resumed: worktree isolation is unavailable (${ISOLATION_REASONS.worktreeUnavailable}).`,
      };
    }

    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(options.workspaceRoot);
    } catch (error) {
      return {
        ok: false,
        reason: ISOLATION_REASONS.worktreeUnavailable,
        message: `Delegation graph ${graph.planId} cannot be resumed: workspace cannot be resolved (${ISOLATION_REASONS.worktreeUnavailable}): ${errorMessage(error)}`,
        details: { cause: "workspace_missing" },
      };
    }
    const platform = options.platform ?? process.platform;
    for (const node of pending) {
      const nextAttempt = node.attempt === null ? 1 : node.attempt + 1;
      try {
        worktreeAbsolutePath(
          workspaceRoot,
          graph.planId,
          node.id,
          nextAttempt,
          platform,
        );
      } catch (error) {
        const reason =
          error instanceof WorktreeError
            ? error.reason === ISOLATION_REASONS.worktreePathTooLong
              ? error.reason
              : ISOLATION_REASONS.worktreeUnavailable
            : ISOLATION_REASONS.worktreeUnavailable;
        return {
          ok: false,
          reason,
          message: `Delegation graph ${graph.planId} cannot be resumed: ${
            error instanceof Error ? error.message : String(error)
          } (${reason}).`,
          details: {
            ...(error instanceof WorktreeError ? error.details : {}),
            nodeId: node.id,
            attempt: nextAttempt,
          },
        };
      }
    }

    for (const node of pending) {
      const nextAttempt = node.attempt === null ? 1 : node.attempt + 1;
      const relative = worktreeRelativePath(graph.planId, node.id, nextAttempt);
      const segments = relative.split("/");
      let current = workspaceRoot;
      for (const segment of segments.slice(0, -1)) {
        current = path.join(current, segment);
        const info = await lstat(current).catch(() => undefined);
        if (
          info !== undefined &&
          (info.isSymbolicLink() || !info.isDirectory())
        ) {
          return {
            ok: false,
            reason: ISOLATION_REASONS.worktreeUnavailable,
            message: `Delegation graph ${graph.planId} cannot be resumed: worktree parent path is not a safe directory (${ISOLATION_REASONS.worktreeUnavailable}).`,
            details: {
              cause: "worktree_path_unsafe",
              nodeId: node.id,
              attempt: nextAttempt,
            },
          };
        }
      }
      const target = path.join(workspaceRoot, ...segments);
      const targetInfo = await lstat(target).catch(() => undefined);
      if (targetInfo !== undefined) {
        return {
          ok: false,
          reason: ISOLATION_REASONS.worktreeUnavailable,
          message: `Delegation graph ${graph.planId} cannot be resumed: next worktree path already exists (${ISOLATION_REASONS.worktreeUnavailable}).`,
          details: {
            cause: "path_exists",
            nodeId: node.id,
            attempt: nextAttempt,
          },
        };
      }
    }

    try {
      await captureBaseline({
        workspaceRoot,
        platform,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      const failure = describeBaselineCaptureFailure(error);
      return {
        ok: false,
        reason: failure.reason,
        message: `Delegation graph ${graph.planId} cannot be resumed: worktree baseline validation failed (${failure.reason}): ${failure.message}`,
        details: failure.details,
      };
    }

    const warnings: string[] = [];
    for (const node of nodes) {
      if (
        node.type !== "implementer" ||
        node.status !== "interrupted" ||
        !node.started ||
        node.worktree === undefined
      ) {
        continue;
      }
      const oldPath = path.join(
        workspaceRoot,
        ...node.worktree.path.split("/"),
      );
      const info = await lstat(oldPath).catch(() => undefined);
      if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
        warnings.push(
          `Interrupted implementer worktree for node "${node.id}" at ${node.worktree.path} is missing; resuming with a fresh worktree.`,
        );
      }
    }
    return { ok: true, required: true, warnings };
  }

  const preflight = await preflightPlan({
    nodes: plan.nodes,
    workspaceRoot: options.workspaceRoot,
    policy: options.policy,
    ...(options.probe ? { probe: options.probe } : {}),
  });
  if (!preflight.ok) {
    const issue = preflight.issues[0];
    const reason =
      typeof issue?.details?.reason === "string"
        ? issue.details.reason
        : ISOLATION_REASONS.worktreeUnavailable;
    return {
      ok: false,
      reason,
      message: `Delegation graph ${graph.planId} cannot be resumed: ${
        issue?.message ?? "implementer isolation is unavailable"
      }`,
      ...(issue?.details !== undefined ? { details: issue.details } : {}),
    };
  }
  if (preflight.isolationMode !== plan.isolationMode) {
    return {
      ok: false,
      reason: "isolation_mode_mismatch",
      message: `Delegation graph ${graph.planId} cannot be resumed: recorded isolation mode "${plan.isolationMode}" is not permitted (current isolation mode is "${preflight.isolationMode}").`,
    };
  }
  return { ok: true, required: true, warnings: [] };
}

/**
 * Composes reconstruction with the seeded engine: opens the next graph
 * attempt, preserves terminal nodes and their evidence, and runs only the
 * non-terminal ones. Corrupt, terminal, rejected, unsupported, or missing
 * plans are refused with `GraphResumeError`.
 */
export async function resumeGraph(
  options: ResumeGraphOptions,
): Promise<GraphResult> {
  const graph = options.reconstruction;
  const plan = graph.plan;
  const nodes = graph.nodes;
  const priorResult = graph.result;
  if (graph.status === "unsupported") {
    throw new GraphResumeError(
      graph.planId,
      graphNotResumableMessage(graph),
      RECORD_SCHEMA_UNSUPPORTED,
    );
  }
  if (
    graph.status !== "interrupted" ||
    !graph.resumable ||
    plan === undefined ||
    nodes === undefined ||
    graph.nextGraphSeq === undefined ||
    !isGraphResult(priorResult)
  ) {
    throw new GraphResumeError(graph.planId, graphNotResumableMessage(graph));
  }
  if (!Number.isInteger(plan.budgets.tokens) || plan.budgets.tokens <= 0) {
    throw new GraphResumeError(
      graph.planId,
      `Delegation graph ${graph.planId} cannot be resumed: its recorded token budget is invalid.`,
    );
  }
  const priorUsage = priorResult.usage;
  if (
    !isTokenCount(priorUsage.inputTokens) ||
    !isTokenCount(priorUsage.outputTokens) ||
    !isTokenCount(priorUsage.totalTokens)
  ) {
    throw new GraphResumeError(
      graph.planId,
      `Delegation graph ${graph.planId} cannot be resumed: its recorded usage is invalid.`,
    );
  }

  const acceptedPlan = createAcceptedPlan({
    planId: graph.planId,
    nodes: plan.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      prompt: node.prompt,
      dependsOn: node.dependsOn,
    })),
  });
  const seedNodes: GraphResumeSeedNode[] = nodes.map((node) => ({
    id: node.id,
    status: toSeedStatus(node.status, graph.planId),
    attempt: node.attempt,
    started: node.started,
    usage: node.usage,
    timings: node.timings,
    transcriptPath: node.transcriptPath,
    ...(node.worktree !== undefined ? { worktree: { ...node.worktree } } : {}),
    envelope: node.envelope,
    error: node.error,
    ...(node.blockedBy !== undefined ? { blockedBy: node.blockedBy } : {}),
  }));
  const cancel = options.cancel === true || graph.resumeAction === "cancel";
  const pendingImplementers = pendingImplementerNodes(graph);
  const needsWorktreeIsolation =
    !cancel &&
    plan.isolationMode === "worktree" &&
    pendingImplementers.length > 0;
  if (needsWorktreeIsolation && options.isolation === undefined) {
    throw new GraphResumeError(
      graph.planId,
      `Delegation graph ${graph.planId} cannot be resumed: worktree isolation is required for pending implementer nodes.`,
    );
  }

  return runGraph({
    plan: acceptedPlan,
    executor: options.executor,
    signal: options.signal,
    gate: options.gate,
    permissionMode: plan.permissionMode,
    isolationMode: plan.isolationMode,
    ...(needsWorktreeIsolation && options.isolation !== undefined
      ? { isolation: options.isolation }
      : {}),
    ...(plan.isolationSource !== undefined
      ? { isolationSource: plan.isolationSource }
      : {}),
    warnings: [...plan.warnings, ...(options.resumeWarnings ?? [])],
    graphBudget: {
      maxTokens: plan.budgets.tokens,
      timeMs: plan.budgets.timeMs,
    },
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.sessionId !== undefined
      ? { sessionId: options.sessionId }
      : {}),
    ...(options.recordSink !== undefined
      ? { recordSink: options.recordSink }
      : {}),
    ...(options.nodeAllowance !== undefined
      ? { nodeAllowance: options.nodeAllowance }
      : {}),
    ...(options.lock !== undefined ? { lock: options.lock } : {}),
    resume: {
      priorGraphAttempt: graph.graphAttempt,
      resumeAction: cancel ? "cancel" : "continue",
      nextGraphSeq: graph.nextGraphSeq,
      // Cumulative consumption of every prior attempt feeds the ledger.
      priorUsage,
      seed: { nodes: seedNodes },
    },
  });
}

function isGraphResult(
  result: ReconstructedGraph["result"],
): result is GraphResult {
  return "protocolVersion" in result && "nodes" in result && "counts" in result;
}

/** The stable explanation for why a reconstruction cannot be resumed. */
export function graphNotResumableMessage(graph: ReconstructedGraph): string {
  if (graph.status !== "interrupted") {
    return `Delegation graph ${graph.planId} cannot be resumed: status is "${graph.status}".`;
  }
  if (!graph.resumable) {
    return `Delegation graph ${graph.planId} cannot be resumed: its records are corrupt (${graph.reason ?? "record_corrupt"}).`;
  }
  return `Delegation graph ${graph.planId} cannot be resumed: its reconstructed state is incomplete.`;
}

const SEED_NODE_STATUSES = new Set<string>(TERMINAL_NODE_STATUSES);

function toSeedStatus(status: NodeStatus, planId: string): SeedNodeStatus {
  if (!SEED_NODE_STATUSES.has(status)) {
    throw new GraphResumeError(
      planId,
      `Delegation graph ${planId} cannot be resumed: node status "${status}" is not a reconstructed state.`,
    );
  }
  return status as SeedNodeStatus;
}

function isTokenCount(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
