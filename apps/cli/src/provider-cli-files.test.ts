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
  ProviderCliBoundedReadError,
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

  it("reads bounded UTF-8 text at or below the byte limit", async () => {
    const filePath = path.join(root, "input.txt");
    await writeFile(filePath, "秘密", "utf8");
    const port = createNodeProviderCliFilePort();

    await expect(
      port.readTextFileBounded(filePath, Buffer.byteLength("秘密", "utf8")),
    ).resolves.toBe("秘密");
    await expect(port.readTextFileBounded(filePath, 64)).resolves.toBe("秘密");
  });

  it("rejects a file one byte over the bounded read limit", async () => {
    const filePath = path.join(root, "input.txt");
    await writeFile(filePath, "abcd", "utf8");
    const port = createNodeProviderCliFilePort();

    const error = await port
      .readTextFileBounded(filePath, 3)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderCliBoundedReadError);
    expect(error).toMatchObject({ code: "too_large" });
    expect((error as Error).message).toContain("3-byte");
  });

  it("rejects invalid UTF-8 bytes in bounded reads", async () => {
    const filePath = path.join(root, "invalid.bin");
    await writeFile(filePath, Buffer.from([0xff, 0xfe, 0xfd]));
    const port = createNodeProviderCliFilePort();

    const error = await port
      .readTextFileBounded(filePath, 16)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderCliBoundedReadError);
    expect(error).toMatchObject({ code: "invalid_utf8" });
  });
});
