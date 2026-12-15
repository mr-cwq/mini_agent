import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import ignore from "ignore";
import { FIXED_WORKSPACE_IGNORES } from "./workspace-ignore.js";
import { isInsideWorkspace } from "./workspace-path.js";

/**
 * Why a walk stopped before exhausting the workspace: it hit the entry, file,
 * or byte cap. Callers decide whether that is an incomplete result or a
 * truncated report.
 */
export type WorkspaceWalkStopReason = "entries" | "files" | "bytes";

export interface WorkspaceWalkerOptions {
  workspaceRoot: string;
  signal?: AbortSignal;
  /** Maximum directories plus files surfaced. */
  maxEntries?: number;
  /** Maximum regular files surfaced. */
  maxFiles?: number;
  /** Maximum cumulative bytes of surfaced regular files. */
  maxBytes?: number;
  /** Files larger than this are reported through `onOversizedFile` and skipped. */
  maxFileBytes?: number;
  /** Treat an unreadable directory as empty instead of throwing. */
  ignoreReadErrors?: boolean;
}

export interface WorkspaceEntry {
  absolutePath: string;
  relativePath: string;
  /** True when the entry itself is a symlink that resolves inside the workspace. */
  symlink: boolean;
}

export type WorkspaceDirectory = WorkspaceEntry;

export interface WorkspaceFile extends WorkspaceEntry {
  size: number;
  mode: number;
}

export interface WorkspaceVisitor {
  /** Called for each directory before its children; symlinked dirs have no children. */
  onDirectory?(entry: WorkspaceDirectory): void | Promise<void>;
  onFile?(entry: WorkspaceFile): void | Promise<void>;
  /** Called for files skipped by `maxFileBytes`; they do not count toward caps. */
  onOversizedFile?(entry: WorkspaceFile): void | Promise<void>;
}

export interface WorkspaceWalkResult {
  entries: number;
  files: number;
  bytes: number;
  stopped: boolean;
  stopReason?: WorkspaceWalkStopReason;
}

type IgnoreMatcher = ReturnType<typeof ignore>;

interface Matchers {
  fixed: IgnoreMatcher;
  user: IgnoreMatcher;
}

interface WalkOptions extends WorkspaceWalkerOptions {
  ignoreReadErrors: boolean;
}

interface WalkState {
  root: string;
  matchers: Matchers;
  visitor: WorkspaceVisitor;
  options: WalkOptions;
  result: WorkspaceWalkResult;
}

/**
 * Walk a workspace once with one policy for ordering, ignores, symlinks,
 * caps, and cancellation. Fixed excludes and the root `.gitignore` are always
 * applied. Symlinks are skipped unless they resolve inside the workspace;
 * symlinked directories are surfaced but never descended through.
 */
export async function walkWorkspace(
  options: WorkspaceWalkerOptions,
  visitor: WorkspaceVisitor,
): Promise<WorkspaceWalkResult> {
  const root = await realpath(options.workspaceRoot);
  const matchers = await buildMatchers(root);
  const state: WalkState = {
    root,
    matchers,
    visitor,
    options: {
      ...options,
      ignoreReadErrors: options.ignoreReadErrors ?? false,
    },
    result: {
      entries: 0,
      files: 0,
      bytes: 0,
      stopped: false,
    },
  };

  await walkDirectory(state, root, "");
  return state.result;
}

