import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { MiniAgentError } from "./errors.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import { inspectRunLock, type RunLockGuard } from "./run-lock.js";
import { resolveInsideWorkspace } from "./workspace-path.js";
import {
  type WorkspaceWalkStopReason,
  walkWorkspace,
} from "./workspace-walker.js";

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MANIFEST_VERSION = 1;

export class CheckpointError extends MiniAgentError {}

/**
 * One attempt's lazily created, memoized checkpoint. Primary and reminder
 * child Runs share it, but it is discarded with the attempt and never crosses
 * a resume or touches the parent Run checkpoint.
 */
export class AttemptCheckpoint {
  private readonly manager: CheckpointManager;
  private pending: Promise<CheckpointOutcome> | undefined;

  constructor(options: CheckpointOptions) {
    this.manager = new CheckpointManager(options);
  }

  createCheckpoint(): Promise<CheckpointOutcome> {
    if (this.pending === undefined) {
      this.pending = this.manager.createCheckpoint().catch((error: unknown) => {
        this.pending = undefined;
        throw error;
      });
    }
    return this.pending;
  }
}

export interface CheckpointOptions {
  workspaceRoot: string;
  maxBytes?: number;
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface CheckpointOutcome {
  checkpointId?: string;
  complete: boolean;
  reason?: string;
  fileCount: number;
  bytes: number;
}

export interface RestoreCounts {
  restored: number;
  deleted: number;
  unchanged: number;
  safetyCheckpointId?: string;
  warnings: string[];
}

export interface RestoreOptions {
  readonly dryRun?: boolean;
  /**
   * The held Run lock that owns a live lock, when the caller already holds it.
   * A live lock not owned by this guard is always refused.
   */
  readonly ownerLock?: RunLockGuard;
}

interface ManifestFile {
  path: string;
  size: number;
  mode: number;
}

interface CheckpointManifest {
  version: number;
  id: string;
  createdAt: string;
  complete: true;
  files: ManifestFile[];
  directories: string[];
  excludedFiles: string[];
}

const manifestSchema = z.object({
  version: z.literal(MANIFEST_VERSION),
  id: z.string(),
  createdAt: z.string(),
  complete: z.literal(true),
  files: z.array(
    z.object({
      path: z.string().min(1),
      size: z.number().int().nonnegative(),
      mode: z.number().int().nonnegative(),
    }),
  ),
  directories: z.array(z.string()),
  excludedFiles: z.array(z.string()).default([]),
});

interface SnapshotState {
  files: ManifestFile[];
  directories: string[];
  excludedFiles: string[];
  bytes: number;
}

export class CheckpointManager {
  private readonly workspaceRoot: string;
  private readonly checkpointRoot: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;

