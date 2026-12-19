import type { AgentRunResult, Message } from "@mini-agent/core";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { createRenderer, type RendererIO } from "./render.js";
import { Transcript, transcriptEntriesFromMessages } from "./tui.js";

const BASE64 = Buffer.from("secret-binary-image").toString("base64");

function mediaMessage(): Message {
  return {
    role: "user",
    parts: [
      { type: "text", text: "look at this" },
      {
        type: "image",
        source: {
          type: "inline",
          base64: BASE64,
          mediaType: "image/png",
          bytes: Buffer.byteLength("secret-binary-image"),
        },
      },
    ],
  };
}

function captureIO(): {
  io: RendererIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe("TUI media rendering", () => {
  it("renders safe media placeholders without base64 or raw bytes", () => {
    const entries = transcriptEntriesFromMessages([
      mediaMessage(),
      {
        role: "assistant",
        parts: [
          {
            type: "image",
            source: {
              type: "artifact",
              sha256: "a".repeat(64),
              mediaType: "image/png",
              bytes: 12,
            },
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "done",
            isError: false,
            attachments: [
              {
                type: "audio",
                source: {
                  type: "inline",
                  base64: Buffer.from("wave").toString("base64"),
                  mediaType: "audio/wav",
                  bytes: 4,
                },
              },
            ],
          },
        ],
      },
    ]);

    const rendered = entries.map((entry) => entry.text).join("\n");
    expect(rendered).toContain("look at this");
    expect(rendered).toContain(
      `[image image/png ${Buffer.byteLength("secret-binary-image")} bytes]`,
    );
    expect(rendered).toContain("[image image/png 12 bytes]");
    expect(rendered).toContain("[audio audio/wav 4 bytes]");
    expect(rendered).not.toContain(BASE64);
    expect(rendered).not.toContain(Buffer.from("wave").toString("base64"));

    const frame = render(<Transcript entries={entries} />).lastFrame();
    expect(frame).toContain("[image image/png");
    expect(frame).not.toContain(BASE64);
  });

  it("text, json, and stream-json outputs never emit media base64", () => {
    const result: AgentRunResult = {
      messages: [mediaMessage()],
      reason: "completed",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    };

    for (const format of ["text", "json", "stream-json"] as const) {
      const output = captureIO();
      const renderer = createRenderer(format, output.io);
      renderer.event({ type: "text_delta", text: "answer" });
      renderer.finish(result, "session_1", "/tmp/session.jsonl");
      const combined = `${output.stdout()}\n${output.stderr()}`;
      expect(combined).not.toContain(BASE64);
      expect(combined).not.toContain("secret-binary-image");
    }

    const jsonOutput = captureIO();
    const jsonRenderer = createRenderer("json", jsonOutput.io);
    jsonRenderer.event({ type: "text_delta", text: "answer" });
    jsonRenderer.finish(result);
    expect(JSON.parse(jsonOutput.stdout())).toMatchObject({ text: "answer" });
  });
});
