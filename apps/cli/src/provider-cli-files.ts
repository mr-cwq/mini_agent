import { randomUUID } from "node:crypto";
import { chmod, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { TextDecoder } from "node:util";

const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;

export type ProviderCliFileReadErrorCode = "too_large" | "invalid_utf8";

/** Typed bounded-read failure; messages never include file content. */
export class ProviderCliFileReadError extends Error {
  readonly code: ProviderCliFileReadErrorCode;
  readonly maxBytes: number;

  constructor(
    code: ProviderCliFileReadErrorCode,
    message: string,
    maxBytes: number,
  ) {
    super(message);
    this.name = "ProviderCliFileReadError";
    this.code = code;
    this.maxBytes = maxBytes;
  }
}

function decodeUtf8File(bytes: Buffer, maxBytes: number): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ProviderCliFileReadError(
      "invalid_utf8",
      "File content must be valid UTF-8.",
      maxBytes,
    );
  }
}

/**
 * Reads a UTF-8 file with an explicit byte cap. The reader never asks for more
 * than `maxBytes + 1` bytes total, so oversized inputs fail before unbounded
 * buffering.
 */
async function readBoundedTextFile(
  filePath: string,
  maxBytes: number,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      "Bounded read limit must be a non-negative safe integer.",
    );
  }
  const handle = await open(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const remaining = maxBytes + 1 - totalBytes;
      const readSize = Math.min(BOUNDED_READ_CHUNK_BYTES, remaining);
      const buffer = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await handle.read(buffer, 0, readSize, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new ProviderCliFileReadError(
          "too_large",
          `File exceeds the ${maxBytes}-byte limit.`,
          maxBytes,
        );
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return decodeUtf8File(Buffer.concat(chunks), maxBytes);
  } finally {
    await handle.close();
  }
}

/** File operations injected into provider CLI commands. */
export interface ProviderCliFilePort {
  readTextFile(filePath: string): Promise<string>;
  /**
   * Reads a UTF-8 text file while never reading more than `maxBytes + 1` bytes.
   * Oversized files fail with `too_large`; invalid UTF-8 fails closed.
   */
  readBoundedTextFile(filePath: string, maxBytes: number): Promise<string>;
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
    readBoundedTextFile,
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
