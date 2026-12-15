#!/usr/bin/env node
import { createRequire } from "node:module";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import {
  type AgentEvent,
  type AgentRunResult,
  type Approver,
  acquireRunLock,
  CheckpointManager,
  ConfigError,
  countInProgress,
  describeApprovalAttribution,
  describeApprovalPreview,
  errorMessage,
} from "@mini-agent/core";
import { Command } from "commander";
import { loadRuntime, runWithRuntime } from "./runtime.js";
import { startTui } from "./tui.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const PERMISSION_MODES = ["plan", "ask", "auto"] as const;
const OUTPUT_FORMATS = ["text", "json", "stream-json"] as const;

type PermissionMode = (typeof PERMISSION_MODES)[number];
type OutputFormat = (typeof OUTPUT_FORMATS)[number];

interface CliOptions {
  print?: string;
  permissionMode?: string;
  model?: string;
  outputFormat: string;
  session: boolean;
  sessionDir?: string;
  resume?: string;
  force?: boolean;
  maxSteps?: number;
}

interface Renderer {
  event(event: AgentEvent): void;
  finish(
    result: AgentRunResult,
    sessionId?: string,
    sessionPath?: string,
  ): void;
  error(error: unknown): void;
}

const program = new Command()
  .name("mini-agent")
  .description("A multi-agent coding agent (experimental).")
  .version(pkg.version)
  .option("-p, --print <prompt>", "run a single prompt non-interactively")
  .option("--permission-mode <mode>", "plan | ask | auto")
  .option("--model <profile>", "model profile name")
  .option("--output-format <format>", "text | json | stream-json", "text")
  .option("--session-dir <dir>", "session transcript directory")
  .option("--no-session", "disable session persistence")
  .option(
    "--resume <session>",
    "resume a session by id, unique id prefix, or .jsonl path",
  )
  .option("--force", "resume despite a workspace or model profile mismatch")
  .option("--max-steps <n>", "maximum agent steps", parsePositiveInteger);

program.action(async () => {
  await main();
});

program
  .command("restore <checkpointId>")
  .description("Restore the workspace to a checkpoint")
  .option("--dry-run", "show the changes without applying them")
  .option("--force", "restore without interactive confirmation")
  .action(
    async (
      checkpointId: string,
      restoreOptions: { dryRun?: boolean; force?: boolean },
    ) => {
      await restoreCommand(checkpointId, restoreOptions);
    },
  );

