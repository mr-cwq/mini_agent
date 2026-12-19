import { describe, expect, it } from "vitest";
import {
  MAX_CITATION_QUOTE_LENGTH,
  MAX_CITATION_TITLE_LENGTH,
  MAX_CITATION_URL_LENGTH,
  MAX_CITATIONS_PER_MESSAGE,
  MAX_MEDIA_ITEM_BYTES,
  MAX_MESSAGE_MEDIA_BYTES,
} from "./limits.js";
import {
  citationSchema,
  contentPartSchema,
  mediaSourceSchema,
  messageSchema,
  parsePersistedMessage,
  textPartSchema,
} from "./provider-schemas.js";
import type { Message } from "./types.js";

const PNG_BASE64 = Buffer.from("png-bytes").toString("base64");
const PNG_BYTES = Buffer.byteLength("png-bytes", "utf8");
const PDF_BASE64 = Buffer.from("%PDF-1.4").toString("base64");
const PDF_BYTES = Buffer.byteLength("%PDF-1.4", "utf8");
const WAV_BASE64 = Buffer.from("RIFF").toString("base64");
const WAV_BYTES = 4;

function imageInlinePart() {
  return {
    type: "image" as const,
    source: {
      type: "inline" as const,
      base64: PNG_BASE64,
      mediaType: "image/png",
      bytes: PNG_BYTES,
    },
  };
}

