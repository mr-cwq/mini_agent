import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { TextDecoder } from "node:util";
import { hasControlCharacters } from "@mini-agent/providers";

const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;
const SAFE_DOWNLOAD_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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

export type ProviderCliDownloadWriteErrorCode =
  | "destination_invalid"
  | "destination_not_empty"
  | "target_exists"
  | "download_write_failed";

/**
 * Typed failure for exclusive download writes. Messages never include file
 * content or provider result bodies.
 */
export class ProviderCliDownloadWriteError extends Error {
  readonly code: ProviderCliDownloadWriteErrorCode;

  constructor(
    code: ProviderCliDownloadWriteErrorCode,
    message: string,
    options: { cause?: unknown } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ProviderCliDownloadWriteError";
    this.code = code;
  }
}

/** One fixed-name file written into an exclusive download destination. */
export interface ProviderCliExclusiveDownloadFile {
  readonly name: string;
  readonly content: Uint8Array;
}

/** Minimal exclusive file handle used by download writes and test seams. */
export interface ProviderCliExclusiveFileHandle {
  write(content: Uint8Array): Promise<void>;
  close(): Promise<void>;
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
  /**
   * Verifies that `destination` is missing with an existing real parent
   * directory or an existing empty real directory. Never modifies the
   * filesystem.
   */
  preflightDownloadDestination(destination: string): Promise<void>;
  /**
   * Re-verifies `destination`, creates it when missing, and writes the fixed
   * files with exclusive no-follow creation and private permissions. On any
   * failure removes only files created by this call and removes the destination
   * directory only when this call created it and it is empty.
   */
  writeExclusiveDownloadFiles(
    destination: string,
    files: readonly ProviderCliExclusiveDownloadFile[],
  ): Promise<void>;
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
  /** Test seam replacing platform exclusive no-follow file creation. */
  openExclusiveFile?: (
    filePath: string,
    mode: number,
  ) => Promise<ProviderCliExclusiveFileHandle>;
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

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function describeFsError(error: unknown): string {
  return error instanceof Error && error.message !== ""
    ? error.message
    : "unknown filesystem error";
}

function normalizeDownloadDestination(destination: string): string {
  if (
    typeof destination !== "string" ||
    destination === "" ||
    hasControlCharacters(destination)
  ) {
    throw new ProviderCliDownloadWriteError(
      "destination_invalid",
      "Download destination must be a non-empty path without control characters.",
    );
  }
  return path.resolve(destination);
}

function ancestorDirectories(targetPath: string): readonly string[] {
  const root = path.parse(targetPath).root;
  const ancestors: string[] = [];
  let current = targetPath;
  while (current !== root && current !== path.dirname(current)) {
    ancestors.push(current);
    current = path.dirname(current);
  }
  ancestors.push(root);
  return ancestors.reverse();
}

async function verifyRealDirectoryChain(targetPath: string): Promise<void> {
  for (const directory of ancestorDirectories(targetPath)) {
    let info: Stats;
    try {
      info = await lstat(directory);
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT") {
        throw new ProviderCliDownloadWriteError(
          "destination_invalid",
          `Download destination directory "${directory}" does not exist.`,
          { cause: error },
        );
      }
      throw new ProviderCliDownloadWriteError(
        "destination_invalid",
        `Download destination directory "${directory}" could not be inspected: ${describeFsError(error)}`,
        { cause: error },
      );
    }
    if (info.isSymbolicLink()) {
      throw new ProviderCliDownloadWriteError(
        "destination_invalid",
        `Download destination path contains a symbolic link component "${directory}".`,
      );
    }
    if (!info.isDirectory()) {
      throw new ProviderCliDownloadWriteError(
        "destination_invalid",
        `Download destination path component "${directory}" is not a directory.`,
      );
    }
  }
}

async function inspectDownloadDestination(
  destination: string,
): Promise<"missing" | "empty"> {
  let info: Stats;
  try {
    info = await lstat(destination);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      await verifyRealDirectoryChain(path.dirname(destination));
      return "missing";
    }
    throw new ProviderCliDownloadWriteError(
      "destination_invalid",
      `Download destination "${destination}" could not be inspected: ${describeFsError(error)}`,
      { cause: error },
    );
  }
  if (info.isSymbolicLink()) {
    throw new ProviderCliDownloadWriteError(
      "destination_invalid",
      `Download destination "${destination}" must not be a symbolic link.`,
    );
  }
  if (!info.isDirectory()) {
    throw new ProviderCliDownloadWriteError(
      "destination_invalid",
      `Download destination "${destination}" must be a directory.`,
    );
  }
  await verifyRealDirectoryChain(path.dirname(destination));
  let entries: string[];
  try {
    entries = await readdir(destination);
  } catch (error) {
    throw new ProviderCliDownloadWriteError(
      "destination_invalid",
      `Download destination "${destination}" could not be read: ${describeFsError(error)}`,
      { cause: error },
    );
  }
  if (entries.length > 0) {
    throw new ProviderCliDownloadWriteError(
      "destination_not_empty",
      `Download destination "${destination}" must be empty.`,
    );
  }
  return "empty";
}

