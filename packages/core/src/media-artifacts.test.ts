import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_MEDIA_ITEM_BYTES } from "./limits.js";
import {
  describeMediaPart,
  externalizeMessageMedia,
  hashMediaBytes,
  hydrateMessageMedia,
  MediaArtifactError,
  MediaArtifactStore,
  mediaArtifactDirectory,
  mediaArtifactPath,
  readMediaArtifact,
  writeMediaArtifact,
} from "./media-artifacts.js";
import type { Message } from "./types.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-media-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function inlineImage(content: string, mediaType = "image/png") {
  const bytes = Buffer.from(content, "utf8");
  return {
    type: "image" as const,
    source: {
      type: "inline" as const,
      base64: bytes.toString("base64"),
      mediaType,
      bytes: bytes.byteLength,
    },
  };
}

function mediaMessage(content = "hello image"): Message {
  return { role: "user", parts: [inlineImage(content)] };
}

describe("MediaArtifactStore", () => {
  it("writes private content-addressed artifacts and returns an artifact ref", async () => {
    const store = new MediaArtifactStore({ workspaceRoot: workspace });
    const content = Buffer.from("binary-png-data");
    const ref = await store.putBytes(content, "image/png");

    const hash = sha256(content);
    expect(ref).toEqual({
      type: "artifact",
      sha256: hash,
      mediaType: "image/png",
      bytes: content.byteLength,
    });
    expect(store.directory).toBe(
      path.join(workspace, ".mini-agent", "artifacts"),
    );
    expect(store.artifactPath(hash)).toBe(
      path.join(workspace, ".mini-agent", "artifacts", hash),
    );
    expect(mediaArtifactDirectory(workspace)).toBe(store.directory);
    expect(mediaArtifactPath(workspace, hash)).toBe(store.artifactPath(hash));
    await expect(readFile(store.artifactPath(hash))).resolves.toEqual(content);

    if (process.platform !== "win32") {
      expect((await stat(store.artifactPath(hash))).mode & 0o777).toBe(0o600);
      expect((await stat(store.directory)).mode & 0o777).toBe(0o700);
    }
  });

  it("deduplicates identical content", async () => {
    const store = new MediaArtifactStore(workspace);
    const content = Buffer.from("same-bytes");
    const first = await store.putBytes(content, "image/png");
    const target = store.artifactPath(first.sha256);
    const before = await lstat(target);

    const second = await store.putBytes(content, "image/png");
    expect(second).toEqual(first);
    const after = await lstat(target);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("deduplicates concurrent identical writes", async () => {
    const store = new MediaArtifactStore(workspace);
    const content = Buffer.from("concurrent-bytes");
    const results = await Promise.all(
      Array.from({ length: 5 }, () => store.putBytes(content, "image/png")),
    );
    const hashes = new Set(results.map((ref) => ref.sha256));
    expect(hashes.size).toBe(1);
    const files = await readdir(store.directory);
    expect(files).toHaveLength(1);
  });

  it("accepts base64 input and rejects invalid base64", async () => {
    const bytes = Buffer.from("base64-bytes");
    const ref = await writeMediaArtifact(
      workspace,
      bytes.toString("base64"),
      "application/pdf",
    );
    expect(ref.sha256).toBe(sha256(bytes));
    await expect(storeRead(workspace, ref.sha256)).resolves.toEqual(bytes);

    await expect(
      writeMediaArtifact(workspace, "not base64!", "image/png"),
    ).rejects.toBeInstanceOf(MediaArtifactError);
  });

  it("round-trips hydration from an artifact ref", async () => {
    const store = new MediaArtifactStore(workspace);
    const bytes = Buffer.from("hydrate-me");
    const ref = await store.putBytes(bytes, "audio/wav");
    const inline = await store.readInline(ref);

    expect(inline).toEqual({
      type: "inline",
      base64: bytes.toString("base64"),
      mediaType: "audio/wav",
      bytes: bytes.byteLength,
    });
  });

  it("rejects missing, corrupt, and non-regular artifacts on read", async () => {
    const store = new MediaArtifactStore(workspace);
    const bytes = Buffer.from("original");
    const ref = await store.putBytes(bytes, "image/png");

    const missing = "0".repeat(64);
    await expect(store.read(missing)).rejects.toMatchObject({
      code: "missing",
    });

    await writeFile(store.artifactPath(ref.sha256), "tampered", "utf8");
    await expect(store.read(ref.sha256)).rejects.toMatchObject({
      code: "hash_mismatch",
    });

    await rm(store.artifactPath(ref.sha256), { force: true });
    await mkdir(store.artifactPath(ref.sha256));
    await expect(store.read(ref.sha256)).rejects.toMatchObject({
      code: "not_regular_file",
    });
  });

  it("rejects symlinked artifacts and artifact directories", async () => {
    if (process.platform === "win32") {
      // Windows symlink creation needs extra privileges; CI covers POSIX.
      return;
    }
    const store = new MediaArtifactStore(workspace);
    const bytes = Buffer.from("symlink-target");
    const ref = await store.putBytes(bytes, "image/png");
    const target = store.artifactPath(ref.sha256);
    const outside = path.join(workspace, "outside.bin");
    await writeFile(outside, bytes);
    await unlink(target);
    await symlink(outside, target);
    await expect(store.read(ref.sha256)).rejects.toMatchObject({
      code: "symlink",
    });

    const otherWorkspace = await mkdtemp(
      path.join(tmpdir(), "mini-agent-media-symlink-"),
    );
    try {
      await mkdir(path.join(otherWorkspace, ".mini-agent"), {
        recursive: true,
      });
      await symlink(
        workspace,
        path.join(otherWorkspace, ".mini-agent", "artifacts"),
      );
      const linked = new MediaArtifactStore(otherWorkspace);
      await expect(linked.read(ref.sha256)).rejects.toMatchObject({
        code: "symlink",
      });
      await expect(
        linked.putBytes(Buffer.from("new"), "image/png"),
      ).rejects.toMatchObject({ code: "symlink" });
    } finally {
      await rm(otherWorkspace, { recursive: true, force: true });
    }
  });

  it("rejects unsafe hashes and non-directory artifact paths", async () => {
    const store = new MediaArtifactStore(workspace);
    await expect(store.read("../escape")).rejects.toBeInstanceOf(
      MediaArtifactError,
    );
    await expect(store.read("A".repeat(64))).rejects.toBeInstanceOf(
      MediaArtifactError,
    );
    await expect(store.read("not-a-sha")).rejects.toMatchObject({
      code: "invalid_path",
    });

    expect(() => mediaArtifactPath(workspace, "../../etc/passwd")).toThrow(
      MediaArtifactError,
    );

    await rm(path.join(workspace, ".mini-agent"), {
      recursive: true,
      force: true,
    });
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "artifacts"),
      "not a directory",
    );
    await expect(
      store.putBytes(Buffer.from("x"), "image/png"),
    ).rejects.toBeInstanceOf(MediaArtifactError);
  });

  it("enforces the per-item cap on writes", async () => {
    const store = new MediaArtifactStore(workspace);
    const tooLarge = new Uint8Array(MAX_MEDIA_ITEM_BYTES + 1);
    await expect(store.putBytes(tooLarge, "image/png")).rejects.toMatchObject({
      code: "media_too_large",
    });
  });

  it("rejects an existing corrupt artifact rather than overwriting it", async () => {
    const store = new MediaArtifactStore(workspace);
    const bytes = Buffer.from("good");
    const hash = hashMediaBytes(bytes);
    await mkdir(store.directory, { recursive: true });
    await writeFile(path.join(store.directory, hash), "bad", { mode: 0o600 });
    await expect(store.putBytes(bytes, "image/png")).rejects.toMatchObject({
      code: "hash_mismatch",
    });
  });
});

