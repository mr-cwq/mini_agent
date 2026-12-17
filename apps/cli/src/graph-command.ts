import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  type ApprovalResolution,
  type Approver,
  acquireRunLock,
  ConfigError,
  type GraphApplyRuntime,
  type GraphResult,
  GraphResumeError,
  graphNotResumableMessage,
  inspectRunLock,
  listSessionPaths,
  type PermissionMode,
  planIdsInRecords,
  RECORD_SCHEMA_UNSUPPORTED,
  type ReconstructedGraph,
  type ReconstructionStatus,
  type ResumeAction,
  type RunLock,
  RunLockError,
  RunLockLostError,
  reconstructGraph,
  resolveSessionPath,
  resumeGraph,
  SessionMismatchError,
  SessionNotDurableError,
  scanDelegationRecords,
  validatePlan,
  validateResumeIsolation,
  WorktreeApplyService,
} from "@mini-agent/core";
import type { Command } from "commander";
import { parsePermissionMode } from "./options.js";
import {
  createGraphNodeExecution,
  createResumeIsolation,
  loadRuntime,
  type Runtime,
  type RuntimeOptions,
} from "./runtime.js";

export type GraphOutputFormat = "text" | "json";

export interface GraphCommandIO {
  cwd: string;
  sessionDir?: string;
  outputFormat: GraphOutputFormat;
  stdout: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface GraphListOptions extends GraphCommandIO {
  session?: string;
}

export interface GraphShowOptions extends GraphCommandIO {
  session: string;
}

export interface GraphShowOutput {
  result: ReconstructedGraph["result"];
  graphAttempt: number;
  resumable: boolean;
  resumeAction: ResumeAction;
  liveRun?: true;
}

export interface GraphListEntry {
  planId: string;
  status: ReconstructionStatus;
  graphAttempt: number;
  resumable: boolean;
  resumeAction: ResumeAction;
  reason?: string;
  sessionPath: string;
}

export interface GraphListOutput {
  plans: GraphListEntry[];
  warnings?: string[];
  liveRun?: true;
}

export type GraphResumeFailureCode =
  | "graph_not_resumable"
  | "record_schema_unsupported"
  | "graph_lock_held"
  | "isolation_unavailable"
  | "session_not_durable"
  | "run_lock_lost"
  | "session_mismatch";

/** A stable, non-zero refusal from `graph resume`. */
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

export interface GraphResumeCommandOptions extends GraphCommandIO {
  session: string;
  cancel?: boolean;
  force?: boolean;
  modelProfile?: string;
  maxSteps?: number;
  permissionMode?: PermissionMode;
  signal?: AbortSignal;
  approver?: Approver;
  /** Test seam for loading the runtime; defaults to the CLI runtime loader. */
  loadRuntime?: (options: RuntimeOptions) => Promise<Runtime>;
}

interface LiveRunHint {
  live: boolean;
  pid?: number;
}

/**
 * Shows one reconstructed graph. Offline: no provider, no config, and no Run
 * lock; a live lock is reported only as a hint.
 */
export async function graphShowCommand(
  planId: string,
  options: GraphShowOptions,
): Promise<void> {
  if (!options.session) {
    throw new ConfigError("graph show requires --session <ref>.");
  }
  const sessionDirectory = resolveSessionDirectory(options);
  const sessionPath = await resolveSessionPath(
    sessionDirectory,
    options.session,
    options.cwd,
  );
  const content = await readFile(sessionPath, "utf8");
  const scan = scanDelegationRecords(content);
  const reconstructed = reconstructGraph(scan.records, planId, {
    warnings: scan.warnings,
  });
  const liveRun = await liveRunHint(options.cwd);

  if (options.outputFormat === "json") {
    const output: GraphShowOutput = {
      result: reconstructed.result,
      graphAttempt: reconstructed.graphAttempt,
      resumable: reconstructed.resumable,
      resumeAction: reconstructed.resumeAction,
      ...(liveRun.live ? { liveRun: true } : {}),
    };
    options.stdout(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }

  options.stdout(renderShowText(reconstructed, liveRun));
}

/**
 * Lists reconstructed graphs across the session directory or one session.
 * Read-only and offline, like `graph show`.
 */
export async function graphListCommand(
  options: GraphListOptions,
): Promise<void> {
  const sessionDirectory = resolveSessionDirectory(options);
  const sessionPaths = options.session
    ? [await resolveSessionPath(sessionDirectory, options.session, options.cwd)]
    : await listSessionPaths(sessionDirectory);

  const warnings: string[] = [];
  const entries: GraphListEntry[] = [];
  for (const sessionPath of sessionPaths) {
    const content = await readFile(sessionPath, "utf8");
    const scan = scanDelegationRecords(content);
    warnings.push(...scan.warnings);
    for (const planId of planIdsInRecords(scan.records)) {
      const reconstructed = reconstructGraph(scan.records, planId);
      entries.push({
        planId,
        status: reconstructed.status,
        graphAttempt: reconstructed.graphAttempt,
        resumable: reconstructed.resumable,
        resumeAction: reconstructed.resumeAction,
        ...(reconstructed.reason !== undefined
          ? { reason: reconstructed.reason }
          : {}),
        sessionPath,
      });
    }
  }
  entries.sort(
    (left, right) =>
      compareText(left.planId, right.planId) ||
      compareText(left.sessionPath, right.sessionPath),
  );
  const liveRun = await liveRunHint(options.cwd);

  if (options.outputFormat === "json") {
    const output: GraphListOutput = {
      plans: entries,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(liveRun.live ? { liveRun: true } : {}),
    };
    options.stdout(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }

  for (const warning of warnings) {
    options.stderr?.(`[warning] ${warning}\n`);
  }
  if (entries.length === 0) {
    options.stdout("No delegation plans found.\n");
  } else {
    const lines = entries.map((entry) => {
      const reason =
        entry.reason !== undefined ? ` reason=${entry.reason}` : "";
      return `${entry.planId} status=${entry.status} attempt=${entry.graphAttempt} resumable=${entry.resumable ? "yes" : "no"} action=${entry.resumeAction}${reason} session=${entry.sessionPath}`;
    });
    options.stdout(`${lines.join("\n")}\n`);
  }
  if (liveRun.live) {
    options.stdout(liveRunLine(liveRun));
  }
}

/**
 * Resumes an interrupted graph end to end: loads the current runtime, takes
 * the workspace Run lock, re-validates the recorded plan, appends the new
 * attempt's records to the same session, and prints the Graph result. Every
 * refusal throws a `GraphResumeCommandError` with a stable code.
 */
export async function graphResumeCommand(
  planId: string,
  options: GraphResumeCommandOptions,
): Promise<GraphResult> {
  if (!options.session) {
    throw new ConfigError("graph resume requires --session <ref>.");
  }

  const load = options.loadRuntime ?? loadRuntime;
  let runtime: Runtime;
  try {
    runtime = await load({
      cwd: options.cwd,
      persistSession: true,
      resume: options.session,
      ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
      ...(options.modelProfile ? { modelProfile: options.modelProfile } : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.permissionMode
        ? { permissionMode: options.permissionMode }
        : {}),
      ...(options.force ? { force: true } : {}),
    });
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
  for (const warning of runtime.warnings) {
    options.stderr?.(`[warning] ${warning}\n`);
  }
  const store = runtime.sessionStore;
  if (!store) {
    throw new ConfigError("Graph resume requires a persisted session.");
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
      options.stderr?.(`[warning] ${lock.warning}\n`);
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
        options.stderr?.(`[warning] ${warning}\n`);
      }
      if (plan.isolationMode === "worktree" && isolationValidation.required) {
        isolation = createResumeIsolation(runtime);
      }
    }
    for (const warning of reconstructed.warnings) {
      options.stderr?.(`[warning] ${warning}\n`);
    }

    const nodeExecution = createGraphNodeExecution(runtime, {
      ...(options.approver ? { approver: options.approver } : {}),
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
            onApprovalResolved: (resolution: ApprovalResolution) => {
              approvalWrites.push(
                store.recordApproval(resolution).catch(() => undefined),
              );
            },
          }
        : undefined;
    let result: GraphResult;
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
      });
    } catch (error) {
      throw mapResumeFailure(error, planId);
    } finally {
      await Promise.allSettled(approvalWrites);
    }

    if (options.outputFormat === "json") {
      options.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      options.stdout(renderResumeResultText(result));
    }
    return result;
  } finally {
    await lock?.release();
  }
}