describe("content schemas", () => {
  it("keeps existing text and tool parts unchanged", () => {
    const message = {
      role: "assistant",
      parts: [
        { type: "text", text: "hello" },
        { type: "tool_call", id: "call_1", name: "read_file", arguments: "{}" },
        {
          type: "tool_result",
          toolCallId: "call_1",
          content: "contents",
          isError: false,
        },
      ],
    };

    expect(messageSchema.parse(message)).toEqual(message);
  });

  it("parses image, document, and audio parts with every media source", () => {
    const parts = [
      imageInlinePart(),
      {
        type: "image",
        source: {
          type: "artifact",
          sha256: "a".repeat(64),
          mediaType: "image/png",
          bytes: 12,
        },
      },
      {
        type: "document",
        source: { type: "url", url: "https://example.test/doc.pdf" },
      },
      {
        type: "document",
        source: {
          type: "url",
          url: "https://example.test/doc.pdf",
          mediaType: "application/pdf",
        },
      },
      {
        type: "audio",
        source: { type: "fileId", fileId: "file_123" },
      },
      {
        type: "audio",
        source: {
          type: "fileId",
          fileId: "file_123",
          mediaType: "audio/wav",
        },
      },
    ];

    for (const part of parts) {
      expect(contentPartSchema.parse(part)).toEqual(part);
    }
  });

  it("accepts data as an inline base64 alias and normalizes to base64", () => {
    const parsed = mediaSourceSchema.parse({
      type: "inline",
      data: PNG_BASE64,
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });

    expect(parsed).toEqual({
      type: "inline",
      base64: PNG_BASE64,
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
  });

  it("allows media-only attachments on tool results", () => {
    const toolResult = {
      type: "tool_result",
      toolCallId: "call_1",
      content: "read attachment",
      isError: false,
      attachments: [
        imageInlinePart(),
        {
          type: "document",
          source: {
            type: "inline",
            base64: PDF_BASE64,
            mediaType: "application/pdf",
            bytes: PDF_BYTES,
          },
        },
      ],
    };

    expect(contentPartSchema.parse(toolResult)).toEqual(toolResult);
  });

  it("rejects non-media tool result attachments", () => {
    expect(
      contentPartSchema.safeParse({
        type: "tool_result",
        toolCallId: "call_1",
        content: "x",
        isError: false,
        attachments: [{ type: "text", text: "not media" }],
      }).success,
    ).toBe(false);
  });

  it("ignores unknown fields in known parts", () => {
    expect(
      contentPartSchema.parse({
        type: "text",
        text: "hello",
        futureField: true,
      }),
    ).toEqual({ type: "text", text: "hello" });
  });

  it("rejects malformed known parts and invalid media sources", () => {
    const invalidParts = [
      { type: "text", text: 42 },
      { type: "tool_call", id: "call_1", name: "read_file" },
      { type: "image" },
      {
        type: "image",
        source: {
          type: "inline",
          base64: "not base64!",
          mediaType: "image/png",
          bytes: 4,
        },
      },
      {
        type: "image",
        source: {
          type: "inline",
          base64: PNG_BASE64,
          mediaType: "image/png",
          bytes: PNG_BYTES + 1,
        },
      },
      {
        type: "image",
        source: {
          type: "artifact",
          sha256: "not-a-hash",
          mediaType: "image/png",
          bytes: PNG_BYTES,
        },
      },
      {
        type: "image",
        source: { type: "url", url: "", mediaType: "image/png" },
      },
      {
        type: "audio",
        source: { type: "fileId", fileId: "" },
      },
    ];

    for (const part of invalidParts) {
      expect(contentPartSchema.safeParse(part).success).toBe(false);
    }
  });

  it("enforces the per-item media cap", () => {
    const oversized = {
      type: "image",
      source: {
        type: "artifact",
        sha256: "b".repeat(64),
        mediaType: "image/png",
        bytes: MAX_MEDIA_ITEM_BYTES + 1,
      },
    };
    expect(contentPartSchema.safeParse(oversized).success).toBe(false);

    const validBoundary = {
      type: "image",
      source: {
        type: "artifact",
        sha256: "c".repeat(64),
        mediaType: "image/png",
        bytes: MAX_MEDIA_ITEM_BYTES,
      },
    };
    expect(contentPartSchema.safeParse(validBoundary).success).toBe(true);
  });

  it("enforces the per-message media cap across parts and attachments", () => {
    const half = MAX_MEDIA_ITEM_BYTES;
    const part = (shaChar: string): Message["parts"][number] => ({
      type: "image",
      source: {
        type: "artifact",
        sha256: shaChar.repeat(64),
        mediaType: "image/png",
        bytes: half,
      },
    });
    const atCap: Message = {
      role: "user",
      parts: [part("d"), part("e")],
    };
    expect(messageSchema.safeParse(atCap).success).toBe(true);

    const overCap: Message = {
      role: "user",
      parts: [part("d"), part("e"), part("f")],
    };
    expect(
      overCap.parts.reduce(
        (sum, p) =>
          sum +
          (p.type === "image"
            ? ((p.source as { bytes?: number }).bytes ?? 0)
            : 0),
        0,
      ),
    ).toBeGreaterThan(MAX_MESSAGE_MEDIA_BYTES);
    expect(messageSchema.safeParse(overCap).success).toBe(false);

    const attachmentOverCap: Message = {
      role: "tool",
      parts: [
        {
          type: "tool_result",
          toolCallId: "call_1",
          content: "ok",
          isError: false,
          attachments: [
            {
              type: "document",
              source: {
                type: "artifact",
                sha256: "1".repeat(64),
                mediaType: "application/pdf",
                bytes: half,
              },
            },
            {
              type: "audio",
              source: {
                type: "artifact",
                sha256: "2".repeat(64),
                mediaType: "audio/wav",
                bytes: half,
              },
            },
          ],
        },
      ],
    };
    expect(messageSchema.safeParse(attachmentOverCap).success).toBe(true);

    const extra = structuredClone(attachmentOverCap);
    const toolResult = extra.parts[0];
    if (toolResult?.type === "tool_result") {
      toolResult.attachments?.push(imageInlinePart());
    }
    expect(messageSchema.safeParse(extra).success).toBe(false);
  });

  it("skips unknown part types with warnings while keeping known parts", () => {
    const result = parsePersistedMessage({
      role: "user",
      parts: [
        { type: "text", text: "look" },
        { type: "reasoning", text: "future part" },
        imageInlinePart(),
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.skippedPartTypes).toEqual(["reasoning"]);
    expect(result.message).toEqual({
      role: "user",
      parts: [
        { type: "text", text: "look" },
        {
          type: "image",
          source: {
            type: "inline",
            base64: PNG_BASE64,
            mediaType: "image/png",
            bytes: PNG_BYTES,
          },
        },
      ],
    });
  });

  it("skips prototype-like unknown part types without throwing", () => {
    const result = parsePersistedMessage({
      role: "user",
      parts: [
        { type: "constructor" },
        { type: "__proto__" },
        { type: "text", text: "still here" },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.skippedPartTypes).toEqual(["constructor", "__proto__"]);
    expect(result.message?.parts).toEqual([
      { type: "text", text: "still here" },
    ]);
  });

  it("rejects trailing-control-character padding in hashes, types, and base64", () => {
    expect(
      contentPartSchema.safeParse({
        type: "image",
        source: {
          type: "artifact",
          sha256: `${"a".repeat(64)}\n`,
          mediaType: "image/png",
          bytes: 1,
        },
      }).success,
    ).toBe(false);
    expect(
      contentPartSchema.safeParse({
        type: "image",
        source: {
          type: "inline",
          base64: `${PNG_BASE64}\n`,
          mediaType: "image/png",
          bytes: PNG_BYTES,
        },
      }).success,
    ).toBe(false);
    expect(
      contentPartSchema.safeParse({
        type: "image",
        source: {
          type: "artifact",
          sha256: "a".repeat(64),
          mediaType: "image/png\n",
          bytes: 1,
        },
      }).success,
    ).toBe(false);
  });

  it("fails closed for malformed known parts and malformed messages", () => {
    expect(
      parsePersistedMessage({
        role: "user",
        parts: [
          { type: "text", text: "ok" },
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
      }).ok,
    ).toBe(false);
    expect(parsePersistedMessage({ role: "user", parts: "nope" }).ok).toBe(
      false,
    );
    expect(parsePersistedMessage({ role: "user", parts: [42] }).ok).toBe(false);
    expect(parsePersistedMessage(null).ok).toBe(false);
  });

  it("accepts valid WAV inline audio", () => {
    expect(
      contentPartSchema.safeParse({
        type: "audio",
        source: {
          type: "inline",
          base64: WAV_BASE64,
          mediaType: "audio/wav",
          bytes: WAV_BYTES,
        },
      }).success,
    ).toBe(true);
  });
});

describe("citation schemas", () => {
  it("parses source-level and offset citations with Unicode code-point offsets", () => {
    const citation = {
      url: "https://example.test/article",
      title: "Example",
      quote: "A quote",
      startIndex: 2,
      endIndex: 9,
    };
    expect(citationSchema.parse(citation)).toEqual(citation);
    expect(citationSchema.parse({ url: "https://example.test" })).toEqual({
      url: "https://example.test",
    });
    expect(citationSchema.parse({ startIndex: 0 })).toEqual({ startIndex: 0 });
    expect(citationSchema.parse({ endIndex: 0 })).toEqual({ endIndex: 0 });
    // Offsets are code-point positions, including values beyond BMP text.
    expect(citationSchema.parse({ startIndex: 1, endIndex: 2 })).toEqual({
      startIndex: 1,
      endIndex: 2,
    });
  });

  it("ignores unknown citation fields", () => {
    expect(
      citationSchema.parse({
        url: "https://example.test",
        futureField: "ignored",
      }),
    ).toEqual({ url: "https://example.test" });
  });

  it("rejects invalid offsets and inverted ranges", () => {
    const invalid = [
      { startIndex: -1 },
      { endIndex: -1 },
      { startIndex: 1.5 },
      { endIndex: 0.25 },
      { startIndex: Number.MAX_SAFE_INTEGER + 1 },
      { endIndex: Number.POSITIVE_INFINITY },
      { startIndex: Number.NaN },
      { startIndex: "1" },
      { startIndex: 5, endIndex: 4 },
    ];
    for (const value of invalid) {
      expect(citationSchema.safeParse(value).success).toBe(false);
    }
  });

  it("bounds printable citation strings and rejects terminal controls", () => {
    const bounds: Array<[string, number]> = [
      ["url", MAX_CITATION_URL_LENGTH],
      ["title", MAX_CITATION_TITLE_LENGTH],
      ["quote", MAX_CITATION_QUOTE_LENGTH],
    ];
    for (const [field, max] of bounds) {
      expect(
        citationSchema.safeParse({ [field]: "a".repeat(max) }).success,
      ).toBe(true);
      expect(
        citationSchema.safeParse({ [field]: "a".repeat(max + 1) }).success,
      ).toBe(false);
      expect(citationSchema.safeParse({ [field]: "" }).success).toBe(false);
      for (const control of [
        "\u001b[31mred\u001b[0m",
        "line\nbreak",
        "tab\there",
        "del\u007f",
        "c1\u0085",
      ]) {
        expect(citationSchema.safeParse({ [field]: control }).success).toBe(
          false,
        );
      }
    }
  });

  it("round-trips citations on text parts and caps citations per message", () => {
    const citation = {
      url: "https://example.test",
      title: "Example",
      startIndex: 0,
      endIndex: 2,
    };
    const textPart = {
      type: "text" as const,
      text: "answer",
      citations: [citation],
    };
    expect(textPartSchema.parse(textPart)).toEqual(textPart);

    const atCap: Message = {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "answer",
          citations: Array.from({ length: MAX_CITATIONS_PER_MESSAGE }, () => ({
            url: "https://example.test",
          })),
        },
      ],
    };
    expect(messageSchema.safeParse(atCap).success).toBe(true);

    const overSinglePart: Message = {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "answer",
          citations: Array.from(
            { length: MAX_CITATIONS_PER_MESSAGE + 1 },
            () => ({ url: "https://example.test" }),
          ),
        },
      ],
    };
    expect(messageSchema.safeParse(overSinglePart).success).toBe(false);

    const half = Math.floor(MAX_CITATIONS_PER_MESSAGE / 2);
    const split = (first: number, second: number): Message => ({
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "one",
          citations: Array.from({ length: first }, () => ({
            title: "One",
          })),
        },
        {
          type: "text",
          text: "two",
          citations: Array.from({ length: second }, () => ({
            title: "Two",
          })),
        },
      ],
    });
    expect(
      messageSchema.safeParse(split(half, MAX_CITATIONS_PER_MESSAGE - half))
        .success,
    ).toBe(true);
    expect(
      messageSchema.safeParse(split(half, MAX_CITATIONS_PER_MESSAGE - half + 1))
        .success,
    ).toBe(false);
  });

  it("fails closed for malformed or oversize persisted citation messages", () => {
    const malformed = parsePersistedMessage({
      role: "assistant",
      parts: [
        { type: "text", text: "ok" },
        {
          type: "text",
          text: "bad",
          citations: [
            { url: "https://example.test", startIndex: 3, endIndex: 2 },
          ],
        },
      ],
    });
    expect(malformed.ok).toBe(false);

    const oversize = parsePersistedMessage({
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "bad",
          citations: Array.from(
            { length: MAX_CITATIONS_PER_MESSAGE + 1 },
            () => ({ url: "https://example.test" }),
          ),
        },
      ],
    });
    expect(oversize.ok).toBe(false);

    const legacy = parsePersistedMessage({
      role: "assistant",
      parts: [{ type: "text", text: "legacy" }],
    });
    expect(legacy.ok).toBe(true);
    expect(legacy.message).toEqual({
      role: "assistant",
      parts: [{ type: "text", text: "legacy" }],
    });
  });
});
