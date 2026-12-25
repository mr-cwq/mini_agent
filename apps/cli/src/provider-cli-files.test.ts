import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createNodeProviderCliFilePort,
  ProviderCliDownloadWriteError,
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

describe("node provider CLI exclusive download destination", () => {
  const files = [
    { name: "results.jsonl", content: Buffer.from('{"customId":"req-1"}\n') },
    { name: "manifest.json", content: Buffer.from('{"schemaVersion":1}\n') },
  ];

  it("creates a missing destination and writes fixed files with private permissions", async () => {
    const port = createNodeProviderCliFilePort();
    const destination = path.join(root, "new-download");

    await port.preflightDownloadDestination(destination);
    await port.writeExclusiveDownloadFiles(destination, files);

    expect(await readdir(destination)).toEqual([
      "manifest.json",
      "results.jsonl",
    ]);
    expect(
      await readFile(path.join(destination, "results.jsonl"), "utf8"),
    ).toBe('{"customId":"req-1"}\n');
    expect(
      await readFile(path.join(destination, "manifest.json"), "utf8"),
    ).toBe('{"schemaVersion":1}\n');
    // Windows has no POSIX file-mode semantics (see CONTRIBUTING.md Supported platforms).
    if (process.platform !== "win32") {
      expect(
        (await stat(path.join(destination, "results.jsonl"))).mode & 0o777,
      ).toBe(0o600);
      expect(
        (await stat(path.join(destination, "manifest.json"))).mode & 0o777,
      ).toBe(0o600);
    }
  });

  it("accepts an existing empty real directory and rejects unsafe destinations", async () => {
    const port = createNodeProviderCliFilePort();
    const empty = path.join(root, "existing-empty");
    await mkdir(empty);
    await port.preflightDownloadDestination(empty);
    await port.writeExclusiveDownloadFiles(empty, files);
    expect((await readdir(empty)).sort()).toEqual([
      "manifest.json",
      "results.jsonl",
    ]);

    const nonEmpty = path.join(root, "non-empty");
    await mkdir(nonEmpty);
    await writeFile(path.join(nonEmpty, "keep.txt"), "keep", "utf8");
    await expect(
      port.preflightDownloadDestination(nonEmpty),
    ).rejects.toMatchObject({
      code: "destination_not_empty",
    });
    await expect(
      port.writeExclusiveDownloadFiles(nonEmpty, files),
    ).rejects.toBeInstanceOf(ProviderCliDownloadWriteError);
    expect(await readdir(nonEmpty)).toEqual(["keep.txt"]);

    const fileDestination = path.join(root, "file-destination");
    await writeFile(fileDestination, "file", "utf8");
    await expect(
      port.preflightDownloadDestination(fileDestination),
    ).rejects.toMatchObject({
      code: "destination_invalid",
    });

    const missingParent = path.join(root, "missing", "child");
    await expect(
      port.preflightDownloadDestination(missingParent),
    ).rejects.toMatchObject({
      code: "destination_invalid",
    });

    const unsafe = path.join(root, "unsafe-names");
    await expect(
      port.writeExclusiveDownloadFiles(unsafe, [
        { name: "../escape.json", content: Buffer.from("x") },
      ]),
    ).rejects.toMatchObject({ code: "download_write_failed" });
    await expect(
      port.writeExclusiveDownloadFiles(unsafe, [
        { name: "manifest.json", content: Buffer.from("a") },
        { name: "manifest.json", content: Buffer.from("b") },
      ]),
    ).rejects.toMatchObject({ code: "download_write_failed" });
    expect(
      await lstat(unsafe).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  // Windows needs privileges to create symlinks; see the support matrix in
  // CONTRIBUTING.md Supported platforms.
  it.skipIf(process.platform === "win32")(
    "rejects symlink destinations and parents without touching outside targets",
    async () => {
      const port = createNodeProviderCliFilePort();
      const outside = path.join(root, "outside");
      await mkdir(outside);
      const destinationLink = path.join(root, "destination-link");
      await symlink(outside, destinationLink, "dir");
      const parentLink = path.join(root, "parent-link");
      await symlink(outside, parentLink, "dir");
      const nestedReal = path.join(outside, "real");
      await mkdir(nestedReal);

      await expect(
        port.preflightDownloadDestination(destinationLink),
      ).rejects.toMatchObject({
        code: "destination_invalid",
      });
      await expect(
        port.preflightDownloadDestination(
          path.join(parentLink, "real", "child"),
        ),
      ).rejects.toMatchObject({
        code: "destination_invalid",
      });
      await expect(
        port.writeExclusiveDownloadFiles(path.join(parentLink, "child"), files),
      ).rejects.toMatchObject({ code: "destination_invalid" });
      expect(await readdir(outside)).toEqual(["real"]);
      expect(await readdir(nestedReal)).toEqual([]);
    },
  );

  // Windows needs privileges to create symlinks; see the support matrix in
  // CONTRIBUTING.md Supported platforms.
  it.skipIf(process.platform === "win32")(
    "rejects a raced symlink target with exclusive no-follow creation",
    async () => {
      const outside = path.join(root, "outside-target.txt");
      await writeFile(outside, "untouched", "utf8");
      const destination = path.join(root, "raced-symlink-target");
      const noFollow = (constants as { readonly O_NOFOLLOW?: number })
        .O_NOFOLLOW;
      expect(noFollow).toBeDefined();
      const port = createNodeProviderCliFilePort({
        openExclusiveFile: async (filePath, mode) => {
          if (path.basename(filePath) === "manifest.json") {
            await symlink(outside, filePath, "file");
            const handle = await open(
              filePath,
              constants.O_WRONLY |
                constants.O_CREAT |
                constants.O_EXCL |
                (noFollow ?? 0),
              mode,
            );
            return {
              async write(content) {
                await handle.writeFile(content);
              },
              async close() {
                await handle.close();
              },
            };
          }
          const handle = await open(filePath, "wx", mode);
          return {
            async write(content) {
              await handle.writeFile(content);
            },
            async close() {
              await handle.close();
            },
          };
        },
      });

      await expect(
        port.writeExclusiveDownloadFiles(destination, files),
      ).rejects.toMatchObject({ code: "target_exists" });
      expect(await readFile(outside, "utf8")).toBe("untouched");
      expect(await readdir(destination)).toEqual(["manifest.json"]);
    },
  );

  it("cleans up partial writes and preserves files created outside the invocation", async () => {
    const destination = path.join(root, "partial-created");
    const failingPort = createNodeProviderCliFilePort({
      openExclusiveFile: async (filePath, mode) => {
        if (path.basename(filePath) === "manifest.json") {
          await writeFile(filePath, "partial", { mode });
          return {
            async write() {
              throw new Error("disk full");
            },
            async close() {
              return undefined;
            },
          };
        }
        const handle = await open(filePath, "wx", mode);
        return {
          async write(content) {
            await handle.writeFile(content);
          },
          async close() {
            await handle.close();
          },
        };
      },
    });

    await expect(
      failingPort.writeExclusiveDownloadFiles(destination, files),
    ).rejects.toMatchObject({ code: "download_write_failed" });
    await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });

    const existing = path.join(root, "partial-existing");
    await mkdir(existing);
    await expect(
      failingPort.writeExclusiveDownloadFiles(existing, files),
    ).rejects.toMatchObject({ code: "download_write_failed" });
    expect(await readdir(existing)).toEqual([]);

    const racingDestination = path.join(root, "partial-race");
    const racingPort = createNodeProviderCliFilePort({
      openExclusiveFile: async (filePath, mode) => {
        if (path.basename(filePath) === "manifest.json") {
          await writeFile(filePath, "external", { mode });
          const error = new Error("file exists") as NodeJS.ErrnoException;
          error.code = "EEXIST";
          throw error;
        }
        const handle = await open(filePath, "wx", mode);
        return {
          async write(content) {
            await handle.writeFile(content);
          },
          async close() {
            await handle.close();
          },
        };
      },
    });
    await expect(
      racingPort.writeExclusiveDownloadFiles(racingDestination, files),
    ).rejects.toMatchObject({ code: "target_exists" });
    expect(await readdir(racingDestination)).toEqual(["manifest.json"]);
    expect(
      await readFile(path.join(racingDestination, "manifest.json"), "utf8"),
    ).toBe("external");
  });
});
