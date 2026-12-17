import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";

export async function lstatOrUndefined(
  absolutePath: string,
): Promise<Stats | undefined> {
  try {
    return await lstat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
