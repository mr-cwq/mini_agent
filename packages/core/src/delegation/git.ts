import { execFile } from "node:child_process";

export interface GitCommandOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBuffer?: number;
}

export class GitCommandError extends Error {
  readonly args: readonly string[];
  readonly exitCode?: number;
  readonly spawnCode?: string | number;
  readonly stderr: string;

  constructor(
    args: readonly string[],
    options: {
      exitCode?: number;
      spawnCode?: string | number;
      stderr?: string;
      cause?: unknown;
    },
  ) {
    const command = `git ${args.join(" ")}`;
    super(
      `Git command failed: ${command}${options.stderr ? `\n${options.stderr.trim()}` : ""}`,
      { cause: options.cause },
    );
    this.name = "GitCommandError";
    this.args = [...args];
    if (options.exitCode !== undefined) {
      this.exitCode = options.exitCode;
    }
    if (options.spawnCode !== undefined) {
      this.spawnCode = options.spawnCode;
    }
    this.stderr = options.stderr ?? "";
  }
}

export const GIT_DEFAULT_TIMEOUT_MS = 60_000;
export const GIT_DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/** Runs git with argv only, rooted at `options.cwd`, and returns stdout. */
export function runGit(
  args: readonly string[],
  options: GitCommandOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }

    execFile(
      "git",
      ["-C", options.cwd, ...args],
      {
        encoding: "utf8",
        env,
        maxBuffer: options.maxBuffer ?? GIT_DEFAULT_MAX_BUFFER,
        timeout: options.timeoutMs ?? GIT_DEFAULT_TIMEOUT_MS,
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        if (options.signal?.aborted || isAbortError(error)) {
          reject(error);
          return;
        }
        const errno = error as NodeJS.ErrnoException & {
          code?: string | number;
          stdout?: string | Buffer;
          stderr?: string | Buffer;
        };
        const numericCode =
          typeof errno.code === "number" ? errno.code : undefined;
        const spawnCode =
          typeof errno.code === "string" ? errno.code : undefined;
        reject(
          new GitCommandError(args, {
            ...(numericCode !== undefined
              ? { exitCode: numericCode }
              : spawnCode === undefined && typeof error.code === "number"
                ? { exitCode: error.code }
                : {}),
            ...(spawnCode !== undefined ? { spawnCode } : {}),
            stderr: String(stderr ?? errno.stderr ?? error.message),
            cause: error,
          }),
        );
      },
    );
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
