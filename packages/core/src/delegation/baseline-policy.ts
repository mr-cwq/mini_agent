import path from "node:path";
import {
  isSafeRelativePosixPath,
  isWindowsReservedSegment,
  pathSegments,
} from "./isolation-paths.js";

export const BASELINE_POLICY = "delegation-baseline-v1";
export const MAX_REPO_PATH_LENGTH = 4096;

export function isSafeRepoPath(
  value: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    isSafeRelativePosixPath(value, { maxLength: MAX_REPO_PATH_LENGTH }) &&
    !pathSegments(value).some((segment) => segment.toLowerCase() === ".git") &&
    !(
      platform === "win32" &&
      pathSegments(value).some((segment) => isWindowsReservedSegment(segment))
    )
  );
}

export function findCaseCollisions(paths: readonly string[]): string[] {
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
  return [...new Set(collisions)].sort();
}

export type SymlinkTargetViolation = "empty" | "invalid" | "escapes";

export function symlinkTargetViolation(
  linkPath: string,
  target: string,
): SymlinkTargetViolation | undefined {
  if (target === "") {
    return "empty";
  }
  if (
    target.includes("\0") ||
    target.includes("\\") ||
    target.startsWith("/") ||
    /^[A-Za-z]:/.test(target)
  ) {
    return "invalid";
  }
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(linkPath), target),
  );
  if (
    resolved === ".." ||
    resolved.startsWith("../") ||
    path.posix.isAbsolute(resolved)
  ) {
    return "escapes";
  }
  return undefined;
}

export function fixedExcludedReason(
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

export function isMiniAgentPath(
  repoPath: string,
  platform: NodeJS.Platform,
): boolean {
  const segments = repoPath.split("/");
  return segments.some((segment) =>
    platform === "win32"
      ? segment.toLowerCase() === ".mini-agent"
      : segment === ".mini-agent",
  );
}
