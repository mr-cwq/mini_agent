import {
  type ApprovalPreview,
  type ApprovalRequest,
  type ApprovalResolution,
  type Approver,
  describeApprovalAttribution,
} from "../approval.js";
import type { CheckpointOutcome } from "../checkpoint.js";
import {
  type DelegationKind,
  type DelegationLease,
  MAX_CONCURRENT_READ_ONLY_DELEGATIONS,
} from "../delegation-scheduler.js";
import type { AgentEvent } from "../events.js";
import type { RunCheckpoint } from "../execution-context.js";
import type { PermissionMode } from "../permissions.js";
import { type RunLockGuard, RunLockLostError } from "../run-lock.js";
import {
  DEFAULT_SUBAGENT_MAX_TOKENS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
} from "../subagent.js";
import type { Usage } from "../types.js";
import { addUsage, emptyUsage } from "../usage.js";
import type { ApplyRetrySource } from "./apply.js";
import type { ApplyErrorCode, ApplyIdentity } from "./apply-artifacts.js";
import {
  boundWarnings as boundApplyWarnings,
  boundMessage,
} from "./apply-artifacts.js";
import { createApplyId } from "./apply-paths.js";
import type {
  ApplyExecutionResult,
  ApplyPreparation,
  ApplyPreStartRecorded,
  ApplyService,
  ApplyServiceTreeFacts,
} from "./apply-service.js";
import {
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
  type GraphBudgetDimension,
  type GraphBudgetLimits,
  type NodeBudgetAllowance,
  TokenLedger,
} from "./budget.js";
import {
  applyDependencyDigest,
  type DependencyDigestNode,
  projectDependencyDigest,
} from "./dependency-digest.js";
import { graphNodeMetadata, projectGraphRecordEvent } from "./graph-events.js";
import { buildGraphReport, type GraphReport } from "./graph-report.js";
import {
  boundNodeEnvelope,
  boundResultWarning,
  boundResultWarnings,
  type GraphNodeResultInput,
  type GraphResult,
  type GraphTimings,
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
import { isAbortError } from "./isolation-fs.js";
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
  ApplyApprovalFacts,
  ApplyMode,
  ApplyRecoveredBody,
  GraphBaselineFacts,
  GraphRecord,
  GraphRecordBody,
  GraphRecordSink,
  GraphResumedFields,
  IsolationMode,
  LiveGraphStatus,
  NodeBudgetFact,
  NodeWorktreeFacts,
  RecordedNodeStatus,
} from "./records.js";
import {
  type AdmissionSnapshot,
  decideAdmission,
  delegationKindFor,
} from "./scheduler.js";
import { truncateCodePoints } from "./text.js";
import {
  buildTranscriptIndex,
  type TranscriptIndexAttempt,
  transcriptIndexArtifactPath,
  writeTranscriptIndexArtifact,
} from "./transcript-index.js";

const FALLBACK_ERROR_CODE_POINTS = 1_000;
const LOCK_VERIFY_INTERVAL_MS = 50;
const APPLY_ERROR_MESSAGE_CODE_POINTS = 1_000;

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
  /** Live transcript pointer carried from the reconstructed worktree attempt. */
  readonly liveTranscriptPath?: string;
  readonly worktree?: NodeWorktreeEvidence;
  /** Internal worktree start facts used to resume a pending apply. */
  readonly worktreeFacts?: NodeWorktreeFacts;
  readonly worktreePreserved?: boolean;
  /** Whether a `node_finished` record already exists for this node. */
  readonly finishedRecorded?: boolean;
  readonly applyError?: NodeError | null;
  readonly applyConflictRef?: string | null;
  readonly envelope: NodeEnvelope | null;
  readonly error: NodeError | null;
  /** Recorded live node reason, when one exists (for example `upstream_failed`). */
  readonly reason?: string;
  /** Recorded apply duration for a terminal apply, when the apply started. */
  readonly applyDurationMs?: number;
  /** Recorded files changed for a terminal apply, when evidence exists. */
  readonly applyFilesChanged?: number;
}

export interface GraphResumeSeed {
  readonly nodes: readonly GraphResumeSeedNode[];
}

/** One recovered apply record the engine appends after `graph_resumed`. */
export interface GraphResumeApplyRecovery {
  readonly nodeId: string;
  readonly status: "applied" | "conflict" | "failed" | "pending";
  readonly error: NodeError | null;
  readonly conflictRef: string | null;
  readonly record: ApplyRecoveredBody;
  readonly warnings?: readonly string[];
}

/** One completed implementer whose apply must run during the resumed attempt. */
export interface GraphResumeApplySeed {
  readonly nodeId: string;
  readonly attempt: number;
  readonly applyAttempt: number;
  readonly worktree?: NodeWorktreeFacts;
  /** Present when retrying an interrupted apply with its stored patch. */
  readonly retry?: ApplyRetrySource;
}

/** A resumed attempt's header, sequence, cumulative budget, and prior state. */
export interface GraphResumeOptions extends GraphResumedFields {
  /** First `graphSeq` for the continued plan; reconstruction supplies it. */
  nextGraphSeq: number;
  /** Cumulative consumption of every prior attempt. */
  priorUsage: Usage;
  /** Effective prior node states; terminal nodes keep their evidence. */
  seed: GraphResumeSeed;
  /** Attempt facts from earlier graph attempts, for the Transcript index. */
  priorAttempts?: readonly TranscriptIndexAttempt[];
  /** Highest prior apply sequence; the next started apply continues after it. */
  priorApplySequence?: number;
  /** Recovery decisions recorded immediately after `graph_resumed`. */
  applyRecoveries?: readonly GraphResumeApplyRecovery[];
  /** Completed implementer applies to run before new admissions. */
  pendingApplies?: readonly GraphResumeApplySeed[];
  /** Recorded complete checkpoint id to reuse when still valid. */
  reuseCheckpointId?: string;
}

/** Parent runtime callbacks the engine uses for apply approval and checkpoints. */
export interface GraphApplyRuntime {
  readonly approver?: Approver;
  readonly checkpoint?: RunCheckpoint;
  readonly emit?: (event: AgentEvent) => void;
  readonly onApprovalResolved?: (resolution: ApprovalResolution) => void;
  readonly taskCallId?: string;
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
  /**
   * Whether implementer applies are owed. Accepted worktree implementer plans
   * pass `pending`; legacy/read-only/unisolated plans omit it.
   */
  applyMode?: ApplyMode;
  /** Injected apply side-effect service used when `applyMode` is `pending`. */
  apply?: ApplyService;
  /** Parent runtime callbacks assembled by task_plan or CLI resume. */
  applyRuntime?: GraphApplyRuntime;
  /** Workspace root the apply service operates on. */
  workspaceRoot?: string;
  /** The parent task call that admitted the plan (additive plan_started). */
  taskCallId?: string;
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
  /** Observes the diagnostic Graph report once finalization commits. */
  onGraphReport?: (report: GraphReport) => void;
  /** Public event sink for graph lifecycle events and the terminal payload. */
  emit?: (event: AgentEvent) => void;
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
  /** True when the engine holds the lease through the apply settlement. */
  readonly retainLease: boolean;
  /** Absent while the child runs; set exactly once at settlement. */
  settlement?: NodeSettlement;
  promise: Promise<void>;
}

/** One completed implementer waiting for its ordered apply. */
interface PendingApply {
  readonly nodeId: string;
  readonly index: number;
  readonly attempt: number;
  readonly applyAttempt: number;
  readonly applyId: string;
  readonly worktree?: NodeWorktreeFacts;
  readonly input: NodeExecutionInput;
  readonly lease: DelegationLease;
  readonly retry?: ApplyRetrySource;
  approval: ApplyApprovalFacts;
}

