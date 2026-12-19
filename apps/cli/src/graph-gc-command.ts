import path from "node:path";
import process from "node:process";
import {
  acquireRunLock,
  applyGraphGc,
  buildGraphGcReport,
  ConfigError,
  type GraphGcApplyFailureCode,
  type GraphGcReport,
  inspectRunLock,
  listSessionPaths,
  parseGraphGcOlderThan,
  type RunLock,
  RunLockError,
  resolveSessionPath,
} from "@mini-agent/core";
import type { Command } from "commander";
import { renderGraphGcText } from "./graph-gc-text.js";
import type { GraphLiveRunHint } from "./graph-show-text.js";

export type GraphGcOutputFormat = "text" | "json";

export type GraphGcCommandFailureCode =
  GraphGcApplyFailureCode | "graph_lock_held";

/** A stable, non-zero refusal or incomplete apply from `graph gc`. */
export class GraphGcCommandError extends Error {
  readonly code: GraphGcCommandFailureCode;
  readonly report?: GraphGcReport;

  constructor(
    code: GraphGcCommandFailureCode,
    message: string,
    options: { report?: GraphGcReport } = {},
  ) {
    super(message);
    this.name = "GraphGcCommandError";
    this.code = code;
    if (options.report !== undefined) {
      this.report = options.report;
    }
  }
}

