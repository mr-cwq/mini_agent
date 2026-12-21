import { type ChildProcess, spawn } from "node:child_process";

/** Fixed timeout for one platform keychain subprocess. */
export const PROVIDER_KEYCHAIN_PROCESS_TIMEOUT_MS = 10_000;
/** Maximum stdout/stderr bytes captured from one keychain subprocess. */
export const MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES = 64 * 1024;
/** Interactive `security -i` is line-oriented; bound stored/read credentials. */
export const MAX_MACOS_KEYCHAIN_CREDENTIAL_BYTES = 4 * 1024;

const COMMON_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
] as const;

const PLATFORM_ENV_KEYS: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  win32: [
    "SystemRoot",
    "windir",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "APPDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramData",
    "PSModulePath",
    "PROCESSOR_ARCHITECTURE",
  ],
  linux: [
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_DIRS",
    "XDG_CURRENT_DESKTOP",
    "DISPLAY",
    "WAYLAND_DISPLAY",
  ],
  darwin: [],
};

export interface ProviderCredentialProcessInvocation {
  readonly command: string;
  readonly args: readonly string[];
  /** Payload delivered over stdin; never include secrets in argv or env. */
  readonly stdin: string;
  /** Explicit allowlisted child environment. Parent env is never inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
}

export interface ProviderCredentialProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly stdoutOverflow: boolean;
  readonly stderrOverflow: boolean;
  readonly spawnErrorCode?: string;
}

export interface ProviderCredentialProcessRunner {
  run(
    invocation: ProviderCredentialProcessInvocation,
  ): Promise<ProviderCredentialProcessResult>;
}

/**
 * Builds an allowlisted child environment per platform. Credential-looking
 * variables from the parent environment are never passed to keychain tools.
 */
export function createProviderCredentialProcessEnv(
  platform: NodeJS.Platform,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const keys = new Set<string>([
    ...COMMON_ENV_KEYS,
    ...(PLATFORM_ENV_KEYS[platform] ?? []),
  ]);
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = sourceEnv[key];
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  return env;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function providerCredentialProcessErrorCode(
  error: unknown,
): string | undefined {
  return errorCode(error);
}

function runProcess(
  invocation: ProviderCredentialProcessInvocation,
): Promise<ProviderCredentialProcessResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutOverflow = false;
    let stderrOverflow = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let exitCode: number | null = null;
    let spawnErrorCode: string | undefined;
    let child: ChildProcess;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (forceTimer !== undefined) {
        clearTimeout(forceTimer);
      }
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        stdoutOverflow,
        stderrOverflow,
        ...(spawnErrorCode !== undefined ? { spawnErrorCode } : {}),
      });
    };

    const killChild = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may already have exited.
      }
      if (forceTimer === undefined) {
        forceTimer = setTimeout(finish, 1_000);
      }
    };

    try {
      child = spawn(invocation.command, [...invocation.args], {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...invocation.env },
      });
    } catch (error) {
      spawnErrorCode = errorCode(error) ?? "EINVAL";
      exitCode = null;
      queueMicrotask(finish);
      return;
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, invocation.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdoutOverflow) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = invocation.maxStdoutBytes - stdoutBytes;
      if (buffer.length > remaining) {
        if (remaining > 0) {
          const slice = buffer.subarray(0, remaining);
          stdoutChunks.push(slice);
          stdoutBytes += slice.length;
        }
        stdoutOverflow = true;
        killChild();
        return;
      }
      stdoutChunks.push(buffer);
      stdoutBytes += buffer.length;
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrOverflow) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = invocation.maxStderrBytes - stderrBytes;
      if (buffer.length > remaining) {
        if (remaining > 0) {
          const slice = buffer.subarray(0, remaining);
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        }
        stderrOverflow = true;
        killChild();
        return;
      }
      stderrChunks.push(buffer);
      stderrBytes += buffer.length;
    });

    child.stdin?.on("error", () => undefined);
    child.once("error", (error) => {
      spawnErrorCode = errorCode(error) ?? "UNKNOWN";
      exitCode = null;
      finish();
    });
    child.once("close", (code) => {
      exitCode = code;
      finish();
    });

    try {
      child.stdin?.end(invocation.stdin, "utf8");
    } catch {
      // A spawn error closes stdin; the error/close handlers settle the result.
    }
  });
}

/** Node process runner used by production platform keychain backends. */
export const nodeProviderCredentialProcessRunner: ProviderCredentialProcessRunner =
  {
    run: runProcess,
  };