async function main(): Promise<void> {
  const options = program.opts<CliOptions>();
  const permissionMode = parsePermissionMode(options.permissionMode);
  const outputFormat = parseOutputFormat(options.outputFormat);
  const cwd = process.cwd();

  if (options.force && !options.resume) {
    throw new ConfigError("--force is only valid with --resume.");
  }
  if (options.force && !options.print) {
    throw new ConfigError(
      "Interactive resume does not support --force; use -p/--print or resolve the mismatch.",
    );
  }

  if (!options.print) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write(
        "Interactive mode requires a TTY. Use -p/--print <prompt>.\n",
      );
      process.exitCode = 2;
      return;
    }

    const runtime = await loadRuntime({
      cwd,
      ...(permissionMode ? { permissionMode } : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.model ? { modelProfile: options.model } : {}),
      ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      persistSession: options.session,
    });
    for (const warning of runtime.warnings) {
      process.stderr.write(`[warning] ${warning}\n`);
    }

    await startTui(runtime);
    return;
  }

  const runtime = await loadRuntime({
    cwd,
    ...(permissionMode ? { permissionMode } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.model ? { modelProfile: options.model } : {}),
    ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
    ...(options.resume ? { resume: options.resume } : {}),
    ...(options.force ? { force: true } : {}),
    persistSession: options.session,
  });
  for (const warning of runtime.warnings) {
    process.stderr.write(`[warning] ${warning}\n`);
  }

  const renderer = createRenderer(outputFormat);
  const controller = new AbortController();
  const approver = createTerminalApprover(controller.signal);
  const runLock =
    runtime.config.permissions === "plan"
      ? undefined
      : await acquireRunLock(runtime.cwd);
  if (runLock?.warning) {
    process.stderr.write(`[warning] ${runLock.warning}\n`);
  }
  const pendingWrites: Promise<void>[] = [];
  const record = (write: Promise<void> | undefined): void => {
    if (write) {
      pendingWrites.push(write);
    }
  };
  const onSigint = (): void => {
    controller.abort(new Error("Interrupted by user"));
  };
  process.once("SIGINT", onSigint);

  try {
    const result = await runWithRuntime(runtime, options.print, {
      signal: controller.signal,
      initialMessages: runtime.initialMessages,
      ...(approver ? { approver } : {}),
      onEvent: (event) => renderer.event(event),
      ...(runtime.sessionStore
        ? {
            onMessage: (message) => {
              record(runtime.sessionStore?.recordMessage(message));
            },
            onUsage: (usage) => {
              record(runtime.sessionStore?.recordUsage(usage));
            },
            onApprovalResolved: (resolution) => {
              record(runtime.sessionStore?.recordApproval(resolution));
            },
            onTodoUpdated: (todos) => {
              record(runtime.sessionStore?.recordTodoUpdate(todos));
            },
            onCheckpointCreated: (outcome) => {
              record(runtime.sessionStore?.recordCheckpoint(outcome));
            },
          }
        : {}),
    });

    await Promise.allSettled(pendingWrites);
    renderer.finish(
      result,
      runtime.sessionStore?.id,
      runtime.sessionStore?.path,
    );
    process.exitCode =
      result.reason === "completed"
        ? 0
        : result.reason === "cancelled"
          ? 130
          : 2;
  } catch (error) {
    await Promise.allSettled(pendingWrites);
    renderer.error(error);
    process.exitCode = 1;
  } finally {
    await runLock?.release();
    process.removeListener("SIGINT", onSigint);
  }
}

function createRenderer(format: OutputFormat): Renderer {
  if (format === "stream-json") {
    return {
      event(event) {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      },
      finish(result, sessionId, sessionPath) {
        process.stdout.write(
          `${JSON.stringify({
            type: "result",
            reason: result.reason,
            usage: result.usage,
            sessionId,
            sessionPath,
          })}\n`,
        );
      },
      error(error) {
        process.stdout.write(
          `${JSON.stringify({ type: "error", message: errorMessage(error) })}\n`,
        );
      },
    };
  }

  if (format === "json") {
    let text = "";
    return {
      event(event) {
        if (event.type === "text_delta") {
          text += event.text;
        }
      },
      finish(result, sessionId, sessionPath) {
        process.stdout.write(
          `${JSON.stringify(
            {
              text,
              reason: result.reason,
              usage: result.usage,
              sessionId,
              sessionPath,
            },
            null,
            2,
          )}\n`,
        );
      },
      error(error) {
        process.stdout.write(
          `${JSON.stringify({ error: errorMessage(error) }, null, 2)}\n`,
        );
      },
    };
  }

  return {
    event(event) {
      switch (event.type) {
        case "text_delta": {
          process.stdout.write(event.text);
          break;
        }
        case "tool_call_start": {
          process.stderr.write(`\n[tool] ${event.name}\n`);
          break;
        }
        case "tool_result": {
          const status = event.isError ? "error" : "ok";
          const detail = firstLine(event.content);
          process.stderr.write(
            `[tool] ${event.name}: ${status}${detail ? ` — ${detail}` : ""}\n`,
          );
          break;
        }
        case "approval_resolved": {
          const scope =
            event.resolution.outcome === "allowed"
              ? ` (${event.resolution.scope})`
              : "";
          process.stderr.write(
            `[approval] ${event.resolution.outcome}${scope}\n`,
          );
          break;
        }
        case "todo_updated": {
          const inProgress = countInProgress(event.todos);
          process.stderr.write(
            `[todo] ${event.todos.length} item(s) · ${inProgress} in progress\n`,
          );
          break;
        }
        case "checkpoint_created": {
          const outcome = event.outcome;
          process.stderr.write(
            outcome.complete
              ? `[checkpoint] ${outcome.checkpointId ?? "created"}\n`
              : `[checkpoint] incomplete — ${outcome.reason ?? "unknown reason"}\n`,
          );
          break;
        }
        case "error": {
          process.stderr.write(`\n[error] ${errorMessage(event.error)}\n`);
          break;
        }
        case "done": {
          process.stdout.write("\n");
          break;
        }
        default: {
          break;
        }
      }
    },
    finish(result, sessionId, sessionPath) {
      const session =
        sessionId !== undefined
          ? ` · session=${sessionId}${sessionPath ? ` (${sessionPath})` : ""}`
          : sessionPath
            ? ` · session=${sessionPath}`
            : "";
      process.stderr.write(
        `[done] ${result.reason} · tokens in=${result.usage.inputTokens} out=${result.usage.outputTokens}${session}\n`,
      );
    },
    error(error) {
      process.stderr.write(`[error] ${errorMessage(error)}\n`);
    },
  };
}

