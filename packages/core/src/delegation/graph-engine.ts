import {
  type DelegationKind,
  type DelegationLease,
  MAX_CONCURRENT_READ_ONLY_DELEGATIONS,
} from "../delegation-scheduler.js";
import type { PermissionMode } from "../permissions.js";
import { type RunLockGuard, RunLockLostError } from "../run-lock.js";
import {
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
} from "../subagent.js";
import type { Usage } from "../types.js";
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
  boundNodeEnvelope,
  type GraphNodeResultInput,
  type GraphResult,
  type NodeEnvelope,
  type NodeEnvelopeInput,
  type NodeError,
  type NodeTimings,
  type NodeWorktreeEvidence,
  projectGraphResult,
} from "./graph-result.js";
import {
  type AcceptedPlan,
  type GraphSeedNodeState,
  GraphState,
  type GraphStateSeed,
  type NodeOutcome,
  type NodeView,
} from "./graph-state.js";
import { IsolationProvisioningError } from "./isolation.js";
import {
  isSafeRelativePosixPath,
  MAX_TRANSCRIPT_PATH_LENGTH,
} from "./isolation-paths.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
  NodeExecutor,
  NodeIsolation,
  NodeIsolationFinish,
  NodeIsolationStart,
} from "./node-executor.js";
import {
  countGraphStatuses,
  type GraphStatus,
  type NodeStatus,
  PROTOCOL_VERSION,
  TERMINAL_NODE_STATUSES,
} from "./protocol.js";
import { GraphRecorder, SessionNotDurableError } from "./recorder.js";
import type {
  GraphBaselineFacts,
  GraphRecordSink,
  GraphResumedFields,
  IsolationMode,
  LiveGraphStatus,
  NodeWorktreeFacts,
  RecordedNodeStatus,
} from "./records.js";
import {
  type AdmissionSnapshot,
  decideAdmission,
  delegationKindFor,
} from "./scheduler.js";
import { truncateCodePoints } from "./text.js";

const FALLBACK_ERROR_CODE_POINTS = 1_000;
const LOCK_VERIFY_INTERVAL_MS = 50;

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

/** One node's effective prior state and evidence for a resumed attempt. */
export interface GraphResumeSeedNode extends GraphSeedNodeState {
  /** True when any prior attempt started this node. */
  readonly started: boolean;
  readonly usage: Usage;
  readonly timings: NodeTimings;
  readonly transcriptPath: string | null;
  readonly worktree?: NodeWorktreeEvidence;
  readonly envelope: NodeEnvelope | null;
  readonly error: NodeError | null;
}

export interface GraphResumeSeed {
  readonly nodes: readonly GraphResumeSeedNode[];
}

/** A resumed attempt's header, sequence, cumulative budget, and prior state. */
export interface GraphResumeOptions extends GraphResumedFields {
  /** First `graphSeq` for the continued plan; reconstruction supplies it. */
  nextGraphSeq: number;
  /** Cumulative consumption of every prior attempt. */
  priorUsage: Usage;
  /** Effective prior node states; terminal nodes keep their evidence. */
  seed: GraphResumeSeed;
}

export interface RunGraphOptions {
  plan: AcceptedPlan;
  executor: NodeExecutor;
  signal: AbortSignal;
  permissionMode: PermissionMode;
  isolationMode: IsolationMode;
  isolationSource?: string;
  /** Baseline facts recorded for an accepted worktree plan. */
  baseline?: GraphBaselineFacts;
  /** Optional worktree isolation lifecycle hooks for node attempts. */
  isolation?: NodeIsolation;
  clock?: GraphClock;
  sessionId?: string;
  recordSink?: GraphRecordSink;
  /**
   * Resumed attempt: the `graph_resumed` header is written before any node
   * starts, and the recorder continues the plan's `graphSeq` and attempt.
   */
  resume?: GraphResumeOptions;
  warnings?: readonly string[];
  /** Graph-wide limits; the documented defaults apply when omitted. */
  graphBudget?: GraphBudgetLimits;
  /** Per-node allowance for admission; subagent defaults apply when omitted. */
  nodeAllowance?: NodeBudgetAllowance;
  /** The Run's shared capacity gate; every node runs under one of its leases. */
  gate: DelegationGate;
  /**
   * Optional workspace Run lock. Verified before the attempt opens, before
   * each node admission, and before finalization; loss cancels in-flight
   * children, writes no `graph_finished`, and throws `RunLockLostError`.
   */
  lock?: RunLockGuard;
}

