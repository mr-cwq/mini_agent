import { createHash, randomUUID } from "node:crypto";
import { chmod, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDirectory } from "../private-dir.js";
import { sameFilesystemPath } from "../workspace-path.js";
import { GitCommandError, type GitCommandOptions, runGit } from "./git.js";
import { errorMessage, lstatOrUndefined } from "./isolation-fs.js";
import {
  graphBaselineRefName,
  isGitObjectId,
  isSafePrivateDelegationRef,
  isSafeRelativePosixPath,
  isWindowsReservedSegment,
  nodeBaselineRefName,
  pathSegments,
} from "./isolation-paths.js";

export const BASELINE_POLICY = "delegation-baseline-v1";
export const BASELINE_MANIFEST_VERSION = 1;
export const DEFAULT_BASELINE_MAX_FILES = 20_000;
export const DEFAULT_BASELINE_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_BASELINE_MAX_FILE_BYTES = 2 * 1024 * 1024;

export type BaselineFailureReason =
  | "non_git_workspace"
  | "workspace_not_repo_root"
  | "repository_probe_failed"
  | "baseline_unborn"
  | "baseline_incomplete"
  | "baseline_unsupported"
  | "worktree_unavailable"
  | "worktree_path_too_long";

export interface BaselineErrorDetails {
  readonly [key: string]: unknown;
}

export class BaselineError extends Error {
  readonly reason: BaselineFailureReason;
  readonly details: BaselineErrorDetails;

  constructor(
    reason: BaselineFailureReason,
    message: string,
    details: BaselineErrorDetails = {},
  ) {
    super(message);
    this.name = "BaselineError";
    this.reason = reason;
    this.details = details;
  }
}

export type BaselineExcludedReason =
  | "agent-state"
  | "secret-like"
  | "untracked-symlink"
  | "oversized"
  | "unsupported-file-type";

export type BaselineFilePathSource = "head" | "modified" | "untracked";

export interface BaselineManifestFile {
  readonly path: string;
  readonly bytes: number;
  readonly mode: "100644" | "100755" | "120000";
  readonly source: BaselineFilePathSource;
}

export interface BaselineManifestExcluded {
  readonly path: string;
  readonly reason: BaselineExcludedReason;
  readonly bytes?: number;
}

export interface BaselineManifestCounts {
  readonly includedFiles: number;
  readonly includedBytes: number;
  readonly trackedFiles: number;
  readonly changedTrackedFiles: number;
  readonly untrackedFiles: number;
  readonly excludedFiles: number;
}

export interface BaselineRepositoryMetadata {
  readonly objectFormat: "sha1" | "sha256";
  readonly coreFileMode: boolean;
  readonly coreSymlinks: boolean;
  readonly coreAutocrlf: string;
  readonly platform: NodeJS.Platform;
}

export interface BaselineManifest {
  readonly version: typeof BASELINE_MANIFEST_VERSION;
  readonly policy: typeof BASELINE_POLICY;
  readonly head: string;
  readonly tree: string;
  readonly fingerprint: string;
  readonly repository: BaselineRepositoryMetadata;
  readonly counts: BaselineManifestCounts;
  readonly included: readonly BaselineManifestFile[];
  readonly excluded: readonly BaselineManifestExcluded[];
}

export interface WorkspaceBaseline {
  readonly head: string;
  readonly tree: string;
  readonly fingerprint: string;
  readonly manifest: BaselineManifest;
}

export interface CaptureBaselineOptions {
  readonly workspaceRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly maxFiles?: number;
  readonly maxBytes?: number;
  readonly maxFileBytes?: number;
  readonly signal?: AbortSignal;
}

interface HeadEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly size?: number;
  readonly path: string;
}

interface IncludedCandidate {
  readonly path: string;
  readonly bytes: number;
}

interface TempIndexContext {
  readonly indexPath: string;
  readonly env: Record<string, string>;
}

const TMP_DIR = ".mini-agent/tmp";
const MAX_REPO_PATH_LENGTH = 4096;

