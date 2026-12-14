import { realpath } from "node:fs/promises";
import path from "node:path";

export function normalizeWorkspacePath(value: string): string {
  return path.normalize(value).split(path.sep).join("/");
}

export async function workspaceDisplayPath(
  workspaceRoot: string,
  absolutePath: string,
): Promise<string> {
  const root = await realpath(workspaceRoot);
  return normalizeWorkspacePath(path.relative(root, absolutePath));
}
