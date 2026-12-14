import { open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { MiniAgentError } from "./errors.js";
import { ensurePrivateDirectory } from "./private-dir.js";

export class RunLockError extends MiniAgentError {}

export interface RunLockInspection {
  live: boolean;
  stale: boolean;
  unreadable: boolean;
  pid?: number;
  warning?: string;
}

export interface RunLock {
  release(): Promise<void>;
  warning?: string;
}

export async function inspectRunLock(
  workspaceRoot: string,
): Promise<RunLockInspection> {
  const lockPath = path.join(workspaceRoot, ".mini-agent", "run.lock");

  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { live: false, stale: false, unreadable: false };
    }
    return {
      live: false,
      stale: false,
      unreadable: true,
      warning: `Could not read ${lockPath}: ${messageOf(error)}`,
    };
  }

  let parsed: { pid?: unknown; startedAt?: unknown };
  try {
    parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
  } catch {
    return {
      live: false,
      stale: false,
      unreadable: true,
      warning: `Could not parse the run lock at ${lockPath}.`,
    };
  }

  if (
    typeof parsed.pid !== "number" ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0
  ) {
    return {
      live: false,
      stale: false,
      unreadable: true,
      warning: `Run lock at ${lockPath} has no valid process id.`,
    };
  }

  if (isProcessAlive(parsed.pid)) {
    return {
      live: true,
      stale: false,
      unreadable: false,
      pid: parsed.pid,
    };
  }

  return {
    live: false,
    stale: true,
    unreadable: false,
    pid: parsed.pid,
    warning: `Ignoring stale run lock from pid ${parsed.pid}.`,
  };
}

export async function acquireRunLock(workspaceRoot: string): Promise<RunLock> {
  const lockPath = path.join(workspaceRoot, ".mini-agent", "run.lock");
  await ensurePrivateDirectory(path.dirname(lockPath));

  let warning: string | undefined;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(
          `${JSON.stringify({
            pid: process.pid,
            startedAt: new Date().toISOString(),
          })}\n`,
          "utf8",
        );
      } finally {
        await handle.close();
      }

      return {
        ...(warning ? { warning } : {}),
        async release() {
          await unlink(lockPath).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }

      const inspection = await inspectRunLock(workspaceRoot);
      if (inspection.live) {
        throw new RunLockError(
          `A run is already active (pid ${inspection.pid}).`,
        );
      }

      warning = warning ?? inspection.warning;
      await unlink(lockPath).catch(() => undefined);
    }
  }

  throw new RunLockError("Could not acquire the run lock.");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