/** A child's terminal instant and facts, stamped before the batch applies it. */
interface NodeSettlement {
  readonly facts: DelegationExecutionFacts;
  readonly finishedAt: string;
  readonly finishedMono: number;
  readonly isolationFinish?: NodeIsolationFinish;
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
  readonly input: NodeExecutionInput;
  readonly worktree?: NodeWorktreeFacts;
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
  worktree?: NodeWorktreeEvidence;
  worktreePreserved?: boolean;
  liveTranscriptPath?: string;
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
 * graph returns a Graph result; an unexpected engine failure still returns one.
 * A failed durable record append instead throws `SessionNotDurableError`, so
 * the caller surfaces `session_not_durable` rather than a fabricated result.
 */
export async function runGraph(options: RunGraphOptions): Promise<GraphResult> {
  const clock = options.clock ?? systemGraphClock;
  const { plan } = options;
  const resume = options.resume;
  const cancelResume = resume?.resumeAction === "cancel";
  const nodesById = new Map(plan.nodes.map((node) => [node.id, node]));
  const resumeSeed = resume ? seedResumeState(resume) : undefined;
  const state = new GraphState(
    plan,
    resumeSeed ? { seed: resumeSeed.state } : {},
  );
  const lock = options.lock;
  const lockLostError = (): RunLockLostError =>
    new RunLockLostError(
      `The workspace run lock was lost while running delegation graph ${plan.planId}; no graph_finished was written.`,
    );
  const lockHeld = async (): Promise<boolean> => {
    if (!lock) {
      return true;
    }
    try {
      return await lock.verify();
    } catch {
      return false;
    }
  };
  const recorder = new GraphRecorder({
    planId: plan.planId,
    clock,
    ...(resume
      ? {
          graphAttempt: resume.priorGraphAttempt + 1,
          nextGraphSeq: resume.nextGraphSeq,
        }
      : {}),
    ...(options.recordSink ? { sink: options.recordSink } : {}),
  });
  // The engine owns a linked signal so a non-durable append can cancel
  // in-flight children without aborting the parent Run's signal.
  const runController = new AbortController();
  let notifyAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    notifyAbort = resolve;
  });
  const onParentAbort = (): void => {
    runController.abort(options.signal.reason);
    notifyAbort?.();
  };
  if (options.signal.aborted) {
    onParentAbort();
  } else {
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const signal = runController.signal;
  const facts = resumeSeed?.facts ?? new Map<string, NodeRunFacts>();
  const isolationWarnings: string[] = [];
  const inFlight = new Map<string, RunningNode>();
  let usage = resume ? resume.priorUsage : emptyUsage();
  const graphBudget: GraphBudgetLimits = options.graphBudget ?? {
    maxTokens: DEFAULT_GRAPH_MAX_TOKENS,
    timeMs: DEFAULT_GRAPH_TIMEOUT_MS,
  };
  const nodeAllowance: NodeBudgetAllowance = options.nodeAllowance ?? {
    maxTokens: DEFAULT_SUBAGENT_MAX_TOKENS,
    timeoutMs: DEFAULT_SUBAGENT_TIMEOUT_MS,
  };
  const gate = options.gate;
  const ledger = new TokenLedger(
    graphBudget.maxTokens,
    resume ? resume.priorUsage.totalTokens : 0,
  );
  // The admission window starts at acceptance, before plan_started is written.
  const startedAt = clock.nowIso();
  const startedMono = clock.monotonicMs();
  const deadlineMono = startedMono + graphBudget.timeMs;
  /** Set once no further node can start; admitted work drains, then settles. */
  let exhaustion: GraphBudgetDimension | null = null;
  /** Rolls back one admission: gate capacity and its token reservation. */
  const releaseAdmission = (lease: DelegationLease): void => {
    lease.release();
    ledger.release(nodeAllowance.maxTokens);
  };
  const discardPrepared = async (
    input: NodeExecutionInput,
    worktree: NodeWorktreeFacts | undefined,
  ): Promise<void> => {
    if (!worktree || !options.isolation?.discard) {
      return;
    }
    try {
      await options.isolation.discard(input, worktree);
    } catch (error) {
      isolationWarnings.push(
        `Could not discard prepared worktree ${worktree.path}: ${errorMessage(error)}`,
      );
    }
  };

  const executeNode = async (
    input: NodeExecutionInput,
  ): Promise<DelegationExecutionFacts> => {
    try {
      return await options.executor.execute(input);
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
    const envelope = nodeFacts?.envelope
      ? boundNodeEnvelope(nodeFacts.envelope)
      : undefined;
    await recorder.record({
      type: "node_finished",
      nodeId,
      attempt: state.attemptOf(nodeId),
      status,
      usage: nodeFacts?.usage ?? emptyUsage(),
      startedAt: nodeFacts?.startedAt ?? null,
      finishedAt,
      durationMs: nodeFacts?.durationMs ?? 0,
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(nodeFacts?.worktreePreserved !== undefined
        ? { worktreePreserved: nodeFacts.worktreePreserved }
        : {}),
      ...(nodeFacts?.liveTranscriptPath !== undefined
        ? { liveTranscriptPath: nodeFacts.liveTranscriptPath }
        : {}),
      ...(envelope ? { envelope } : {}),
      ...(nodeFacts?.error ? { error: nodeFacts.error } : {}),
      ...(detail.blockedBy !== undefined
        ? { blockedBy: [...detail.blockedBy] }
        : {}),
      ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
    });
  };

  const recordBlockedNodes = async (
    blocked: readonly string[],
    finishedAt: string,
  ): Promise<void> => {
    for (const blockedId of blocked) {
      await recordFinished(blockedId, "blocked", finishedAt, {
        ...(state.node(blockedId).blockedBy !== undefined
          ? { blockedBy: state.node(blockedId).blockedBy }
          : {}),
        reason: blockedReason(state, blockedId),
      });
    }
  };

  const recordProvisioningFailure = async (
    nodeId: string,
    error: unknown,
  ): Promise<void> => {
    const failure = provisioningFailureOf(error);
    const finishedAt = clock.nowIso();
    const nodeError: NodeError = {
      code: failure.code,
      message: failure.message,
      ...(Object.keys(failure.details).length > 0
        ? { details: failure.details }
        : {}),
    };
    const blocked = state.failReadyNode(nodeId);
    facts.set(nodeId, {
      usage: emptyUsage(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      transcriptPath: null,
      envelope: null,
      error: nodeError,
    });
    await recordFinished(nodeId, "failed", finishedAt);
    await recordBlockedNodes(blocked, finishedAt);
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
      if (settlement.isolationFinish?.warnings !== undefined) {
        isolationWarnings.push(...settlement.isolationFinish.warnings);
      }

      // Termination releases the unused allowance and charges observed usage.
      // The capacity lease was already released at settlement.
      ledger.settle(entry.reservation, execution.usage.totalTokens);
      usage = addUsage(usage, execution.usage);
      const durationMs = Math.max(
        0,
        Math.round(settlement.finishedMono - entry.startedMono),
      );
      const projection = projectExecution(execution);
      const worktree: NodeWorktreeEvidence | undefined = entry.worktree
        ? {
            path: entry.worktree.path,
            baselineFingerprint: entry.worktree.baselineFingerprint,
            status:
              settlement.isolationFinish?.worktreePreserved === false
                ? "removed"
                : "preserved",
          }
        : undefined;
      const worktreePreserved = entry.worktree
        ? (settlement.isolationFinish?.worktreePreserved ?? true)
        : undefined;
      const nodeFacts: NodeRunFacts = {
        usage: execution.usage,
        startedAt: entry.startedAt,
        finishedAt,
        durationMs,
        transcriptPath:
          settlement.isolationFinish?.transcriptPath ??
          execution.transcriptPath ??
          null,
        ...(worktree ? { worktree } : {}),
        ...(worktreePreserved !== undefined ? { worktreePreserved } : {}),
        ...(settlement.isolationFinish?.liveTranscriptPath !== undefined
          ? {
              liveTranscriptPath: settlement.isolationFinish.liveTranscriptPath,
            }
          : {}),
        envelope: projection.envelope,
        error: projection.error,
      };
      facts.set(entry.id, nodeFacts);

      const outcome = projection.outcome;
      // Cancellation wins over a non-completed outcome for a node that is
      // still non-terminal when its settlement commits; the sweep owns that
      // status. A terminal node keeps its committed status, and a completed
      // result is always preserved.
      if (signal.aborted && outcome !== "completed") {
        // A cancelled node reports cancellation evidence, not a failure.
        nodeFacts.envelope = cancelledEnvelope(projection.envelope);
        nodeFacts.error = null;
        continue;
      }

      const blocked = state.finishNode(entry.id, outcome);
      await recordFinished(entry.id, outcome, finishedAt);
      await recordBlockedNodes(blocked, finishedAt);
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
      if (!(await lockHeld())) {
        throw lockLostError();
      }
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
        lease = await gate.acquire(delegationKindFor(node.type), signal);
      } catch (error) {
        ledger.release(nodeAllowance.maxTokens);
        if (signal.aborted) {
          return;
        }
        throw error;
      }

      // The deadline can pass while the gate is queued; a full node timeout
      // must still fit immediately before the child starts.
      if (clock.monotonicMs() + nodeAllowance.timeoutMs > deadlineMono) {
        releaseAdmission(lease);
        exhaustion = "time";
        return;
      }
      if (signal.aborted) {
        releaseAdmission(lease);
        return;
      }
      if (!(await lockHeld())) {
        releaseAdmission(lease);
        throw lockLostError();
      }

      const attempt = state.attemptOf(node.id);
      const baseInput: NodeExecutionInput = {
        planId: plan.planId,
        nodeId: node.id,
        type: node.type,
        prompt: node.prompt,
        attempt,
        ...(options.sessionId !== undefined
          ? { sessionId: options.sessionId }
          : {}),
        signal,
        lease,
      };
      let isolationStart: NodeIsolationStart | undefined;
      if (options.isolation) {
        try {
          isolationStart = await options.isolation.prepare(baseInput);
        } catch (error) {
          releaseAdmission(lease);
          if (signal.aborted) {
            return;
          }
          await recordProvisioningFailure(node.id, error);
          continue;
        }
      }
      const worktree = isolationStart?.worktree;
      const input: NodeExecutionInput =
        isolationStart?.executionRoot !== undefined
          ? { ...baseInput, executionRoot: isolationStart.executionRoot }
          : baseInput;

      // An abort may land during provisioning; the node never started, so its
      // prepared worktree is discarded and the cancellation sweep records it.
      if (signal.aborted) {
        releaseAdmission(lease);
        await discardPrepared(input, worktree);
        return;
      }

      const nodeStartedAt = clock.nowIso();
      const nodeStartedMono = clock.monotonicMs();
      state.startNode(node.id);
      try {
        await recorder.record({
          type: "node_started",
          nodeId: node.id,
          attempt,
          subagentType: node.type,
          kind: node.type === "implementer" ? "implementer" : "read-only",
          resumed: attempt > 1,
          startedAt: clock.nowIso(),
          ...(worktree ? { worktree } : {}),
        });
      } catch (error) {
        // The append failed: no child starts and the lease/token come back
        // before the non-durable error unwinds the engine. The prepared
        // worktree was never recorded as started, so discard it.
        releaseAdmission(lease);
        await discardPrepared(input, worktree);
        throw error;
      }

      // An abort may land while the start append is in flight; the sweep then
      // owns this node and the executor must not be called. The start evidence
      // stays in the result and the cancelled record.
      if (signal.aborted) {
        releaseAdmission(lease);
        facts.set(node.id, {
          usage: emptyUsage(),
          startedAt: nodeStartedAt,
          finishedAt: null,
          durationMs: 0,
          transcriptPath: null,
          ...(worktree
            ? {
                worktree: {
                  path: worktree.path,
                  baselineFingerprint: worktree.baselineFingerprint,
                  status: "preserved" as const,
                },
                worktreePreserved: true,
              }
            : {}),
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
        input,
        ...(worktree ? { worktree } : {}),
        promise: Promise.resolve(),
      };
      inFlight.set(node.id, entry);
      entry.promise = executeNode(input).then(async (execution) => {
        const factsOut = execution;
        let isolationFinish: NodeIsolationFinish | undefined;
        if (worktree && options.isolation) {
          try {
            isolationFinish = await options.isolation.finalize({
              input,
              facts: execution,
              worktree,
            });
          } catch (error) {
            const fallback = worktreeLiveTranscriptPath(
              worktree,
              execution.transcriptPath,
            );
            isolationFinish = {
              worktreePreserved: true,
              ...(fallback !== undefined
                ? { transcriptPath: fallback, liveTranscriptPath: fallback }
                : {}),
              warnings: [
                `Could not finalize worktree ${worktree.path}: ${errorMessage(error)}. The worktree was preserved.`,
              ],
            };
          }
        }
        // Settlement is the child's terminal instant: timings and capacity end
        // here, even while the batch application waits for its plan-order turn.
        entry.settlement = {
          facts: factsOut,
          finishedAt: clock.nowIso(),
          finishedMono: clock.monotonicMs(),
          ...(isolationFinish ? { isolationFinish } : {}),
        };
        entry.lease.release();
      });
    }
  };

  /**
   * Waits for the next settlement, then gives every child that settled in the
   * same tick its chance to mark itself: microtasks drain before the immediate
   * runs, so the next apply pass sees the whole batch in plan order. An abort
   * also ends the wait so cancellation intent is recorded before draining.
   */
  const waitForCompletion = async (): Promise<void> => {
    const pending = [...inFlight.values()].filter(
      (entry) => entry.settlement === undefined,
    );
    if (pending.length === 0) {
      return;
    }
    if (!lock) {
      // An abort wakes the loop even while a slow child is still draining, so
      // durable cancellation intent is written before the drain waits on it.
      await Promise.race([...pending.map((entry) => entry.promise), aborted]);
      if (signal.aborted) {
        return;
      }
      // `setImmediate` is the next event-loop turn without a timer clamp (the
      // setTimeout minimum is ~15 ms on Windows and would dominate cheap graphs).
      await new Promise<void>((resolve) => setImmediate(resolve));
      return;
    }

    // While children run, poll the lock so losing it cancels in-flight work
    // promptly even when no further admission would trigger a check.
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lockLost = new Promise<"lock_lost">((resolve) => {
      const poll = async (): Promise<void> => {
        if (finished) {
          return;
        }
        if (!(await lockHeld())) {
          resolve("lock_lost");
          return;
        }
        if (finished) {
          return;
        }
        timer = setTimeout(() => {
          void poll();
        }, LOCK_VERIFY_INTERVAL_MS);
      };
      timer = setTimeout(() => {
        void poll();
      }, LOCK_VERIFY_INTERVAL_MS);
    });
    try {
      const outcome = await Promise.race([
        Promise.race(pending.map((entry) => entry.promise)).then(
          () => "settled" as const,
        ),
        aborted.then(() => "aborted" as const),
        lockLost,
      ]);
      if (outcome === "lock_lost") {
        throw lockLostError();
      }
      if (signal.aborted) {
        return;
      }
      // `setImmediate` is the next event-loop turn without a timer clamp.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      finished = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  /**
   * Cancellation drain: no further admission, every in-flight child settles
   * with its partial evidence, then the sweep cancels every unstarted node.
   */
  const drainAndCancel = async (): Promise<void> => {
    // Durable intent is written as soon as the abort is observed, before any
    // child drains: a crash mid-drain must resume as cancellation, not rerun.
    // A graph whose work is already terminal never records an intent.
    if (!state.isFinalizable()) {
      await recorder.record({
        type: "cancel_requested",
        source: "parent_run",
      });
    }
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
    if (!(await lockHeld())) {
      throw lockLostError();
    }
    if (resume) {
      await recorder.record({
        type: "graph_resumed",
        priorGraphAttempt: resume.priorGraphAttempt,
        resumeAction: resume.resumeAction,
        ...(resume.warnings !== undefined && resume.warnings.length > 0
          ? { warnings: [...resume.warnings] }
          : {}),
      });
      if (cancelResume) {
        // Cancellation is already effective: never-started nodes are swept
        // cancelled; previously started interrupted attempts stay as recorded.
        const finishedAt = clock.nowIso();
        for (const nodeId of state.cancelNonTerminal()) {
          await recordFinished(nodeId, "cancelled", finishedAt, {
            reason: "graph_cancelled",
          });
        }
      }
    } else {
      await recorder.record({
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
        ...(options.baseline !== undefined
          ? { baseline: { ...options.baseline } }
          : {}),
        budgets: { tokens: graphBudget.maxTokens, timeMs: graphBudget.timeMs },
        nodes: plan.nodes.map((node) => ({
          id: node.id,
          type: node.type,
          dependsOn: [...node.dependsOn],
          prompt: node.prompt,
        })),
      });
    }

    if (!cancelResume) {
      while (true) {
        await applySettled();

        if (signal.aborted) {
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
          if (signal.aborted) {
            continue;
          }
        }

        if (inFlight.size === 0) {
          // An exhausted graph refuses what is left. Otherwise, a node that
          // failed provisioning before start may have left independent ready
          // branches to admit, so the loop continues until none remain.
          if (exhaustion !== null) {
            await exhaust(exhaustion);
            break;
          }
          if (state.readyNodes().length === 0) {
            break;
          }
        }

        await waitForCompletion();
      }
    }

    if (!(await lockHeld())) {
      throw lockLostError();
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
    const warnings = [...(options.warnings ?? []), ...isolationWarnings];
    const result = projectGraphResult({
      planId: plan.planId,
      status,
      usage,
      timings: { startedAt, finishedAt, durationMs },
      nodes: resultNodes(state, facts),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    await recorder.record({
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

    return result;
  } catch (error) {
    if (
      error instanceof SessionNotDurableError ||
      error instanceof RunLockLostError
    ) {
      // Fail closed: abort in-flight children, release their leases, append
      // nothing further, and let the caller surface the stable error.
      runController.abort(error);
      for (const entry of inFlight.values()) {
        entry.lease.release();
      }
      await Promise.allSettled(
        [...inFlight.values()].map((entry) => entry.promise),
      );
      throw error;
    }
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
  } finally {
    options.signal.removeEventListener("abort", onParentAbort);
  }
}

interface ResumeSeed {
  readonly state: GraphStateSeed;
  readonly facts: Map<string, NodeRunFacts>;
}

/**
 * Classifies each prior node once: terminal nodes feed both state and kept
 * evidence; interrupted nodes become pending on continue, or stay interrupted
 * with evidence on cancel only when a prior attempt started them; never-started
 * nodes stay pending so the cancel sweep marks them cancelled.
 */
function seedResumeState(resume: GraphResumeOptions): ResumeSeed {
  const cancel = resume.resumeAction === "cancel";
  const nodes: GraphSeedNodeState[] = [];
  const facts = new Map<string, NodeRunFacts>();
  for (const node of resume.seed.nodes) {
    if (node.status === "interrupted") {
      if (cancel && !node.started) {
        continue;
      }
      nodes.push({ id: node.id, status: "interrupted", attempt: node.attempt });
      if (cancel && node.started) {
        facts.set(node.id, seedFacts(node));
      }
      continue;
    }
    nodes.push({
      id: node.id,
      status: node.status,
      attempt: node.attempt,
      ...(node.blockedBy !== undefined ? { blockedBy: node.blockedBy } : {}),
    });
    facts.set(node.id, seedFacts(node));
  }
  return { state: { nodes, cancellationEffective: cancel }, facts };
}

function seedFacts(node: GraphResumeSeedNode): NodeRunFacts {
  return {
    usage: node.usage,
    startedAt: node.timings.startedAt,
    finishedAt: node.timings.finishedAt,
    durationMs: node.timings.durationMs,
    transcriptPath: node.transcriptPath,
    ...(node.worktree !== undefined ? { worktree: { ...node.worktree } } : {}),
    envelope: node.envelope,
    error: node.error,
  };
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
      ...(nodeFacts?.worktree ? { worktree: { ...nodeFacts.worktree } } : {}),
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

interface ProvisioningFailure {
  readonly code: "worktree_creation_failed" | "execution_root_failed";
  readonly reason: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

/**
 * Normalizes any prepare failure into the stable node provisioning codes so
 * one broken isolation backend fails the node instead of the whole graph.
 */
/**
 * Resolves a child's worktree-relative transcript pointer into the
 * workspace-relative live pointer used when finalization cannot archive it.
 */
function worktreeLiveTranscriptPath(
  worktree: NodeWorktreeFacts,
  transcriptPath: string | undefined,
): string | undefined {
  if (
    transcriptPath === undefined ||
    !isSafeRelativePosixPath(transcriptPath, {
      maxLength: MAX_TRANSCRIPT_PATH_LENGTH,
    })
  ) {
    return undefined;
  }
  const combined = `${worktree.path}/${transcriptPath}`;
  return isSafeRelativePosixPath(combined, {
    maxLength: MAX_TRANSCRIPT_PATH_LENGTH,
  })
    ? combined
    : undefined;
}

function provisioningFailureOf(error: unknown): ProvisioningFailure {
  if (error instanceof IsolationProvisioningError) {
    return {
      code: error.code,
      reason: error.reason,
      message: error.message,
      details: { ...error.details },
    };
  }
  const record = error as {
    code?: unknown;
    reason?: unknown;
    details?: unknown;
  } | null;
  const explicitCode =
    record !== null &&
    typeof record === "object" &&
    (record.code === "execution_root_failed" ||
      record.code === "worktree_creation_failed")
      ? record.code
      : undefined;
  const code = explicitCode ?? "worktree_creation_failed";
  const reason =
    record !== null &&
    typeof record === "object" &&
    typeof record.reason === "string"
      ? record.reason
      : code === "worktree_creation_failed"
        ? "worktree_unavailable"
        : "execution_root_unavailable";
  const details =
    record !== null &&
    typeof record === "object" &&
    record.details !== null &&
    typeof record.details === "object" &&
    !Array.isArray(record.details)
      ? { ...(record.details as Record<string, unknown>) }
      : {};
  return {
    code,
    reason,
    message: errorMessage(error),
    details: { ...details, reason },
  };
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
