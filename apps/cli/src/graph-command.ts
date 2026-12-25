import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  type AgentEvent,
  type Approver,
  acquireRunLock,
  buildGraphReportFromReconstructed,
  buildTranscriptIndexFromReconstructed,
  ConfigError,
  type GraphReport,
  type GraphResult,
  inspectRunLock,
  listSessionPaths,
  normalizeProviderAttemptTrace,
  type PermissionMode,
  planIdsInRecords,
  type ReconstructedGraph,
  type ReconstructedRollback,
  type ReconstructionStatus,
  type ResumeAction,
  RollbackError,
  type RollbackFailureCode,
  type RollbackResult,
  RollbackService,
  type RunLock,
  RunLockError,
  RunLockLostError,
  reconstructGraph,
  resolveSessionPath,
  SessionMismatchError,
  SessionStore,
  scanDelegationRecords,
  type TranscriptIndex,
} from "@mini-agent/core";
import type { Command } from "commander";
import { renderGraphEventStderrText } from "./graph-event-text.js";
import { registerGraphGcCommand } from "./graph-gc-command.js";
import {
  GraphResumeCommandError,
  resumeSessionGraph,
} from "./graph-resume-core.js";
import {
  type GraphLiveRunHint,
  renderGraphLiveRunLine,
  renderGraphResumeResultText,
  renderGraphShowText,
} from "./graph-show-text.js";
import { parsePermissionMode } from "./options.js";
import { formatProviderAttemptTraceTextLine } from "./provider-attempt-trace-text.js";
import { loadRuntime, type Runtime, type RuntimeOptions } from "./runtime.js";

export {
  GraphGcCommandError,
  type GraphGcCommandFailureCode,
} from "./graph-gc-command.js";
export {
  GraphResumeCommandError,
  type GraphResumeFailureCode,
} from "./graph-resume-core.js";
export type { GraphLiveRunHint } from "./graph-show-text.js";

export type GraphOutputFormat = "text" | "json";
export type GraphResumeOutputFormat = GraphOutputFormat | "stream-json";

export interface GraphCommandIO {
  cwd: string;
  sessionDir?: string;
  outputFormat: GraphOutputFormat;
  stdout: (text: string) => void;
  stderr?: (text: string) => void;
}

export type GraphResumeCommandIO = Omit<GraphCommandIO, "outputFormat"> & {
  outputFormat: GraphResumeOutputFormat;
};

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
  report?: GraphReport;
  transcriptIndex?: TranscriptIndex;
  rollbacks?: readonly ReconstructedRollback[];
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

export type GraphRollbackFailureCode =
  RollbackFailureCode | "graph_lock_held" | "session_mismatch";

/** A stable, non-zero refusal or conflict from `graph rollback`. */
export class GraphRollbackCommandError extends Error {
  readonly code: GraphRollbackFailureCode;
  readonly planId: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;
  readonly result?: RollbackResult;

  constructor(
    code: GraphRollbackFailureCode,
    planId: string,
    message: string,
    options: {
      reason?: string;
      details?: Record<string, unknown>;
      result?: RollbackResult;
    } = {},
  ) {
    super(message);
    this.name = "GraphRollbackCommandError";
    this.code = code;
    this.planId = planId;
    if (options.reason !== undefined) {
      this.reason = options.reason;
    }
    if (options.details !== undefined) {
      this.details = options.details;
    }
    if (options.result !== undefined) {
      this.result = options.result;
    }
  }
}

export interface GraphRollbackCommandOptions extends GraphCommandIO {
  session: string;
  from?: string;
  signal?: AbortSignal;
  /** Test seam for acquiring the workspace Run lock. */
  acquireLock?: (workspaceRoot: string) => Promise<RunLock>;
  createRollbackId?: () => string;
  clock?: { nowIso(): string };
}

export interface GraphResumeCommandOptions extends GraphResumeCommandIO {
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

type LiveRunHint = GraphLiveRunHint;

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
  const report = buildGraphReportFromReconstructed(reconstructed);
  const transcriptIndex = buildTranscriptIndexFromReconstructed(reconstructed);