/** Graph commands support only the offline text and json formats. */
export function parseGraphOutputFormat(value: string): GraphOutputFormat {
  if (value === "text" || value === "json") {
    return value;
  }
  throw new ConfigError(
    `Invalid output format "${value}". Graph commands support: text, json.`,
  );
}

/** Registers `mini-agent graph list`, `show`, and `resume`. */
export function registerGraphCommands(program: Command): void {
  const graph = program
    .command("graph")
    .description("Inspect and resume persisted delegation graphs");

  graph
    .command("list")
    .description("List delegation graphs across sessions")
    .option(
      "--session <ref>",
      "limit to one session by id, unique id prefix, or .jsonl path",
    )
    .action(
      async (
        commandOptions: { session?: string },
        command: Command,
      ): Promise<void> => {
        await graphListCommand({
          ...cliGraphIO(command),
          ...(commandOptions.session
            ? { session: commandOptions.session }
            : {}),
        });
      },
    );

  graph
    .command("show <planId>")
    .description("Show one persisted delegation graph")
    .requiredOption(
      "--session <ref>",
      "session id, unique id prefix, or .jsonl path",
    )
    .action(
      async (
        planId: string,
        commandOptions: { session: string },
        command: Command,
      ): Promise<void> => {
        await graphShowCommand(planId, {
          ...cliGraphIO(command),
          session: commandOptions.session,
        });
      },
    );

  graph
    .command("resume <planId>")
    .description("Resume an interrupted delegation graph as a new attempt")
    .requiredOption(
      "--session <ref>",
      "session id, unique id prefix, or .jsonl path",
    )
    .option("--cancel", "finalize cancelled without starting nodes")
    .option("--force", "resume despite a workspace or model profile mismatch")
    .action(
      async (
        planId: string,
        commandOptions: {
          session: string;
          cancel?: boolean;
          force?: boolean;
        },
        command: Command,
      ): Promise<void> => {
        await graphResumeCommand(planId, {
          ...cliGraphIO(command),
          ...cliResumeGlobals(command),
          session: commandOptions.session,
          ...(commandOptions.cancel ? { cancel: true } : {}),
          ...(commandOptions.force ? { force: true } : {}),
        });
      },
    );
}

