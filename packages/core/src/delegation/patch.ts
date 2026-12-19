import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  PathOutsideWorkspaceError,
  resolveInsideWorkspace,
} from "../workspace-path.js";
import { BaselineError, type BaselineManifest } from "./baseline.js";
import {
  findCaseCollisions,
  fixedExcludedReason,
  isSafeRepoPath,
  symlinkTargetViolation,
} from "./baseline-policy.js";
import { GitCommandError, runGit } from "./git.js";
import { isGitObjectId } from "./isolation-paths.js";
import {
  type CaptureWorktreeResultOptions,
  captureWorktreeResult,
  type ManagedWorktree,
  WorktreeError,
} from "./worktree.js";

export const DEFAULT_APPLY_MAX_PATCH_BYTES = 10 * 1024 * 1024;
export const DEFAULT_APPLY_MAX_PATCH_FILES = 5_000;
export const APPLY_PATCH_POLICY = "delegation-patch-v1";
export const PATCH_HASH_PATTERN = /^sha256-[0-9a-f]{64}$/;
const MAX_PATCH_WARNINGS = 50;

export type PatchFailureReason =
  | "unsupported_path"
  | "unsupported_file_type"
  | "unsupported_file_mode"
  | "unsupported_symlink"
  | "unsupported_excluded_path"
  | "unsupported_change"
  | "patch_too_large"
  | "io_error";

export class PatchError extends Error {
  readonly reason: PatchFailureReason;
  readonly details: Record<string, unknown>;

  constructor(
    reason: PatchFailureReason,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PatchError";
    this.reason = reason;
    this.details = details;
  }
}

export type PatchFileChange = "add" | "modify" | "delete";

export interface TreeDiffEntry {
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly status: string;
}

export interface PatchFileSummary {
  readonly path: string;
  readonly change: PatchFileChange;
  readonly binary: boolean;
  readonly insertions: number;
  readonly deletions: number;
  readonly oldMode: string;
  readonly newMode: string;
  readonly symlinkTarget?: string;
}

export interface PatchModeChange {
  readonly path: string;
  readonly from: string;
  readonly to: string;
}

export interface PatchSymlinkChange {
  readonly path: string;
  readonly change: PatchFileChange;
  readonly target?: string;
}

export interface ChangePatchSummary {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly files: readonly PatchFileSummary[];
  readonly binaryFiles: readonly string[];
  readonly modeChanges: readonly PatchModeChange[];
  readonly symlinks: readonly PatchSymlinkChange[];
  readonly warnings: readonly string[];
}

export interface ChangePatch {
  readonly fromTree: string;
  readonly toTree: string;
  readonly patch: string;
  readonly patchHash: string;
  readonly patchBytes: number;
  readonly compressedBytes: number;
  readonly summary: ChangePatchSummary;
  readonly empty: boolean;
}

export interface GenerateTreePatchOptions {
  readonly workspaceRoot: string;
  readonly fromTree: string;
  readonly toTree: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}

export interface WorktreeChangeOptions {
  readonly worktree: ManagedWorktree;
  readonly platform?: NodeJS.Platform;
  readonly maxPatchBytes?: number;
  readonly maxPatchFiles?: number;
  readonly maxFileBytes?: number;
  readonly signal?: AbortSignal;
}

export interface GeneratedWorktreeChange extends ChangePatch {
  readonly resultTree: string;
  readonly resultFingerprint: string;
  readonly resultManifest: BaselineManifest;
}

export interface GenerateRollbackPatchesOptions
  extends Omit<GenerateTreePatchOptions, "fromTree" | "toTree"> {
  readonly preTree: string;
  readonly postTree: string;
}

export interface RollbackPatches {
  readonly forward: ChangePatch;
  readonly reverse: ChangePatch;
}

