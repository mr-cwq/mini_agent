import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  ensurePrivateDirectory,
  errorMessage,
  type StateChangingTool,
  type ToolContext,
} from "@mini-agent/core";
import { z } from "zod";
import { workspaceDisplayPath } from "./paths.js";
import { resolveInsideWorkspace } from "./safe-path.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_STREAM_BYTES = 10 * 1024 * 1024;
const MAX_RESULT_CHARS = 100_000;
const SENSITIVE_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

const DENY_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(sudo|pkexec)\b/, label: "privilege escalation" },
  {
    pattern: /\brm\s[^;&|]*\s(?:\/|\/\*)(?:\s|$)/,
    label: "recursive root deletion",
  },
  { pattern: /\bmkfs(\.\w+)?\b/, label: "filesystem creation" },
  {
    pattern: /\bdd\b[^\n;|&]*\bof=\/dev\//,
    label: "raw device write",
  },
  {
    pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    label: "fork bomb",
  },
  {
    pattern: /\b(shutdown|reboot|poweroff|halt)\b/,
    label: "system shutdown",
  },
];

const schema = z.object({
  command: z.string().min(1).describe("Bash command to run"),
  cwd: z.string().optional().describe("Workspace-relative working directory"),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})`),
});

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

class OutputCollector {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  append(chunk: Buffer): void {
    if (this.bytes >= MAX_STREAM_BYTES) {
      this.truncated = true;
      return;
    }

    const room = MAX_STREAM_BYTES - this.bytes;
    const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
    if (slice.length < chunk.length) {
      this.truncated = true;
    }
    this.chunks.push(slice);
    this.bytes += slice.length;
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export const shellTool: StateChangingTool = {
  name: "shell",
  description:
    "Run a bash command inside the workspace. Timeouts kill the process tree; full output is logged locally.",
  schema,
  readOnly: false,
  async prepare(args, context) {
    const parsed = schema.parse(args);
    const blocked = deniedReason(parsed.command);
    if (blocked) {
      throw new Error(`Command blocked by the deny list (${blocked}).`);
    }

    const cwd = await resolveCwd(parsed.cwd, context);
    const command = parsed.command;
    const timeoutMs = parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const displayCwd = await workspaceDisplayPath(context.workspaceRoot, cwd);

    return {
      preview: {
        kind: "command",
        command,
        cwd: displayCwd,
        timeoutMs,
      },
      async execute() {
        const bash = resolveBash();
        // Re-confine the working directory at execution so a symlink swap
        // during approval cannot move it outside the workspace.
        const targetCwd = await resolveCwd(parsed.cwd, context);

        let result: CommandResult;
        try {
          result = await executeCommand(
            bash,
            command,
            targetCwd,
            timeoutMs,
            filteredEnvironment(),
            context.signal,
          );
        } catch (error) {
          if (isAbortError(error)) {
            throw error;
          }
          if (isMissingExecutable(error)) {
            return {
              content: missingBashMessage(bash),
              isError: true,
            };
          }
          return {
            content: `Failed to run the command: ${errorMessage(error)}`,
            isError: true,
          };
        }

        const stdout = redact(result.stdout);
        const stderr = redact(result.stderr);
        const logs = await writeOutputLogs(context, stdout, stderr);

        if (result.aborted) {
          throw new DOMException("The operation was aborted.", "AbortError");
        }

        const parts: string[] = [];
        if (stdout !== "") {
          parts.push(`stdout:\n${headTail(stdout, 40_000)}`);
        }
        if (stderr !== "") {
          parts.push(`stderr:\n${headTail(stderr, 40_000)}`);
        }
        parts.push(`exit code: ${result.code === null ? "none" : result.code}`);
        if (result.timedOut) {
          parts.push(`timed out after ${timeoutMs}ms; process tree killed.`);
        }
        if (result.stdoutTruncated || result.stderrTruncated) {
          parts.push("live output was capped at 10 MB per stream.");
        }
        if (logs.paths) {
          parts.push(
            `full output: ${logs.paths.stdout} / ${logs.paths.stderr}`,
          );
        }
        if (logs.error) {
          parts.push(`could not write output logs: ${logs.error}`);
        }

        let content = parts.join("\n\n");
        if (content.length > MAX_RESULT_CHARS) {
          content = `${content.slice(0, MAX_RESULT_CHARS)}\n… [truncated]`;
        }

        return {
          content,
          isError: result.timedOut || result.code !== 0,
        };
      },
    };
  },
};

async function resolveCwd(
  cwd: string | undefined,
  context: { workspaceRoot: string },
): Promise<string> {
  return resolveInsideWorkspace(context.workspaceRoot, cwd ?? ".");
}

function deniedReason(command: string): string | undefined {
  return DENY_PATTERNS.find(({ pattern }) => pattern.test(command))?.label;
}

function resolveBash(): string {
  const override = process.env.BASH?.trim();
  if (override) {
    return override;
  }

  if (process.platform !== "win32") {
    return "bash";
  }

  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ];

  return (
    candidates.find(
      (candidate) => !candidate.includes(path.sep) || existsSync(candidate),
    ) ?? "bash"
  );
}

function isMissingExecutable(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function missingBashMessage(bash: string): string {
  const hint =
    process.platform === "win32"
      ? "Install Git Bash, or set the BASH environment variable to bash.exe."
      : "Ensure bash is on PATH, or set the BASH environment variable.";
  return `Failed to run the command: bash was not found ("${bash}"). ${hint}`;
}

function filteredEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !SENSITIVE_NAME.test(name)),
  );
}

function redact(value: string): string {
  const secrets = sensitiveValues();
  let result = value;
  for (const secret of secrets) {
    result = result.split(secret).join("[REDACTED]");
  }
  return result.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/g, "Bearer [REDACTED]");
}

function sensitiveValues(): string[] {
  return Object.entries(process.env)
    .filter(
      ([name, value]) =>
        SENSITIVE_NAME.test(name) && typeof value === "string" && value !== "",
    )
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
}

function executeCommand(
  bash: string,
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(bash, ["-c", command], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      reject(error);
      return;
    }

    const stdout = new OutputCollector();
    const stderr = new OutputCollector();
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    const onAbort = (): void => {
      killTree(child);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => stdout.append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk));

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();

      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        code,
        timedOut,
        aborted: signal.aborted,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    });
  });
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }

  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.kill();
    return;
  }

  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

async function writeOutputLogs(
  context: ToolContext,
  stdout: string,
  stderr: string,
): Promise<{
  paths?: { stdout: string; stderr: string };
  error?: string;
}> {
  try {
    const directory = path.join(
      context.workspaceRoot,
      ".mini-agent",
      "tool-output",
      safeSegment(context.sessionId ?? "session"),
    );
    await ensurePrivateDirectory(directory);

    const call = safeSegment(context.toolCallId ?? "tool-call");
    const stdoutPath = path.join(directory, `${call}.out.log`);
    const stderrPath = path.join(directory, `${call}.err.log`);

    await writeFile(stdoutPath, stdout, { encoding: "utf8", mode: 0o600 });
    await writeFile(stderrPath, stderr, { encoding: "utf8", mode: 0o600 });

    return {
      paths: {
        stdout: await workspaceDisplayPath(context.workspaceRoot, stdoutPath),
        stderr: await workspaceDisplayPath(context.workspaceRoot, stderrPath),
      },
    };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

function headTail(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${value.slice(0, head)}\n… [${
    value.length - limit
  } characters omitted] …\n${value.slice(-tail)}`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