export interface GraphGcCommandIO {
  cwd: string;
  sessionDir?: string;
  outputFormat: GraphGcOutputFormat;
  stdout: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface GraphGcCommandOptions extends GraphGcCommandIO {
  session?: string;
  planId?: string;
  olderThanDays?: string | number;
  /** Apply deletions instead of the default read-only dry-run. */
  apply?: boolean;
  /** With `--apply`, also delete managed preserved worktrees. */
  includeWorktrees?: boolean;
  /** Test seam for deterministic `--older-than` cutoffs. */
  now?: Date | string;
  /** Test seam for acquiring the workspace Run lock on `--apply`. */
  acquireLock?: (workspaceRoot: string) => Promise<RunLock>;
}

export function parseGraphGcOutputFormat(value: string): GraphGcOutputFormat {
  if (value === "text" || value === "json") {
    return value;
  }
  throw new ConfigError(
    `Invalid output format "${value}". Graph GC supports: text, json.`,
  );
}

/**
 * Graph GC command: dry-run inventories eligible terminal graph artifacts
 * without mutation; `--apply` takes the workspace Run lock and deletes plan
 * archives and private refs for explicitly selected eligible plans.
 */
export async function graphGcCommand(
  options: GraphGcCommandOptions,
): Promise<GraphGcReport> {
  const olderThanDays =
    options.olderThanDays === undefined
      ? undefined
      : parseGraphGcOlderThan(options.olderThanDays);
  if (
    options.apply === true &&
    options.planId === undefined &&
    olderThanDays === undefined
  ) {
    throw new ConfigError(
      "graph gc --apply requires --plan <planId> or --older-than <days>.",
    );
  }
  const sessionDirectory = options.sessionDir
    ? path.resolve(options.cwd, options.sessionDir)
    : path.join(options.cwd, ".mini-agent", "sessions");
  const sessionPaths = options.session
    ? [await resolveSessionPath(sessionDirectory, options.session, options.cwd)]
    : await listSessionPaths(sessionDirectory);
  const orphanSessionPaths = options.session
    ? await listSessionPaths(sessionDirectory)
    : undefined;

  if (options.apply === true) {
    return applyCommand({
      options,
      sessionPaths,
      ...(orphanSessionPaths !== undefined ? { orphanSessionPaths } : {}),
      ...(olderThanDays !== undefined ? { olderThanDays } : {}),
    });
  }

  const report = await buildGraphGcReport({
    workspaceRoot: options.cwd,
    sessionPaths,
    ...(orphanSessionPaths !== undefined ? { orphanSessionPaths } : {}),
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.planId !== undefined ? { planId: options.planId } : {}),
    ...(olderThanDays !== undefined ? { olderThanDays } : {}),
    ...(options.includeWorktrees === true ? { includeWorktrees: true } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const liveRun = await liveRunHint(options.cwd);
  const output: GraphGcReport = liveRun.live
    ? { ...report, liveRun: true }
    : report;

  writeReport(options, output, liveRun);
  return output;
}

async function applyCommand(input: {
  readonly options: GraphGcCommandOptions;
  readonly sessionPaths: readonly string[];
  readonly orphanSessionPaths?: readonly string[];
  readonly olderThanDays?: number;
}): Promise<GraphGcReport> {
  const { options, sessionPaths, orphanSessionPaths, olderThanDays } = input;
  const acquire = options.acquireLock ?? acquireRunLock;
  let lock: RunLock;
  try {
    lock = await acquire(options.cwd);
  } catch (error) {
    if (error instanceof RunLockError) {
      throw new GraphGcCommandError("graph_lock_held", error.message);
    }
    throw error;
  }
  if (lock.warning !== undefined) {
    options.stderr?.(`[warning] ${lock.warning}\n`);
  }

  let result: Awaited<ReturnType<typeof applyGraphGc>>;
  try {
    result = await applyGraphGc({
      workspaceRoot: options.cwd,
      sessionPaths,
      ...(orphanSessionPaths !== undefined ? { orphanSessionPaths } : {}),
      ...(options.session !== undefined ? { session: options.session } : {}),
      ...(options.planId !== undefined ? { planId: options.planId } : {}),
      ...(olderThanDays !== undefined ? { olderThanDays } : {}),
      ...(options.includeWorktrees === true ? { includeWorktrees: true } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      lock,
    });
  } finally {
    await lock.release();
  }

  writeReport(options, result.report);
  if (result.failure !== undefined) {
    throw new GraphGcCommandError(result.failure.code, result.failure.message, {
      report: result.report,
    });
  }
  return result.report;
}

function writeReport(
  options: GraphGcCommandOptions,
  report: GraphGcReport,
  liveRun?: GraphLiveRunHint,
): void {
  if (options.outputFormat === "json") {
    options.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    options.stdout(renderGraphGcText(report, liveRun));
  }
}

/** Registers `mini-agent graph gc`. */
export function registerGraphGcCommand(graph: Command): void {
  graph
    .command("gc")
    .description(
      "Inspect or delete delegation graph artifacts eligible for cleanup",
    )
    .option(
      "--session <ref>",
      "limit to one session by id, unique id prefix, or .jsonl path",
    )
    .option("--plan <planId>", "limit Graph GC to one delegation plan")
    .option(
      "--older-than <days>",
      "only plans whose last durable record is at least this many days old",
    )
    .option(
      "--apply",
      "delete selected eligible plans' archives and private refs (dry-run by default)",
    )
    .option(
      "--include-worktrees",
      "with --apply, also delete managed preserved worktrees (discards unapplied changes)",
    )
    .action(
      async (
        commandOptions: {
          session?: string;
          plan?: string;
          olderThan?: string;
          apply?: boolean;
          includeWorktrees?: boolean;
        },
        command: Command,
      ): Promise<void> => {
        const globals = command.optsWithGlobals() as {
          outputFormat?: string;
          sessionDir?: string;
        };
        await graphGcCommand({
          cwd: process.cwd(),
          outputFormat: parseGraphGcOutputFormat(
            globals.outputFormat ?? "text",
          ),
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
          ...(globals.sessionDir ? { sessionDir: globals.sessionDir } : {}),
          ...(commandOptions.session !== undefined
            ? { session: commandOptions.session }
            : {}),
          ...(commandOptions.plan !== undefined
            ? { planId: commandOptions.plan }
            : {}),
          ...(commandOptions.olderThan !== undefined
            ? { olderThanDays: commandOptions.olderThan }
            : {}),
          ...(commandOptions.apply ? { apply: true } : {}),
          ...(commandOptions.includeWorktrees
            ? { includeWorktrees: true }
            : {}),
        });
      },
    );
}

async function liveRunHint(cwd: string): Promise<GraphLiveRunHint> {
  const inspection = await inspectRunLock(cwd);
  return {
    live: inspection.live,
    ...(inspection.pid !== undefined ? { pid: inspection.pid } : {}),
  };
}
