import { readFile } from "node:fs/promises";
import {
  type AgentEvent,
  type ApprovalResolution,
  type Approver,
  acquireRunLock,
  type GraphApplyRuntime,
  type GraphReport,
  type GraphResult,
  GraphResumeError,
  graphNotResumableMessage,
  RECORD_SCHEMA_UNSUPPORTED,
  type ReconstructedGraph,
  type RunLock,
  RunLockError,
  RunLockLostError,
  reconstructGraph,
  resumeGraph,
  SessionMismatchError,
  SessionNotDurableError,
  SessionStore,
  scanDelegationRecords,
  validatePlan,
  validateResumeIsolation,
  WorktreeApplyService,
} from "@mini-agent/core";
import {
  createGraphNodeExecution,
  createResumeIsolation,
  createRuntimeRunScope,
  type Runtime,
  resolveRuntimeBaselineIdentity,
} from "./runtime.js";

export type GraphResumeFailureCode =
  | "graph_not_resumable"
  | "record_schema_unsupported"
  | "graph_lock_held"
  | "isolation_unavailable"
  | "session_not_durable"
  | "run_lock_lost"
  | "session_mismatch";

/** A stable, non-zero refusal or conflict from `graph resume`. */
export class GraphResumeCommandError extends Error {
  readonly code: GraphResumeFailureCode;
  readonly planId: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: GraphResumeFailureCode,
    planId: string,
    message: string,
    options: { reason?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "GraphResumeCommandError";
    this.code = code;
    this.planId = planId;
    if (options.reason !== undefined) {
      this.reason = options.reason;
    }
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export interface ResumeSessionGraphOptions {
  runtime: Runtime;
  store: SessionStore;
  planId: string;
  cancel?: boolean;
  signal?: AbortSignal;
  approver?: Approver;
  emit?: (event: AgentEvent) => void;
  onWarning?: (warning: string) => void;
  /** Called after validation succeeds and before the first resumed event. */
  onGraphReconstruction?: (reconstructed: ReconstructedGraph) => void;
  /** Re-check the active session header against the runtime before resuming. */
  verifySession?: boolean;
  /** Warn and continue on a session identity mismatch when verifying. */
  force?: boolean;
}

export interface ResumeSessionGraphResult {
  result: GraphResult;
  report?: GraphReport;
}

/**
 * Resumes an interrupted graph already bound to an active persisted session.
 * Shared by the headless `graph resume` command and the TUI `/graph resume`
 * command: validates the recorded plan against the current runtime, holds the
 * workspace Run lock for the whole attempt, forwards lifecycle events, and
 * throws a `GraphResumeCommandError` with a stable CLI-aligned code.
 */
export async function resumeSessionGraph(
  options: ResumeSessionGraphOptions,
): Promise<ResumeSessionGraphResult> {
  const { runtime, store, planId } = options;
  const warn = (warning: string): void => {
    options.onWarning?.(warning);
  };

  if (options.verifySession === true) {
    try {
      const baseline = resolveRuntimeBaselineIdentity(runtime);
      const loaded = await SessionStore.load(
        runtime.sessionDirectory,
        store.path,
        {
          cwd: runtime.cwd,
          workspaceRoot: runtime.cwd,
          model: baseline.model,
          profile: baseline.profileName,
          provider: baseline.identity,
          ...(options.force ? { force: true } : {}),
        },
      );
      if (options.force) {
        for (const warning of loaded.warnings) {
          if (warning.includes("despite mismatch")) {
            warn(warning);
          }
        }
      }
    } catch (error) {
      if (error instanceof SessionMismatchError) {
        throw new GraphResumeCommandError(
          "session_mismatch",
          planId,
          error.message,
        );
      }
      throw error;
    }
  }

  let lock: RunLock | undefined;
  try {
    try {
      lock = await acquireRunLock(runtime.cwd);
    } catch (error) {
      if (error instanceof RunLockError) {
        throw new GraphResumeCommandError(
          "graph_lock_held",
          planId,
          error.message,
        );
      }
      throw error;
    }
    if (lock.warning) {
      warn(lock.warning);
    }

    const content = await readFile(store.path, "utf8");
    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, planId, {
      warnings: scan.warnings,
    });
    if (reconstructed.status === "unsupported") {
      throw new GraphResumeCommandError(
        RECORD_SCHEMA_UNSUPPORTED,
        planId,
        graphNotResumableMessage(reconstructed),
      );
    }
    if (
      reconstructed.status !== "interrupted" ||
      !reconstructed.resumable ||
      reconstructed.plan === undefined
    ) {
      throw new GraphResumeCommandError(
        "graph_not_resumable",
        planId,
        graphNotResumableMessage(reconstructed),
      );
    }
    const plan = reconstructed.plan;
    const cancel =
      options.cancel === true || reconstructed.resumeAction === "cancel";
    let resumeWarnings: readonly string[] = [];
    let isolation: ReturnType<typeof createResumeIsolation> | undefined;
    if (!cancel) {
      const validation = validatePlan(
        {
          protocolVersion: 1,
          nodes: plan.nodes.map((node) => ({
            id: node.id,
            type: node.type,
            prompt: node.prompt,
            dependsOn: [...node.dependsOn],
          })),
        },
        { permissionMode: plan.permissionMode },
      );
      if (!validation.ok) {
        throw new GraphResumeCommandError(
          "graph_not_resumable",
          planId,
          `Delegation graph ${planId} cannot be resumed: ${validation.errors.map((error) => error.message).join("; ")}`,
        );
      }
      if (
        runtime.config.permissions === "plan" &&
        plan.nodes.some((node) => node.type === "implementer")
      ) {
        throw new GraphResumeCommandError(
          "graph_not_resumable",
          planId,
          `Delegation graph ${planId} cannot be resumed: implementer nodes are not allowed in plan mode.`,
        );
      }
      const isolationValidation = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: runtime.cwd,
        policy: runtime.config.delegation.nonGitImplementers,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!isolationValidation.ok) {
        throw new GraphResumeCommandError(
          "isolation_unavailable",
          planId,
          isolationValidation.message,
          {
            reason: isolationValidation.reason,
            ...(isolationValidation.details !== undefined
              ? { details: isolationValidation.details }
              : {}),
          },
        );
      }
      resumeWarnings = isolationValidation.warnings;
      for (const warning of resumeWarnings) {
        warn(warning);
      }
      if (plan.isolationMode === "worktree" && isolationValidation.required) {
        isolation = createResumeIsolation(runtime);
      }
    }
    for (const warning of reconstructed.warnings) {
      warn(warning);
    }

    options.onGraphReconstruction?.(reconstructed);

    // One fresh gateway/trace/budget scope per graph resume attempt. Every
    // node execution in this attempt shares its role providers and trace sink.
    const emit = options.emit;
    const traceWrites: Promise<void>[] = [];
    const scope = createRuntimeRunScope(runtime, {
      ...(options.approver ? { approver: options.approver } : {}),
      onTrace: (trace) => {
        traceWrites.push(
          Promise.resolve()
            .then(() => store.recordProviderAttemptTrace(trace))
            .catch(() => undefined),
        );
        emit?.({ type: "provider_attempt_trace", trace });
      },
    });
    const nodeExecution = createGraphNodeExecution(runtime, {
      ...(options.approver ? { approver: options.approver } : {}),
      scope,
    });
    const apply =
      plan.applyMode === "pending"
        ? new WorktreeApplyService({
            maxPatchBytes: runtime.config.delegation.applyMaxPatchBytes,
            maxPatchFiles: runtime.config.delegation.applyMaxPatchFiles,
          })
        : undefined;
    const taskCallId = plan.taskCallId ?? "graph_resume";
    const approvalWrites: Promise<void>[] = [];
    const applyRuntime: GraphApplyRuntime | undefined =
      apply !== undefined
        ? {
            ...(options.approver ? { approver: options.approver } : {}),
            checkpoint: runtime.checkpoints,
            taskCallId,
            ...(emit !== undefined ? { emit } : {}),
            onApprovalResolved: (resolution: ApprovalResolution) => {
              approvalWrites.push(
                store.recordApproval(resolution).catch(() => undefined),
              );
            },
          }
        : undefined;
    let result: GraphResult;
    let report: GraphReport | undefined;
    try {
      result = await resumeGraph({
        reconstruction: reconstructed,
        executor: nodeExecution.executor,
        gate: nodeExecution.gate,
        signal: options.signal ?? new AbortController().signal,
        sessionId: store.id,
        nodeAllowance: {
          maxTokens: runtime.config.subagents.maxTokens,
          timeoutMs: runtime.config.subagents.timeoutMs,
        },
        recordSink: async (record) => {
          await store.recordDelegation(record);
        },
        lock,
        ...(apply !== undefined ? { apply } : {}),
        ...(applyRuntime !== undefined ? { applyRuntime } : {}),
        workspaceRoot: runtime.cwd,
        taskCallId,
        ...(isolation !== undefined ? { isolation } : {}),
        ...(resumeWarnings.length > 0 ? { resumeWarnings } : {}),
        ...(cancel ? { cancel: true } : {}),
        onGraphReport: (value) => {
          report = value;
        },
        ...(emit !== undefined ? { emit } : {}),
      });
    } catch (error) {
      throw mapResumeFailure(error, planId);
    } finally {
      await Promise.allSettled([...approvalWrites, ...traceWrites]);
    }

    return {
      result,
      ...(report !== undefined ? { report } : {}),
    };
  } finally {
    await lock?.release();
  }
}

function mapResumeFailure(error: unknown, planId: string): unknown {
  if (error instanceof GraphResumeError) {
    return new GraphResumeCommandError(
      error.code === RECORD_SCHEMA_UNSUPPORTED
        ? "record_schema_unsupported"
        : "graph_not_resumable",
      planId,
      error.message,
    );
  }
  if (error instanceof SessionNotDurableError) {
    return new GraphResumeCommandError(
      "session_not_durable",
      planId,
      error.message,
    );
  }
  if (error instanceof RunLockLostError) {
    return new GraphResumeCommandError("run_lock_lost", planId, error.message);
  }
  if (error instanceof SessionMismatchError) {
    return new GraphResumeCommandError(
      "session_mismatch",
      planId,
      error.message,
    );
  }
  return error;
}
