import { realpath } from "node:fs/promises";
import path from "node:path";

export class PathOutsideWorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathOutsideWorkspaceError";
  }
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

  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    resolved = await realpathNearestExisting(candidate);
  }

  assertInside(root, resolved, inputPath);
  return resolved;
}

function assertInside(
  root: string,
  candidate: string,
  inputPath: string,
): void {
  const relative = path.relative(root, candidate);
  if (relative === "") {
    return;
  }
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new PathOutsideWorkspaceError(
      `Path escapes the workspace: ${inputPath}`,
    );
  }
}

async function realpathNearestExisting(target: string): Promise<string> {
  const remainder: string[] = [];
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
