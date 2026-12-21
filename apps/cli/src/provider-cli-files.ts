import { randomUUID } from "node:crypto";
import { chmod, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

/** File operations injected into provider CLI commands. */
export interface ProviderCliFilePort {
  readTextFile(filePath: string): Promise<string>;
  /**
   * Atomically replaces an existing file with UTF-8 text using a temporary
   * file in the same directory, preserving the existing permission bits.
   */
  atomicReplaceTextFile(filePath: string, content: string): Promise<void>;
}

export interface NodeProviderCliFilePortOptions {
  /** Test seam for deterministic temp paths. */
  createTempPath?: (filePath: string) => string;
  /** Test seam for writing the temporary file. */
  writeTempFile?: (
    tempPath: string,
    content: string,
    mode: number,
  ) => Promise<void>;
  /** Test seam for the final rename. */
  rename?: (from: string, to: string) => Promise<void>;
}

function temporaryPath(filePath: string): string {
  const directory = path.dirname(filePath);
  const base = path.basename(filePath).slice(0, 64);
  return path.join(directory, `.${base}.${process.pid}.${randomUUID()}.tmp`);
}

async function writeTempFile(
  tempPath: string,
  content: string,
  mode: number,
): Promise<void> {
  const handle = await open(tempPath, "wx", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort: the file replacement is already atomic.
  }
}

/** Creates the default Node.js file port with optional test seams. */
export function createNodeProviderCliFilePort(
  options: NodeProviderCliFilePortOptions = {},
): ProviderCliFilePort {
  const createTempPath = options.createTempPath ?? temporaryPath;
  const writeTemp = options.writeTempFile ?? writeTempFile;
  const renameFile = options.rename ?? rename;

  return {
    readTextFile(filePath: string): Promise<string> {
      return readFile(filePath, "utf8");
    },
    async atomicReplaceTextFile(
      filePath: string,
      content: string,
    ): Promise<void> {
      const info = await stat(filePath);
      const mode = info.mode & 0o7777;
      const tempPath = createTempPath(filePath);
      try {
        await writeTemp(tempPath, content, mode);
        await chmod(tempPath, mode);
        await renameFile(tempPath, filePath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      await syncDirectory(path.dirname(filePath));
    },
  };
}

export const nodeProviderCliFilePort: ProviderCliFilePort =
  createNodeProviderCliFilePort();
