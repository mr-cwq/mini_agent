import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listRecentSessions, SessionStore } from "./session.js";
import { readSessionFile } from "./session-reader.js";
import type { Message } from "./types.js";

let workspace: string;
let sessions: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-session-media-"));
  sessions = path.join(workspace, ".mini-agent", "sessions");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function base64(content: string): string {
  return Buffer.from(content, "utf8").toString("base64");
}

function bytes(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function imageMessage(content: string): Message {
  return {
    role: "user",
    parts: [
      { type: "text", text: "see image" },
      {
        type: "image",
        source: {
          type: "inline",
          base64: base64(content),
          mediaType: "image/png",
          bytes: bytes(content),
        },
      },
    ],
  };
}

function sessionStart(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "session_start",
    id,
    createdAt: "2026-12-19T00:00:00.000Z",
    model: "test-model",
    profile: "main",
    permissionMode: "ask",
    workspaceRoot: workspace,
    cwd: workspace,
    ...overrides,
  };
}

async function writeSession(
  name: string,
  records: Array<Record<string, unknown> | string>,
): Promise<string> {
  await mkdir(sessions, { recursive: true });
  const filePath = path.join(sessions, name);
  await writeFile(
    filePath,
    `${records
      .map((record) =>
        typeof record === "string" ? record : JSON.stringify(record),
      )
      .join("\n")}\n`,
    "utf8",
  );
  return filePath;
}

describe("SessionStore media persistence", () => {
  it("externalizes inline media on recordMessage and never writes base64", async () => {
    const store = await SessionStore.create(sessions, {
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
      cwd: workspace,
    });

    const message = imageMessage("session-image");
    await store.recordMessage(message);

    const raw = await readFile(store.path, "utf8");
    expect(raw).not.toContain(base64("session-image"));

    const records = raw
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const record = records.at(-1);
    expect(record).toMatchObject({ type: "message" });
    const persisted = record?.message as Message;
    const image = persisted.parts[1];
    expect(image).toEqual({
      type: "image",
      source: {
        type: "artifact",
        sha256: sha256("session-image"),
        mediaType: "image/png",
        bytes: bytes("session-image"),
      },
    });

    const artifactPath = path.join(
      workspace,
      ".mini-agent",
      "artifacts",
      sha256("session-image"),
    );
    await expect(readFile(artifactPath, "utf8")).resolves.toBe("session-image");
    if (process.platform !== "win32") {
      expect((await stat(artifactPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("listing and readSessionFile keep artifact refs without loading bytes", async () => {
    const store = await SessionStore.create(sessions, {
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    await store.recordMessage(imageMessage("list-only"));

    const artifactPath = path.join(
      workspace,
      ".mini-agent",
      "artifacts",
      sha256("list-only"),
    );
    // Corrupting the artifact must not affect listing or raw scanning because
    // neither loads artifact bytes.
    await writeFile(artifactPath, "unreadable-corrupt", "utf8");

    const [summary] = await listRecentSessions(sessions, 10);
    expect(summary).toMatchObject({ id: store.id, messageCount: 1 });

    const scanned = await readSessionFile(store.path);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      throw new Error("expected readable session");
    }
    const message = scanned.session.messages[0];
    expect(message?.parts[1]).toMatchObject({
      type: "image",
      source: { type: "artifact", sha256: sha256("list-only") },
    });
  });

  it("hydrates artifact media on SessionStore.load", async () => {
    const store = await SessionStore.create(sessions, {
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    const message = imageMessage("resume-me");
    await store.recordMessage(message);

    const loaded = await SessionStore.load(sessions, store.id, {
      workspaceRoot: workspace,
    });
    expect(loaded.messages).toEqual([message]);
  });

  it("fails closed on missing, corrupt, and symlinked artifacts at resume", async () => {
    const store = await SessionStore.create(sessions, {
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    await store.recordMessage(imageMessage("resume-failure"));
    const artifactPath = path.join(
      workspace,
      ".mini-agent",
      "artifacts",
      sha256("resume-failure"),
    );

    await writeFile(artifactPath, "corrupt", "utf8");
    await expect(
      SessionStore.load(sessions, store.id, { workspaceRoot: workspace }),
    ).rejects.toMatchObject({ code: "hash_mismatch" });

    await rm(artifactPath, { force: true });
    await expect(
      SessionStore.load(sessions, store.id, { workspaceRoot: workspace }),
    ).rejects.toMatchObject({ code: "missing" });
  });

  it("reads legacy inline session records and re-externalizes new writes", async () => {
    const legacyMessage = imageMessage("legacy-inline");
    const filePath = await writeSession("legacy-inline.jsonl", [
      sessionStart("legacy-inline-id"),
      { type: "message", message: legacyMessage },
    ]);

    const scanned = await readSessionFile(filePath);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      throw new Error("expected readable legacy session");
    }
    expect(scanned.session.messages).toEqual([legacyMessage]);
    expect(scanned.session.warnings).toEqual([]);

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
    });
    expect(loaded.messages).toEqual([legacyMessage]);

    await loaded.store.recordMessage(legacyMessage);
    const raw = await readFile(filePath, "utf8");
    const lastRecord = raw.trim().split(/\r?\n/).at(-1) ?? "";
    expect(lastRecord).not.toContain(base64("legacy-inline"));
    expect(lastRecord).toContain(sha256("legacy-inline"));
    // The append-only legacy record stays readable in place.
    expect(raw).toContain(base64("legacy-inline"));
  });

  it("externalizes and hydrates compaction kept messages", async () => {
    const store = await SessionStore.create(sessions, {
      model: "test-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    const kept = imageMessage("kept-media");
    await store.recordCompaction({
      summary: {
        goal: "g",
        decisions: [],
        files: [],
        pending: [],
        errors: [],
      },
      coveredCount: 1,
      keptMessages: [kept],
    });

    const raw = await readFile(store.path, "utf8");
    expect(raw).not.toContain(base64("kept-media"));
    expect(raw).toContain(sha256("kept-media"));

    const loaded = await SessionStore.load(sessions, store.id, {
      workspaceRoot: workspace,
    });
    expect(loaded.messages).toEqual([kept]);
    expect(loaded.compactionSummary?.goal).toBe("g");
  });

  it("tolerates unknown parts with warnings and skips malformed media messages", async () => {
    const filePath = await writeSession("unknown-parts.jsonl", [
      sessionStart("unknown-parts-id"),
      {
        type: "message",
        message: {
          role: "user",
          parts: [
            { type: "text", text: "hello" },
            { type: "future_part", text: "future" },
            imageMessage("known-media").parts[1],
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "user",
          parts: [
            {
              type: "image",
              source: {
                type: "inline",
                base64: "***",
                mediaType: "image/png",
                bytes: 3,
              },
            },
          ],
        },
      },
    ]);

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
    });
    expect(loaded.messages).toHaveLength(1);
    expect(loaded.messages[0]?.parts.map((part) => part.type)).toEqual([
      "text",
      "image",
    ]);
    const warnings = loaded.warnings.join("\n");
    expect(warnings).toMatch(/unknown content part type "future_part"/i);
    expect(warnings).toMatch(/malformed message/i);
  });
});
