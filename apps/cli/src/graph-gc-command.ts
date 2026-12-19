import path from "node:path";
import process from "node:process";
import {
  buildGraphGcReport,
  ConfigError,
  type GraphGcReport,
  inspectRunLock,
  listSessionPaths,
  parseGraphGcOlderThan,
  resolveSessionPath,
} from "@mini-agent/core";
import type { Command } from "commander";
import { renderGraphGcText } from "./graph-gc-text.js";
import type { GraphLiveRunHint } from "./graph-show-text.js";

export type GraphGcOutputFormat = "text" | "json";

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
  /** Test seam for deterministic `--older-than` cutoffs. */
  now?: Date | string;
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
 * Read-only Graph GC dry-run: inventories managed plan artifacts for terminal
 * graphs without taking the Run lock, mutating sessions, or deleting files.
 */
export async function graphGcCommand(
  options: GraphGcCommandOptions,
): Promise<GraphGcReport> {
  const olderThanDays =
    options.olderThanDays === undefined
      ? undefined
      : parseGraphGcOlderThan(options.olderThanDays);
  const sessionDirectory = options.sessionDir
    ? path.resolve(options.cwd, options.sessionDir)
    : path.join(options.cwd, ".mini-agent", "sessions");
  const sessionPaths = options.session
    ? [await resolveSessionPath(sessionDirectory, options.session, options.cwd)]
    : await listSessionPaths(sessionDirectory);

  const report = await buildGraphGcReport({
    workspaceRoot: options.cwd,
    sessionPaths,
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.planId !== undefined ? { planId: options.planId } : {}),
    ...(olderThanDays !== undefined ? { olderThanDays } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const liveRun = await liveRunHint(options.cwd);
  const output: GraphGcReport = liveRun.live
    ? { ...report, liveRun: true }
    : report;

  if (options.outputFormat === "json") {
    options.stdout(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    options.stdout(renderGraphGcText(output, liveRun));
  }
  return output;
}

/** Registers `mini-agent graph gc`. */
export function registerGraphGcCommand(graph: Command): void {
  graph
    .command("gc")
    .description(
      "Inspect delegation graph artifacts eligible for cleanup (dry-run)",
    )
    .option(
      "--session <ref>",
      "limit to one session by id, unique id prefix, or .jsonl path",
    )
    .option("--plan <planId>", "limit inventory to one delegation plan")
    .option(
      "--older-than <days>",
      "only plans whose last durable record is at least this many days old",
    )
    .action(
      async (
        commandOptions: {
          session?: string;
          plan?: string;
          olderThan?: string;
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
