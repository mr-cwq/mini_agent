import type { Dirent } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

export interface PruneToolOutputOptions {
  maxAgeMs?: number;
  maxBytes?: number;
}

interface Entry {
  path: string;
  size: number;
  mtimeMs: number;
}

export async function pruneToolOutput(
  workspaceRoot: string,
  options: PruneToolOutputOptions = {},
): Promise<void> {
  const root = path.join(workspaceRoot, ".mini-agent", "tool-output");
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const now = Date.now();
  const entries: Entry[] = [];

  const walk = async (directory: string): Promise<void> => {
    let dirents: Dirent[];
    try {
      dirents = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const entry of dirents) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const info = await stat(absolutePath);
        entries.push({
          path: absolutePath,
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
      } catch {
        // The file disappeared between listing and stat.
      }
    }
  };

  await walk(root);

  let remaining = entries;
  for (const entry of entries) {
    if (now - entry.mtimeMs > maxAgeMs) {
      await unlink(entry.path).catch(() => undefined);
      remaining = remaining.filter((candidate) => candidate !== entry);
    }
  }

  let total = remaining.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of [...remaining].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= maxBytes) {
      break;
    }
    await unlink(entry.path).catch(() => undefined);
    total -= entry.size;
  }
}