interface NumstatEntry {
  readonly insertions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

/** Low-level raw tree diff reused by patch validation and materialization. */
export async function readTreeDiffEntries(
  workspaceRoot: string,
  fromTree: string,
  toTree: string,
  options: { signal?: AbortSignal } = {},
): Promise<TreeDiffEntry[]> {
  assertGitTreeId(fromTree, "fromTree");
  assertGitTreeId(toTree, "toTree");
  if (fromTree === toTree) {
    return [];
  }
  const raw = await runGit(
    ["diff-tree", "--raw", "--no-renames", "-r", "-z", fromTree, toTree],
    {
      cwd: workspaceRoot,
      env: { GIT_OPTIONAL_LOCKS: "0" },
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const tokens = raw.split("\0");
  if (tokens.at(-1) === "") {
    tokens.pop();
  }
  if (tokens.length % 2 !== 0) {
    throw new Error("git diff-tree returned a malformed raw diff.");
  }
  const entries: TreeDiffEntry[] = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const meta = tokens[index] ?? "";
    const path = tokens[index + 1] ?? "";
    const fields = meta.split(" ");
    if (fields.length < 5 || !meta.startsWith(":")) {
      throw new Error("git diff-tree returned a malformed raw entry.");
    }
    const oldMode = fields[0]?.slice(1) ?? "";
    const newMode = fields[1] ?? "";
    const oldOid = fields[2] ?? "";
    const newOid = fields[3] ?? "";
    const status = fields[4] ?? "";
    if (!oldMode || !newMode || !oldOid || !newOid || !status) {
      throw new Error("git diff-tree returned an incomplete raw entry.");
    }
    entries.push({ path, oldMode, newMode, oldOid, newOid, status });
  }
  return entries;
}

/**
 * Generates a validated change patch between two git trees. All validation
 * and size checks happen before any caller may materialize the patch.
 */
export async function generateTreePatch(
  options: GenerateTreePatchOptions,
): Promise<ChangePatch> {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? DEFAULT_APPLY_MAX_PATCH_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_APPLY_MAX_PATCH_FILES;
  assertPositiveLimit(maxBytes, "maxBytes");
  assertPositiveLimit(maxFiles, "maxFiles");
  assertGitTreeId(options.fromTree, "fromTree");
  assertGitTreeId(options.toTree, "toTree");

  const entries = await readTreeDiffEntries(
    options.workspaceRoot,
    options.fromTree,
    options.toTree,
    options.signal ? { signal: options.signal } : {},
  );
  if (entries.length > maxFiles) {
    throw new PatchError(
      "patch_too_large",
      `Patch changes ${entries.length} files, exceeding the ${maxFiles}-file cap.`,
      { limit: maxFiles, observed: entries.length },
    );
  }
  const symlinkTargets = await validateTreeDiff({
    workspaceRoot: options.workspaceRoot,
    platform,
    entries,
    toTree: options.toTree,
    signal: options.signal,
  });

  const numstat = await readNumstat(
    options.workspaceRoot,
    options.fromTree,
    options.toTree,
    options.signal,
  );
  const summary = buildSummary({
    platform,
    entries,
    numstat,
    symlinkTargets,
  });

  const empty = entries.length === 0;
  let patch = "";
  if (!empty) {
    try {
      patch = await runGit(
        [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--binary",
          "--no-renames",
          options.fromTree,
          options.toTree,
        ],
        {
          cwd: options.workspaceRoot,
          env: { GIT_OPTIONAL_LOCKS: "0" },
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
    } catch (error) {
      throw mapPatchGitError(error);
    }
  }
  const patchBytes = Buffer.byteLength(patch, "utf8");
  const compressedBytes = gzipSync(Buffer.from(patch, "utf8")).length;
  if (!empty && compressedBytes > maxBytes) {
    throw new PatchError(
      "patch_too_large",
      `Patch compressed size ${compressedBytes} exceeds the ${maxBytes}-byte cap.`,
      {
        limit: maxBytes,
        observed: compressedBytes,
        filesChanged: entries.length,
      },
    );
  }
  const patchHash = `sha256-${createHash("sha256")
    .update(patch, "utf8")
    .digest("hex")}`;

  return {
    fromTree: options.fromTree,
    toTree: options.toTree,
    patch,
    patchHash,
    patchBytes,
    compressedBytes,
    summary,
    empty,
  };
}

/** Computes the worktree result tree and its validated patch from baseline. */
export async function generateWorktreeChangePatch(
  options: WorktreeChangeOptions,
): Promise<GeneratedWorktreeChange> {
  const platform = options.platform ?? process.platform;
  const captureOptions: CaptureWorktreeResultOptions = {
    platform,
    ...(options.maxFileBytes !== undefined
      ? { maxFileBytes: options.maxFileBytes }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  let result: Awaited<ReturnType<typeof captureWorktreeResult>>;
  try {
    result = await captureWorktreeResult(options.worktree, captureOptions);
  } catch (error) {
    throw mapCaptureError(error);
  }
  const unsupportedExcluded = result.manifest.excluded.filter(
    (entry) =>
      !(entry.path === ".mini-agent/" && entry.reason === "agent-state"),
  );
  if (unsupportedExcluded.length > 0) {
    throw new PatchError(
      "unsupported_excluded_path",
      `Worktree contains excluded paths that cannot be landed (${unsupportedExcluded
        .map((entry) => entry.path)
        .join(", ")}).`,
      {
        paths: unsupportedExcluded.map((entry) => entry.path),
        excludedReasons: unsupportedExcluded.map((entry) => ({
          path: entry.path,
          reason: entry.reason,
        })),
      },
    );
  }
  const patch = await generateTreePatch({
    workspaceRoot: options.worktree.workspaceRoot,
    fromTree: options.worktree.baselineTree,
    toTree: result.tree,
    platform,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.maxPatchBytes !== undefined
      ? { maxBytes: options.maxPatchBytes }
      : {}),
    ...(options.maxPatchFiles !== undefined
      ? { maxFiles: options.maxPatchFiles }
      : {}),
  });
  return {
    ...patch,
    resultTree: result.tree,
    resultFingerprint: result.fingerprint,
    resultManifest: result.manifest,
  };
}

/** Produces validated forward and reverse patches for rollback primitives. */
export async function generateRollbackPatches(
  options: GenerateRollbackPatchesOptions,
): Promise<RollbackPatches> {
  const forward = await generateTreePatch({
    ...options,
    fromTree: options.preTree,
    toTree: options.postTree,
  });
  const reverse = await generateTreePatch({
    ...options,
    fromTree: options.postTree,
    toTree: options.preTree,
  });
  return { forward, reverse };
}

async function validateTreeDiff(input: {
  workspaceRoot: string;
  platform: NodeJS.Platform;
  entries: readonly TreeDiffEntry[];
  toTree: string;
  signal?: AbortSignal;
}): Promise<Map<string, string>> {
  const symlinkTargets = new Map<string, string>();
  const collisions = findCaseCollisions(
    input.entries.map((entry) => entry.path),
  );
  if (collisions.length > 0) {
    throw new PatchError("unsupported_path", "Patch paths collide by case.", {
      cause: "path_case_collision",
      paths: collisions,
    });
  }
  const toTreePaths = await readTreePaths(
    input.workspaceRoot,
    input.toTree,
    input.signal,
  );
  const treeCollisions = findCaseCollisions(toTreePaths);
  if (treeCollisions.length > 0) {
    throw new PatchError(
      "unsupported_path",
      "Resulting repository paths collide by case.",
      { cause: "path_case_collision", paths: treeCollisions },
    );
  }

  // A 5,000-file patch would otherwise serialize 5,000 ancestor realpath
  // walks. Bounded concurrency keeps validation on large patches practical
  // while results are replayed in entry order so the first error is stable.
  const results = await mapEntriesWithConcurrency(
    input.entries,
    MAX_PATCH_VALIDATION_CONCURRENCY,
    (entry) => validateTreeDiffEntry(entry, input),
  );
  for (const result of results) {
    if (!result.ok) {
      throw result.error;
    }
    if (result.target !== undefined) {
      symlinkTargets.set(result.path, result.target);
    }
  }
  return symlinkTargets;
}

const MAX_PATCH_VALIDATION_CONCURRENCY = 16;

type EntryValidationResult =
  | { readonly ok: true; readonly path: string; readonly target?: string }
  | { readonly ok: false; readonly error: unknown };

async function validateTreeDiffEntry(
  entry: TreeDiffEntry,
  input: {
    readonly workspaceRoot: string;
    readonly platform: NodeJS.Platform;
    readonly signal?: AbortSignal;
  },
): Promise<EntryValidationResult> {
  try {
    await validatePatchPath(entry, input.platform, input.workspaceRoot);
    validateEntryModes(entry, input.platform);
    if (
      input.platform !== "win32" &&
      entry.newMode === "120000" &&
      entry.newOid !== "0".repeat(entry.newOid.length)
    ) {
      if (
        !(await isPathInHead(input.workspaceRoot, entry.path, input.signal))
      ) {
        throw new PatchError(
          "unsupported_symlink",
          `Untracked symlinks cannot be landed (${entry.path}).`,
          {
            path: entry.path,
            cause: "untracked_symlink_unsupported",
          },
        );
      }
      let target: string;
      try {
        target = await runGit(["cat-file", "blob", entry.newOid], {
          cwd: input.workspaceRoot,
          env: { GIT_OPTIONAL_LOCKS: "0" },
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        throw mapPatchGitError(error);
      }
      const violation = symlinkTargetViolation(entry.path, target);
      if (violation !== undefined) {
        throw new PatchError(
          "unsupported_symlink",
          violation === "escapes"
            ? `Symlink "${entry.path}" escapes the worktree.`
            : `Symlink "${entry.path}" has an unsupported target.`,
          {
            path: entry.path,
            cause:
              violation === "escapes"
                ? "symlink_target_escapes"
                : "symlink_target_invalid",
          },
        );
      }
      return { ok: true, path: entry.path, target };
    }
    return { ok: true, path: entry.path };
  } catch (error) {
    return { ok: false, error };
  }
}

async function mapEntriesWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) {
        return;
      }
      results[index] = await worker(item);
    }
  };
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    () => runWorker(),
  );
  await Promise.all(workers);
  return results;
}

async function validatePatchPath(
  entry: TreeDiffEntry,
  platform: NodeJS.Platform,
  workspaceRoot: string,
): Promise<void> {
  if (!isSafeRepoPath(entry.path, platform)) {
    throw new PatchError(
      "unsupported_path",
      `Unsupported patch path "${entry.path}".`,
      { path: entry.path, cause: "unsafe_path" },
    );
  }
  const excluded = fixedExcludedReason(entry.path, platform);
  if (excluded !== undefined) {
    throw new PatchError(
      "unsupported_excluded_path",
      `Patch path "${entry.path}" is excluded (${excluded}).`,
      { path: entry.path, excludedReason: excluded },
    );
  }
  try {
    await resolveInsideWorkspace(workspaceRoot, entry.path);
  } catch (error) {
    if (error instanceof PathOutsideWorkspaceError) {
      throw new PatchError(
        "unsupported_path",
        `Patch path "${entry.path}" escapes the workspace.`,
        { path: entry.path, cause: "path_escape" },
      );
    }
    throw error;
  }
}

function validateEntryModes(
  entry: TreeDiffEntry,
  platform: NodeJS.Platform,
): void {
  for (const mode of [entry.oldMode, entry.newMode]) {
    if (mode === "160000") {
      throw new PatchError(
        "unsupported_file_type",
        `Gitlinks/submodules are not supported (${entry.path}).`,
        { path: entry.path, cause: "gitlink_unsupported" },
      );
    }
    if (
      mode !== "000000" &&
      mode !== "100644" &&
      mode !== "100755" &&
      mode !== "120000"
    ) {
      throw new PatchError(
        "unsupported_file_mode",
        `Unsupported file mode "${mode}" at "${entry.path}".`,
        { path: entry.path, cause: "unsupported_file_mode" },
      );
    }
  }
  if (platform !== "win32") {
    return;
  }
  if (entry.oldMode === "120000" || entry.newMode === "120000") {
    throw new PatchError(
      "unsupported_symlink",
      `Tracked symlinks are not supported on Windows (${entry.path}).`,
      { path: entry.path, cause: "symlink_unsupported" },
    );
  }
  if (
    entry.oldMode !== entry.newMode &&
    (entry.oldMode === "100755" || entry.newMode === "100755")
  ) {
    throw new PatchError(
      "unsupported_file_mode",
      `File mode changes are not representable on Windows (${entry.path}).`,
      { path: entry.path, cause: "file_mode_unobservable" },
    );
  }
}

async function readNumstat(
  workspaceRoot: string,
  fromTree: string,
  toTree: string,
  signal: AbortSignal | undefined,
): Promise<Map<string, NumstatEntry>> {
  const raw = await runGit(
    ["diff", "--numstat", "--no-renames", "-z", fromTree, toTree],
    {
      cwd: workspaceRoot,
      env: { GIT_OPTIONAL_LOCKS: "0" },
      ...(signal ? { signal } : {}),
    },
  );
  const result = new Map<string, NumstatEntry>();
  for (const token of raw.split("\0")) {
    if (token === "") {
      continue;
    }
    const firstTab = token.indexOf("\t");
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) {
      throw new Error("git diff --numstat returned a malformed entry.");
    }
    const added = token.slice(0, firstTab);
    const deleted = token.slice(firstTab + 1, secondTab);
    const path = token.slice(secondTab + 1);
    const binary = added === "-" || deleted === "-";
    result.set(path, {
      binary,
      insertions: binary ? 0 : Number(added),
      deletions: binary ? 0 : Number(deleted),
    });
  }
  return result;
}

function buildSummary(input: {
  platform: NodeJS.Platform;
  entries: readonly TreeDiffEntry[];
  numstat: ReadonlyMap<string, NumstatEntry>;
  symlinkTargets: ReadonlyMap<string, string>;
}): ChangePatchSummary {
  const files: PatchFileSummary[] = [];
  const modeChanges: PatchModeChange[] = [];
  const symlinks: PatchSymlinkChange[] = [];
  const binaryFiles: string[] = [];
  const rawWarnings: string[] = [];
  let insertions = 0;
  let deletions = 0;

  for (const entry of input.entries) {
    const change: PatchFileChange =
      entry.oldMode === "000000"
        ? "add"
        : entry.newMode === "000000"
          ? "delete"
          : "modify";
    const stats = input.numstat.get(entry.path) ?? {
      binary: false,
      insertions: 0,
      deletions: 0,
    };
    const symlinkTarget =
      input.platform !== "win32" &&
      entry.newMode === "120000" &&
      entry.newOid !== "0".repeat(entry.newOid.length)
        ? input.symlinkTargets.get(entry.path)
        : undefined;
    if (symlinkTarget !== undefined) {
      symlinks.push({
        path: entry.path,
        change,
        target: symlinkTarget,
      });
      rawWarnings.push(`symlink: ${entry.path}`);
    } else if (entry.oldMode === "120000" || entry.newMode === "120000") {
      symlinks.push({ path: entry.path, change });
      rawWarnings.push(`symlink: ${entry.path}`);
    }
    if (stats.binary) {
      binaryFiles.push(entry.path);
      rawWarnings.push(`binary file: ${entry.path}`);
    }
    if (
      entry.oldMode !== "000000" &&
      entry.newMode !== "000000" &&
      entry.oldMode !== entry.newMode
    ) {
      modeChanges.push({
        path: entry.path,
        from: entry.oldMode,
        to: entry.newMode,
      });
      rawWarnings.push(
        `mode change: ${entry.path} (${entry.oldMode} -> ${entry.newMode})`,
      );
    }
    insertions += stats.insertions;
    deletions += stats.deletions;
    files.push({
      path: entry.path,
      change,
      binary: stats.binary,
      insertions: stats.insertions,
      deletions: stats.deletions,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      ...(symlinkTarget !== undefined ? { symlinkTarget } : {}),
    });
  }
  files.sort((left, right) => (left.path < right.path ? -1 : 1));
  const warnings = rawWarnings.slice(0, MAX_PATCH_WARNINGS);
  if (rawWarnings.length > MAX_PATCH_WARNINGS) {
    warnings.push(
      `... ${rawWarnings.length - MAX_PATCH_WARNINGS} more warning(s)`,
    );
  }
  return {
    filesChanged: files.length,
    insertions,
    deletions,
    files,
    binaryFiles,
    modeChanges,
    symlinks,
    warnings,
  };
}

async function isPathInHead(
  workspaceRoot: string,
  repoPath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const raw = await runGit(["ls-tree", "-z", "HEAD", "--", repoPath], {
      cwd: workspaceRoot,
      env: { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" },
      ...(signal ? { signal } : {}),
    });
    return raw !== "";
  } catch (error) {
    throw mapPatchGitError(error);
  }
}

async function readTreePaths(
  workspaceRoot: string,
  tree: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const raw = await runGit(["ls-tree", "-r", "--name-only", "-z", tree], {
    cwd: workspaceRoot,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    ...(signal ? { signal } : {}),
  });
  return raw.split("\0").filter((entry) => entry !== "");
}

function assertGitTreeId(value: string, label: string): void {
  if (!isGitObjectId(value)) {
    throw new Error(`${label} is not a valid git tree object id: ${value}`);
  }
}

function assertPositiveLimit(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer, got ${value}.`);
  }
}

function mapCaptureError(error: unknown): PatchError {
  if (error instanceof PatchError) {
    return error;
  }
  if (error instanceof WorktreeError) {
    return new PatchError("io_error", error.message, {
      ...error.details,
      cause: error.reason,
    });
  }
  if (error instanceof BaselineError) {
    const cause =
      typeof error.details.cause === "string"
        ? error.details.cause
        : "capture_failed";
    const paths = Array.isArray(error.details.paths)
      ? error.details.paths
      : undefined;
    const limit =
      typeof error.details.limit === "number" ? error.details.limit : undefined;
    const observed =
      typeof error.details.observed === "number"
        ? error.details.observed
        : undefined;
    const shared = {
      cause,
      ...(paths ? { paths } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(observed !== undefined ? { observed } : {}),
    };
    if (cause === "excluded_path_changed" || cause === "tracked_agent_state") {
      return new PatchError("unsupported_excluded_path", error.message, shared);
    }
    if (
      cause === "tracked_path_is_symlink" ||
      cause === "tracked_symlink_unsupported" ||
      cause === "symlink_unsupported"
    ) {
      return new PatchError("unsupported_symlink", error.message, shared);
    }
    if (
      cause === "tracked_path_not_regular" ||
      cause === "gitlink_unsupported" ||
      cause === "submodule_unsupported" ||
      cause === "unsupported_entry_type"
    ) {
      return new PatchError("unsupported_file_type", error.message, shared);
    }
    if (cause === "unsupported_file_mode") {
      return new PatchError("unsupported_file_mode", error.message, shared);
    }
    if (
      cause === "oversized_tracked_change" ||
      cause === "file_cap_exceeded" ||
      cause === "byte_cap_exceeded"
    ) {
      return new PatchError("patch_too_large", error.message, shared);
    }
    if (cause === "unsafe_path" || cause === "path_case_collision") {
      return new PatchError("unsupported_path", error.message, shared);
    }
    return new PatchError("io_error", error.message, shared);
  }
  return new PatchError(
    "io_error",
    error instanceof Error ? error.message : String(error),
  );
}

function mapPatchGitError(error: unknown): PatchError {
  if (error instanceof PatchError) {
    return error;
  }
  if (error instanceof GitCommandError && error.spawnCode === "ENOENT") {
    return new PatchError("io_error", "Git is not available.", {
      cause: "git_unavailable",
    });
  }
  return new PatchError(
    "io_error",
    error instanceof Error ? error.message : String(error),
  );
}
