import { realpath } from "node:fs/promises";
import path from "node:path";

export class PathOutsideWorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathOutsideWorkspaceError";
  }
}

/**
 * Compares two paths the way the platform does: exact on POSIX and
 * case-insensitive on Windows, where a drive letter and casing may differ.
 */
export function sameFilesystemPath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

/**
 * Resolve a user-supplied path and guarantee it stays inside the workspace,
 * including through symlinks. Non-existent paths are allowed as long as their
 * nearest existing ancestor is inside the workspace.
 */
export async function resolveInsideWorkspace(
  workspaceRoot: string,
  inputPath: string,
): Promise<string> {
  const root = await realpath(workspaceRoot);
  const candidate = path.resolve(root, inputPath);
  assertInside(root, candidate, inputPath);
  assertNotProtectedState(root, candidate, inputPath);

  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    resolved = await realpathNearestExisting(path.dirname(candidate), [
      path.basename(candidate),
    ]);
  }

  assertInside(root, resolved, inputPath);
  assertNotProtectedState(root, resolved, inputPath);
  return resolved;
}

/**
 * Infers the workspace root from a path inside `.mini-agent/`, used when a
 * session/transcript file is opened without an explicit workspace root.
 */
export function inferWorkspaceRootFromPath(
  filePath: string,
): string | undefined {
  let current = path.dirname(path.resolve(filePath));
  while (true) {
    if (path.basename(current) === ".mini-agent") {
      return path.dirname(current);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export function isInsideWorkspace(
  workspaceRoot: string,
  candidate: string,
): boolean {
  const relative = path.relative(workspaceRoot, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function assertInside(
  root: string,
  candidate: string,
  inputPath: string,
): void {
  if (isInsideWorkspace(root, candidate)) {
    return;
  }
  throw new PathOutsideWorkspaceError(
    `Path escapes the workspace: ${inputPath}`,
  );
}

const PROTECTED_STATE_SEGMENTS = new Set([".git", ".mini-agent"]);

/**
 * Repository metadata and agent state are never valid tool targets, even
 * though they live under the workspace root. Symlink-resolved paths are
 * checked with the same predicate so a link cannot redirect into them.
 */
function assertNotProtectedState(
  root: string,
  candidate: string,
  inputPath: string,
): void {
  const relative = path.relative(root, candidate);
  if (relative === "") {
    return;
  }
  const segments = relative.split(path.sep);
  for (const segment of segments) {
    const normalized =
      process.platform === "win32" ? segment.toLowerCase() : segment;
    if (PROTECTED_STATE_SEGMENTS.has(normalized)) {
      throw new PathOutsideWorkspaceError(
        `Refusing protected workspace state path: ${inputPath}`,
      );
    }
  }
}

async function realpathNearestExisting(
  target: string,
  initialRemainder: readonly string[] = [],
): Promise<string> {
  const remainder = [...initialRemainder];
  let current = target;

  while (true) {
    try {
      const resolved = await realpath(current);
      return path.join(resolved, ...remainder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw error;
      }
      remainder.unshift(path.basename(current));
      current = parent;
    }
  }
}
