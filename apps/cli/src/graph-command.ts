import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  ConfigError,
  type GraphResult,
  inspectRunLock,
  listSessionPaths,
  planIdsInRecords,
  type ReconstructedGraph,
  type ReconstructionStatus,
  type ResumeAction,
  reconstructGraph,
  resolveSessionPath,
  scanDelegationRecords,
} from "@mini-agent/core";
import type { Command } from "commander";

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

/** Graph commands support only the offline text and json formats. */
export function parseGraphOutputFormat(value: string): GraphOutputFormat {
  if (value === "text" || value === "json") {
    return value;
  }
  throw new ConfigError(
    `Invalid output format "${value}". Graph commands support: text, json.`,
  );
}

/** Registers `mini-agent graph list` and `mini-agent graph show`. */
export function registerGraphCommands(program: Command): void {
  const graph = program
    .command("graph")
    .description("Inspect persisted delegation graphs");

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