  constructor(options: CheckpointOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.checkpointRoot = path.join(
      this.workspaceRoot,
      ".mini-agent",
      "checkpoints",
    );
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  async createCheckpoint(): Promise<CheckpointOutcome> {
    const id = `cp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await ensurePrivateDirectory(path.dirname(this.checkpointRoot));
    await ensurePrivateDirectory(this.checkpointRoot);

    const temporary = path.join(this.checkpointRoot, `.tmp-${randomUUID()}`);
    const filesDirectory = path.join(temporary, "files");
    await mkdir(filesDirectory, { recursive: true, mode: 0o700 });

    const state: SnapshotState = {
      files: [],
      directories: [],
      excludedFiles: [],
      bytes: 0,
    };

    let stoppedReason: WorkspaceWalkStopReason | undefined;
    try {
      const result = await walkWorkspace(
        {
          workspaceRoot: this.workspaceRoot,
          maxFiles: this.maxFiles,
          maxBytes: this.maxBytes,
          maxFileBytes: this.maxFileBytes,
        },
        {
          onDirectory: (entry) => {
            state.directories.push(entry.relativePath);
          },
          onOversizedFile: (entry) => {
            state.excludedFiles.push(entry.relativePath);
          },
          onFile: async (entry) => {
            const target = path.join(
              filesDirectory,
              ...entry.relativePath.split("/"),
            );
            await mkdir(path.dirname(target), { recursive: true });
            await copyFile(entry.absolutePath, target);
            await chmod(target, entry.mode);

            state.files.push({
              path: entry.relativePath,
              size: entry.size,
              mode: entry.mode,
            });
            state.bytes += entry.size;
          },
        },
      );
      stoppedReason = result.stopped ? result.stopReason : undefined;
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }

    if (stoppedReason !== undefined) {
      await rm(temporary, { recursive: true, force: true });
      return {
        complete: false,
        reason: incompleteReason(stoppedReason, this.maxFiles, this.maxBytes),
        fileCount: state.files.length,
        bytes: state.bytes,
      };
    }

    const manifest: CheckpointManifest = {
      version: MANIFEST_VERSION,
      id,
      createdAt: new Date().toISOString(),
      complete: true,
      files: state.files,
      directories: state.directories,
      excludedFiles: state.excludedFiles,
    };

    await writeFile(
      path.join(temporary, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );

    await rename(temporary, path.join(this.checkpointRoot, id));

    return {
      checkpointId: id,
      complete: true,
      fileCount: state.files.length,
      bytes: state.bytes,
    };
  }

  async inspectCheckpoint(checkpointId: string): Promise<CheckpointOutcome> {
    if (!isSafeCheckpointId(checkpointId)) {
      return {
        complete: false,
        reason: "Checkpoint id is invalid.",
        fileCount: 0,
        bytes: 0,
      };
    }
    const checkpointDirectory = path.join(this.checkpointRoot, checkpointId);
    let manifest: CheckpointManifest;
    try {
      manifest = await readManifest(checkpointDirectory, checkpointId);
    } catch {
      return {
        complete: false,
        reason: `Checkpoint "${checkpointId}" was not found or is invalid.`,
        fileCount: 0,
        bytes: 0,
      };
    }
    return {
      checkpointId,
      complete: true,
      fileCount: manifest.files.length,
      bytes: manifest.files.reduce((total, file) => total + file.size, 0),
    };
  }

  async restore(
    checkpointId: string,
    options: RestoreOptions = {},
  ): Promise<RestoreCounts> {
    const warnings: string[] = [];
    const lock = await inspectRunLock(this.workspaceRoot);
    if (lock.live) {
      let owned = false;
      if (options.ownerLock !== undefined) {
        try {
          owned = await options.ownerLock.verify();
        } catch {
          owned = false;
        }
      }
      if (!owned) {
        throw new CheckpointError(
          `Refusing to restore while an active run holds the lock (pid ${lock.pid}).`,
        );
      }
    }
    if (lock.unreadable) {
      throw new CheckpointError(
        `Refusing to restore because ${lock.warning ?? "the run lock is unreadable."}`,
      );
    }
    if (lock.warning) {
      warnings.push(lock.warning);
    }
    if (!isSafeCheckpointId(checkpointId)) {
      throw new CheckpointError(`Checkpoint "${checkpointId}" was not found.`);
    }

    const checkpointDirectory = path.join(this.checkpointRoot, checkpointId);
    const manifest = await readManifest(checkpointDirectory, checkpointId);
    const fileByPath = new Map(manifest.files.map((file) => [file.path, file]));
    const snapshotPaths = new Set(fileByPath.keys());
    const excludedPaths = new Set(manifest.excludedFiles);
    const currentPaths = await this.collectCurrentPaths();

    const restored: string[] = [];
    const unchanged: string[] = [];

    for (const file of manifest.files) {
      const source = path.join(
        checkpointDirectory,
        "files",
        ...file.path.split("/"),
      );
      const target = await resolveInsideWorkspace(
        this.workspaceRoot,
        file.path,
      );
      if (await filesEqual(source, target)) {
        unchanged.push(file.path);
      } else {
        restored.push(file.path);
      }
    }

    const deleted = [...currentPaths].filter(
      (relativePath) =>
        !snapshotPaths.has(relativePath) && !excludedPaths.has(relativePath),
    );

    if (options.dryRun) {
      return {
        restored: restored.length,
        deleted: deleted.length,
        unchanged: unchanged.length,
        warnings,
      };
    }

    const safety = await this.createCheckpoint();
    if (!safety.complete || !safety.checkpointId) {
      throw new CheckpointError(
        `Cannot restore: the safety checkpoint failed (${safety.reason ?? "incomplete"}).`,
      );
    }

    const directories = [...manifest.directories].sort(
      (a, b) => a.length - b.length,
    );
    for (const directory of directories) {
      const target = await resolveInsideWorkspace(
        this.workspaceRoot,
        directory,
      );
      await mkdir(target, { recursive: true });
    }

    for (const relativePath of restored) {
      const file = fileByPath.get(relativePath);
      if (!file) {
        continue;
      }

      const source = path.join(
        checkpointDirectory,
        "files",
        ...relativePath.split("/"),
      );
      const target = await resolveInsideWorkspace(
        this.workspaceRoot,
        relativePath,
      );
      await mkdir(path.dirname(target), { recursive: true });
      const temporary = path.join(
        path.dirname(target),
        `.${path.basename(target)}.${randomUUID()}.tmp`,
      );
      await copyFile(source, temporary);
      await chmod(temporary, file.mode);
      await rename(temporary, target);
    }

    for (const relativePath of deleted) {
      await removeFile(
        await resolveInsideWorkspace(this.workspaceRoot, relativePath),
      );
    }

    return {
      restored: restored.length,
      deleted: deleted.length,
      unchanged: unchanged.length,
      safetyCheckpointId: safety.checkpointId,
      warnings,
    };
  }

  private async collectCurrentPaths(): Promise<Set<string>> {
    const paths = new Set<string>();
    await walkWorkspace(
      {
        workspaceRoot: this.workspaceRoot,
        maxFileBytes: this.maxFileBytes,
      },
      {
        onFile: (entry) => {
          paths.add(entry.relativePath);
        },
      },
    );
    return paths;
  }
}

function incompleteReason(
  reason: WorkspaceWalkStopReason | undefined,
  maxFiles: number,
  maxBytes: number,
): string {
  if (reason === "files") {
    return `Checkpoint exceeded ${maxFiles} files.`;
  }
  if (reason === "bytes") {
    return `Checkpoint exceeded ${maxBytes} bytes.`;
  }
  return "Checkpoint is incomplete.";
}

async function readManifest(
  checkpointDirectory: string,
  checkpointId: string,
): Promise<CheckpointManifest> {
  let raw: string;
  try {
    raw = await readFile(
      path.join(checkpointDirectory, "manifest.json"),
      "utf8",
    );
  } catch {
    throw new CheckpointError(`Checkpoint "${checkpointId}" was not found.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CheckpointError(
      `Checkpoint "${checkpointId}" has an invalid manifest: ${messageOf(error)}`,
    );
  }

  const manifest = manifestSchema.safeParse(parsed);
  if (!manifest.success) {
    throw new CheckpointError(
      `Checkpoint "${checkpointId}" has an invalid manifest.`,
    );
  }

  return manifest.data;
}

async function filesEqual(left: string, right: string): Promise<boolean> {
  try {
    const [leftInfo, rightInfo] = await Promise.all([stat(left), stat(right)]);
    if (leftInfo.size !== rightInfo.size) {
      return false;
    }
    if (
      process.platform !== "win32" &&
      (leftInfo.mode & 0o777) !== (rightInfo.mode & 0o777)
    ) {
      return false;
    }
    const [leftContent, rightContent] = await Promise.all([
      readFile(left),
      readFile(right),
    ]);
    return leftContent.equals(rightContent);
  } catch {
    return false;
  }
}

async function removeFile(target: string): Promise<void> {
  try {
    await unlink(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") {
      throw error;
    }
    await chmod(target, 0o666).catch(() => undefined);
    await unlink(target);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSafeCheckpointId(checkpointId: string): boolean {
  return (
    checkpointId !== "" &&
    checkpointId.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(checkpointId)
  );
}
