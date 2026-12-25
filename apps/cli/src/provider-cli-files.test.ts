import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createNodeProviderCliFilePort,
  ProviderCliFileReadError,
} from "./provider-cli-files.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-files-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("node provider CLI file port", () => {
  it("replaces a file atomically in the same directory and preserves its mode", async () => {
    const filePath = path.join(root, "config.json");
    await writeFile(filePath, "old\n", "utf8");
    // Windows has no POSIX file-mode semantics (see CONTRIBUTING.md Supported platforms).
    if (process.platform !== "win32") {
      await chmod(filePath, 0o640);
    }
    const tempPath = path.join(root, ".config.json.test.tmp");
    const port = createNodeProviderCliFilePort({
      createTempPath: () => tempPath,
    });

    await port.atomicReplaceTextFile(filePath, "new\n");

    expect(await readFile(filePath, "utf8")).toBe("new\n");
    expect(await readdir(root)).toEqual(["config.json"]);
    // Windows has no POSIX file-mode semantics (see CONTRIBUTING.md Supported platforms).
    if (process.platform !== "win32") {
      expect((await stat(filePath)).mode & 0o777).toBe(0o640);
    }
  });

  it("reads bounded UTF-8 text files before any unbounded read", async () => {
    const filePath = path.join(root, "input.json");
    const content = "héllo";
    await writeFile(filePath, content, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    const port = createNodeProviderCliFilePort();

    await expect(port.readBoundedTextFile(filePath, bytes)).resolves.toBe(
      content,
    );
    const tooLarge = await port
      .readBoundedTextFile(filePath, bytes - 1)
      .catch((error: unknown) => error);
    expect(tooLarge).toBeInstanceOf(ProviderCliFileReadError);
    expect(tooLarge).toMatchObject({ code: "too_large", maxBytes: bytes - 1 });

    const invalidPath = path.join(root, "invalid.json");
    await writeFile(invalidPath, Buffer.from([0xff, 0xfe, 0x00]));
    const invalid = await port
      .readBoundedTextFile(invalidPath, 10)
      .catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(ProviderCliFileReadError);
    expect(invalid).toMatchObject({ code: "invalid_utf8" });
  });

  it("cleans up the temp file and leaves the original untouched when replacement fails", async () => {
    const filePath = path.join(root, "config.json");
    const tempPath = path.join(root, ".config.json.test.tmp");
    await writeFile(filePath, "old\n", "utf8");
    const port = createNodeProviderCliFilePort({
      createTempPath: () => tempPath,
      rename: async () => {
        const error = new Error("rename failed") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      },
    });

    await expect(port.atomicReplaceTextFile(filePath, "new\n")).rejects.toThrow(
      "rename failed",
    );

    expect(await readFile(filePath, "utf8")).toBe("old\n");
    expect(await readdir(root)).toEqual(["config.json"]);
  });

  it("cleans up a partial temp file when writing it fails", async () => {
    const filePath = path.join(root, "config.json");
    const tempPath = path.join(root, ".config.json.test.tmp");
    await writeFile(filePath, "old\n", "utf8");
    const port = createNodeProviderCliFilePort({
      createTempPath: () => tempPath,
      writeTempFile: async (targetPath, content) => {
        await writeFile(targetPath, content.slice(0, 1), "utf8");
        throw new Error("disk full");
      },
    });

    await expect(port.atomicReplaceTextFile(filePath, "new\n")).rejects.toThrow(
      "disk full",
    );

    expect(await readFile(filePath, "utf8")).toBe("old\n");
    expect(await readdir(root)).toEqual(["config.json"]);
  });
});