/** Result-facing apply facts not carried by GraphState. */
interface NodeApplyFacts {
  error: NodeError | null;
  conflictRef: string | null;
  durationMs?: number;
  filesChanged?: number;
}

interface SafetyCheckpointFact {
  readonly complete: boolean;
  readonly checkpointId?: string;
  readonly reason?: string;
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
  const applyMode: ApplyMode = options.applyMode ?? "not_applicable";
  const resumeSeedById = new Map(
    (resume?.seed.nodes ?? []).map((node) => [node.id, node]),
  );
  const state = new GraphState(plan, {
    applyMode,
    ...(resumeSeed ? { seed: resumeSeed.state } : {}),
  });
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
  const eventSink = options.emit ?? options.applyRuntime?.emit;
  const planNodes = graphNodeMetadata(plan.nodes);
  const emitAgentEvent = (event: AgentEvent): void => {
    if (!eventSink) {
      return;
    }
    try {
      eventSink(event);
    } catch {
      // Observation cannot undo committed graph facts.
    }
  };
  const recordGraph = async (body: GraphRecordBody): Promise<GraphRecord> => {
    const record = await recorder.record(body);
    const event = projectGraphRecordEvent(record, { nodes: planNodes });
    if (event !== undefined) {
      emitAgentEvent(event);
    }
    return record;
  };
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
  const dependencyDigestFor = (
    node: AcceptedPlan["nodes"][number],
  ): string | undefined => {
    const dependencies: DependencyDigestNode[] = [];
    for (const candidate of plan.nodes) {
      if (!node.dependsOn.includes(candidate.id)) {
        continue;
      }
      const view = state.node(candidate.id);
      const dependencyFacts = facts.get(candidate.id);
      dependencies.push({
        id: candidate.id,
        type: candidate.type,
        status: view.status,
        applyStatus: view.applyStatus,
        ...(view.applyReason !== undefined
          ? { applyReason: view.applyReason }
          : {}),
        envelope: dependencyFacts?.envelope ?? null,
      });
    }
    return projectDependencyDigest(dependencies);
  };
  const applyResultFacts = new Map<string, NodeApplyFacts>();
  const nodeReasons = new Map<string, string>();
  const attemptKey = (nodeId: string, attempt: number): string =>
    `${nodeId}\0${attempt}`;
  const attemptedAttempts = new Set<string>();
  const priorAttempts = new Map<string, TranscriptIndexAttempt>();
  for (const attempt of resume?.priorAttempts ?? []) {
    priorAttempts.set(attemptKey(attempt.nodeId, attempt.attempt), {
      ...attempt,
      usage: { ...attempt.usage },
    });
  }
  for (const seedNode of resume?.seed.nodes ?? []) {
    if (seedNode.reason !== undefined) {
      nodeReasons.set(seedNode.id, seedNode.reason);
    }
  }
  const buildLiveIndex = (status: GraphStatus) => {
    const attempts = new Map(priorAttempts);
    for (const view of state.nodes) {
      const nodeFacts = facts.get(view.id);
      const attempt = state.attemptOf(view.id);
      const key = attemptKey(view.id, attempt);
      if (!priorAttempts.has(key) && !attemptedAttempts.has(key)) {
        continue;
      }
      attempts.set(key, {
        nodeId: view.id,
        attempt,
        type: view.type,
        status: view.status,
        applyStatus: view.applyStatus,
        transcriptPath: nodeFacts?.transcriptPath ?? null,
        ...(nodeFacts?.liveTranscriptPath !== undefined
          ? { liveTranscriptPath: nodeFacts.liveTranscriptPath }
          : {}),
        startedAt: nodeFacts?.startedAt ?? null,
        finishedAt: nodeFacts?.finishedAt ?? null,
        durationMs: nodeFacts?.durationMs ?? null,
        usage: nodeFacts?.usage ?? emptyUsage(),
      });
    }
    return buildTranscriptIndex({
      planId: plan.planId,
      graphAttempt: recorder.graphAttempt,
      graphStatus: status,
      planOrder: plan.nodes.map((node) => node.id),
      attempts: [...attempts.values()],
    });
  };
  const transcriptIndexWarning = (detail: string): string =>
    boundResultWarning(`Could not write transcript index${detail}`);
  const transcriptIndexFailureReason = (error: unknown): string => {
    if (error !== null && typeof error === "object") {
      const record = error as { code?: unknown; reason?: unknown };
      if (typeof record.code === "string" && record.code !== "") {
        return truncateCodePoints(record.code, 64);
      }
      if (typeof record.reason === "string" && record.reason !== "") {
        return truncateCodePoints(record.reason, 64);
      }
    }
    return "write_failed";
  };
  const buildLiveReport = (input: {
    readonly status: GraphStatus;
    readonly usage: Usage;
    readonly timings: GraphTimings;
    readonly warnings: readonly string[];
  }): GraphReport =>
    buildGraphReport({
      planId: plan.planId,
      graphAttempt: recorder.graphAttempt,
      status: input.status,
      usage: input.usage,
      timings: input.timings,
      budgets: { tokens: graphBudget.maxTokens, timeMs: graphBudget.timeMs },
      warnings: input.warnings,
      nodes: state.nodes.map((view) => {
        const nodeFacts = facts.get(view.id);
        const applyFact = applyResultFacts.get(view.id);
        return {
          id: view.id,
          type: view.type,
          status: view.status,
          ...(nodeReasons.get(view.id) !== undefined
            ? { reason: nodeReasons.get(view.id) }
            : {}),
          error: nodeFacts?.error ?? blockedNodeError(view),
          apply: {
            status: view.applyStatus,
            ...(view.applyReason !== undefined
              ? { reason: view.applyReason }
              : {}),
            error: applyFact?.error ?? null,
            ...(applyFact?.durationMs !== undefined
              ? { durationMs: applyFact.durationMs }
              : {}),
            ...(applyFact?.filesChanged !== undefined
              ? { filesChanged: applyFact.filesChanged }
              : {}),
          },
          usage: nodeFacts?.usage ?? emptyUsage(),
          timings: {
            startedAt: nodeFacts?.startedAt ?? null,
            finishedAt: nodeFacts?.finishedAt ?? null,
            durationMs: nodeFacts?.durationMs ?? null,
          },
          transcriptPath: nodeFacts?.transcriptPath ?? null,
        };
      }),
    });
  const recordedApplyTerminals = new Set<string>();
  const isolationWarnings: string[] = [];
  const inFlight = new Map<string, RunningNode>();
  const pendingApplies: PendingApply[] = [];
  let applySequenceCounter = resume?.priorApplySequence ?? 0;
  let safetyCheckpoint: SafetyCheckpointFact | undefined;
  const reuseCheckpointId = resume?.reuseCheckpointId;
  let cancelRecorded = false;
  if (resumeSeed) {
    for (const [nodeId, outcome] of resumeSeed.applyResults) {
      applyResultFacts.set(nodeId, outcome);
    }
  }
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