describe("message media externalization", () => {
  it("externalizes inline media into artifact refs without mutating the input", async () => {
    const message = mediaMessage("externalize");
    const before = JSON.stringify(message);
    const externalized = await externalizeMessageMedia(workspace, message);

    expect(JSON.stringify(message)).toBe(before);
    const part = externalized.parts[0];
    expect(part?.type).toBe("image");
    if (part?.type !== "image" || part.source.type !== "artifact") {
      throw new Error("expected artifact image part");
    }
    expect(part.source.sha256).toBe(sha256(Buffer.from("externalize")));
    expect(part.source.mediaType).toBe("image/png");
    expect(part.source.bytes).toBe(Buffer.byteLength("externalize"));
    expect(JSON.stringify(externalized)).not.toContain(
      Buffer.from("externalize").toString("base64"),
    );
    await expect(
      readFile(mediaArtifactPath(workspace, part.source.sha256), "utf8"),
    ).resolves.toBe("externalize");
  });

  it("hydrates artifact refs back to inline media without mutating the input", async () => {
    const original = mediaMessage("round-trip");
    const externalized = await externalizeMessageMedia(workspace, original);
    const snapshot = JSON.stringify(externalized);
    const hydrated = await hydrateMessageMedia(workspace, externalized);

    expect(JSON.stringify(externalized)).toBe(snapshot);
    expect(hydrated).toEqual(original);
  });

  it("externalizes and hydrates tool result attachments", async () => {
    const message: Message = {
      role: "tool",
      parts: [
        {
          type: "tool_result",
          toolCallId: "call_1",
          content: "attachment",
          isError: false,
          attachments: [
            inlineImage("tool-attachment"),
            {
              type: "document",
              source: {
                type: "inline",
                base64: Buffer.from("doc").toString("base64"),
                mediaType: "application/pdf",
                bytes: 3,
              },
            },
          ],
        },
      ],
    };

    const externalized = await externalizeMessageMedia(workspace, message);
    const toolResult = externalized.parts[0];
    if (toolResult?.type !== "tool_result") {
      throw new Error("expected tool result");
    }
    expect(toolResult.attachments?.map((part) => part.source.type)).toEqual([
      "artifact",
      "artifact",
    ]);
    expect(JSON.stringify(externalized)).not.toContain(
      Buffer.from("tool-attachment").toString("base64"),
    );

    const hydrated = await hydrateMessageMedia(workspace, externalized);
    expect(hydrated).toEqual(message);
  });

  it("keeps url and fileId media sources untouched", async () => {
    const message: Message = {
      role: "user",
      parts: [
        {
          type: "image",
          source: { type: "url", url: "https://example.test/image.png" },
        },
        {
          type: "audio",
          source: { type: "fileId", fileId: "file_1", mediaType: "audio/wav" },
        },
      ],
    };

    await expect(internalizeRoundTrip(workspace, message)).resolves.toEqual(
      message,
    );
  });

  it("fails closed on per-item and per-message caps", async () => {
    const oversized = mediaMessage("x");
    const part = oversized.parts[0];
    if (part?.type === "image" && part.source.type === "inline") {
      part.source.bytes = 2;
    }
    // Mutating declared bytes makes the inline source internally inconsistent.
    await expect(
      externalizeMessageMedia(workspace, oversized),
    ).rejects.toBeInstanceOf(MediaArtifactError);

    const atItemCap = {
      role: "user" as const,
      parts: [
        {
          type: "image" as const,
          source: {
            type: "artifact" as const,
            sha256: "a".repeat(64),
            mediaType: "image/png",
            bytes: MAX_MEDIA_ITEM_BYTES,
          },
        },
      ],
    };
    await expect(
      externalizeMessageMedia(workspace, atItemCap),
    ).resolves.toEqual(atItemCap);

    const overMessageCap = {
      role: "user" as const,
      parts: [
        {
          type: "image" as const,
          source: {
            type: "artifact" as const,
            sha256: "a".repeat(64),
            mediaType: "image/png",
            bytes: MAX_MEDIA_ITEM_BYTES,
          },
        },
        {
          type: "image" as const,
          source: {
            type: "artifact" as const,
            sha256: "b".repeat(64),
            mediaType: "image/png",
            bytes: MAX_MEDIA_ITEM_BYTES,
          },
        },
      ],
    };
    expect(overMessageCap.parts.length).toBe(2);
    // Two items at the item cap equal the message cap and remain valid.
    await expect(
      externalizeMessageMedia(workspace, overMessageCap),
    ).resolves.toEqual(overMessageCap);

    const third = {
      ...overMessageCap,
      parts: [
        ...overMessageCap.parts,
        {
          type: "image" as const,
          source: {
            type: "artifact" as const,
            sha256: "c".repeat(64),
            mediaType: "image/png",
            bytes: 1,
          },
        },
      ],
    };
    await expect(
      externalizeMessageMedia(workspace, third),
    ).rejects.toBeInstanceOf(MediaArtifactError);
  });

  it("fails closed when hydrating a corrupt artifact", async () => {
    const store = new MediaArtifactStore(workspace);
    const externalized = await store.externalizeMessage(
      mediaMessage("corrupt"),
    );
    const part = externalized.parts[0];
    if (part?.type !== "image" || part.source.type !== "artifact") {
      throw new Error("expected artifact");
    }
    await chmod(store.artifactPath(part.source.sha256), 0o600);
    await writeFile(
      store.artifactPath(part.source.sha256),
      "corrupted",
      "utf8",
    );
    await expect(
      hydrateMessageMedia(workspace, externalized),
    ).rejects.toMatchObject({ code: "hash_mismatch" });
  });

  it("describes media parts safely for text renderers", () => {
    expect(describeMediaPart(inlineImage("abc", "image/png"))).toBe(
      "[image image/png 3 bytes]",
    );
    expect(
      describeMediaPart({
        type: "document",
        source: { type: "url", url: "https://example.test/doc.pdf" },
      }),
    ).toBe("[document]");
  });
});

async function storeRead(workspaceRoot: string, hash: string) {
  return readMediaArtifact(workspaceRoot, hash);
}

async function internalizeRoundTrip(workspaceRoot: string, message: Message) {
  const externalized = await externalizeMessageMedia(workspaceRoot, message);
  return hydrateMessageMedia(workspaceRoot, externalized);
}
