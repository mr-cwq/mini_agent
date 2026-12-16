import {
  type DelegationKind,
  type DelegationLease,
  MAX_CONCURRENT_READ_ONLY_DELEGATIONS,
} from "../delegation-scheduler.js";
import type { PermissionMode } from "../permissions.js";
import {
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
} from "../subagent.js";
import { addUsage, emptyUsage } from "../usage.js";
import {
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
  type GraphBudgetDimension,
  type GraphBudgetLimits,
  type NodeBudgetAllowance,
  TokenLedger,
} from "./budget.js";
import {
  type GraphNodeResultInput,
  type GraphResult,
  type NodeEnvelopeInput,
  type NodeError,
  projectGraphResult,
} from "./graph-result.js";
import {
  type AcceptedPlan,
  type AcceptedPlanNode,
  GraphState,
  type NodeOutcome,
  type NodeView,
} from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
} from "./node-executor.js";
import {
  countGraphStatuses,
  type GraphStatus,
  type NodeStatus,
  PROTOCOL_VERSION,
  TERMINAL_NODE_STATUSES,
} from "./protocol.js";
import {
  type GraphRecordSink,
  GraphRecordWriter,
  type IsolationMode,
  type LiveGraphStatus,
  type RecordedNodeStatus,
} from "./records.js";
import {
  type AdmissionSnapshot,
  decideAdmission,
  delegationKindFor,
} from "./scheduler.js";
import { truncateCodePoints } from "./text.js";

/** Every node attempt in Stage 1 is the first one; resume raises it later. */
const NODE_ATTEMPT = 1;
const FALLBACK_ERROR_CODE_POINTS = 1_000;

/**
 * The Run's shared delegation gate (GLOSSARY: Capacity lease). The engine
 * acquires one lease per node before it starts, so a graph and `task` never
 * exceed the same capacity.
 */
export interface DelegationGate {
  acquire(kind: DelegationKind, signal?: AbortSignal): Promise<DelegationLease>;
}

export interface GraphClock {
  nowIso(): string;
  monotonicMs(): number;
}

export const systemGraphClock: GraphClock = {
  nowIso: () => new Date().toISOString(),
  monotonicMs: () => performance.now(),
};

export interface RunGraphOptions {
  plan: AcceptedPlan;
  executor: NodeExecutor;
  signal: AbortSignal;
  permissionMode: PermissionMode;
  isolationMode: IsolationMode;
  isolationSource?: string;
  clock?: GraphClock;
  sessionId?: string;
  recordSink?: GraphRecordSink;
  warnings?: readonly string[];
  /** Graph-wide limits; the documented defaults apply when omitted. */
  graphBudget?: GraphBudgetLimits;
  /** Per-node allowance for admission; subagent defaults apply when omitted. */
  nodeAllowance?: NodeBudgetAllowance;
  /** The Run's shared capacity gate; every node runs under one of its leases. */
  gate: DelegationGate;
}

/** A child's terminal instant and facts, stamped before the batch applies it. */
interface NodeSettlement {
  readonly facts: DelegationExecutionFacts;
  readonly finishedAt: string;
  readonly finishedMono: number;
}

/** One node the engine admitted and whose child is executing. */
interface RunningNode {
  readonly id: string;
  readonly index: number;
  readonly kind: DelegationKind;
  readonly lease: DelegationLease;
  /** The allowance held in the graph ledger until this node terminates. */
  readonly reservation: number;
  readonly startedAt: string;
  readonly startedMono: number;
  /** Absent while the child runs; set exactly once at settlement. */
  settlement?: NodeSettlement;
  promise: Promise<void>;
}

/** The facts one node contributes to the result; absent when it never started. */
interface NodeRunFacts {
  usage: DelegationExecutionFacts["usage"];
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  transcriptPath: string | null;
  envelope: NodeEnvelopeInput | null;
  error: NodeError | null;
}

