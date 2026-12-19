import { type Citation, MAX_CITATION_DISPLAY_LENGTH } from "@mini-agent/core";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import {
  appendAssistantText,
  appendCitationEntries,
  formatCitationSummary,
  Transcript,
  transcriptEntriesFromMessages,
} from "./tui.js";

function allocator(): () => number {
  let id = 1;
  return () => id++;
}

describe("TUI citation rendering", () => {
  it("shows bounded plain-text summaries with controls stripped and URLs sanitized", () => {
    const citation = {
      url: "https://user:secret@example.test/article?token=hidden#fragment",
      title: "\u001b[31mExample title\u001b[0m\nsecond line",
      quote: "quoted\u0007 text",
      startIndex: 0,
      endIndex: 4,
    } as unknown as Citation;

    const entries = transcriptEntriesFromMessages([
      {
        role: "assistant",
        parts: [{ type: "text", text: "answer", citations: [citation] }],
      },
    ]);

    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry?.kind).toBe("assistant");
    expect(entry?.text).toContain("answer");
    expect(entry?.text).toContain("Example title");
    expect(entry?.text).toContain("https://example.test/article");
    expect(entry?.text).not.toContain("\u001b");
    expect(entry?.text).not.toContain("secret");
    expect(entry?.text).not.toContain("token=hidden");
    expect(entry?.text).not.toContain("#fragment");
    expect(entry?.text).not.toContain("\u0007");

    const frame = render(<Transcript entries={entries} />).lastFrame();
    expect(frame).toContain("answer");
    expect(frame).toContain("Example title");
    expect(frame).toContain("https://example.test/article");
    expect(frame).not.toContain("\u001b");
    expect(frame).not.toContain("token=hidden");
  });

  it("redacts unsafe URL schemes and bounds displayed summary length", () => {
    expect(
      formatCitationSummary({
        url: "javascript:alert(1)",
        title: "Unsafe",
      }),
    ).not.toContain("javascript:");
    expect(
      formatCitationSummary({ url: "data:text/html,<script>" }),
    ).not.toContain("data:");

    const summary = formatCitationSummary({
      title: "x".repeat(10_000),
      url: `https://example.test/${"a".repeat(10_000)}`,
      quote: "q".repeat(10_000),
    });
    expect(summary.length).toBeLessThanOrEqual(MAX_CITATION_DISPLAY_LENGTH);
    expect(summary).toContain("[citation]");
  });

  it("represents streamed citations once and matches a transcript rebuild", () => {
    const citation: Citation = {
      url: "https://example.test/source",
      title: "Source",
      startIndex: 0,
      endIndex: 6,
    };
    const allocate = allocator();

    let entries = appendCitationEntries([], [citation], allocate);
    entries = appendAssistantText(entries, "answer", allocate);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("assistant");
    expect(entries[0]?.text).toContain("answer");
    expect(entries[0]?.text).toContain("Source");
    expect(entries[0]?.text.match(/Source/g)).toHaveLength(1);

    const rebuilt = transcriptEntriesFromMessages([
      {
        role: "assistant",
        parts: [{ type: "text", text: "answer", citations: [citation] }],
      },
    ]);
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0]?.text).toBe(entries[0]?.text);

    // A later text delta keeps the citation suffix intact rather than
    // duplicating or merging it into the answer text.
    let textThenCitation = appendAssistantText([], "first ", allocate);
    textThenCitation = appendCitationEntries(
      textThenCitation,
      [citation],
      allocate,
    );
    textThenCitation = appendAssistantText(
      textThenCitation,
      "second",
      allocate,
    );
    expect(textThenCitation).toHaveLength(1);
    expect(textThenCitation[0]?.text).toContain("first second");
    expect(textThenCitation[0]?.text.match(/Source/g)).toHaveLength(1);
  });
});
