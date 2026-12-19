import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_PROVIDER_METADATA_ENTRY_BYTES } from "./limits.js";
import {
  graphNodeTranscriptPath,
  readSubagentTranscript,
  readTranscriptFile,
  SubagentTranscript,
} from "./subagent.js";
import type { Message, Usage } from "./types.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-transcript-read-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function imageMessage(content: string): Message {
  return {
    role: "user",
    parts: [
      {
        type: "image",
        source: {
          type: "inline",
          base64: Buffer.from(content).toString("base64"),
          mediaType: "image/png",
          bytes: Buffer.byteLength(content),
        },
      },
    ],
  };
}

describe("shared transcript reader", () => {
  it("externalizes inline media when writing transcripts", async () => {
    const transcript = await SubagentTranscript.create({
      workspaceRoot: workspace,
      sessionId: "session_1",
      toolCallId: "call_1",
      subagentType: "explore",
      prompt: "look",
    });
    const message = imageMessage("transcript-image");
    await transcript.recordMessage(message);
    await transcript.flush();

    const raw = await readFile(transcript.path, "utf8");
    expect(raw).not.toContain(
      Buffer.from("transcript-image").toString("base64"),
    );
    expect(raw).toContain(sha256("transcript-image"));
    await expect(
      readFile(
        path.join(
          workspace,
          ".mini-agent",
          "artifacts",
          sha256("transcript-image"),
        ),
        "utf8",
      ),
    ).resolves.toBe("transcript-image");

    const read = await readTranscriptFile(transcript.path);
    expect(read.messages).toHaveLength(1);
    expect(read.messages[0]).toEqual({
      role: "user",
      parts: [
        {
          type: "image",
          source: {
            type: "artifact",
            sha256: sha256("transcript-image"),
            mediaType: "image/png",
            bytes: Buffer.byteLength("transcript-image"),
          },
        },
      ],
    });
    expect(read.start).toMatchObject({
      subagentType: "explore",
      sessionId: "session_1",
      toolCallId: "call_1",
      prompt: "look",
    });
    expect(read.warnings).toEqual([]);
  });

  it("hydrates transcript media on demand and fails closed when corrupt", async () => {
    const transcript = await SubagentTranscript.create({
      workspaceRoot: workspace,
      sessionId: "session_2",
      toolCallId: "call_2",
      subagentType: "explore",
      prompt: "look",
    });
    const message = imageMessage("hydrate-transcript");
    await transcript.recordMessage(message);
    await transcript.flush();

    const hydrated = await readTranscriptFile(transcript.path, {
      hydrateMedia: true,
      workspaceRoot: workspace,
    });
    expect(hydrated.messages).toEqual([message]);

    const artifactPath = path.join(
      workspace,
      ".mini-agent",
      "artifacts",
      sha256("hydrate-transcript"),
    );
    await writeFile(artifactPath, "corrupt", "utf8");
    await expect(
      readSubagentTranscript(transcript.path, {
        hydrateMedia: true,
        workspaceRoot: workspace,
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch" });
  });

  it("round-trips results, usage, and tool/assistant parts", async () => {
    const transcript = await SubagentTranscript.create({
      workspaceRoot: workspace,
      sessionId: "session_3",
      toolCallId: "call_3",
      subagentType: "reviewer",
      prompt: "review",
    });
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "review" }] },
      {
        role: "assistant",
        parts: [
          { type: "text", text: "reading" },
          {
            type: "tool_call",
            id: "call_read",
            name: "read_file",
            arguments: "{}",
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_read",
            content: "contents",
            isError: false,
            attachments: [
              {
                type: "document",
                source: {
                  type: "url",
                  url: "https://example.test/doc.pdf",
                  mediaType: "application/pdf",
                },
              },
            ],
          },
        ],
      },
    ];
    for (const message of messages) {
      await transcript.recordMessage(message);
    }
    const usage: Usage = { inputTokens: 3, outputTokens: 4, totalTokens: 7 };
    await transcript.recordUsage(usage);
    await transcript.recordResult({
      status: "completed",
      summary: "done",
      findings: ["ok"],
      transcriptPath: transcript.relativePath,
    });
    await transcript.flush();

    const read = await readTranscriptFile(transcript.path);
    expect(read.messages).toEqual(messages);
    expect(read.usage).toEqual(usage);
    expect(read.result).toEqual({
      status: "completed",
      summary: "done",
      findings: ["ok"],
      transcriptPath: transcript.relativePath,
    });
    expect(read.warnings).toEqual([]);
  });

  it("round-trips extended usage and rejects malformed usage records", async () => {
    const transcript = await SubagentTranscript.create({
      workspaceRoot: workspace,
      sessionId: "session_usage",
      toolCallId: "call_usage",
      subagentType: "explore",
      prompt: "measure",
    });
    const usage: Usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 4,
      cacheWriteInputTokens: 2,
      reasoningTokens: 3,
      source: "provider",
    };
    await transcript.recordUsage(usage);
    await transcript.flush();

    const read = await readTranscriptFile(transcript.path);
    expect(read.usage).toEqual(usage);
    expect(read.warnings).toEqual([]);

    const malformedPath = graphNodeTranscriptPath(workspace, "session_bad", {
      planId: "plan_bad",
      nodeId: "node-a",
      attempt: 1,
    });
    await mkdir(path.dirname(malformedPath), { recursive: true });
    await writeFile(
      malformedPath,
      `${[
        JSON.stringify({
          type: "subagent_start",
          subagentType: "explore",
          sessionId: "session_bad",
          prompt: "bad",
          startedAt: "2026-01-01T00:00:00.000Z",
        }),
        JSON.stringify({
          type: "usage",
          usage: { inputTokens: -1, outputTokens: 1, totalTokens: 0 },
        }),
        JSON.stringify({
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        }),
      ].join("\n")}\n`,
    );

    const malformed = await readTranscriptFile(malformedPath);
    expect(malformed.usage).toEqual({
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    });
    expect(malformed.warnings.join("\n")).toMatch(/malformed transcript/i);
  });

  it("tolerates legacy transcripts and skips unknown parts with warnings", async () => {
    const filePath = graphNodeTranscriptPath(workspace, "session_old", {
      planId: "plan_abc",
      nodeId: "node-a",
      attempt: 1,
    });
    await mkdir(path.dirname(filePath), { recursive: true });
    const legacyMessage = imageMessage("legacy-transcript");
    const lines = [
      JSON.stringify({
        type: "subagent_start",
        subagentType: "explore",
        sessionId: "session_old",
        planId: "plan_abc",
        nodeId: "node-a",
        attempt: 1,
        prompt: "old transcript",
        startedAt: "2026-12-19T00:00:00.000Z",
      }),
      JSON.stringify({ type: "message", message: legacyMessage }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          parts: [
            { type: "text", text: "hi" },
            { type: "future_part", text: "future" },
          ],
        },
      }),
      "{not json",
      JSON.stringify({ type: "future_record", value: 1 }),
      JSON.stringify({ type: "future_record", value: 2 }),
    ];
    await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    const read = await readTranscriptFile(filePath);
    expect(read.messages).toEqual([
      legacyMessage,
      { role: "assistant", parts: [{ type: "text", text: "hi" }] },
    ]);
    const warnings = read.warnings.join("\n");
    expect(warnings).toMatch(/malformed transcript record/i);
    expect(warnings).toMatch(/unknown content part type "future_part"/i);
    expect(warnings.match(/future_record/g)).toHaveLength(1);
  });

  it("round-trips reasoning parts and provider metadata through transcripts", async () => {
    const transcript = await SubagentTranscript.create({
      workspaceRoot: workspace,
      sessionId: "session_reasoning",
      toolCallId: "call_reasoning",
      subagentType: "explore",
      prompt: "think",
    });
    const message: Message = {
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "plan",
          summary: "brief",
          providerMetadata: [
            { adapter: "anthropic", model: "claude-test", data: { sig: "s" } },
          ],
        },
        {
          type: "text",
          text: "answer",
          providerMetadata: [
            { adapter: "anthropic", model: "claude-test", data: { kind: "t" } },
          ],
        },
      ],
      providerMetadata: [
        { adapter: "anthropic", model: "claude-test", data: { turn: 1 } },
      ],
    };
    await transcript.recordMessage(message);
    await transcript.flush();

    const raw = await readFile(transcript.path, "utf8");
    expect(raw).toContain('"type":"reasoning"');
    expect(raw).toContain('"providerMetadata"');

    const read = await readTranscriptFile(transcript.path);
    expect(read.messages).toEqual([message]);
    expect(read.warnings).toEqual([]);
  });

  it("skips transcript messages with corrupt or oversize metadata", async () => {
    const filePath = graphNodeTranscriptPath(workspace, "session_bad_meta", {
      planId: "plan_bad_meta",
      nodeId: "node-a",
      attempt: 1,
    });
    await mkdir(path.dirname(filePath), { recursive: true });
    const keep: Message = {
      role: "assistant",
      parts: [{ type: "text", text: "keep" }],
    };
    await writeFile(
      filePath,
      `${[
        JSON.stringify({
          type: "subagent_start",
          subagentType: "explore",
          sessionId: "session_bad_meta",
          prompt: "bad metadata",
          startedAt: "2026-01-01T00:00:00.000Z",
        }),
        JSON.stringify({ type: "message", message: keep }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            parts: [{ type: "text", text: "bad" }],
            providerMetadata: "not-an-array",
          },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            parts: [
              {
                type: "reasoning",
                text: "thinking",
                providerMetadata: [
                  {
                    adapter: "a",
                    model: "m",
                    data: "x".repeat(MAX_PROVIDER_METADATA_ENTRY_BYTES),
                  },
                ],
              },
            ],
          },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const read = await readTranscriptFile(filePath);
    expect(read.messages).toEqual([keep]);
    const malformed = read.warnings.filter((warning) =>
      /malformed transcript message/i.test(warning),
    );
    expect(malformed).toHaveLength(2);
  });
});
