import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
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
import { ensurePrivateDirectory } from "./private-dir.js";
import { inspectRunLock } from "./run-lock.js";
import { resolveInsideWorkspace } from "./workspace-path.js";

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

interface Matchers {
  fixed: IgnoreMatcher;
  user: IgnoreMatcher;
}

interface WalkVisitor {
  onDirectory?(relativePath: string): void;
  onOversizedFile?(relativePath: string): void;
  onFile(
    absolutePath: string,
    relativePath: string,
    info: Stats,
  ): Promise<boolean>;
}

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

    const matchers = await this.buildMatchers();
    const state: WalkState = {
      files: [],
      directories: [],
      excludedFiles: [],
      bytes: 0,
      incomplete: false,
    };

    let completed: boolean;
    try {
      completed = await this.walkWorkspace(matchers, {
        onDirectory: (relativePath) => {
          state.directories.push(relativePath);
        },
        onOversizedFile: (relativePath) => {
          state.excludedFiles.push(relativePath);
        },
        onFile: async (absolutePath, relativePath, info) => {
          if (state.files.length >= this.maxFiles) {
            state.incomplete = true;
            state.reason = `Checkpoint exceeded ${this.maxFiles} files.`;
            return false;
          }
          if (state.bytes + info.size > this.maxBytes) {
            state.incomplete = true;
            state.reason = `Checkpoint exceeded ${this.maxBytes} bytes.`;
            return false;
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
          return true;
        },
      });
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }

    if (!completed || state.incomplete) {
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
    if (lock.unreadable) {
      throw new CheckpointError(
        `Refusing to restore because ${lock.warning ?? "the run lock is unreadable."}`,
      );
    }
    if (lock.warning) {
      warnings.push(lock.warning);
    }

    const checkpointDirectory = path.join(this.checkpointRoot, checkpointId);
    const manifest = await readManifest(checkpointDirectory, checkpointId);
    const matchers = await this.buildMatchers();
    const fileByPath = new Map(manifest.files.map((file) => [file.path, file]));
    const snapshotPaths = new Set(fileByPath.keys());
    const excludedPaths = new Set(manifest.excludedFiles);
    const currentPaths = await this.collectCurrentPaths(matchers);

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

  private async buildMatchers(): Promise<Matchers> {
    const fixed = ignore().add(FIXED_IGNORES);
    const user = ignore();

    try {
      const gitignore = await readFile(
        path.join(this.workspaceRoot, ".gitignore"),
        "utf8",
      );
      user.add(gitignore);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    return { fixed, user };
  }

  private isIgnored(
    matchers: Matchers,
    relativePath: string,
    isDirectory: boolean,
  ): boolean {
    const candidate = isDirectory ? `${relativePath}/` : relativePath;
    return (
      matchers.fixed.ignores(candidate) || matchers.user.ignores(candidate)
    );
  }

  private async walkWorkspace(
    matchers: Matchers,
    visitor: WalkVisitor,
  ): Promise<boolean> {
    return this.walkDirectory(this.workspaceRoot, "", matchers, visitor);
  }

  private async walkDirectory(
    absoluteDirectory: string,
    relativeDirectory: string,
    matchers: Matchers,
    visitor: WalkVisitor,
  ): Promise<boolean> {
    const entries = await readdir(absoluteDirectory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const relativePath =
        relativeDirectory === ""
          ? entry.name
          : `${relativeDirectory}/${entry.name}`;

      if (this.isIgnored(matchers, relativePath, entry.isDirectory())) {
        continue;
      }

      const absolutePath = path.join(absoluteDirectory, entry.name);

      if (entry.isDirectory()) {
        visitor.onDirectory?.(relativePath);
        const keepGoing = await this.walkDirectory(
          absolutePath,
          relativePath,
          matchers,
          visitor,
        );
        if (!keepGoing) {
          return false;
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const info = await stat(absolutePath);
      if (info.size > this.maxFileBytes) {
        visitor.onOversizedFile?.(relativePath);
        continue;
      }

      const keepGoing = await visitor.onFile(absolutePath, relativePath, info);
      if (!keepGoing) {
        return false;
      }
    }

    return true;
  }

  private async collectCurrentPaths(matchers: Matchers): Promise<Set<string>> {
    const paths = new Set<string>();
    await this.walkWorkspace(matchers, {
      onFile: async (_absolutePath, relativePath) => {
        paths.add(relativePath);
        return true;
      },
    });
    return paths;
  }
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