/**
 * Runs an accepted plan in dependency order with bounded concurrency: up to
 * three read-only nodes overlap, an implementer runs alone, and admission
 * follows plan position without overtaking. A node starts only while holding
 * the Run's shared gate lease and a graph token reservation. Failures block
 * dependents while independent branches continue. Cancellation drains in-flight
 * work and never relabels a graph whose work is already terminal. An accepted
 * graph always returns a Graph result; an unexpected engine failure still
 * returns one.
 */
export async function runGraph(options: RunGraphOptions): Promise<GraphResult> {
  const clock = options.clock ?? systemGraphClock;
  const { plan } = options;
  const nodesById = new Map(plan.nodes.map((node) => [node.id, node]));
  const state = new GraphState(plan);
  const writer = new GraphRecordWriter({
    planId: plan.planId,
    clock,
    ...(options.recordSink ? { sink: options.recordSink } : {}),
  });
  const facts = new Map<string, NodeRunFacts>();
  const inFlight = new Map<string, RunningNode>();
  let usage = emptyUsage();
  const graphBudget: GraphBudgetLimits = options.graphBudget ?? {
    maxTokens: DEFAULT_GRAPH_MAX_TOKENS,
    timeMs: DEFAULT_GRAPH_TIMEOUT_MS,
  };
  const nodeAllowance: NodeBudgetAllowance = options.nodeAllowance ?? {
    maxTokens: DEFAULT_SUBAGENT_MAX_TOKENS,
    timeoutMs: DEFAULT_SUBAGENT_TIMEOUT_MS,
  };
  const gate = options.gate;
  const ledger = new TokenLedger(graphBudget.maxTokens);
  // The admission window starts at acceptance, before plan_started is written.
  const startedAt = clock.nowIso();
  const startedMono = clock.monotonicMs();
  const deadlineMono = startedMono + graphBudget.timeMs;
  /** Set once no further node can start; admitted work drains, then settles. */
  let exhaustion: GraphBudgetDimension | null = null;

  const executeNode = async (
    node: AcceptedPlanNode,
    lease: DelegationLease,
  ): Promise<DelegationExecutionFacts> => {
    try {
      return await options.executor.execute({
        planId: plan.planId,
        nodeId: node.id,
        type: node.type,
        prompt: node.prompt,
        attempt: NODE_ATTEMPT,
        ...(options.sessionId !== undefined
          ? { sessionId: options.sessionId }
          : {}),
        signal: options.signal,
        lease,
      });
    } catch (error) {
      // One broken adapter must not fail the graph; the node carries the code.
      return internalFailureFacts(error);
    }
  };

  const recordFinished = async (
    nodeId: string,
    status: RecordedNodeStatus,
    finishedAt: string,
    detail: { blockedBy?: readonly string[]; reason?: string } = {},
  ): Promise<void> => {
    const nodeFacts = facts.get(nodeId);
    const transcriptPath = nodeFacts?.transcriptPath;
    await writer.record({
      type: "node_finished",
      nodeId,
      attempt: NODE_ATTEMPT,
      status,
      usage: nodeFacts?.usage ?? emptyUsage(),
      startedAt: nodeFacts?.startedAt ?? null,
      finishedAt,
      durationMs: nodeFacts?.durationMs ?? 0,
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(nodeFacts?.error ? { error: nodeFacts.error } : {}),
      ...(detail.blockedBy !== undefined
        ? { blockedBy: [...detail.blockedBy] }
        : {}),
      ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
    });
  };

  const exhaust = async (dimension: GraphBudgetDimension): Promise<void> => {
    // The shortfall is graph-scoped: every unstarted node is refused with the
    // same dimension and there is no blocked cascade.
    const finishedAt = clock.nowIso();
    const error = graphBudgetError(dimension);
    for (const { id, reason } of state.markUnstartedBudgetExceeded(dimension)) {
      facts.set(id, {
        usage: emptyUsage(),
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        transcriptPath: null,
        envelope: null,
        error,
      });
      await recordFinished(id, "budget_exceeded", finishedAt, { reason });
    }
  };

  /**
   * Applies every completion observed in the same tick in plan position order,
   * so identical outcomes produce identical statuses and record order.
   */
  const applySettled = async (): Promise<void> => {
    const settled = [...inFlight.values()]
      .filter((entry) => entry.settlement !== undefined)
      .sort((left, right) => left.index - right.index);

    for (const entry of settled) {
      inFlight.delete(entry.id);
      const settlement = entry.settlement;
      if (settlement === undefined) {
        continue;
      }
      const execution = settlement.facts;
      const finishedAt = settlement.finishedAt;

      // Termination releases the unused allowance and charges observed usage.
      // The capacity lease was already released at settlement.
      ledger.settle(entry.reservation, execution.usage.totalTokens);
      usage = addUsage(usage, execution.usage);
      const durationMs = Math.max(
        0,
        Math.round(settlement.finishedMono - entry.startedMono),
      );
      const projection = projectExecution(execution);
      const nodeFacts: NodeRunFacts = {
        usage: execution.usage,
        startedAt: entry.startedAt,
        finishedAt,
        durationMs,
        transcriptPath: execution.transcriptPath ?? null,
        envelope: projection.envelope,
        error: projection.error,
      };
      facts.set(entry.id, nodeFacts);

      const outcome = projection.outcome;
      // Cancellation wins over a non-completed outcome for a node that is
      // still non-terminal when its settlement commits; the sweep owns that
      // status. A terminal node keeps its committed status, and a completed
      // result is always preserved.
      if (options.signal.aborted && outcome !== "completed") {
        // A cancelled node reports cancellation evidence, not a failure.
        nodeFacts.envelope = cancelledEnvelope(projection.envelope);
        nodeFacts.error = null;
        continue;
      }

      const blocked = state.finishNode(entry.id, outcome);
      await recordFinished(entry.id, outcome, finishedAt);
      for (const blockedId of blocked) {
        await recordFinished(blockedId, "blocked", finishedAt, {
          ...(state.node(blockedId).blockedBy !== undefined
            ? { blockedBy: state.node(blockedId).blockedBy }
            : {}),
          reason: blockedReason(state, blockedId),
        });
      }
    }
  };

  const countInFlight = (kind: DelegationKind): number => {
    let count = 0;
    for (const entry of inFlight.values()) {
      if (entry.kind === kind) {
        count += 1;
      }
    }
    return count;
  };

  const admissionSnapshot = (): AdmissionSnapshot => ({
    ready: state.readyNodes().map((node) => ({
      id: node.id,
      kind: delegationKindFor(node.type),
    })),
    inFlightReadOnly: countInFlight("read-only"),
    inFlightExclusive: countInFlight("exclusive"),
    maxReadOnly: MAX_CONCURRENT_READ_ONLY_DELEGATIONS,
    availableTokens: ledger.available,
    allowance: nodeAllowance,
    nowMs: clock.monotonicMs(),
    deadlineMs: deadlineMono,
  });

  /**
   * Starts one decided batch in plan order. The node is `running` only after
   * the shared gate lease is held, so node timings exclude gate queueing.
   */
  const admitBatch = async (nodeIds: readonly string[]): Promise<void> => {
    for (const id of nodeIds) {
      const node = nodesById.get(id);
      if (!node) {
        throw new Error(`Accepted plan lost node "${id}".`);
      }

      // A gate wait can let the ledger move; never reserve what is gone.
      if (!ledger.canReserve(nodeAllowance.maxTokens)) {
        return;
      }
      if (clock.monotonicMs() + nodeAllowance.timeoutMs > deadlineMono) {
        exhaustion = "time";
        return;
      }
      ledger.reserve(nodeAllowance.maxTokens);

      let lease: DelegationLease;
      try {
        lease = await gate.acquire(
          delegationKindFor(node.type),
          options.signal,
        );
      } catch (error) {
        ledger.release(nodeAllowance.maxTokens);
        if (options.signal.aborted) {
          return;
        }
        throw error;
      }

      // The deadline can pass while the gate is queued; a full node timeout
      // must still fit immediately before the child starts.
      if (clock.monotonicMs() + nodeAllowance.timeoutMs > deadlineMono) {
        lease.release();
        ledger.release(nodeAllowance.maxTokens);
        exhaustion = "time";
        return;
      }
      if (options.signal.aborted) {
        lease.release();
        ledger.release(nodeAllowance.maxTokens);
        return;
      }

      const nodeStartedAt = clock.nowIso();
      const nodeStartedMono = clock.monotonicMs();
      state.startNode(node.id);
      await writer.record({
        type: "node_started",
        nodeId: node.id,
        attempt: NODE_ATTEMPT,
        subagentType: node.type,
        kind: node.type === "implementer" ? "implementer" : "read-only",
        startedAt: clock.nowIso(),
      });

      // An abort may land while the start append is in flight; the sweep then
      // owns this node and the executor must not be called. The start evidence
      // stays in the result and the cancelled record.
      if (options.signal.aborted) {
        lease.release();
        ledger.release(nodeAllowance.maxTokens);
        facts.set(node.id, {
          usage: emptyUsage(),
          startedAt: nodeStartedAt,
          finishedAt: null,
          durationMs: 0,
          transcriptPath: null,
          envelope: null,
          error: null,
        });
        return;
      }

      const entry: RunningNode = {
        id: node.id,
        index: node.index,
        kind: delegationKindFor(node.type),
        lease,
        reservation: nodeAllowance.maxTokens,
        startedAt: nodeStartedAt,
        startedMono: nodeStartedMono,
        promise: Promise.resolve(),
      };
      inFlight.set(node.id, entry);
      entry.promise = executeNode(node, lease).then((execution) => {
        // Settlement is the child's terminal instant: timings and capacity end
        // here, even while the batch application waits for its plan-order turn.
        entry.settlement = {
          facts: execution,
          finishedAt: clock.nowIso(),
          finishedMono: clock.monotonicMs(),
        };
        entry.lease.release();
      });
    }
  };

  /**
   * Waits for the next settlement, then gives every child that settled in the
   * same tick its chance to mark itself: microtasks drain before the immediate
   * runs, so the next apply pass sees the whole batch in plan order.
   */
  const waitForCompletion = async (): Promise<void> => {
    const pending = [...inFlight.values()].filter(
      (entry) => entry.settlement === undefined,
    );
    if (pending.length === 0) {
      return;
    }
    await Promise.race(pending.map((entry) => entry.promise));
    // `setImmediate` is the next event-loop turn without a timer clamp (the
    // setTimeout minimum is ~15 ms on Windows and would dominate cheap graphs).
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  /**
   * Cancellation drain: no further admission, every in-flight child settles
   * with its partial evidence, then the sweep cancels every unstarted node.
   */
  const drainAndCancel = async (): Promise<void> => {
    await Promise.allSettled(
      [...inFlight.values()].map((entry) => entry.promise),
    );
    await applySettled();
    if (!state.requestCancellation()) {
      return;
    }
    const finishedAt = clock.nowIso();
    for (const nodeId of state.cancelNonTerminal()) {
      await recordFinished(nodeId, "cancelled", finishedAt, {
        reason: "graph_cancelled",
      });
    }
  };

  try {
    await writer.record({
      type: "plan_started",
      protocolVersion: PROTOCOL_VERSION,
      permissionMode: options.permissionMode,
      isolationMode: options.isolationMode,
      ...(options.isolationSource !== undefined
        ? { isolationSource: options.isolationSource }
        : {}),
      ...(options.warnings !== undefined && options.warnings.length > 0
        ? { warnings: [...options.warnings] }
        : {}),
      budgets: { tokens: graphBudget.maxTokens, timeMs: graphBudget.timeMs },
      nodes: plan.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        dependsOn: [...node.dependsOn],
        prompt: node.prompt,
      })),
    });

    while (true) {
      await applySettled();

      if (options.signal.aborted) {
        await drainAndCancel();
        break;
      }

      if (exhaustion === null) {
        // Readiness is a fact, not an admission: every eligible pending node
        // becomes ready, and admission follows plan position among them.
        state.refreshReadiness();
        const decision = decideAdmission(admissionSnapshot());
        if (decision.type === "admit") {
          await admitBatch(decision.nodeIds);
        } else if (decision.type === "exhaust") {
          exhaustion = decision.dimension;
        }
        // An abort during a gate wait leaves the drain to the next iteration.
        if (options.signal.aborted) {
          continue;
        }
      }

      if (inFlight.size === 0) {
        // Admitted work is terminal; an exhausted graph refuses what is left.
        if (exhaustion !== null) {
          await exhaust(exhaustion);
        }
        break;
      }

      await waitForCompletion();
    }

    if (!state.isFinalizable()) {
      throw new Error("The graph stalled with non-terminal work.");
    }

    const status = state.finalize();
    const finishedAt = clock.nowIso();
    const durationMs = Math.max(
      0,
      Math.round(clock.monotonicMs() - startedMono),
    );
    const project = (): GraphResult => {
      const warnings = warningsFor(options, writer);
      return projectGraphResult({
        planId: plan.planId,
        status,
        usage,
        timings: { startedAt, finishedAt, durationMs },
        nodes: resultNodes(state, facts),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    };

    let result = project();
    await writer.record({
      type: "graph_finished",
      status: liveStatus(status),
      ...(status === "cancelled" ? { reason: "graph_cancelled" } : {}),
      counts: state.counts(),
      usage,
      startedAt,
      finishedAt,
      durationMs,
      summary: result.summary,
    });
    if (writer.omissions > 0) {
      // Republish so a failed append is visible to the orchestrator.
      result = project();
    }

    return result;
  } catch (error) {
    // No graph_finished is written: a run that never finalized must not
    // publish a terminal claim. The session reader derives `interrupted`.
    return internalErrorResult({
      plan,
      state,
      facts,
      usage,
      startedAt,
      durationMs: Math.max(0, Math.round(clock.monotonicMs() - startedMono)),
      finishedAt: clock.nowIso(),
      error,
    });
  }
}

