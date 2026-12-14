import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import ignore from "ignore";
import { z } from "zod";
import { MiniAgentError } from "./errors.js";

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MANIFEST_VERSION = 1;

const FIXED_IGNORES = [
  ".git/",
  "node_modules/",
  "dist/",
  "coverage/",
  ".mini-agent/",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa*",
  ".npmrc",
  ".netrc",
];

export class CheckpointError extends MiniAgentError {}

export interface CheckpointOptions {
  workspaceRoot: string;
  checkpointRoot?: string;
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

type IgnoreMatcher = ReturnType<typeof ignore>;

interface WalkState {
  files: ManifestFile[];
  directories: string[];
  excludedFiles: string[];
  bytes: number;
  incomplete: boolean;
  reason?: string;
}

export class CheckpointManager {
  private readonly workspaceRoot: string;
  private readonly checkpointRoot: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;

  constructor(options: CheckpointOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.checkpointRoot =
      options.checkpointRoot ??
      path.join(this.workspaceRoot, ".mini-agent", "checkpoints");
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  async create(): Promise<CheckpointOutcome> {
    const id = `cp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await mkdir(this.checkpointRoot, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.checkpointRoot, `.tmp-${randomUUID()}`);
    const filesDirectory = path.join(temporary, "files");
    await mkdir(filesDirectory, { recursive: true, mode: 0o700 });

    const matcher = await this.buildIgnoreMatcher();
    const state: WalkState = {
      files: [],
      directories: [],
      excludedFiles: [],
      bytes: 0,
      incomplete: false,
    };

    try {
      await this.walkFiles(
        matcher,
        this.workspaceRoot,
        "",
        filesDirectory,
        state,
      );
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }

    if (state.incomplete) {
      await rm(temporary, { recursive: true, force: true });
      return {
        complete: false,
        reason: state.reason ?? "Checkpoint is incomplete.",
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

  async restore(
    checkpointId: string,
    options: { dryRun?: boolean } = {},
  ): Promise<RestoreCounts> {
    const warnings: string[] = [];
    const lock = await inspectRunLock(this.workspaceRoot);
    if (lock.live) {
      throw new CheckpointError(
        `Refusing to restore while an active run holds the lock (pid ${lock.pid}).`,
      );
    }
    if (lock.warning) {
      warnings.push(lock.warning);
    }

    const checkpointDirectory = path.join(this.checkpointRoot, checkpointId);
    const manifest = await readManifest(checkpointDirectory, checkpointId);
    const matcher = await this.buildIgnoreMatcher();
    const snapshotPaths = new Set(manifest.files.map((file) => file.path));
    const excludedPaths = new Set(manifest.excludedFiles);
    const currentPaths = await this.collectCurrentPaths(matcher);

    const restored: string[] = [];
    const unchanged: string[] = [];

    for (const file of manifest.files) {
      const source = path.join(
        checkpointDirectory,
        "files",
        ...file.path.split("/"),
      );
      const target = safeJoin(this.workspaceRoot, file.path);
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

    const safety = await this.create();
    if (!safety.complete || !safety.checkpointId) {
      throw new CheckpointError(
        `Cannot restore: the safety checkpoint failed (${safety.reason ?? "incomplete"}).`,
      );
    }

    const directories = [...manifest.directories].sort(
      (a, b) => a.length - b.length,
    );
    for (const directory of directories) {
      await mkdir(safeJoin(this.workspaceRoot, directory), {
        recursive: true,
      });
    }

    for (const relativePath of restored) {
      const source = path.join(
        checkpointDirectory,
        "files",
        ...relativePath.split("/"),
      );
      const target = safeJoin(this.workspaceRoot, relativePath);
      const file = manifest.files.find((entry) => entry.path === relativePath);
      await mkdir(path.dirname(target), { recursive: true });
      const temporary = path.join(
        path.dirname(target),
        `.${path.basename(target)}.${randomUUID()}.tmp`,
      );
      await copyFile(source, temporary);
      if (file) {
        await chmod(temporary, file.mode);
      }
      await rename(temporary, target);
    }

    for (const relativePath of deleted) {
      await unlink(safeJoin(this.workspaceRoot, relativePath)).catch(
        () => undefined,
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

  private async buildIgnoreMatcher(): Promise<IgnoreMatcher> {
    const matcher = ignore().add(FIXED_IGNORES);
    try {
      const gitignore = await readFile(
        path.join(this.workspaceRoot, ".gitignore"),
        "utf8",
      );
      matcher.add(gitignore);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    return matcher;
  }

  private isIgnored(
    matcher: IgnoreMatcher,
    relativePath: string,
    isDirectory: boolean,
  ): boolean {
    return matcher.ignores(isDirectory ? `${relativePath}/` : relativePath);
  }

  private async walkFiles(
    matcher: IgnoreMatcher,
    absoluteDirectory: string,
    relativeDirectory: string,
    filesDirectory: string,
    state: WalkState,
  ): Promise<void> {
    const entries = await readdir(absoluteDirectory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (state.incomplete) {
        return;
      }

      const relativePath =
        relativeDirectory === ""
          ? entry.name
          : `${relativeDirectory}/${entry.name}`;

      if (this.isIgnored(matcher, relativePath, entry.isDirectory())) {
        continue;
      }

      const absolutePath = path.join(absoluteDirectory, entry.name);

      if (entry.isDirectory()) {
        state.directories.push(relativePath);
        await this.walkFiles(
          matcher,
          absolutePath,
          relativePath,
          filesDirectory,
          state,
        );
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const info = await stat(absolutePath);
      if (info.size > this.maxFileBytes) {
        state.excludedFiles.push(relativePath);
        continue;
      }
      if (state.files.length >= this.maxFiles) {
        state.incomplete = true;
        state.reason = `Checkpoint exceeded ${this.maxFiles} files.`;
        return;
      }
      if (state.bytes + info.size > this.maxBytes) {
        state.incomplete = true;
        state.reason = `Checkpoint exceeded ${this.maxBytes} bytes.`;
        return;
      }

      const target = path.join(filesDirectory, ...relativePath.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(absolutePath, target);
      await chmod(target, info.mode);

      state.files.push({
        path: relativePath,
        size: info.size,
        mode: info.mode,
      });
      state.bytes += info.size;
    }
  }

  private async collectCurrentPaths(
    matcher: IgnoreMatcher,
  ): Promise<Set<string>> {
    const paths = new Set<string>();

    const walk = async (
      absoluteDirectory: string,
      relativeDirectory: string,
    ): Promise<void> => {
      const entries = await readdir(absoluteDirectory, {
        withFileTypes: true,
      });

      for (const entry of entries) {
        const relativePath =
          relativeDirectory === ""
            ? entry.name
            : `${relativeDirectory}/${entry.name}`;

        if (this.isIgnored(matcher, relativePath, entry.isDirectory())) {
          continue;
        }

        const absolutePath = path.join(absoluteDirectory, entry.name);

        if (entry.isDirectory()) {
          await walk(absolutePath, relativePath);
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }

        const info = await stat(absolutePath);
        if (info.size > this.maxFileBytes) {
          continue;
        }
        paths.add(relativePath);
      }
    };

    await walk(this.workspaceRoot, "");
    return paths;
  }
}

export interface RunLockInspection {
  live: boolean;
  stale: boolean;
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
      return { live: false, stale: false };
    }
    return {
      live: false,
      stale: false,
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
      warning: `Ignoring unreadable run lock at ${lockPath}.`,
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
      warning: `Ignoring run lock without a valid process id at ${lockPath}.`,
    };
  }

  if (isProcessAlive(parsed.pid)) {
    return { live: true, stale: false, pid: parsed.pid };
  }

  return {
    live: false,
    stale: true,
    pid: parsed.pid,
    warning: `Ignoring stale run lock from pid ${parsed.pid}.`,
  };
}

export async function acquireRunLock(workspaceRoot: string): Promise<RunLock> {
  const inspection = await inspectRunLock(workspaceRoot);
  if (inspection.live) {
    throw new CheckpointError(
      `A run is already active (pid ${inspection.pid}).`,
    );
  }

  const lockPath = path.join(workspaceRoot, ".mini-agent", "run.lock");
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  await writeFile(
    lockPath,
    `${JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
    })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );

  return {
    ...(inspection.warning ? { warning: inspection.warning } : {}),
    async release() {
      await unlink(lockPath).catch(() => undefined);
    },
  };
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

function safeJoin(workspaceRoot: string, relativePath: string): string {
  const target = path.resolve(workspaceRoot, ...relativePath.split("/"));
  const relative = path.relative(workspaceRoot, target);

  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new CheckpointError(
      `Checkpoint path escapes the workspace: ${relativePath}`,
    );
  }

  return target;
}

async function filesEqual(left: string, right: string): Promise<boolean> {
  try {
    const [leftInfo, rightInfo] = await Promise.all([stat(left), stat(right)]);
    if (leftInfo.size !== rightInfo.size) {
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