async function walkDirectory(
  state: WalkState,
  absoluteDirectory: string,
  relativeDirectory: string,
): Promise<void> {
  if (state.result.stopped) {
    return;
  }
  state.options.signal?.throwIfAborted();

  let entries: Dirent[];
  try {
    entries = await readdir(absoluteDirectory, { withFileTypes: true });
  } catch (error) {
    if (state.options.ignoreReadErrors) {
      return;
    }
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    if (state.result.stopped) {
      return;
    }
    state.options.signal?.throwIfAborted();

    const relativePath =
      relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
    const absolutePath = path.join(absoluteDirectory, entry.name);

    if (entry.isSymbolicLink()) {
      await visitSymlink(state, absolutePath, relativePath);
      continue;
    }

    if (entry.isDirectory()) {
      if (isIgnored(state.matchers, relativePath, true)) {
        continue;
      }
      if (!reserveEntry(state)) {
        return;
      }
      await state.visitor.onDirectory?.({
        absolutePath,
        relativePath,
        symlink: false,
      });
      await walkDirectory(state, absolutePath, relativePath);
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }
    if (isIgnored(state.matchers, relativePath, false)) {
      continue;
    }
    await visitFile(state, absolutePath, relativePath, false);
  }
}

async function visitSymlink(
  state: WalkState,
  absolutePath: string,
  relativePath: string,
): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(absolutePath);
  } catch {
    return;
  }
  if (!isInsideWorkspace(state.root, resolved)) {
    return;
  }

  let info: Stats;
  try {
    info = await stat(absolutePath);
  } catch {
    return;
  }

  if (info.isDirectory()) {
    if (isIgnored(state.matchers, relativePath, true)) {
      return;
    }
    if (!reserveEntry(state)) {
      return;
    }
    await state.visitor.onDirectory?.({
      absolutePath,
      relativePath,
      symlink: true,
    });
    // Never descend through a symlinked directory.
    return;
  }

  if (!info.isFile()) {
    return;
  }
  if (isIgnored(state.matchers, relativePath, false)) {
    return;
  }
  await visitFile(state, absolutePath, relativePath, true, info);
}

async function visitFile(
  state: WalkState,
  absolutePath: string,
  relativePath: string,
  symlink: boolean,
  knownInfo?: Stats,
): Promise<void> {
  let info: Stats;
  try {
    info = knownInfo ?? (await stat(absolutePath));
  } catch (error) {
    if (state.options.ignoreReadErrors) {
      return;
    }
    throw error;
  }
  if (!info.isFile()) {
    return;
  }

  const entry: WorkspaceFile = {
    absolutePath,
    relativePath,
    symlink,
    size: info.size,
    mode: info.mode,
  };

  const maxFileBytes = state.options.maxFileBytes;
  if (maxFileBytes !== undefined && info.size > maxFileBytes) {
    await state.visitor.onOversizedFile?.(entry);
    return;
  }

  if (!reserveEntry(state)) {
    return;
  }

  const maxFiles = state.options.maxFiles;
  if (maxFiles !== undefined && state.result.files >= maxFiles) {
    stop(state, "files");
    return;
  }

  const maxBytes = state.options.maxBytes;
  if (maxBytes !== undefined && state.result.bytes + info.size > maxBytes) {
    stop(state, "bytes");
    return;
  }

  state.result.files += 1;
  state.result.bytes += info.size;
  await state.visitor.onFile?.(entry);
}

function reserveEntry(state: WalkState): boolean {
  const maxEntries = state.options.maxEntries;
  if (maxEntries !== undefined && state.result.entries >= maxEntries) {
    stop(state, "entries");
    return false;
  }
  state.result.entries += 1;
  return true;
}

function stop(state: WalkState, reason: WorkspaceWalkStopReason): void {
  state.result.stopped = true;
  state.result.stopReason = reason;
}

async function buildMatchers(workspaceRoot: string): Promise<Matchers> {
  const fixed = ignore().add([...FIXED_WORKSPACE_IGNORES]);
  const user = ignore();

  try {
    const gitignore = await readFile(
      path.join(workspaceRoot, ".gitignore"),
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

function isIgnored(
  matchers: Matchers,
  relativePath: string,
  isDirectory: boolean,
): boolean {
  const candidate = isDirectory ? `${relativePath}/` : relativePath;
  return matchers.fixed.ignores(candidate) || matchers.user.ignores(candidate);
}
