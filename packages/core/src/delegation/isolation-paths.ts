import path from "node:path";
import { NODE_ID_PATTERN } from "./protocol.js";

/** Windows path budget for a worktree root, including the workspace prefix. */
export const MAX_WORKTREE_PATH_WINDOWS = 240;
/** POSIX path budget for a worktree root; well below PATH_MAX. */
export const MAX_WORKTREE_PATH_POSIX = 1024;
/** Maximum character length of a workspace-relative worktree evidence path. */
export const MAX_WORKTREE_RELATIVE_PATH = 256;
/** Maximum character length of a workspace-relative transcript pointer. */
export const MAX_TRANSCRIPT_PATH_LENGTH = 1024;

export const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const BASELINE_FINGERPRINT_PATTERN = /^bl1-[0-9a-f]{64}$/;

export function isGitObjectId(value: unknown): value is string {
  return typeof value === "string" && GIT_OBJECT_ID_PATTERN.test(value);
}

export function isBaselineFingerprint(value: unknown): value is string {
  return typeof value === "string" && BASELINE_FINGERPRINT_PATTERN.test(value);
}

const SAFE_PLAN_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const WINDOWS_RESERVED_SEGMENT =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export type WorktreeFailureReason =
  | "worktree_unavailable"
  | "worktree_path_too_long"
  | "worktree_path_unsafe"
  | "worktree_exists"
  | "worktree_missing"
  | "worktree_cleanup_failed";

export interface WorktreeIdentity {
  readonly planId: string;
  readonly nodeId: string;
  readonly attempt: number;
}

export class WorktreeError extends Error {
  readonly reason: WorktreeFailureReason;
  readonly details: Record<string, unknown>;

  constructor(
    reason: WorktreeFailureReason,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "WorktreeError";
    this.reason = reason;
    this.details = details;
  }
}

export function assertSafePlanId(planId: string): void {
  if (
    !SAFE_PLAN_SEGMENT.test(planId) ||
    (process.platform === "win32" && WINDOWS_RESERVED_SEGMENT.test(planId))
  ) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Unsafe delegation plan id segment: ${JSON.stringify(planId)}.`,
    );
  }
}

export function assertSafeNodeId(nodeId: string): void {
  if (!NODE_ID_PATTERN.test(nodeId)) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Unsafe delegation node id segment: ${JSON.stringify(nodeId)}.`,
    );
  }
}

export function assertSafeAttempt(attempt: number): void {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new WorktreeError(
      "worktree_path_unsafe",
      `Worktree attempt must be a positive integer, got ${attempt}.`,
    );
  }
}

/** Namespaces node directories so valid protocol ids cannot hit Windows devices. */
export function nodeDirectorySegment(nodeId: string): string {
  assertSafeNodeId(nodeId);
  return `node-${nodeId}`;
}

export function worktreeRelativePath(
  planId: string,
  nodeId: string,
  attempt: number,
): string {
  assertSafePlanId(planId);
  assertSafeAttempt(attempt);
  const relative = `.mini-agent/worktrees/${planId}/${nodeDirectorySegment(nodeId)}/attempt-${attempt}`;
  if (relative.length > MAX_WORKTREE_RELATIVE_PATH) {
    throw new WorktreeError(
      "worktree_path_too_long",
      `Worktree relative path is too long (${relative.length} > ${MAX_WORKTREE_RELATIVE_PATH}).`,
    );
  }
  return relative;
}

export function maxWorktreePathLength(platform: NodeJS.Platform): number {
  return platform === "win32"
    ? MAX_WORKTREE_PATH_WINDOWS
    : MAX_WORKTREE_PATH_POSIX;
}

export function worktreeAbsolutePath(
  workspaceRoot: string,
  planId: string,
  nodeId: string,
  attempt: number,
  platform: NodeJS.Platform = process.platform,
): string {
  const relative = worktreeRelativePath(planId, nodeId, attempt);
  const absolute = path.resolve(workspaceRoot, ...relative.split("/"));
  const maxLength = maxWorktreePathLength(platform);
  if (absolute.length > maxLength) {
    throw new WorktreeError(
      "worktree_path_too_long",
      `Worktree path is too long for ${platform} (${absolute.length} > ${maxLength}).`,
    );
  }
  return absolute;
}

export function graphBaselineRefName(planId: string): string {
  assertSafePlanId(planId);
  return `refs/mini-agent/delegation/${planId}/baseline`;
}

export function nodeBaselineRefName(
  planId: string,
  nodeId: string,
  attempt: number,
): string {
  assertSafePlanId(planId);
  assertSafeAttempt(attempt);
  return `refs/mini-agent/delegation/${planId}/${nodeDirectorySegment(nodeId)}/attempt-${attempt}/baseline`;
}

export function isSafePrivateDelegationRef(refName: string): boolean {
  const prefix = "refs/mini-agent/delegation/";
  if (!refName.startsWith(prefix)) {
    return false;
  }
  const rest = refName.slice(prefix.length);
  const segments = rest.split("/");
  if (segments.length === 0 || segments.some((segment) => segment === "")) {
    return false;
  }
  return segments.every(
    (segment) =>
      /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment) &&
      !segment.endsWith(".") &&
      !segment.endsWith(" "),
  );
}

export interface RelativePosixPathOptions {
  maxLength?: number;
  allowTrailingDotSpace?: boolean;
}

/**
 * Validates a repository- or workspace-relative POSIX path from records or
 * git output. It rejects traversal, drive/UNC prefixes, backslashes, empty
 * segments, trailing dots/spaces, and overlong values.
 */
export function isSafeRelativePosixPath(
  value: string,
  options: RelativePosixPathOptions = {},
): boolean {
  const maxLength = options.maxLength ?? Number.POSITIVE_INFINITY;
  if (
    value === "" ||
    value.length > maxLength ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.startsWith("//") ||
    /^[A-Za-z]:/.test(value) ||
    value.endsWith("/")
  ) {
    return false;
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ")
    ) {
      return false;
    }
  }
  return true;
}

export function isWindowsReservedSegment(segment: string): boolean {
  return WINDOWS_RESERVED_SEGMENT.test(segment);
}

export function pathSegments(value: string): string[] {
  return value.split("/");
}