export async function captureBaseline(
  options: CaptureBaselineOptions,
): Promise<WorkspaceBaseline> {
  const platform = options.platform ?? process.platform;
  const maxFiles = options.maxFiles ?? DEFAULT_BASELINE_MAX_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_BASELINE_MAX_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_BASELINE_MAX_FILE_BYTES;
  const workspaceRoot = await resolveWorkspaceRoot(options.workspaceRoot);
  const signal = options.signal;

  const gitOptions = {
    cwd: workspaceRoot,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    ...(signal ? { signal } : {}),
  };

  const head = await resolveHead(workspaceRoot, gitOptions);
  const objectFormat = await resolveObjectFormat(gitOptions);
  const repository = await resolveRepositoryMetadata(
    objectFormat,
    platform,
    gitOptions,
  );

  const headRaw = await runGitChecked(
    ["ls-tree", "-r", "-l", "-z", head],
    gitOptions,
    { reason: "baseline_incomplete", cause: "ls_tree_failed" },
  );
  const headEntries = await parseHeadEntries(
    headRaw,
    head,
    platform,
    gitOptions,
  );

  const tmp = await ensureTempIndex(workspaceRoot);
  try {
    const env = { ...gitOptions.env, ...tmp.env };
    const tempOptions = { ...gitOptions, env };
    await runGitChecked(["read-tree", head], tempOptions, {
      reason: "baseline_incomplete",
      cause: "read_tree_failed",
    });
    await chmod(tmp.indexPath, 0o600).catch(() => undefined);

    const changedRaw = await runGitChecked(
      ["diff", "--name-only", "-z", "--no-renames", head, "--"],
      tempOptions,
      { reason: "baseline_incomplete", cause: "diff_failed" },
    );
    const changedPaths = splitNul(changedRaw);
    const changedSet = new Set(changedPaths);
    const changedSizes = new Map<string, number | null>();
    const headByPath = new Map(headEntries.map((entry) => [entry.path, entry]));

    for (const changedPath of changedPaths) {
      assertSafeRepoPath(changedPath, platform);
      const excludedReason = fixedExcludedReason(changedPath, platform);
      if (excludedReason !== undefined) {
        throw new BaselineError(
          "baseline_incomplete",
          `Tracked working-tree change to policy-excluded path "${changedPath}".`,
          { cause: "excluded_path_changed", paths: [changedPath] },
        );
      }
      const headEntry = headByPath.get(changedPath);
      if (headEntry === undefined) {
        throw new BaselineError(
          "baseline_unsupported",
          `Changed path "${changedPath}" is not in HEAD.`,
          { cause: "unexpected_changed_path", paths: [changedPath] },
        );
      }
      const info = await lstatOrUndefined(
        path.join(workspaceRoot, ...changedPath.split("/")),
      );
      if (info === undefined) {
        changedSizes.set(changedPath, null);
        continue;
      }
      if (info.isSymbolicLink()) {
        throw new BaselineError(
          "baseline_unsupported",
          `Tracked path "${changedPath}" was replaced by a symlink.`,
          { cause: "tracked_path_is_symlink", paths: [changedPath] },
        );
      }
      if (!info.isFile()) {
        throw new BaselineError(
          "baseline_unsupported",
          `Tracked path "${changedPath}" is not a regular file.`,
          { cause: "tracked_path_not_regular", paths: [changedPath] },
        );
      }
      if (info.size > maxFileBytes) {
        throw new BaselineError(
          "baseline_incomplete",
          `Tracked change to "${changedPath}" exceeds ${maxFileBytes} bytes.`,
          { cause: "oversized_tracked_change", paths: [changedPath] },
        );
      }
      changedSizes.set(changedPath, info.size);
    }

    const untrackedRaw = await runGitChecked(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      tempOptions,
      { reason: "baseline_incomplete", cause: "untracked_scan_failed" },
    );
    const untrackedCandidates: IncludedCandidate[] = [];
    const excluded: BaselineManifestExcluded[] = [
      { path: ".mini-agent/", reason: "agent-state" },
    ];
    for (const untrackedPath of splitNul(untrackedRaw)) {
      if (isMiniAgentPath(untrackedPath, platform)) {
        continue;
      }
      if (untrackedPath === ".mini-agent" || untrackedPath === ".mini-agent/") {
        continue;
      }
      assertSafeRepoPath(untrackedPath, platform);
      if (
        untrackedPath === ".gitmodules" ||
        untrackedPath.toLowerCase() === ".gitmodules"
      ) {
        throw new BaselineError(
          "baseline_unsupported",
          "Submodules are not supported by worktree isolation.",
          { cause: "submodule_unsupported", paths: [".gitmodules"] },
        );
      }
      const excludedReason = fixedExcludedReason(untrackedPath, platform);
      if (excludedReason !== undefined) {
        excluded.push({ path: untrackedPath, reason: excludedReason });
        continue;
      }
      const absolute = path.join(workspaceRoot, ...untrackedPath.split("/"));
      const info = await lstatOrUndefined(absolute);
      if (info === undefined) {
        throw new BaselineError(
          "baseline_incomplete",
          `Untracked file "${untrackedPath}" disappeared during capture.`,
          { cause: "io_error", paths: [untrackedPath] },
        );
      }
      if (info.isSymbolicLink()) {
        excluded.push({ path: untrackedPath, reason: "untracked-symlink" });
        continue;
      }
      if (!info.isFile()) {
        excluded.push({
          path: untrackedPath,
          reason: "unsupported-file-type",
        });
        continue;
      }
      if (info.size > maxFileBytes) {
        excluded.push({
          path: untrackedPath,
          reason: "oversized",
          bytes: info.size,
        });
        continue;
      }
      untrackedCandidates.push({ path: untrackedPath, bytes: info.size });
    }

    const allIncludedPaths = [
      ...headEntries
        .filter((entry) => changedSizes.get(entry.path) !== null)
        .map((entry) => entry.path),
      ...untrackedCandidates.map((candidate) => candidate.path),
    ];
    assertNoCaseCollision(allIncludedPaths);

    enforceCaps({
      headEntries,
      changedPaths,
      changedSizes,
      untrackedCandidates,
      maxFiles,
      maxBytes,
      maxFileBytes,
    });

    await runGitChecked(["add", "-u"], tempOptions, {
      reason: "baseline_incomplete",
      cause: "add_tracked_failed",
    });
    for (let offset = 0; offset < untrackedCandidates.length; offset += 100) {
      const batch = untrackedCandidates
        .slice(offset, offset + 100)
        .map((candidate) => candidate.path);
      await runGitChecked(
        ["add", "--", ...batch],
        {
          ...tempOptions,
          env: { ...tempOptions.env, GIT_LITERAL_PATHSPECS: "1" },
        },
        {
          reason: "baseline_incomplete",
          cause: "add_untracked_failed",
          paths: batch,
        },
      );
    }

    const tree = (
      await runGitChecked(["write-tree"], tempOptions, {
        reason: "baseline_incomplete",
        cause: "write_tree_failed",
      })
    ).trim();
    if (!isGitObjectId(tree)) {
      throw new BaselineError(
        "baseline_incomplete",
        "git write-tree returned an invalid tree object id.",
        { cause: "write_tree_failed" },
      );
    }

    const stagedRaw = await runGitChecked(
      ["ls-files", "--stage", "-z"],
      tempOptions,
      { reason: "baseline_incomplete", cause: "index_inspect_failed" },
    );
    const untrackedSet = new Set(
      untrackedCandidates.map((candidate) => candidate.path),
    );
    const included = await buildIncludedManifest({
      workspaceRoot,
      stagedRaw,
      changedSet,
      untrackedSet,
    });

    const orderedExcluded = excluded.sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    const repositoryMeta: BaselineRepositoryMetadata = {
      ...repository,
      platform,
    };
    const fingerprint = computeBaselineFingerprint({
      head,
      tree,
      objectFormat: repository.objectFormat,
      coreFileMode: repository.coreFileMode,
      coreSymlinks: repository.coreSymlinks,
      coreAutocrlf: repository.coreAutocrlf,
      platform,
    });
    const manifest: BaselineManifest = {
      version: BASELINE_MANIFEST_VERSION,
      policy: BASELINE_POLICY,
      head,
      tree,
      fingerprint,
      repository: repositoryMeta,
      counts: {
        includedFiles: included.length,
        includedBytes: included.reduce((sum, file) => sum + file.bytes, 0),
        trackedFiles: included.filter((file) => file.source !== "untracked")
          .length,
        changedTrackedFiles: changedSet.size,
        untrackedFiles: included.filter((file) => file.source === "untracked")
          .length,
        excludedFiles: orderedExcluded.length,
      },
      included,
      excluded: orderedExcluded,
    };

    return { head, tree, fingerprint, manifest };
  } finally {
    await rm(tmp.indexPath, { force: true }).catch(() => undefined);
    await rm(`${tmp.indexPath}.lock`, { force: true }).catch(() => undefined);
  }
}

