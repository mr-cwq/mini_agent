import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderIdentity } from "./provider-schemas.js";
import { listRecentSessions, SessionStore } from "./session.js";
import type { Message } from "./types.js";

const fixturesDir = fileURLToPath(
  new URL("../fixtures/sessions/", import.meta.url),
);

let workspace: string;
let sessions: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-fixtures-"));
  sessions = path.join(workspace, ".mini-agent", "sessions");
  await mkdir(sessions, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function copyFixture(name: string): Promise<string> {
  const target = path.join(sessions, name);
  await copyFile(path.join(fixturesDir, name), target);
  return target;
}

const v2Identity: ProviderIdentity = {
  connection: "main",
  adapter: "openai-compatible",
  model: "v2-model",
  capabilityFingerprint: `cf1-${"a".repeat(64)}`,
};

const textMessage = (role: "user" | "assistant", text: string): Message => ({
  role,
  parts: [{ type: "text", text }],
});

describe("checked-in session fixtures", () => {
  it("loads and round-trips a v0.1 legacy fixture as format version 1", async () => {
    const filePath = await copyFixture("v0.1-legacy.jsonl");

    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({
      id: "fixture-v01",
      formatVersion: 1,
      model: "legacy-model",
      profile: "main",
      messageCount: 2,
      runCount: 0,
    });
    expect(listed?.provider).toBeUndefined();
    expect(listed?.warnings).toBeUndefined();

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
    });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.messages).toEqual([
      textMessage("user", "legacy prompt"),
      textMessage("assistant", "legacy answer"),
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });

    await loaded.store.recordMessage(textMessage("user", "after fixture"));
    const reloaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
    });
    expect(reloaded.messages).toHaveLength(3);
    expect(reloaded.messages.at(-1)).toEqual(
      textMessage("user", "after fixture"),
    );
  });

  it("loads a v0.2 legacy fixture with delegation records silently ignored", async () => {
    const filePath = await copyFixture("v0.2-legacy.jsonl");

    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({
      id: "fixture-v02",
      formatVersion: 1,
      model: "legacy-model",
      profile: "main",
      messageCount: 2,
      runCount: 1,
    });
    expect(listed?.warnings).toBeUndefined();

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
      model: "legacy-model",
      profile: "main",
    });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.messages).toEqual([
      textMessage("user", "legacy v0.2 prompt"),
      textMessage("assistant", "legacy v0.2 answer"),
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });

  it("round-trips a v2 fixture with provider identity, reasoning, citations, and detailed usage", async () => {
    const filePath = await copyFixture("v2-provider.jsonl");

    const [listed] = await listRecentSessions(sessions, 10);
    expect(listed).toMatchObject({
      id: "fixture-v2",
      formatVersion: 2,
      model: "v2-model",
      profile: "main",
      provider: v2Identity,
      messageCount: 2,
      runCount: 1,
    });
    expect(listed?.warnings).toBeUndefined();

    const loaded = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
      model: "v2-model",
      profile: "main",
      provider: v2Identity,
    });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.messages).toEqual([
      textMessage("user", "hello"),
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "think",
            providerMetadata: [
              {
                adapter: "openai-compatible",
                model: "v2-model",
                data: { signature: "sig" },
              },
            ],
          },
          {
            type: "text",
            text: "answer",
            citations: [
              {
                url: "https://example.test/source",
                title: "Source",
                startIndex: 0,
                endIndex: 6,
              },
            ],
          },
        ],
      },
    ]);
    expect(loaded.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 2,
      reasoningTokens: 1,
      source: "provider",
    });

    const mismatched: ProviderIdentity = {
      ...v2Identity,
      capabilityFingerprint: `cf1-${"b".repeat(64)}`,
    };
    await expect(
      SessionStore.load(sessions, filePath, {
        workspaceRoot: workspace,
        provider: mismatched,
      }),
    ).rejects.toThrow(/capability fingerprint/i);
    const forced = await SessionStore.load(sessions, filePath, {
      workspaceRoot: workspace,
      provider: mismatched,
      force: true,
    });
    expect(forced.warnings.join("\n")).toMatch(/capability fingerprint/i);
  });
});