async function restoreCommand(
  checkpointId: string,
  options: { dryRun?: boolean; force?: boolean },
): Promise<void> {
  const cwd = process.cwd();
  const checkpoints = new CheckpointManager({ workspaceRoot: cwd });

  const preview = await checkpoints.restore(checkpointId, { dryRun: true });
  for (const warning of preview.warnings) {
    process.stderr.write(`[warning] ${warning}\n`);
  }
  process.stderr.write(
    `[restore] ${checkpointId}: ${preview.restored} restored, ${preview.deleted} deleted, ${preview.unchanged} unchanged\n`,
  );

  if (options.dryRun) {
    return;
  }

  if (!options.force) {
    if (!process.stdin.isTTY) {
      throw new ConfigError(
        "Refusing to restore without --force in a non-interactive terminal.",
      );
    }

    const readline = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      const answer = (
        await readline.question(`Restore checkpoint ${checkpointId}? [y/N]: `)
      )
        .trim()
        .toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        process.stderr.write("[restore] cancelled\n");
        process.exitCode = 130;
        return;
      }
    } finally {
      readline.close();
    }
  }

  const result = await checkpoints.restore(checkpointId);
  for (const warning of result.warnings) {
    process.stderr.write(`[warning] ${warning}\n`);
  }
  process.stderr.write(
    `[restore] done: ${result.restored} restored, ${result.deleted} deleted, ${result.unchanged} unchanged; safety=${result.safetyCheckpointId ?? "none"}\n`,
  );
}

function createTerminalApprover(signal: AbortSignal): Approver | undefined {
  if (!process.stdin.isTTY) {
    return undefined;
  }

  return {
    async request(request) {
      const readline = createInterface({
        input: process.stdin,
        output: process.stderr,
      });

      try {
        const attribution = describeApprovalAttribution(request);
        process.stderr.write(
          `\n[approval] ${request.toolName}${attribution ? ` (${attribution})` : ""}\n${describeApprovalPreview(request)}\n`,
        );
        const answer = (
          await readline.question(
            "[o] once  [s] session  [w] workspace  [d] deny (default: deny): ",
            { signal },
          )
        )
          .trim()
          .toLowerCase();

        if (answer === "o") {
          return { scope: "once" };
        }
        if (answer === "s") {
          return { scope: "session" };
        }
        if (answer === "w") {
          return { scope: "workspace" };
        }
        return { scope: "deny" };
      } finally {
        readline.close();
      }
    },
  };
}

function parsePermissionMode(
  value: string | undefined,
): PermissionMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if ((PERMISSION_MODES as readonly string[]).includes(value)) {
    return value as PermissionMode;
  }
  throw new ConfigError(
    `Invalid permission mode "${value}". Expected one of: ${PERMISSION_MODES.join(", ")}.`,
  );
}

function parseOutputFormat(value: string): OutputFormat {
  if ((OUTPUT_FORMATS as readonly string[]).includes(value)) {
    return value as OutputFormat;
  }
  throw new ConfigError(
    `Invalid output format "${value}". Expected one of: ${OUTPUT_FORMATS.join(", ")}.`,
  );
}

function parsePositiveInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`Expected a positive integer, received "${value}".`);
  }
  return parsed;
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

program.parseAsync().catch((error) => {
  process.stderr.write(`mini-agent: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