  if (options.outputFormat === "json") {
    const output: GraphShowOutput = {
      result: reconstructed.result,
      graphAttempt: reconstructed.graphAttempt,
      resumable: reconstructed.resumable,
      resumeAction: reconstructed.resumeAction,
      ...(report !== undefined ? { report } : {}),
      ...(transcriptIndex !== undefined ? { transcriptIndex } : {}),
      ...(reconstructed.rollbacks !== undefined
        ? { rollbacks: reconstructed.rollbacks }
        : {}),
      ...(liveRun.live ? { liveRun: true } : {}),
    };
    options.stdout(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }

  options.stdout(renderGraphShowText(reconstructed, liveRun));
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
    options.stdout(renderGraphLiveRunLine(liveRun));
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

  const emit =
    options.outputFormat === "stream-json"
      ? (event: AgentEvent): void => {
          const payload =
            event.type === "provider_attempt_trace"
              ? {
                  type: "provider_attempt_trace",
                  trace: normalizeProviderAttemptTrace(event.trace),
                }
              : event;
          options.stdout(`${JSON.stringify(payload)}\n`);
        }
      : options.outputFormat === "text"
        ? (event: AgentEvent): void => {
            if (event.type === "provider_attempt_trace") {
              const line = formatProviderAttemptTraceTextLine(event.trace);
              if (line !== undefined) {
                options.stderr?.(`${line}\n`);
              }
              return;
            }
            const text = renderGraphEventStderrText(event);
            if (text !== "") {
              options.stderr?.(text);
            }
          }
        : undefined;

  const { result, report } = await resumeSessionGraph({
    runtime,
    store,
    planId,
    ...(options.cancel ? { cancel: true } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.approver ? { approver: options.approver } : {}),
    ...(emit !== undefined ? { emit } : {}),
    onWarning: (warning) => {
      options.stderr?.(`[warning] ${warning}\n`);
    },
  });

  if (options.outputFormat === "json") {
    options.stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else if (options.outputFormat === "text") {
    options.stdout(renderGraphResumeResultText(result, report));
  }
  return result;
}

/**
 * Rolls back applied nodes of a terminal graph against the workspace. Offline:
 * no provider, credentials, or config are loaded; the workspace Run lock is
 * held for the whole attempt. Conflicts emit the outcome and then reject with
 * code `rollback_conflict`.
 */
export async function graphRollbackCommand(
  planId: string,
  options: GraphRollbackCommandOptions,
): Promise<RollbackResult> {
  if (!options.session) {
    throw new ConfigError("graph rollback requires --session <ref>.");
  }
  const sessionDirectory = resolveSessionDirectory(options);
  let loaded: Awaited<ReturnType<typeof SessionStore.load>>;
  try {
    loaded = await SessionStore.load(sessionDirectory, options.session, {
      cwd: options.cwd,
      workspaceRoot: options.cwd,
    });
  } catch (error) {
    if (error instanceof SessionMismatchError) {
      throw new GraphRollbackCommandError(
        "session_mismatch",
        planId,
        error.message,
      );
    }
    throw error;
  }
  for (const warning of loaded.warnings) {
    options.stderr?.(`[warning] ${warning}\n`);
  }

  let lock: RunLock | undefined;
  try {
    const acquire = options.acquireLock ?? acquireRunLock;
    try {
      lock = await acquire(options.cwd);
    } catch (error) {
      if (error instanceof RunLockError) {
        throw new GraphRollbackCommandError(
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

    const content = await readFile(loaded.store.path, "utf8");
    const scan = scanDelegationRecords(content);
    const reconstructed = reconstructGraph(scan.records, planId, {
      warnings: scan.warnings,
    });
    for (const warning of reconstructed.warnings) {
      options.stderr?.(`[warning] ${warning}\n`);
    }

    let result: RollbackResult;
    try {
      const rollbackService = new RollbackService({
        workspaceRoot: options.cwd,
        recordSink: async (record) => {
          await loaded.store.recordDelegation(record);
        },
        lock,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.createRollbackId !== undefined
          ? { createRollbackId: options.createRollbackId }
          : {}),
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      });
      result = await rollbackService.rollback(reconstructed, {
        ...(options.from !== undefined ? { fromNodeId: options.from } : {}),
      });
    } catch (error) {
      throw mapRollbackFailure(error, planId);
    }
    for (const warning of result.warnings ?? []) {
      options.stderr?.(`[warning] ${warning}\n`);
    }

    if (options.outputFormat === "json") {
      options.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      options.stdout(renderRollbackText(result));
    }

    if (result.status === "conflict") {
      const blocking = result.steps.find((step) => step.status === "conflict");
      throw new GraphRollbackCommandError(
        "rollback_conflict",
        planId,
        `Rollback ${result.rollbackId} stopped at a conflict; evidence is preserved.`,
        {
          ...(blocking?.cause !== undefined ? { reason: blocking.cause } : {}),
          details: {
            rollbackId: result.rollbackId,
            manifestRef: result.manifestRef,
            conflictRef: result.conflictRef,
            ...(result.restoration !== undefined
              ? { restoration: result.restoration }
              : {}),
          },
          result,
        },
      );
    }
    return result;
  } finally {
    await lock?.release();
  }
}

function mapRollbackFailure(error: unknown, planId: string): unknown {
  if (error instanceof RollbackError) {
    return new GraphRollbackCommandError(error.code, planId, error.message, {
      ...(error.reason !== undefined ? { reason: error.reason } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
  }
  if (error instanceof RunLockLostError) {
    return new GraphRollbackCommandError(
      "run_lock_lost",
      planId,
      error.message,
    );
  }
  return error;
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

export function parseGraphResumeOutputFormat(
  value: string,
): GraphResumeOutputFormat {
  if (value === "text" || value === "json" || value === "stream-json") {
    return value;
  }
  throw new ConfigError(
    `Invalid output format "${value}". graph resume supports: text, json, stream-json.`,
  );
}

/** Registers `mini-agent graph list`, `show`, `resume`, `rollback`, and `gc`. */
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
          ...cliResumeGraphIO(command),
          ...cliResumeGlobals(command),
          session: commandOptions.session,
          ...(commandOptions.cancel ? { cancel: true } : {}),
          ...(commandOptions.force ? { force: true } : {}),
        });
      },
    );

  graph
    .command("rollback <planId>")
    .description("Roll back applied nodes of a terminal delegation graph")
    .requiredOption(
      "--session <ref>",
      "session id, unique id prefix, or .jsonl path",
    )
    .option(
      "--from <nodeId>",
      "roll back this applied node and every later applied node",
    )
    .action(
      async (
        planId: string,
        commandOptions: { session: string; from?: string },
        command: Command,
      ): Promise<void> => {
        await graphRollbackCommand(planId, {
          ...cliGraphIO(command),
          session: commandOptions.session,
          ...(commandOptions.from !== undefined
            ? { from: commandOptions.from }
            : {}),
        });
      },
    );

  registerGraphGcCommand(graph);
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

function renderRollbackText(result: RollbackResult): string {
  const lines = [
    `Rollback ${result.rollbackId} for ${result.planId}: ${result.status}${result.aligned === true ? " (aligned)" : ""}`,
    `Range: ${result.applySequenceRange[0]}-${result.applySequenceRange[1]}`,
    `Manifest: ${result.manifestRef}`,
  ];
  if (result.fromNodeId !== undefined) {
    lines.push(`From: ${result.fromNodeId}`);
  }
  if (result.conflictRef !== null) {
    lines.push(`Conflict: ${result.conflictRef}`);
  }
  if (result.restoration !== undefined) {
    const restored =
      result.restoration.restoredNodeIds.length > 0
        ? ` restored=${result.restoration.restoredNodeIds.join(",")}`
        : "";
    const failed =
      result.restoration.failedNodeId !== undefined
        ? ` failed=${result.restoration.failedNodeId}`
        : "";
    lines.push(`Restoration: ${result.restoration.status}${restored}${failed}`);
  }
  lines.push("Steps:");
  for (const step of result.steps) {
    let line = `  - ${step.nodeId} apply=${step.applyId} sequence=${step.applySequence} status=${step.status} reason=${step.reason}`;
    if (step.cause !== undefined) {
      line += ` cause=${step.cause}`;
    }
    if (step.conflictRef !== undefined) {
      line += ` conflict=${step.conflictRef}`;
    }
    lines.push(line);
  }
  if (result.warnings !== undefined && result.warnings.length > 0) {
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

function cliResumeGraphIO(command: Command): GraphResumeCommandIO {
  const globals = command.optsWithGlobals() as {
    outputFormat?: string;
    sessionDir?: string;
  };
  return {
    cwd: process.cwd(),
    outputFormat: parseGraphResumeOutputFormat(globals.outputFormat ?? "text"),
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

function compareText(left: string, right: string): number {
  return left.localeCompare(right);
}