function resultNodes(
  state: GraphState,
  facts: ReadonlyMap<string, NodeRunFacts>,
): GraphNodeResultInput[] {
  return state.nodes.map((view) => {
    const nodeFacts = facts.get(view.id);
    return {
      id: view.id,
      type: view.type,
      status: view.status,
      apply: { status: view.applyStatus, error: null, conflictRef: null },
      usage: nodeFacts?.usage ?? emptyUsage(),
      timings: {
        startedAt: nodeFacts?.startedAt ?? null,
        finishedAt: nodeFacts?.finishedAt ?? null,
        durationMs: nodeFacts?.durationMs ?? null,
      },
      transcriptPath: nodeFacts?.transcriptPath ?? null,
      envelope: nodeFacts?.envelope ?? null,
      error: nodeFacts?.error ?? blockedNodeError(view),
      ...(view.blockedBy !== undefined ? { blockedBy: view.blockedBy } : {}),
    };
  });
}

/**
 * Blocked nodes never ran, so they have no execution facts. Their result entry
 * still carries the protocol's stable blocked code and the blocking ids.
 */
function blockedNodeError(view: NodeView): NodeError | null {
  if (view.status !== "blocked") {
    return null;
  }
  const upstreamIds = [...(view.blockedBy ?? [])];
  return {
    code: "blocked_by_dependency",
    message: "Node was blocked by an upstream dependency.",
    ...(upstreamIds.length > 0 ? { details: { upstreamIds } } : {}),
  };
}