export function computeBaselineFingerprint(
  input: { head: string; tree: string } & BaselineRepositoryMetadata,
): string {
  const payload = JSON.stringify({
    version: 1,
    head: input.head,
    tree: input.tree,
    policy: BASELINE_POLICY,
    objectFormat: input.objectFormat,
    coreFileMode: input.coreFileMode,
    coreSymlinks: input.coreSymlinks,
    coreAutocrlf: input.coreAutocrlf,
    platform: input.platform,
  });
  return `bl1-${createHash("sha256").update(payload).digest("hex")}`;
}

export async function retainBaselineRef(
  workspaceRoot: string,
  refName: string,
  tree: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  assertPrivateRef(refName);
  if (!isGitObjectId(tree)) {
    throw new BaselineError(
      "baseline_incomplete",
      "Cannot retain a baseline ref for an invalid tree object id.",
    );
  }
  try {
    await runGit(["update-ref", refName, tree], {
      cwd: workspaceRoot,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw new BaselineError(
      "baseline_incomplete",
      `Could not retain baseline ref ${refName}: ${errorMessage(error)}`,
      { cause: "ref_update_failed" },
    );
  }
}

export async function removeBaselineRef(
  workspaceRoot: string,
  refName: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  assertPrivateRef(refName);
  const gitOptions = {
    cwd: workspaceRoot,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    ...(options.signal ? { signal: options.signal } : {}),
  };
  try {
    await runGit(["show-ref", "--verify", "--quiet", refName], gitOptions);
  } catch (error) {
    if (isMissingRef(error)) {
      return;
    }
    throw new BaselineError(
      "baseline_incomplete",
      `Could not inspect baseline ref ${refName}: ${errorMessage(error)}`,
      { cause: "ref_inspect_failed" },
    );
  }
  try {
    await runGit(["update-ref", "-d", refName], gitOptions);
  } catch (error) {
    throw new BaselineError(
      "baseline_incomplete",
      `Could not remove baseline ref ${refName}: ${errorMessage(error)}`,
      { cause: "ref_delete_failed" },
    );
  }
}

export async function writeBaselineManifest(
  manifestPath: string,
  manifest: BaselineManifest,
): Promise<void> {
  await ensurePrivateDirectory(path.dirname(manifestPath));
  const temporary = `${manifestPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(temporary, 0o600).catch(() => undefined);
  await rename(temporary, manifestPath);
}

export { graphBaselineRefName, nodeBaselineRefName };

async function resolveWorkspaceRoot(workspaceRoot: string): Promise<string> {
  try {
    return await realpath(workspaceRoot);
  } catch (error) {
    throw new BaselineError(
      "workspace_not_repo_root",
      `Workspace cannot be resolved: ${errorMessage(error)}`,
      { cause: "workspace_missing" },
    );
  }
}

async function resolveHead(
  workspaceRoot: string,
  options: GitCommandOptions,
): Promise<string> {
  const toplevel = await readTopLevel(options);
  const topReal = await realpath(toplevel).catch(() => undefined);
  if (topReal === undefined || !sameFilesystemPath(workspaceRoot, topReal)) {
    throw new BaselineError(
      "workspace_not_repo_root",
      "Implementer isolation requires the workspace to be the root of its git repository.",
      { cause: "not_repo_root" },
    );
  }
  try {
    const head = (
      await runGit(
        ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        options,
      )
    ).trim();
    if (!isGitObjectId(head)) {
      throw new BaselineError(
        "baseline_incomplete",
        "Repository HEAD is not a valid object id.",
        { cause: "head_invalid" },
      );
    }
    return head;
  } catch (error) {
    if (error instanceof BaselineError) {
      throw error;
    }
    if (isMissingRef(error)) {
      throw new BaselineError(
        "baseline_unborn",
        "The repository has no HEAD commit to use as a worktree baseline.",
        { cause: "unborn_head" },
      );
    }
    throw mapGitFailure(error, "baseline_incomplete", "head_inspect_failed");
  }
}

async function readTopLevel(options: GitCommandOptions): Promise<string> {
  try {
    const toplevel = (
      await runGit(["rev-parse", "--show-toplevel"], options)
    ).trim();
    if (toplevel === "") {
      throw new BaselineError(
        "non_git_workspace",
        "The workspace is not inside a git work tree.",
        { cause: "no_toplevel" },
      );
    }
    return toplevel;
  } catch (error) {
    if (error instanceof BaselineError) {
      throw error;
    }
    if (error instanceof GitCommandError) {
      if (error.spawnCode === "ENOENT") {
        throw new BaselineError(
          "repository_probe_failed",
          "Git is not available to inspect the workspace.",
          { cause: "git_unavailable" },
        );
      }
      if (
        error.exitCode === 128 &&
        /not a git repository/i.test(error.stderr)
      ) {
        throw new BaselineError(
          "non_git_workspace",
          "The workspace is not a git repository.",
          { cause: "not_git" },
        );
      }
      throw new BaselineError(
        "repository_probe_failed",
        `Git could not inspect the workspace: ${errorMessage(error)}`,
        { cause: "probe_failed" },
      );
    }
    throw error;
  }
}

async function resolveObjectFormat(
  options: GitCommandOptions,
): Promise<"sha1" | "sha256"> {
  try {
    const raw = (
      await runGit(["rev-parse", "--show-object-format"], options)
    ).trim();
    if (raw === "sha1" || raw === "sha256") {
      return raw;
    }
    throw new BaselineError(
      "baseline_unsupported",
      `Unsupported git object format "${raw}".`,
      { cause: "unsupported_object_format" },
    );
  } catch (error) {
    if (error instanceof BaselineError) {
      throw error;
    }
    throw mapGitFailure(error, "baseline_incomplete", "object_format_failed");
  }
}

async function resolveRepositoryMetadata(
  objectFormat: "sha1" | "sha256",
  platform: NodeJS.Platform,
  options: GitCommandOptions,
): Promise<{
  objectFormat: "sha1" | "sha256";
  coreFileMode: boolean;
  coreSymlinks: boolean;
  coreAutocrlf: string;
}> {
  const defaultBool = platform !== "win32";
  const fileModeRaw = await readConfig("core.fileMode", options);
  const symlinksRaw = await readConfig("core.symlinks", options);
  const autocrlfRaw = await readConfig("core.autocrlf", options);
  return {
    objectFormat,
    coreFileMode: parseGitBool(fileModeRaw, defaultBool, "core.fileMode"),
    coreSymlinks: parseGitBool(symlinksRaw, defaultBool, "core.symlinks"),
    coreAutocrlf:
      autocrlfRaw === undefined || autocrlfRaw.trim() === ""
        ? "unset"
        : autocrlfRaw.trim(),
  };
}

async function readConfig(
  key: string,
  options: GitCommandOptions,
): Promise<string | undefined> {
  try {
    const value = await runGit(["config", "--get", key], options);
    return value.trimEnd();
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode === 1) {
      return undefined;
    }
    throw mapGitFailure(error, "baseline_incomplete", "config_read_failed");
  }
}

function parseGitBool(
  value: string | undefined,
  fallback: boolean,
  key: string,
): boolean {
  if (value === undefined) {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (["true", "yes", "on", "1"].includes(normalized)) {
    return true;
  }
  if (["false", "no", "off", "0", ""].includes(normalized)) {
    return false;
  }
  throw new BaselineError(
    "baseline_unsupported",
    `Unsupported boolean value for ${key}: "${value}".`,
    { cause: "unsupported_config" },
  );
}

async function parseHeadEntries(
  raw: string,
  head: string,
  platform: NodeJS.Platform,
  options: GitCommandOptions,
): Promise<HeadEntry[]> {
  const entries: HeadEntry[] = [];
  for (const record of splitNul(raw)) {
    const tab = record.indexOf("\t");
    if (tab < 0) {
      throw new BaselineError(
        "baseline_incomplete",
        "git ls-tree returned a malformed entry.",
        { cause: "ls_tree_failed" },
      );
    }
    const meta = record.slice(0, tab).split(/ +/);
    const filePath = record.slice(tab + 1);
    const [mode, type, oid, sizeRaw] = meta;
    if (!mode || !type || !oid) {
      throw new BaselineError(
        "baseline_incomplete",
        "git ls-tree returned a malformed entry.",
        { cause: "ls_tree_failed" },
      );
    }
    assertSafeRepoPath(filePath, platform);
    if (isMiniAgentPath(filePath, platform)) {
      throw new BaselineError(
        "baseline_unsupported",
        `Tracked agent state is not allowed in a worktree baseline (${filePath}).`,
        { cause: "tracked_agent_state", paths: [filePath] },
      );
    }
    if (filePath === ".gitmodules") {
      throw new BaselineError(
        "baseline_unsupported",
        "Submodules are not supported by worktree isolation.",
        { cause: "submodule_unsupported", paths: [".gitmodules"] },
      );
    }
    if (mode === "160000" || type === "commit") {
      throw new BaselineError(
        "baseline_unsupported",
        `Gitlinks/submodules are not supported (${filePath}).`,
        { cause: "gitlink_unsupported", paths: [filePath] },
      );
    }
    if (type !== "blob") {
      throw new BaselineError(
        "baseline_unsupported",
        `Unsupported git tree entry type "${type}" at "${filePath}".`,
        { cause: "unsupported_entry_type", paths: [filePath] },
      );
    }
    if (mode === "120000") {
      if (platform === "win32") {
        throw new BaselineError(
          "baseline_unsupported",
          `Tracked symlinks are not supported on Windows (${filePath}).`,
          { cause: "tracked_symlink_unsupported", paths: [filePath] },
        );
      }
      const target = await runGitChecked(["cat-file", "blob", oid], options, {
        reason: "baseline_incomplete",
        cause: "symlink_read_failed",
      });
      validateSymlinkTarget(filePath, target);
      entries.push({
        mode,
        type,
        oid,
        size: target.length,
        path: filePath,
      });
      continue;
    }
    if (mode !== "100644" && mode !== "100755") {
      throw new BaselineError(
        "baseline_unsupported",
        `Unsupported git file mode "${mode}" at "${filePath}".`,
        { cause: "unsupported_file_mode", paths: [filePath] },
      );
    }
    const size = sizeRaw === undefined || sizeRaw === "-" ? 0 : Number(sizeRaw);
    entries.push({
      mode,
      type,
      oid,
      ...(Number.isFinite(size) ? { size } : {}),
      path: filePath,
    });
  }
  if (entries.length === 0) {
    throw new BaselineError(
      "baseline_incomplete",
      `Repository HEAD ${head} has no tracked files.`,
      { cause: "empty_head" },
    );
  }
  assertNoCaseCollision(entries.map((entry) => entry.path));
  return entries;
}

function validateSymlinkTarget(linkPath: string, target: string): void {
  if (
    target === "" ||
    target.includes("\0") ||
    target.includes("\\") ||
    target.startsWith("/") ||
    /^[A-Za-z]:/.test(target)
  ) {
    throw new BaselineError(
      "baseline_unsupported",
      `Tracked symlink "${linkPath}" has an unsupported target.`,
      { cause: "symlink_unsupported", paths: [linkPath] },
    );
  }
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(linkPath), target),
  );
  if (
    resolved === ".." ||
    resolved.startsWith("../") ||
    path.posix.isAbsolute(resolved)
  ) {
    throw new BaselineError(
      "baseline_unsupported",
      `Tracked symlink "${linkPath}" escapes the worktree.`,
      { cause: "symlink_unsupported", paths: [linkPath] },
    );
  }
}

function assertSafeRepoPath(value: string, platform: NodeJS.Platform): void {
  if (
    !isSafeRelativePosixPath(value, { maxLength: MAX_REPO_PATH_LENGTH }) ||
    value.split("/").some((segment) => segment.toLowerCase() === ".git") ||
    (platform === "win32" &&
      pathSegments(value).some((segment) => isWindowsReservedSegment(segment)))
  ) {
    throw new BaselineError(
      "baseline_unsupported",
      `Unsupported repository path "${value}".`,
      { cause: "unsafe_path", paths: [value] },
    );
  }
}

function assertNoCaseCollision(paths: readonly string[]): void {
  const lower = new Map<string, string>();
  const collisions: string[] = [];
  for (const value of paths) {
    const key = value.toLowerCase();
    const previous = lower.get(key);
    if (previous !== undefined && previous !== value) {
      collisions.push(previous, value);
    } else {
      lower.set(key, value);
    }
  }
  if (collisions.length > 0) {
    throw new BaselineError(
      "baseline_unsupported",
      "Repository paths collide by case.",
      { cause: "path_case_collision", paths: [...new Set(collisions)].sort() },
    );
  }
}

function fixedExcludedReason(
  repoPath: string,
  platform: NodeJS.Platform,
): "agent-state" | "secret-like" | undefined {
  if (isMiniAgentPath(repoPath, platform)) {
    return "agent-state";
  }
  const base = repoPath.split("/").at(-1) ?? repoPath;
  const name = platform === "win32" ? base.toLowerCase() : base;
  if (
    name === ".env" ||
    name.startsWith(".env.") ||
    name.endsWith(".pem") ||
    name.endsWith(".key") ||
    name.startsWith("id_rsa") ||
    name === ".npmrc" ||
    name === ".netrc"
  ) {
    return "secret-like";
  }
  return undefined;
}

function isMiniAgentPath(repoPath: string, platform: NodeJS.Platform): boolean {
  const segments = repoPath.split("/");
  return segments.some((segment) =>
    platform === "win32"
      ? segment.toLowerCase() === ".mini-agent"
      : segment === ".mini-agent",
  );
}

function enforceCaps(input: {
  headEntries: readonly HeadEntry[];
  changedPaths: readonly string[];
  changedSizes: ReadonlyMap<string, number | null>;
  untrackedCandidates: readonly IncludedCandidate[];
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
}): void {
  const headByPath = new Map(
    input.headEntries.map((entry) => [entry.path, entry]),
  );
  let files = input.headEntries.length;
  let bytes = input.headEntries.reduce(
    (sum, entry) => sum + (entry.size ?? 0),
    0,
  );
  for (const changedPath of input.changedPaths) {
    const headEntry = headByPath.get(changedPath);
    if (headEntry === undefined) {
      continue;
    }
    const previousBytes = headEntry.size ?? 0;
    const currentBytes = input.changedSizes.get(changedPath);
    if (currentBytes === null || currentBytes === undefined) {
      files -= 1;
      bytes -= previousBytes;
    } else {
      bytes = bytes - previousBytes + currentBytes;
    }
  }
  for (const candidate of input.untrackedCandidates) {
    files += 1;
    bytes += candidate.bytes;
    if (candidate.bytes > input.maxFileBytes) {
      throw new BaselineError(
        "baseline_incomplete",
        `Tracked/untracked capture exceeds the per-file cap for "${candidate.path}".`,
        { cause: "oversized_tracked_change", paths: [candidate.path] },
      );
    }
  }
  if (files > input.maxFiles) {
    throw new BaselineError(
      "baseline_incomplete",
      `Baseline capture exceeds the ${input.maxFiles}-file cap (${files}).`,
      { cause: "file_cap_exceeded", limit: input.maxFiles, observed: files },
    );
  }
  if (bytes > input.maxBytes) {
    throw new BaselineError(
      "baseline_incomplete",
      `Baseline capture exceeds the ${input.maxBytes}-byte cap (${bytes}).`,
      { cause: "byte_cap_exceeded", limit: input.maxBytes, observed: bytes },
    );
  }
}

async function buildIncludedManifest(input: {
  workspaceRoot: string;
  stagedRaw: string;
  changedSet: ReadonlySet<string>;
  untrackedSet: ReadonlySet<string>;
}): Promise<BaselineManifestFile[]> {
  const files: BaselineManifestFile[] = [];
  for (const record of splitNul(input.stagedRaw)) {
    const tab = record.indexOf("\t");
    if (tab < 0) {
      throw new BaselineError(
        "baseline_incomplete",
        "git ls-files returned a malformed entry.",
        { cause: "index_inspect_failed" },
      );
    }
    const [mode, , stage] = record.slice(0, tab).split(/ +/);
    const filePath = record.slice(tab + 1);
    if (
      !mode ||
      stage !== "0" ||
      (mode !== "100644" && mode !== "100755" && mode !== "120000")
    ) {
      throw new BaselineError(
        "baseline_unsupported",
        `Unsupported staged entry for "${filePath}".`,
        { cause: "unsupported_file_mode", paths: [filePath] },
      );
    }
    if (
      !isSafeRelativePosixPath(filePath, { maxLength: MAX_REPO_PATH_LENGTH })
    ) {
      throw new BaselineError(
        "baseline_unsupported",
        `Unsupported repository path "${filePath}".`,
        { cause: "unsafe_path", paths: [filePath] },
      );
    }
    const absolute = path.join(input.workspaceRoot, ...filePath.split("/"));
    const info = await lstatOrUndefined(absolute);
    if (info === undefined) {
      throw new BaselineError(
        "baseline_incomplete",
        `Staged baseline file "${filePath}" is missing from the workspace.`,
        { cause: "io_error", paths: [filePath] },
      );
    }
    files.push({
      path: filePath,
      bytes: info.size,
      mode,
      source: input.untrackedSet.has(filePath)
        ? "untracked"
        : input.changedSet.has(filePath)
          ? "modified"
          : "head",
    });
  }
  files.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return files;
}

async function ensureTempIndex(
  workspaceRoot: string,
): Promise<TempIndexContext> {
  const agentDir = path.join(workspaceRoot, ".mini-agent");
  const agentInfo = await lstatOrUndefined(agentDir);
  if (agentInfo !== undefined && !agentInfo.isDirectory()) {
    throw new BaselineError(
      "baseline_incomplete",
      "Agent state path .mini-agent is not a directory.",
      { cause: "agent_state_unsafe" },
    );
  }
  await ensurePrivateDirectory(agentDir);
  const tmpDir = path.join(workspaceRoot, ...TMP_DIR.split("/"));
  const tmpInfo = await lstatOrUndefined(tmpDir);
  if (tmpInfo !== undefined && !tmpInfo.isDirectory()) {
    throw new BaselineError(
      "baseline_incomplete",
      "Agent state temp path is not a directory.",
      { cause: "agent_state_unsafe" },
    );
  }
  await ensurePrivateDirectory(tmpDir);
  const indexPath = path.join(tmpDir, `.index-${randomUUID()}`);
  return { indexPath, env: { GIT_INDEX_FILE: indexPath } };
}

function assertPrivateRef(refName: string): void {
  if (!isSafePrivateDelegationRef(refName)) {
    throw new BaselineError(
      "worktree_unavailable",
      `Refusing to modify non-delegation private ref "${refName}".`,
      { cause: "unsafe_ref" },
    );
  }
}

async function runGitChecked(
  args: readonly string[],
  options: GitCommandOptions,
  failure: {
    reason: BaselineFailureReason;
    cause: string;
    paths?: readonly string[];
  },
): Promise<string> {
  try {
    return await runGit(args, options);
  } catch (error) {
    throw mapGitFailure(error, failure.reason, failure.cause, failure.paths);
  }
}

function mapGitFailure(
  error: unknown,
  reason: BaselineFailureReason,
  cause: string,
  paths?: readonly string[],
): BaselineError {
  if (error instanceof BaselineError) {
    return error;
  }
  const message = errorMessage(error);
  return new BaselineError(
    reason,
    `Baseline capture failed (${cause}): ${message}`,
    {
      cause,
      ...(paths !== undefined ? { paths: [...paths] } : {}),
    },
  );
}

function isMissingRef(error: unknown): boolean {
  return error instanceof GitCommandError && error.exitCode === 1;
}

function splitNul(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry !== "");
}