  const holdsLeaseForApply = (
    entry: RunningNode,
    outcome: NodeOutcome,
  ): boolean =>
    entry.retainLease &&
    outcome === "completed" &&
    nodesById.get(entry.id)?.type === "implementer" &&
    state.node(entry.id).applyStatus === "pending";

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
    detail: {
      blockedBy?: readonly string[];
      reason?: string;
      budget?: NodeBudgetFact;
      warnings?: readonly string[];
    } = {},
  ): Promise<void> => {
    if (detail.reason !== undefined) {
      nodeReasons.set(nodeId, detail.reason);
    }
    const warnings =
      detail.warnings === undefined || detail.warnings.length === 0
        ? undefined
        : boundApplyWarnings(detail.warnings);
    if (warnings !== undefined) {
      for (const warning of warnings) {
        if (!isolationWarnings.includes(warning)) {
          isolationWarnings.push(warning);
        }
      }
    }
    const nodeFacts = facts.get(nodeId);
    const transcriptPath = nodeFacts?.transcriptPath;
    const envelope = nodeFacts?.envelope
      ? boundNodeEnvelope(nodeFacts.envelope)
      : undefined;
    attemptedAttempts.add(attemptKey(nodeId, state.attemptOf(nodeId)));
    await recordGraph({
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
      applyStatus: state.node(nodeId).applyStatus,
      ...(envelope ? { envelope } : {}),
      ...(nodeFacts?.error ? { error: nodeFacts.error } : {}),
      ...(detail.blockedBy !== undefined
        ? { blockedBy: [...detail.blockedBy] }
        : {}),
      ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
      ...(detail.budget !== undefined ? { budget: { ...detail.budget } } : {}),
      ...(warnings !== undefined ? { warnings } : {}),
    });
  };

  const recordApplyFinished = async (
    body: Extract<GraphRecordBody, { type: "apply_finished" }>,
  ): Promise<void> => {
    await recordGraph(body);
    recordedApplyTerminals.add(body.nodeId);
    applyResultFacts.set(body.nodeId, {
      error: body.error,
      conflictRef: body.conflictRef,
      ...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
      ...(body.filesChanged !== undefined
        ? { filesChanged: body.filesChanged }
        : {}),
    });
    for (const warning of body.warnings ?? []) {
      if (!isolationWarnings.includes(warning)) {
        isolationWarnings.push(warning);
      }
    }
  };

  const recordNodeReady = async (nodeId: string): Promise<void> => {
    const node = nodesById.get(nodeId);
    if (!node) {
      throw new Error(`Accepted plan lost node "${nodeId}".`);
    }
    await recordGraph({
      type: "node_ready",
      nodeId,
      attempt: state.attemptOf(nodeId),
      dependencyIds: [...node.dependsOn],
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
    await recordFinished(nodeId, "failed", finishedAt, {
      reason: failure.reason,
    });
    await recordBlockedNodes(blocked, finishedAt);
  };

  const exhaust = async (dimension: GraphBudgetDimension): Promise<void> => {
    // The shortfall is graph-scoped: every unstarted node is refused with the
    // same dimension and there is no blocked cascade.
    const finishedAt = clock.nowIso();
    const error = graphBudgetError(dimension);
    const budget: NodeBudgetFact = {
      kind: dimension,
      limit:
        dimension === "tokens" ? graphBudget.maxTokens : graphBudget.timeMs,
      observed:
        dimension === "tokens"
          ? usage.totalTokens
          : Math.max(0, Math.round(clock.monotonicMs() - startedMono)),
    };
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
      await recordFinished(id, "budget_exceeded", finishedAt, {
        reason,
        budget,
      });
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
        if (entry.retainLease) {
          entry.lease.release();
        }
        continue;
      }

      const blocked = state.finishNode(entry.id, outcome);
      let reason: string | undefined;
      let budget: NodeBudgetFact | undefined;
      if (outcome === "budget_exceeded") {
        const dimension = nodeFacts.error?.details?.dimension;
        if (dimension === "tokens" || dimension === "time") {
          reason = `node_${dimension}`;
          budget = {
            kind: dimension,
            limit:
              dimension === "tokens"
                ? nodeAllowance.maxTokens
                : nodeAllowance.timeoutMs,
            observed:
              dimension === "tokens" ? nodeFacts.usage.totalTokens : durationMs,
          };
        }
      }
      const nodeWarnings = settlement.isolationFinish?.warnings;
      await recordFinished(entry.id, outcome, finishedAt, {
        ...(reason !== undefined ? { reason } : {}),
        ...(budget !== undefined ? { budget } : {}),
        ...(nodeWarnings !== undefined ? { warnings: nodeWarnings } : {}),
      });
      await recordBlockedNodes(blocked, finishedAt);

      if (holdsLeaseForApply(entry, outcome)) {
        pendingApplies.push({
          nodeId: entry.id,
          index: entry.index,
          attempt: state.attemptOf(entry.id),
          applyAttempt: 1,
          applyId: createApplyId(),
          ...(entry.worktree ? { worktree: entry.worktree } : {}),
          input: entry.input,
          lease: entry.lease,
          approval: { required: false },
        });
      } else if (entry.retainLease) {
        entry.lease.release();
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
      const retainLease =
        applyMode === "pending" && node.type === "implementer";
      const baseInput: NodeExecutionInput = {
        planId: plan.planId,
        nodeId: node.id,
        type: node.type,
        prompt: applyDependencyDigest(node.prompt, dependencyDigestFor(node)),
        attempt,
        ...(options.sessionId !== undefined
          ? { sessionId: options.sessionId }
          : {}),
        signal,
        lease,
        ...(retainLease ? { retainLease: true } : {}),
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
        await recordGraph({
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
      attemptedAttempts.add(attemptKey(node.id, attempt));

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
        retainLease,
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
        if (!entry.retainLease) {
          entry.lease.release();
        }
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

  const makeApplyError = (
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ): NodeError => ({
    code,
    message: truncateCodePoints(
      boundMessage(message),
      APPLY_ERROR_MESSAGE_CODE_POINTS,
    ),
    ...(details !== undefined ? { details } : {}),
  });

  const updateWorktreeStatus = (nodeId: string, removed: boolean): void => {
    const nodeFacts = facts.get(nodeId);
    if (!nodeFacts?.worktree) {
      return;
    }
    nodeFacts.worktree = {
      ...nodeFacts.worktree,
      status: removed ? "removed" : "preserved",
    };
    if (nodeFacts.worktreePreserved !== undefined) {
      nodeFacts.worktreePreserved = !removed;
    }
  };

  const beginCancelIntent = (): Promise<void> | undefined => {
    if (cancelRecorded || state.isFinalizable()) {
      return undefined;
    }
    if (!state.requestCancellation()) {
      return undefined;
    }
    cancelRecorded = true;
    const write = recordGraph({
      type: "cancel_requested",
      source: "parent_run",
    }).then(() => undefined);
    write.catch(() => undefined);
    return write;
  };

  const recordCancelIntent = async (): Promise<void> => {
    if (cancelRecorded || state.isFinalizable()) {
      return;
    }
    cancelRecorded = true;
    await recordGraph({
      type: "cancel_requested",
      source: "parent_run",
    });
  };

  const ensureSafetyCheckpoint = async (): Promise<
    SafetyCheckpointFact | "aborted"
  > => {
    if (safetyCheckpoint !== undefined) {
      return safetyCheckpoint;
    }
    const checkpoint = options.applyRuntime?.checkpoint;
    if (!checkpoint) {
      safetyCheckpoint = { complete: false, reason: "checkpoint_unavailable" };
      return safetyCheckpoint;
    }
    if (
      reuseCheckpointId !== undefined &&
      checkpoint.inspectCheckpoint !== undefined
    ) {
      let inspected: RaceResult<CheckpointOutcome>;
      try {
        inspected = await raceAbort(
          checkpoint.inspectCheckpoint(reuseCheckpointId),
          signal,
        );
      } catch {
        inspected = { kind: "error", error: undefined };
      }
      if (inspected.kind === "aborted") {
        return "aborted";
      }
      if (
        inspected.kind === "value" &&
        inspected.value.complete &&
        inspected.value.checkpointId !== undefined
      ) {
        safetyCheckpoint = {
          complete: true,
          checkpointId: inspected.value.checkpointId,
        };
        return safetyCheckpoint;
      }
    }
    let raced: RaceResult<CheckpointOutcome>;
    try {
      raced = await raceAbort(checkpoint.createCheckpoint(), signal);
    } catch (error) {
      safetyCheckpoint = {
        complete: false,
        reason: boundMessage(errorMessage(error)),
      };
      return safetyCheckpoint;
    }
    if (raced.kind === "aborted") {
      return "aborted";
    }
    if (raced.kind === "error") {
      safetyCheckpoint = {
        complete: false,
        reason: boundMessage(errorMessage(raced.error)),
      };
      return safetyCheckpoint;
    }
    const outcome = raced.value;
    safetyCheckpoint = {
      complete: outcome.complete,
      ...(outcome.checkpointId !== undefined
        ? { checkpointId: outcome.checkpointId }
        : {}),
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    };
    return safetyCheckpoint;
  };

  const requestApplyApproval = async (
    pending: PendingApply,
    info: Extract<ApplyPreparation, { kind: "ready" }>["info"],
    candidateSequence: number,
  ): Promise<ApplyApprovalFacts | "aborted"> => {
    const runtime = options.applyRuntime;
    const taskCallId = runtime?.taskCallId ?? options.taskCallId ?? "task_plan";
    const preview: ApprovalPreview = {
      kind: "apply",
      planId: plan.planId,
      nodeId: pending.nodeId,
      applyId: pending.applyId,
      applySequence: candidateSequence,
      patchRef: info.patchRef,
      filesChanged: info.filesChanged,
      insertions: info.insertions,
      deletions: info.deletions,
      warnings: [...info.warnings],
      baselineFingerprint: info.baselineFingerprint,
    };
    const request: ApprovalRequest = {
      toolName: "apply",
      callId: pending.applyId,
      preview,
      subagent: {
        type: "implementer",
        taskCallId,
        nodeId: pending.nodeId,
        planId: plan.planId,
        applyId: pending.applyId,
        applySequence: candidateSequence,
      },
    };
    const attributedTo =
      describeApprovalAttribution(request) ?? `apply ${pending.applyId}`;
    const emit = runtime?.emit ?? eventSink;
    const approver = runtime?.approver;
    const recordResolution = (resolution: ApprovalResolution): void => {
      emit?.({ type: "approval_resolved", resolution });
      runtime?.onApprovalResolved?.(resolution);
    };
    if (!approver) {
      recordResolution({ request, outcome: "denied" });
      return { required: true, outcome: "denied", attributedTo };
    }
    emit?.({ type: "approval_requested", request });
    const raced = await raceAbort(approver.request(request), signal);
    if (raced.kind === "aborted") {
      const resolution: ApprovalResolution = { request, outcome: "denied" };
      recordResolution(resolution);
      pending.approval = { required: true, outcome: "denied", attributedTo };
      return "aborted";
    }
    const allowed = raced.kind === "value" && raced.value.scope !== "deny";
    const resolution: ApprovalResolution = allowed
      ? { request, outcome: "allowed", scope: "once" }
      : { request, outcome: "denied" };
    recordResolution(resolution);
    return {
      required: true,
      outcome: allowed ? "allowed" : "denied",
      attributedTo,
    };
  };

  const recordPreStartEvidence = async (input: {
    readonly identity: ApplyIdentity;
    readonly worktree?: NodeWorktreeFacts;
    readonly approval: ApplyApprovalFacts;
    readonly status: "skipped" | "conflict" | "failed";
    readonly reason: string;
    readonly errorCode?: ApplyErrorCode;
    readonly error?: {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    } | null;
    readonly message: string;
    readonly details?: Record<string, unknown>;
    readonly checkpointId?: string;
    readonly warnings?: readonly string[];
    readonly trees?: ApplyServiceTreeFacts;
  }): Promise<ApplyPreStartRecorded> => {
    if (
      options.apply?.recordPreStart === undefined ||
      options.workspaceRoot === undefined ||
      input.worktree === undefined
    ) {
      return { conflictRef: null };
    }
    try {
      return await options.apply.recordPreStart({
        workspaceRoot: options.workspaceRoot,
        identity: input.identity,
        worktree: input.worktree,
        status: input.status,
        reason: input.reason,
        ...(input.errorCode !== undefined
          ? { errorCode: input.errorCode }
          : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        message: input.message,
        ...(input.details !== undefined ? { details: input.details } : {}),
        approval: input.approval,
        ...(input.checkpointId !== undefined
          ? { checkpointId: input.checkpointId }
          : {}),
        ...(input.warnings !== undefined ? { warnings: input.warnings } : {}),
        ...(input.trees !== undefined ? { trees: input.trees } : {}),
      });
    } catch (error) {
      return {
        conflictRef: null,
        warnings: [
          `Could not write terminal apply evidence: ${errorMessage(error)}`,
        ],
      };
    }
  };

  const recordPreStartSafe = async (
    pending: PendingApply,
    input: {
      readonly status: "skipped" | "conflict" | "failed";
      readonly reason: string;
      readonly errorCode?: ApplyErrorCode;
      readonly error?: {
        code: string;
        message: string;
        details?: Record<string, unknown>;
      } | null;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly approval?: ApplyApprovalFacts;
      readonly checkpointId?: string;
      readonly warnings?: readonly string[];
      readonly trees?: ApplyServiceTreeFacts;
    },
  ): Promise<ApplyPreStartRecorded> =>
    recordPreStartEvidence({
      identity: {
        planId: plan.planId,
        nodeId: pending.nodeId,
        attempt: pending.attempt,
        applyAttempt: pending.applyAttempt,
        applyId: pending.applyId,
      },
      ...(pending.worktree !== undefined ? { worktree: pending.worktree } : {}),
      approval: input.approval ?? pending.approval,
      status: input.status,
      reason: input.reason,
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      message: input.message,
      ...(input.details !== undefined ? { details: input.details } : {}),
      ...(input.checkpointId !== undefined
        ? { checkpointId: input.checkpointId }
        : {}),
      ...(input.warnings !== undefined ? { warnings: input.warnings } : {}),
      ...(input.trees !== undefined ? { trees: input.trees } : {}),
    });

  const cleanupAppliedWorktree = async (
    pending: PendingApply,
    noteWarning: (warning: string, toGraph: boolean) => void,
  ): Promise<{ worktreePreserved: boolean }> => {
    const worktree = pending.worktree;
    if (!worktree || options.isolation?.cleanupApplied === undefined) {
      updateWorktreeStatus(pending.nodeId, false);
      return { worktreePreserved: true };
    }
    try {
      const result = await options.isolation.cleanupApplied({
        input: pending.input,
        worktree,
      });
      for (const warning of result.warnings ?? []) {
        noteWarning(warning, true);
      }
      updateWorktreeStatus(pending.nodeId, !result.worktreePreserved);
      return { worktreePreserved: result.worktreePreserved };
    } catch (error) {
      noteWarning(
        `Could not remove worktree ${worktree.path}: ${errorMessage(error)}. It was preserved.`,
        true,
      );
      updateWorktreeStatus(pending.nodeId, false);
      return { worktreePreserved: true };
    }
  };

  const createWarningBag = (initial: readonly string[] = []) => {
    const warnings: string[] = [];
    const add = (warning: string, toGraph: boolean): void => {
      if (warnings.includes(warning)) {
        return;
      }
      warnings.push(warning);
      if (toGraph && !isolationWarnings.includes(warning)) {
        isolationWarnings.push(warning);
      }
    };
    for (const warning of initial) {
      add(warning, false);
    }
    return { warnings, add };
  };

  /** Returns false when cancellation/deferral means the entry stays queued. */
  const processPendingApply = async (
    pending: PendingApply,
  ): Promise<boolean> => {
    const nodeId = pending.nodeId;
    const attempt = pending.attempt;
    const applyAttempt = pending.applyAttempt;
    const applyId = pending.applyId;
    const apply = options.apply;
    const workspaceRoot = options.workspaceRoot;

    const finishPreStartFailure = async (input: {
      readonly reason: string;
      readonly errorCode: ApplyErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
      readonly warnings?: readonly string[];
      readonly recordEvidence?: boolean;
    }): Promise<void> => {
      const finishedAt = clock.nowIso();
      const { warnings: recordWarnings, add: noteWarning } = createWarningBag(
        input.warnings,
      );
      const error = makeApplyError(
        input.errorCode,
        input.message,
        input.details,
      );
      if (input.recordEvidence !== false) {
        const recorded = await recordPreStartSafe(pending, {
          status: "failed",
          reason: input.reason,
          errorCode: input.errorCode,
          message: input.message,
          ...(input.details !== undefined ? { details: input.details } : {}),
          approval: pending.approval,
          warnings: input.warnings ?? [],
        });
        for (const warning of recorded.warnings ?? []) {
          noteWarning(warning, true);
        }
      }
      const blocked = state.finishPendingApply(nodeId, {
        status: "failed",
        reason: input.reason,
      });
      applyResultFacts.set(nodeId, { error, conflictRef: null });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId,
        attempt,
        applyAttempt,
        applyId,
        status: "failed",
        reason: input.reason,
        error,
        conflictRef: null,
        approval: pending.approval,
        worktreePreserved: true,
        ...(recordWarnings.length > 0
          ? { warnings: boundApplyWarnings(recordWarnings) }
          : {}),
      });
      await recordBlockedNodes(blocked, finishedAt);
      pending.lease.release();
    };

    if (!apply || workspaceRoot === undefined) {
      await finishPreStartFailure({
        reason: "apply_exception",
        errorCode: "apply_failed",
        message: !apply
          ? "Apply service is not configured for this graph."
          : "Workspace root is not configured for apply.",
        details: { cause: "apply_unavailable" },
      });
      return true;
    }
    if (!pending.worktree) {
      await finishPreStartFailure({
        reason: "worktree_missing",
        errorCode: "worktree_missing",
        message: "Implementer worktree evidence is missing.",
        details: { cause: "worktree_missing" },
      });
      return true;
    }

    let preparation: ApplyPreparation;
    try {
      if (pending.retry !== undefined) {
        preparation =
          apply.prepareRetry !== undefined
            ? await apply.prepareRetry({
                workspaceRoot,
                identity: {
                  planId: plan.planId,
                  nodeId,
                  attempt,
                  applyAttempt,
                  applyId,
                },
                worktree: pending.worktree,
                source: pending.retry,
                signal,
              })
            : {
                kind: "failed",
                reason: "apply_exception",
                errorCode: "apply_failed",
                message:
                  "The apply service cannot prepare a retry from stored patch evidence.",
                details: { cause: "retry_unavailable" },
                warnings: [],
              };
      } else {
        preparation = await apply.prepare({
          workspaceRoot,
          identity: {
            planId: plan.planId,
            nodeId,
            attempt,
            applyAttempt,
            applyId,
          },
          worktree: pending.worktree,
          signal,
        });
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        return false;
      }
      preparation = {
        kind: "failed",
        reason: "apply_exception",
        errorCode: "apply_failed",
        message: errorMessage(error),
        details: { cause: "apply_exception" },
        warnings: [],
      };
    }
    if (signal.aborted) {
      return false;
    }

    if (preparation.kind === "failed") {
      await finishPreStartFailure({
        reason: preparation.reason,
        errorCode: preparation.errorCode,
        message: preparation.message,
        ...(preparation.details !== undefined
          ? { details: preparation.details }
          : {}),
        warnings: preparation.warnings,
        recordEvidence: false,
      });
      return true;
    }
    if (preparation.kind === "conflict") {
      const finishedAt = clock.nowIso();
      const { warnings: recordWarnings } = createWarningBag(
        preparation.warnings,
      );
      const error = makeApplyError(
        preparation.errorCode,
        preparation.message,
        preparation.details,
      );
      const blocked = state.finishPendingApply(nodeId, {
        status: "conflict",
        reason: preparation.reason,
      });
      applyResultFacts.set(nodeId, {
        error,
        conflictRef: preparation.conflictRef,
      });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId,
        attempt,
        applyAttempt,
        applyId,
        status: "conflict",
        reason: preparation.reason,
        error,
        conflictRef: preparation.conflictRef,
        approval: pending.approval,
        worktreePreserved: true,
        ...(recordWarnings.length > 0
          ? { warnings: boundApplyWarnings(recordWarnings) }
          : {}),
      });
      await recordBlockedNodes(blocked, finishedAt);
      pending.lease.release();
      return true;
    }

    if (preparation.kind === "empty") {
      const { warnings: recordWarnings, add: noteWarning } = createWarningBag(
        preparation.info.warnings,
      );
      const cleanup = await cleanupAppliedWorktree(pending, noteWarning);
      state.skipApply(nodeId, "empty_patch");
      applyResultFacts.set(nodeId, { error: null, conflictRef: null });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId,
        attempt,
        applyAttempt,
        applyId,
        status: "skipped",
        reason: "empty_patch",
        error: null,
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: cleanup.worktreePreserved,
        ...(recordWarnings.length > 0
          ? { warnings: boundApplyWarnings(recordWarnings) }
          : {}),
      });
      pending.lease.release();
      return true;
    }

    // Ready: run the ask approval and parent safety-checkpoint gates.
    const candidateSequence = applySequenceCounter + 1;
    const { warnings: recordWarnings, add: noteWarning } = createWarningBag(
      preparation.info.warnings,
    );
    let approval: ApplyApprovalFacts = { required: false };
    if (options.permissionMode === "ask") {
      const result = await requestApplyApproval(
        pending,
        preparation.info,
        candidateSequence,
      );
      if (result === "aborted") {
        return false;
      }
      approval = result;
      pending.approval = approval;
      if (approval.required && approval.outcome === "denied") {
        const finishedAt = clock.nowIso();
        const deniedMessage = "User denied applying the implementer's changes.";
        const error = makeApplyError("apply_approval_denied", deniedMessage);
        const recorded = await recordPreStartSafe(pending, {
          status: "skipped",
          reason: "approval_denied",
          errorCode: "apply_approval_denied",
          error,
          message: deniedMessage,
          approval,
          warnings: [],
        });
        for (const warning of recorded.warnings ?? []) {
          noteWarning(warning, true);
        }
        const blocked = state.skipApply(nodeId, "approval_denied");
        applyResultFacts.set(nodeId, { error, conflictRef: null });
        await recordApplyFinished({
          type: "apply_finished",
          nodeId,
          attempt,
          applyAttempt,
          applyId,
          status: "skipped",
          reason: "approval_denied",
          error,
          conflictRef: null,
          approval,
          worktreePreserved: true,
          ...(recordWarnings.length > 0
            ? { warnings: boundApplyWarnings(recordWarnings) }
            : {}),
        });
        await recordBlockedNodes(blocked, finishedAt);
        pending.lease.release();
        return true;
      }
    }

    const checkpointFact = await ensureSafetyCheckpoint();
    if (checkpointFact === "aborted") {
      return false;
    }
    const checkpointId = checkpointFact.checkpointId;
    if (!checkpointFact.complete && options.permissionMode === "auto") {
      const finishedAt = clock.nowIso();
      const reason = checkpointFact.reason ?? "incomplete";
      const message = `Safety checkpoint is incomplete (${reason}); refusing to apply in auto mode.`;
      const details = {
        cause: "safety_checkpoint_incomplete",
        reason,
      };
      const error = makeApplyError("apply_conflict", message, details);
      const recorded = await recordPreStartSafe(pending, {
        status: "conflict",
        reason: "safety_checkpoint_incomplete",
        errorCode: "apply_conflict",
        message,
        details,
        approval,
        ...(checkpointId !== undefined ? { checkpointId } : {}),
        warnings: [],
      });
      for (const warning of recorded.warnings ?? []) {
        noteWarning(warning, true);
      }
      const blocked = state.finishPendingApply(nodeId, {
        status: "conflict",
        reason: "safety_checkpoint_incomplete",
      });
      applyResultFacts.set(nodeId, {
        error,
        conflictRef: recorded.conflictRef,
      });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId,
        attempt,
        applyAttempt,
        applyId,
        status: "conflict",
        reason: "safety_checkpoint_incomplete",
        error,
        conflictRef: recorded.conflictRef,
        approval,
        ...(checkpointId !== undefined ? { checkpointId } : {}),
        worktreePreserved: true,
        ...(recordWarnings.length > 0
          ? { warnings: boundApplyWarnings(recordWarnings) }
          : {}),
      });
      await recordBlockedNodes(blocked, finishedAt);
      pending.lease.release();
      return true;
    }
    if (!checkpointFact.complete && options.permissionMode === "ask") {
      noteWarning(
        `Safety checkpoint was incomplete (${checkpointFact.reason ?? "incomplete"}); apply proceeded in ask mode.`,
        true,
      );
    }
    if (signal.aborted) {
      return false;
    }

    applySequenceCounter += 1;
    const applySequence = applySequenceCounter;
    state.startApply(nodeId);
    const startedAt = clock.nowIso();
    const startedMono = clock.monotonicMs();
    await recordGraph({
      type: "apply_started",
      nodeId,
      attempt,
      applyAttempt,
      applyId,
      applySequence,
      patchRef: preparation.info.patchRef,
      preFingerprint: pending.worktree.baselineFingerprint,
      approval,
      ...(checkpointId !== undefined
        ? { safetyCheckpointId: checkpointId }
        : {}),
    });

    let cancelIntentPromise: Promise<void> | undefined;
    const onAbortDuringApply = (): void => {
      cancelIntentPromise ??= beginCancelIntent();
    };
    if (signal.aborted) {
      onAbortDuringApply();
    } else {
      signal.addEventListener("abort", onAbortDuringApply, { once: true });
    }
    const detachApplyAbort = (): void => {
      signal.removeEventListener("abort", onAbortDuringApply);
    };

    let execution: ApplyExecutionResult;
    try {
      execution = await apply.execute({
        workspaceRoot,
        identity: {
          planId: plan.planId,
          nodeId,
          attempt,
          applyAttempt,
          applyId,
          applySequence,
        },
        baseline: {
          tree: pending.worktree.nodeBaselineTree,
          fingerprint: pending.worktree.baselineFingerprint,
        },
        onPrepared: async (prepared) => {
          await recordGraph({
            type: "apply_prepared",
            nodeId,
            attempt,
            applyAttempt,
            applyId,
            applySequence,
            preTree: prepared.preTree,
            preFingerprint: prepared.preFingerprint,
            mergedTree: prepared.postTree,
            postFingerprint: prepared.postFingerprint,
            patchHash: prepared.patchHash,
            filesChanged: prepared.filesChanged,
          });
        },
      });
    } catch (error) {
      if (
        error instanceof SessionNotDurableError ||
        error instanceof RunLockLostError
      ) {
        detachApplyAbort();
        throw error;
      }
      execution = {
        status: "failed",
        reason: "apply_exception",
        errorCode: "apply_failed",
        message: errorMessage(error),
        details: { cause: "apply_exception" },
        warnings: [],
      };
    }
    const finishedAt = clock.nowIso();
    const durationMs = Math.max(
      0,
      Math.round(clock.monotonicMs() - startedMono),
    );
    for (const warning of execution.warnings) {
      noteWarning(warning, false);
    }

    if (execution.status === "applied") {
      const cleanup = await cleanupAppliedWorktree(pending, noteWarning);
      state.finishApply(nodeId, { status: "applied" });
      detachApplyAbort();
      if (cancelIntentPromise !== undefined) {
        await cancelIntentPromise;
      }
      applyResultFacts.set(nodeId, { error: null, conflictRef: null });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId,
        attempt,
        applyAttempt,
        applyId,
        status: "applied",
        applySequence,
        preTree: execution.preTree,
        postTree: execution.postTree,
        preFingerprint: execution.preFingerprint,
        postFingerprint: execution.postFingerprint,
        filesChanged: execution.filesChanged,
        patchRef: execution.patchRef,
        startedAt,
        finishedAt,
        durationMs,
        error: null,
        conflictRef: null,
        approval,
        ...(checkpointId !== undefined ? { checkpointId } : {}),
        worktreePreserved: cleanup.worktreePreserved,
        ...(recordWarnings.length > 0
          ? { warnings: boundApplyWarnings(recordWarnings) }
          : {}),
      });
      pending.lease.release();
      return true;
    }

    if (execution.status === "conflict") {
      const error = makeApplyError(
        execution.errorCode,
        execution.message,
        execution.details,
      );
      const trees = execution.trees;
      const blocked = state.finishApply(nodeId, {
        status: "conflict",
        reason: execution.reason,
      });
      detachApplyAbort();
      if (cancelIntentPromise !== undefined) {
        await cancelIntentPromise;
      }
      applyResultFacts.set(nodeId, {
        error,
        conflictRef: execution.conflictRef,
      });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId,
        attempt,
        applyAttempt,
        applyId,
        status: "conflict",
        applySequence,
        ...(trees?.preTree !== undefined ? { preTree: trees.preTree } : {}),
        ...(trees?.postTree !== undefined ? { postTree: trees.postTree } : {}),
        ...(trees?.preFingerprint !== undefined
          ? { preFingerprint: trees.preFingerprint }
          : {}),
        ...(trees?.postFingerprint !== undefined
          ? { postFingerprint: trees.postFingerprint }
          : {}),
        ...(trees?.filesChanged !== undefined
          ? { filesChanged: trees.filesChanged }
          : {}),
        ...(execution.patchRef !== undefined
          ? { patchRef: execution.patchRef }
          : {}),
        startedAt,
        finishedAt,
        durationMs,
        reason: execution.reason,
        error,
        conflictRef: execution.conflictRef,
        approval,
        ...(checkpointId !== undefined ? { checkpointId } : {}),
        worktreePreserved: true,
        ...(recordWarnings.length > 0
          ? { warnings: boundApplyWarnings(recordWarnings) }
          : {}),
      });
      await recordBlockedNodes(blocked, finishedAt);
      pending.lease.release();
      return true;
    }

    const error = makeApplyError(
      execution.errorCode,
      execution.message,
      execution.details,
    );
    const trees = execution.trees;
    const blocked = state.finishApply(nodeId, {
      status: "failed",
      reason: execution.reason,
    });
    detachApplyAbort();
    if (cancelIntentPromise !== undefined) {
      await cancelIntentPromise;
    }
    applyResultFacts.set(nodeId, { error, conflictRef: null });
    await recordApplyFinished({
      type: "apply_finished",
      nodeId,
      attempt,
      applyAttempt,
      applyId,
      status: "failed",
      applySequence,
      ...(trees?.preTree !== undefined ? { preTree: trees.preTree } : {}),
      ...(trees?.postTree !== undefined ? { postTree: trees.postTree } : {}),
      ...(trees?.preFingerprint !== undefined
        ? { preFingerprint: trees.preFingerprint }
        : {}),
      ...(trees?.postFingerprint !== undefined
        ? { postFingerprint: trees.postFingerprint }
        : {}),
      ...(trees?.filesChanged !== undefined
        ? { filesChanged: trees.filesChanged }
        : {}),
      ...(execution.patchRef !== undefined
        ? { patchRef: execution.patchRef }
        : {}),
      startedAt,
      finishedAt,
      durationMs,
      reason: execution.reason,
      error,
      conflictRef: null,
      approval,
      ...(checkpointId !== undefined ? { checkpointId } : {}),
      worktreePreserved: true,
      ...(recordWarnings.length > 0
        ? { warnings: boundApplyWarnings(recordWarnings) }
        : {}),
    });
    await recordBlockedNodes(blocked, finishedAt);
    pending.lease.release();
    return true;
  };

  const drainApplyQueue = async (): Promise<void> => {
    while (pendingApplies.length > 0) {
      if (signal.aborted) {
        return;
      }
      const pending = pendingApplies[0];
      if (pending === undefined) {
        return;
      }
      const completed = await processPendingApply(pending);
      if (!completed) {
        return;
      }
      pendingApplies.shift();
    }
  };

  const finalizeCancelledPendingApplies = async (): Promise<void> => {
    const queued = pendingApplies.splice(0);
    if (queued.length === 0) {
      return;
    }
    for (const pending of queued) {
      try {
        const view = state.node(pending.nodeId);
        if (
          view.status === "completed" &&
          view.applyStatus === "skipped" &&
          view.applyReason === "graph_cancelled"
        ) {
          const warnings: string[] = [];
          const recorded = await recordPreStartSafe(pending, {
            status: "skipped",
            reason: "graph_cancelled",
            message: "Apply skipped because the graph was cancelled.",
            error: null,
            approval: pending.approval,
            warnings: [],
          });
          for (const warning of recorded.warnings ?? []) {
            warnings.push(warning);
            if (!isolationWarnings.includes(warning)) {
              isolationWarnings.push(warning);
            }
          }
          applyResultFacts.set(pending.nodeId, {
            error: null,
            conflictRef: null,
          });
          await recordApplyFinished({
            type: "apply_finished",
            nodeId: pending.nodeId,
            attempt: pending.attempt,
            applyAttempt: pending.applyAttempt,
            applyId: pending.applyId,
            status: "skipped",
            reason: "graph_cancelled",
            error: null,
            conflictRef: null,
            approval: pending.approval,
            worktreePreserved: pending.worktree !== undefined,
            ...(warnings.length > 0
              ? { warnings: boundApplyWarnings(warnings) }
              : {}),
          });
        }
      } finally {
        pending.lease.release();
      }
    }
  };

  /**
   * Settles completed implementers whose pending apply is skipped by graph
   * cancellation but was never queued with a held lease (for example, resumed
   * completed implementers settled without processing).
   */
  const settleUnrecordedCancelledApplies = async (): Promise<void> => {
    for (const view of state.nodes) {
      if (
        view.type !== "implementer" ||
        view.status !== "completed" ||
        view.applyStatus !== "skipped" ||
        view.applyReason !== "graph_cancelled" ||
        recordedApplyTerminals.has(view.id)
      ) {
        continue;
      }
      const attempt = state.attemptOf(view.id);
      const seedNode = resumeSeedById.get(view.id);
      const worktree = seedNode?.worktreeFacts;
      const applyId = createApplyId();
      const recorded = await recordPreStartEvidence({
        identity: {
          planId: plan.planId,
          nodeId: view.id,
          attempt,
          applyAttempt: 1,
          applyId,
        },
        ...(worktree !== undefined ? { worktree } : {}),
        approval: { required: false },
        status: "skipped",
        reason: "graph_cancelled",
        message: "Apply skipped because the graph was cancelled.",
        error: null,
        warnings: [],
      });
      const warnings = [...(recorded.warnings ?? [])];
      for (const warning of warnings) {
        if (!isolationWarnings.includes(warning)) {
          isolationWarnings.push(warning);
        }
      }
      applyResultFacts.set(view.id, { error: null, conflictRef: null });
      await recordApplyFinished({
        type: "apply_finished",
        nodeId: view.id,
        attempt,
        applyAttempt: 1,
        applyId,
        status: "skipped",
        reason: "graph_cancelled",
        error: null,
        conflictRef: null,
        approval: { required: false },
        worktreePreserved: worktree !== undefined,
        ...(warnings.length > 0
          ? { warnings: boundApplyWarnings(warnings) }
          : {}),
      });
    }
  };

  /** Runs resumed completed-implementer applies before any new admissions. */
  const runResumePendingApplies = async (
    seeds: readonly GraphResumeApplySeed[],
  ): Promise<void> => {
    for (const seed of seeds) {
      if (signal.aborted) {
        return;
      }
      if (!(await lockHeld())) {
        throw lockLostError();
      }
      let lease: DelegationLease;
      try {
        lease = await gate.acquire("exclusive", signal);
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        throw error;
      }
      if (signal.aborted) {
        lease.release();
        return;
      }
      if (!(await lockHeld())) {
        lease.release();
        throw lockLostError();
      }
      const node = nodesById.get(seed.nodeId);
      if (!node) {
        lease.release();
        continue;
      }
      const input: NodeExecutionInput = {
        planId: plan.planId,
        nodeId: seed.nodeId,
        type: "implementer",
        prompt: node.prompt,
        attempt: seed.attempt,
        signal,
        lease,
        retainLease: true,
      };
      const pending: PendingApply = {
        nodeId: seed.nodeId,
        index: node.index,
        attempt: seed.attempt,
        applyAttempt: seed.applyAttempt,
        applyId: createApplyId(),
        ...(seed.worktree !== undefined ? { worktree: seed.worktree } : {}),
        input,
        lease,
        ...(seed.retry !== undefined ? { retry: seed.retry } : {}),
        approval: { required: false },
      };
      pendingApplies.push(pending);
      const completed = await processPendingApply(pending);
      if (!completed) {
        return;
      }
      pendingApplies.shift();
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
    await recordCancelIntent();
    await Promise.allSettled(
      [...inFlight.values()].map((entry) => entry.promise),
    );
    await applySettled();
    const cancellationActive =
      state.cancellationEffective || state.requestCancellation();
    if (!cancellationActive) {
      return;
    }
    const finishedAt = clock.nowIso();
    for (const nodeId of state.cancelNonTerminal()) {
      await recordFinished(nodeId, "cancelled", finishedAt, {
        reason: "graph_cancelled",
      });
    }
    await finalizeCancelledPendingApplies();
    await settleUnrecordedCancelledApplies();
  };

  try {
    if (!(await lockHeld())) {
      throw lockLostError();
    }
    if (resume) {
      await recordGraph({
        type: "graph_resumed",
        priorGraphAttempt: resume.priorGraphAttempt,
        resumeAction: resume.resumeAction,
        ...(resume.warnings !== undefined && resume.warnings.length > 0
          ? { warnings: [...resume.warnings] }
          : {}),
        nodes: planNodes,
      });
      for (const recovery of resume.applyRecoveries ?? []) {
        await recordGraph(recovery.record);
        recordedApplyTerminals.add(recovery.nodeId);
        if (recovery.status !== "pending") {
          const previous = applyResultFacts.get(recovery.nodeId);
          const filesChanged =
            recovery.record.filesChanged ?? previous?.filesChanged;
          applyResultFacts.set(recovery.nodeId, {
            error: recovery.error,
            conflictRef: recovery.conflictRef,
            ...(previous?.durationMs !== undefined
              ? { durationMs: previous.durationMs }
              : {}),
            ...(filesChanged !== undefined ? { filesChanged } : {}),
          });
        }
        for (const warning of recovery.warnings ?? []) {
          if (!isolationWarnings.includes(warning)) {
            isolationWarnings.push(warning);
          }
        }
      }
      if (cancelResume) {
        // Cancellation is already effective: never-started nodes are swept
        // cancelled; previously started interrupted attempts stay as recorded.
        const finishedAt = clock.nowIso();
        for (const nodeId of state.cancelNonTerminal()) {
          await recordFinished(nodeId, "cancelled", finishedAt, {
            reason: "graph_cancelled",
          });
        }
        await settleUnrecordedCancelledApplies();
      } else if (resume.pendingApplies !== undefined) {
        await runResumePendingApplies(resume.pendingApplies);
      }
    } else {
      await recordGraph({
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
        ...(options.applyMode !== undefined
          ? { applyMode: options.applyMode }
          : {}),
        ...(options.taskCallId !== undefined
          ? { taskCallId: options.taskCallId }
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
        await drainApplyQueue();

        if (signal.aborted) {
          await drainAndCancel();
          break;
        }

        if (exhaustion === null) {
          // Readiness is a fact, not an admission: every eligible pending node
          // becomes ready, and admission follows plan position among them.
          for (const nodeId of state.refreshReadiness()) {
            await recordNodeReady(nodeId);
          }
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
    const warnings = [
      ...new Set([...(options.warnings ?? []), ...isolationWarnings]),
    ];
    const workspaceRoot = options.workspaceRoot;
    // The artifact projects durable records; without a sink there is no
    // committed graph_finished to project from.
    const durableSession =
      options.sessionId !== undefined &&
      workspaceRoot !== undefined &&
      options.recordSink !== undefined;
    let transcriptIndexPath: string | undefined;
    let indexWarning: string | undefined;
    if (durableSession) {
      try {
        transcriptIndexPath = transcriptIndexArtifactPath(plan.planId);
      } catch (error) {
        indexWarning = transcriptIndexWarning(
          `: ${transcriptIndexFailureReason(error)}`,
        );
      }
    }
    const nodesInput = resultNodes(state, facts, applyResultFacts);
    const projectResult = (
      inputWarnings: readonly string[],
      resultIndexPath?: string,
    ): GraphResult =>
      projectGraphResult({
        planId: plan.planId,
        status,
        usage,
        timings: { startedAt, finishedAt, durationMs },
        nodes: nodesInput,
        ...(inputWarnings.length > 0 ? { warnings: inputWarnings } : {}),
        ...(resultIndexPath !== undefined
          ? { transcriptIndexPath: resultIndexPath }
          : {}),
      });
    let result = projectResult(
      indexWarning !== undefined ? [indexWarning, ...warnings] : warnings,
      transcriptIndexPath,
    );
    await recordGraph({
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
    if (transcriptIndexPath !== undefined && workspaceRoot !== undefined) {
      try {
        await writeTranscriptIndexArtifact(
          workspaceRoot,
          buildLiveIndex(status),
        );
      } catch (error) {
        const failure = transcriptIndexWarning(
          ` ${transcriptIndexPath}: ${transcriptIndexFailureReason(error)}`,
        );
        const failureWarnings = [failure, ...warnings];
        try {
          result = projectResult(failureWarnings);
        } catch {
          // A pathological result cannot absorb the warning; keep the graph
          // status and the bounded warning on the existing result.
          delete result.transcriptIndexPath;
          result.warnings = boundResultWarnings(failureWarnings);
        }
      }
    }
    const report = buildLiveReport({
      status,
      usage,
      timings: { startedAt, finishedAt, durationMs },
      warnings: result.warnings ?? [],
    });
    try {
      options.onGraphReport?.(report);
    } catch {
      // Report observers cannot suppress the terminal graph_result payload.
    }
    emitAgentEvent({
      type: "graph_result",
      planId: plan.planId,
      result,
      report,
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
      for (const pending of pendingApplies) {
        pending.lease.release();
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
      applyResultFacts,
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
  readonly applyResults: Map<string, NodeApplyFacts>;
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
  const applyResults = new Map<string, NodeApplyFacts>();
  for (const node of resume.seed.nodes) {
    if (node.status === "interrupted") {
      if (cancel && !node.started) {
        continue;
      }
      nodes.push({
        id: node.id,
        status: "interrupted",
        attempt: node.attempt,
        ...(cancel && node.started && node.applyStatus !== undefined
          ? {
              applyStatus: node.applyStatus,
              ...(node.applyReason !== undefined
                ? { applyReason: node.applyReason }
                : {}),
            }
          : {}),
      });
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
      ...(node.applyStatus !== undefined
        ? { applyStatus: node.applyStatus }
        : {}),
      ...(node.applyReason !== undefined
        ? { applyReason: node.applyReason }
        : {}),
    });
    facts.set(node.id, seedFacts(node));
    if (node.applyStatus !== undefined && node.applyStatus !== "pending") {
      applyResults.set(node.id, {
        error: node.applyError ?? null,
        conflictRef: node.applyConflictRef ?? null,
        ...(node.applyDurationMs !== undefined
          ? { durationMs: node.applyDurationMs }
          : {}),
        ...(node.applyFilesChanged !== undefined
          ? { filesChanged: node.applyFilesChanged }
          : {}),
      });
    }
  }
  return {
    state: { nodes, cancellationEffective: cancel },
    facts,
    applyResults,
  };
}

function seedFacts(node: GraphResumeSeedNode): NodeRunFacts {
  return {
    usage: node.usage,
    startedAt: node.timings.startedAt,
    finishedAt: node.timings.finishedAt,
    durationMs: node.timings.durationMs,
    transcriptPath: node.transcriptPath,
    ...(node.liveTranscriptPath !== undefined
      ? { liveTranscriptPath: node.liveTranscriptPath }
      : {}),
    ...(node.worktree !== undefined ? { worktree: { ...node.worktree } } : {}),
    ...(node.worktreePreserved !== undefined
      ? { worktreePreserved: node.worktreePreserved }
      : node.worktree !== undefined
        ? { worktreePreserved: node.worktree.status === "preserved" }
        : {}),
    envelope: node.envelope,
    error: node.error,
  };
}

function resultNodes(
  state: GraphState,
  facts: ReadonlyMap<string, NodeRunFacts>,
  applyFacts: ReadonlyMap<string, NodeApplyFacts>,
): GraphNodeResultInput[] {
  return state.nodes.map((view) => {
    const nodeFacts = facts.get(view.id);
    const applyFact = applyFacts.get(view.id);
    return {
      id: view.id,
      type: view.type,
      status: view.status,
      apply: {
        status: view.applyStatus,
        ...(view.applyReason !== undefined ? { reason: view.applyReason } : {}),
        error: applyFact?.error ?? null,
        conflictRef: applyFact?.conflictRef ?? null,
      },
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
  if (blockerId === undefined) {
    return "upstream_failed";
  }
  const blocker = state.node(blockerId);
  if (blocker.status === "completed" && blocker.applyStatus !== "applied") {
    if (blocker.applyStatus === "conflict") {
      return "upstream_apply_conflict";
    }
    if (blocker.applyStatus === "failed") {
      return "upstream_apply_failed";
    }
    if (blocker.applyStatus === "skipped") {
      return "upstream_apply_skipped";
    }
  }
  switch (blocker.status) {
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

type RaceResult<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "aborted" };

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<RaceResult<T>> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve({ kind: "aborted" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RaceResult<T>): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish({ kind: "value", value }),
      (error: unknown) => finish({ kind: "error", error }),
    );
  });
}

interface InternalErrorInput {
  plan: AcceptedPlan;
  state: GraphState;
  facts: ReadonlyMap<string, NodeRunFacts>;
  applyResultFacts: ReadonlyMap<string, NodeApplyFacts>;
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
    const applyFact = input.applyResultFacts.get(node.id);
    const status: NodeStatus =
      view && isTerminalNodeStatus(view.status) ? view.status : "failed";
    return {
      id: node.id,
      type: node.type,
      status,
      apply: {
        status: view?.applyStatus ?? "not_applicable",
        ...(view?.applyReason !== undefined
          ? { reason: view.applyReason }
          : {}),
        error: applyFact?.error ?? null,
        conflictRef: applyFact?.conflictRef ?? null,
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
      ...(entry.apply.reason !== undefined
        ? { reason: entry.apply.reason }
        : {}),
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