/**
 * A node the graph could not fund never started. It reports the graph-scoped
 * stable code plus the exhausted dimension, distinct from a node's own budget.
 */
function graphBudgetError(dimension: GraphBudgetDimension): NodeError {
  return {
    code: "graph_budget_exceeded",
    message: "Graph budget cannot fund another node.",
    details: { dimension },
  };
}

/**
 * A cancelled node keeps partial evidence but reports cancellation, not the
 * failure or budget outcome that raced the abort.
 */
function cancelledEnvelope(envelope: NodeEnvelopeInput): NodeEnvelopeInput {
  return {
    status: "cancelled",
    ...(envelope.summary !== undefined ? { summary: envelope.summary } : {}),
    ...(envelope.findings !== undefined ? { findings: envelope.findings } : {}),
    ...(envelope.files_touched !== undefined
      ? { files_touched: envelope.files_touched }
      : {}),
    ...(envelope.next_steps !== undefined
      ? { next_steps: envelope.next_steps }
      : {}),
  };
}

/** The state machine's blocked-reason vocabulary for an immediate blocker. */
function blockedReason(state: GraphState, nodeId: string): string {
  const blockerId = state.node(nodeId).blockedBy?.[0];
  const blockerStatus =
    blockerId === undefined ? undefined : state.node(blockerId).status;
  switch (blockerStatus) {
    case "blocked":
      return "upstream_blocked";
    case "budget_exceeded":
      return "upstream_budget_exceeded";
    default:
      return "upstream_failed";
  }
}