function cliResumeGlobals(command: Command): {
  modelProfile?: string;
  maxSteps?: number;
  permissionMode?: PermissionMode;
} {
  const globals = command.optsWithGlobals() as {
    model?: string;
    maxSteps?: number;
    permissionMode?: string;
  };
  const permissionMode = parsePermissionMode(globals.permissionMode);
  return {
    ...(globals.model ? { modelProfile: globals.model } : {}),
    ...(globals.maxSteps !== undefined ? { maxSteps: globals.maxSteps } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  };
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
  return error;
}

function renderResumeResultText(result: GraphResult): string {
  const lines = [result.summary, ...renderGraphResultText(result)];
  if (result.warnings && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function cliGraphIO(command: Command): GraphCommandIO {
  const globals = command.optsWithGlobals() as {
    outputFormat?: string;
    sessionDir?: string;
  };
  return {
    cwd: process.cwd(),
    outputFormat: parseGraphOutputFormat(globals.outputFormat ?? "text"),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    ...(globals.sessionDir ? { sessionDir: globals.sessionDir } : {}),
  };
}

function resolveSessionDirectory(options: GraphCommandIO): string {
  return options.sessionDir
    ? path.resolve(options.cwd, options.sessionDir)
    : path.join(options.cwd, ".mini-agent", "sessions");
}

async function liveRunHint(cwd: string): Promise<LiveRunHint> {
  const inspection = await inspectRunLock(cwd);
  return {
    live: inspection.live,
    ...(inspection.pid !== undefined ? { pid: inspection.pid } : {}),
  };
}

function liveRunLine(liveRun: LiveRunHint): string {
  const pid = liveRun.pid !== undefined ? ` (pid ${liveRun.pid})` : "";
  return `Live run: active${pid}; status is reconstructed from records only.\n`;
}

function renderShowText(
  reconstructed: ReconstructedGraph,
  liveRun: LiveRunHint,
): string {
  const lines = [
    `Plan ${reconstructed.planId}: ${reconstructed.status}`,
    `Attempt: ${reconstructed.graphAttempt}`,
    `Resumable: ${reconstructed.resumable ? "yes" : "no"} (${reconstructed.resumeAction})`,
  ];
  if (reconstructed.reason !== undefined) {
    lines.push(`Reason: ${reconstructed.reason}`);
  }
  if (reconstructed.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of reconstructed.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  const result = reconstructed.result;
  if (isGraphResult(result)) {
    lines.push(...renderGraphResultText(result));
  } else if (result.status === "rejected") {
    lines.push("Errors:");
    for (const error of result.errors) {
      lines.push(`- ${error.code}: ${error.message}`);
    }
  } else if (result.status === "unsupported") {
    lines.push(
      `Record schema: recordVersion ${result.recordVersion} (unsupported)`,
    );
  } else if (result.status === "none") {
    lines.push("No records found for this plan.");
  }
  if (liveRun.live) {
    lines.push(liveRunLine(liveRun).trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

function renderGraphResultText(result: GraphResult): string[] {
  const lines = [
    `Tokens: input=${result.usage.inputTokens} output=${result.usage.outputTokens} total=${result.usage.totalTokens}`,
    `Timings: started=${result.timings.startedAt} finished=${result.timings.finishedAt} durationMs=${result.timings.durationMs}`,
    `Counts: completed=${result.counts.nodes.completed} failed=${result.counts.nodes.failed} blocked=${result.counts.nodes.blocked} cancelled=${result.counts.nodes.cancelled} budget_exceeded=${result.counts.nodes.budget_exceeded} interrupted=${result.counts.nodes.interrupted}`,
    "Nodes:",
  ];
  for (const node of result.nodes) {
    let line = `  - ${node.id} (${node.type}): ${node.status}`;
    if (node.apply.status !== "not_applicable") {
      line += `; apply=${node.apply.status}`;
    }
    line += `; tokens=${node.usage.totalTokens}`;
    if (node.timings.durationMs !== null) {
      line += `; durationMs=${node.timings.durationMs}`;
    }
    if (node.blockedBy !== undefined && node.blockedBy.length > 0) {
      line += `; blockedBy=${node.blockedBy.join(",")}`;
    }
    if (node.error !== null) {
      line += `; error=${node.error.code}`;
    }
    lines.push(line);
  }
  return lines;
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right);
}

const GRAPH_RESULT_STATUSES: readonly string[] = [
  "completed",
  "partial",
  "failed",
  "cancelled",
  "interrupted",
];

function isGraphResult(
  result: ReconstructedGraph["result"],
): result is GraphResult {
  return GRAPH_RESULT_STATUSES.includes(result.status);
}