function validateDownloadFileNames(
  files: readonly ProviderCliExclusiveDownloadFile[],
): void {
  const seen = new Set<string>();
  for (const file of files) {
    if (!SAFE_DOWNLOAD_FILE_NAME_PATTERN.test(file.name)) {
      throw new ProviderCliDownloadWriteError(
        "download_write_failed",
        "Refusing unsafe generated download filename.",
      );
    }
    if (seen.has(file.name)) {
      throw new ProviderCliDownloadWriteError(
        "download_write_failed",
        `Duplicate generated download filename "${file.name}".`,
      );
    }
    seen.add(file.name);
  }
}

function exclusiveCreateFlags(): number | "wx" {
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW;
  if (process.platform === "win32" || noFollow === undefined) {
    return "wx";
  }
  return constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;
}

async function defaultOpenExclusiveFile(
  filePath: string,
  mode: number,
): Promise<ProviderCliExclusiveFileHandle> {
  const handle = await open(filePath, exclusiveCreateFlags(), mode);
  return {
    async write(content: Uint8Array): Promise<void> {
      await handle.writeFile(content);
    },
    async close(): Promise<void> {
      await handle.close();
    },
  };
}

async function writeExclusiveDownloadFilesWith(
  destination: string,
  files: readonly ProviderCliExclusiveDownloadFile[],
  openExclusive: (
    filePath: string,
    mode: number,
  ) => Promise<ProviderCliExclusiveFileHandle>,
): Promise<void> {
  validateDownloadFileNames(files);
  const resolved = normalizeDownloadDestination(destination);
  const state = await inspectDownloadDestination(resolved);
  let createdDirectory = false;
  if (state === "missing") {
    try {
      await mkdir(resolved, { recursive: false, mode: 0o700 });
      createdDirectory = true;
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === "EEXIST" || code === "ENOENT" || code === "ENOTDIR") {
        throw new ProviderCliDownloadWriteError(
          "destination_invalid",
          `Download destination "${resolved}" could not be created: ${describeFsError(error)}`,
          { cause: error },
        );
      }
      throw new ProviderCliDownloadWriteError(
        "download_write_failed",
        `Failed to create download destination "${resolved}": ${describeFsError(error)}`,
        { cause: error },
      );
    }
  }
  const createdFiles: string[] = [];
  try {
    for (const file of files) {
      const targetPath = path.join(resolved, file.name);
      let handle: ProviderCliExclusiveFileHandle;
      try {
        handle = await openExclusive(targetPath, 0o600);
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === "EEXIST" || code === "ELOOP" || code === "EISDIR") {
          throw new ProviderCliDownloadWriteError(
            "target_exists",
            `Download target "${file.name}" already exists; refusing to overwrite.`,
            { cause: error },
          );
        }
        throw new ProviderCliDownloadWriteError(
          "download_write_failed",
          `Failed to create download file "${file.name}": ${describeFsError(error)}`,
          { cause: error },
        );
      }
      createdFiles.push(targetPath);
      let failure: unknown;
      try {
        await handle.write(file.content);
      } catch (error) {
        failure = error;
      }
      try {
        await handle.close();
      } catch (error) {
        if (failure === undefined) {
          failure = error;
        }
      }
      if (failure !== undefined) {
        throw new ProviderCliDownloadWriteError(
          "download_write_failed",
          `Failed to write download file "${file.name}": ${describeFsError(failure)}`,
          { cause: failure },
        );
      }
    }
  } catch (error) {
    for (const targetPath of [...createdFiles].reverse()) {
      await unlink(targetPath).catch(() => undefined);
    }
    if (createdDirectory) {
      await rmdir(resolved).catch(() => undefined);
    }
    throw error;
  }
}

/** Creates the default Node.js file port with optional test seams. */
export function createNodeProviderCliFilePort(
  options: NodeProviderCliFilePortOptions = {},
): ProviderCliFilePort {
  const createTempPath = options.createTempPath ?? temporaryPath;
  const writeTemp = options.writeTempFile ?? writeTempFile;
  const renameFile = options.rename ?? rename;
  const openExclusive = options.openExclusiveFile ?? defaultOpenExclusiveFile;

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
    async preflightDownloadDestination(destination: string): Promise<void> {
      await inspectDownloadDestination(
        normalizeDownloadDestination(destination),
      );
    },
    writeExclusiveDownloadFiles(
      destination: string,
      files: readonly ProviderCliExclusiveDownloadFile[],
    ): Promise<void> {
      return writeExclusiveDownloadFilesWith(destination, files, openExclusive);
    },
  };
}

export const nodeProviderCliFilePort: ProviderCliFilePort =
  createNodeProviderCliFilePort();