function warningsFor(
  options: RunGraphOptions,
  writer: GraphRecordWriter,
): string[] {
  const warnings = [...(options.warnings ?? [])];
  if (writer.omissions > 0) {
    warnings.push(
      `${writer.omissions} graph record appends failed; the audit trail is incomplete.`,
    );
  }
  return warnings;
}

function liveStatus(status: GraphStatus): LiveGraphStatus {
  if (status === "running" || status === "interrupted") {
    throw new Error(`A live graph cannot finalize as "${status}".`);
  }
  return status;
}

interface NodeProjection {
  outcome: NodeOutcome;
  envelope: NodeEnvelopeInput;
  error: NodeError | null;
}

/**
 * Maps one execution's envelope to the node's outcome, result evidence, and
 * stable error code. An adapter failure overrides the envelope's own status.
 */
function projectExecution(execution: DelegationExecutionFacts): NodeProjection {
  const source = execution.envelope;
  const failure = execution.failure
    ? { code: execution.failure.code, message: execution.failure.message }
    : undefined;

  switch (source.status) {
    case "completed":
      return {
        outcome: failure ? "failed" : "completed",
        envelope: {
          status: "completed",
          summary: source.summary,
          findings: source.findings,
          ...(source.files_touched !== undefined
            ? { files_touched: source.files_touched }
            : {}),
          ...(source.next_steps !== undefined
            ? { next_steps: source.next_steps }
            : {}),
        },
        error: failure ?? null,
      };
    case "budget_exceeded": {
      const dimension = execution.budgetExceededBy;
      return {
        outcome: failure ? "failed" : "budget_exceeded",
        envelope: {
          status: "budget_exceeded",
          summary: source.summary,
          findings: source.findings,
        },
        error: failure ?? {
          code: "node_budget_exceeded",
          message: "Node exhausted its budget before producing a result.",
          ...(dimension !== undefined ? { details: { dimension } } : {}),
        },
      };
    }
    // Graph-scoped cancellation settles a running node through the sweep, so a
    // cancelled envelope without a parent abort is an adapter failure.
    case "cancelled":
      return {
        outcome: "failed",
        envelope: { status: "cancelled", error: source.error },
        error: failure ?? { code: "cancelled", message: source.error },
      };
    case "error":
      return {
        outcome: "failed",
        envelope: { status: "error", error: source.error },
        error: failure ?? { code: "subagent_error", message: source.error },
      };
  }
}

function internalFailureFacts(error: unknown): DelegationExecutionFacts {
  const message = errorMessage(error);
  return {
    envelope: { status: "error", error: message },
    usage: emptyUsage(),
    failure: { code: "internal_error", message },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface InternalErrorInput {
  plan: AcceptedPlan;
  state: GraphState;
  facts: ReadonlyMap<string, NodeRunFacts>;
  usage: DelegationExecutionFacts["usage"];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  error: unknown;
}

/**
 * Last-resort result when the engine itself fails. Terminal node facts are
 * preserved; non-terminal nodes report `failed(internal_error)` rather than a
 * fabricated success. The projector still bounds the result; only if that
 * fails too does the literal emergency shape take over, so nothing model-facing
 * is thrown.
 */
function internalErrorResult(input: InternalErrorInput): GraphResult {
  const message = truncateCodePoints(
    `Internal delegation engine failure: ${errorMessage(input.error)}`,
    FALLBACK_ERROR_CODE_POINTS,
  );
  const viewById = new Map(input.state.nodes.map((view) => [view.id, view]));
  const entries: GraphNodeResultInput[] = input.plan.nodes.map((node) => {
    const view = viewById.get(node.id);
    const nodeFacts = input.facts.get(node.id);
    const status: NodeStatus =
      view && isTerminalNodeStatus(view.status) ? view.status : "failed";
    return {
      id: node.id,
      type: node.type,
      status,
      apply: {
        status: view?.applyStatus ?? "not_applicable",
        error: null,
        conflictRef: null,
      },
      usage: nodeFacts?.usage ?? emptyUsage(),
      timings: {
        startedAt: nodeFacts?.startedAt ?? null,
        finishedAt: nodeFacts?.finishedAt ?? null,
        durationMs: nodeFacts?.durationMs ?? null,
      },
      // A pathological pointer is the one field projection cannot truncate, so
      // the emergency path drops pointers and lets projection bound the rest.
      transcriptPath: null,
      envelope: nodeFacts?.envelope ?? null,
      error:
        nodeFacts?.error ??
        (status === "failed"
          ? { code: "internal_error", message }
          : view
            ? blockedNodeError(view)
            : null),
    };
  });
  // An engine failure is a failed graph even when earlier nodes completed:
  // the design reserves `failed` for a run whose finalization is unusable.
  const status: GraphStatus = "failed";

  try {
    return projectGraphResult({
      planId: input.plan.planId,
      status,
      usage: input.usage,
      timings: {
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
        durationMs: input.durationMs,
      },
      nodes: entries,
      warnings: [message],
    });
  } catch {
    return literalResult(input, status, entries, message);
  }
}

function literalResult(
  input: InternalErrorInput,
  status: GraphStatus,
  entries: readonly GraphNodeResultInput[],
  message: string,
): GraphResult {
  const nodes: GraphResult["nodes"] = entries.map((entry) => ({
    id: entry.id,
    type: entry.type,
    status: entry.status,
    apply: {
      status: entry.apply.status,
      error: entry.apply.error ?? null,
      conflictRef: entry.apply.conflictRef ?? null,
    },
    usage: entry.usage,
    timings: entry.timings,
    transcriptPath: null,
    envelope: null,
    error: entry.error ?? { code: "internal_error", message },
  }));
  return {
    protocolVersion: PROTOCOL_VERSION,
    planId: input.plan.planId,
    status,
    counts: countGraphStatuses(
      nodes.map((node) => ({
        status: node.status,
        applyStatus: node.apply.status,
      })),
    ),
    usage: input.usage,
    timings: {
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: input.durationMs,
    },
    summary: truncateCodePoints(
      `Plan ${input.plan.planId}: ${status}. ${message}`,
      4_000,
    ),
    warnings: [message],
    nodes,
  };
}

const TERMINAL_NODE_STATUS_SET = new Set<string>(TERMINAL_NODE_STATUSES);

function isTerminalNodeStatus(status: NodeStatus): boolean {
  return TERMINAL_NODE_STATUS_SET.has(status);
}
