import { FakeProvider } from "@mini-agent/providers";
import { describe, expect, it } from "vitest";
import {
  COMPACTION_PROMPT_VERSION,
  Compaction,
  type CompactionSummary,
  composeCompactedSystem,
  DEFAULT_COMPACTION_THRESHOLD,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_KEEP_MESSAGES,
  keepBoundary,
  splitCompactedSystem,
} from "./compaction.js";
import { CompactionError } from "./errors.js";
import type { Message } from "./types.js";

const summary: CompactionSummary = {
  goal: "finish the feature",
  decisions: ["keep it additive"],
  files: ["packages/core/src/loop.ts"],
  pending: ["write tests"],
  errors: [],
};

const summaryJson = JSON.stringify(summary);

function textMessage(role: "user" | "assistant", text: string): Message {
  return { role, parts: [{ type: "text", text }] };
}

function manyMessages(count: number, text = "ok"): Message[] {
  return Array.from({ length: count }, () => textMessage("user", text));
}

function makeCompaction(
  provider: FakeProvider,
  overrides: Partial<ConstructorParameters<typeof Compaction>[0]> = {},
): Compaction {
  return new Compaction({
    provider,
    model: "compact-model",
    contextWindow: 1000,
    threshold: 0.8,
    keepMessages: 6,
    ...overrides,
  });
}

describe("Compaction", () => {
  it("uses documented defaults when no tuning is provided", () => {
    const compaction = new Compaction({
      provider: new FakeProvider([]),
      model: "compact-model",
    });

    expect(compaction.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(DEFAULT_CONTEXT_WINDOW).toBe(128_000);
    expect(compaction.threshold).toBe(DEFAULT_COMPACTION_THRESHOLD);
    expect(DEFAULT_COMPACTION_THRESHOLD).toBe(0.8);
    expect(compaction.keepMessages).toBe(DEFAULT_KEEP_MESSAGES);
    expect(DEFAULT_KEEP_MESSAGES).toBe(6);
  });

  it("derives a copy for a new context window and keeps the other tuning", () => {
    const compaction = makeCompaction(new FakeProvider([]));

    const next = compaction.withContextWindow(2_000);

    expect(next).not.toBe(compaction);
    expect(next.contextWindow).toBe(2_000);
    expect(next.threshold).toBe(compaction.threshold);
    expect(next.keepMessages).toBe(compaction.keepMessages);
    expect(compaction.contextWindow).toBe(1_000);
  });

  it("triggers from the latest provider input-token usage", () => {
    const compaction = makeCompaction(new FakeProvider([]));
    const messages = manyMessages(10);

    expect(
      compaction.shouldCompact({
        messages,
        system: "system",
        lastInputTokens: 800,
      }),
    ).toBe(true);
    expect(
      compaction.shouldCompact({
        messages,
        system: "system",
        lastInputTokens: 799,
      }),
    ).toBe(false);
  });

  it("prefers provider usage over the character estimate", () => {
    const compaction = makeCompaction(new FakeProvider([]));
    const messages = manyMessages(10, "x".repeat(4000));

    expect(
      compaction.shouldCompact({ messages, system: "", lastInputTokens: 10 }),
    ).toBe(false);
  });

  it("falls back to a character estimate without usage", () => {
    const compaction = makeCompaction(new FakeProvider([]), {
      contextWindow: 100,
      threshold: 0.5,
    });

    expect(
      compaction.shouldCompact({
        messages: manyMessages(8, "x".repeat(50)),
        system: "",
      }),
    ).toBe(true);
    expect(
      compaction.shouldCompact({ messages: manyMessages(8, "ok"), system: "" }),
    ).toBe(false);
  });

  it("does not trigger when there is nothing older than the kept window", () => {
    const compaction = makeCompaction(new FakeProvider([]));

    expect(
      compaction.shouldCompact({
        messages: manyMessages(6, "x".repeat(4000)),
        system: "",
      }),
    ).toBe(false);
  });

  it("moves the keep boundary so a tool call stays with its result", () => {
    const messages: Message[] = [
      textMessage("user", "0"),
      textMessage("assistant", "1"),
      textMessage("user", "2"),
      textMessage("assistant", "3"),
      {
        role: "assistant",
        parts: [
          { type: "tool_call", id: "call_1", name: "echo", arguments: "{}" },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "echo:ok",
            isError: false,
          },
        ],
      },
      textMessage("user", "4"),
    ];

    expect(keepBoundary(messages, 2)).toBe(4);
    expect(messages.slice(keepBoundary(messages, 2))).toEqual(
      messages.slice(4),
    );
  });

  it("summarizes covered messages through the compact role and keeps the tail", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });
    const messages: Message[] = [
      textMessage("user", "0"),
      textMessage("assistant", "1"),
      textMessage("user", "2"),
      textMessage("assistant", "3"),
      {
        role: "assistant",
        parts: [
          { type: "tool_call", id: "call_1", name: "echo", arguments: "{}" },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "echo:ok",
            isError: false,
          },
        ],
      },
      textMessage("user", "4"),
    ];

    const result = await compaction.compact({
      messages,
      system: "base system",
    });

    expect(result.summary).toEqual(summary);
    expect(result.coveredCount).toBe(4);
    expect(result.keptMessages).toEqual(messages.slice(4));
    expect(result.promptVersion).toBe(COMPACTION_PROMPT_VERSION);
    expect(result.keptMessages[0]?.parts[0]).toMatchObject({
      type: "tool_call",
      id: "call_1",
    });
    expect(result.keptMessages[1]?.role).toBe("tool");

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.model).toBe("compact-model");
    expect(provider.requests[0]?.tools).toEqual([]);
    expect(provider.requests[0]?.system).toContain(
      `Compaction summary prompt (v${COMPACTION_PROMPT_VERSION})`,
    );
    expect(provider.requests[0]?.messages[0]?.parts[0]).toMatchObject({
      type: "text",
    });
  });

  it("accepts a fenced JSON summary", async () => {
    const provider = new FakeProvider([
      { text: `\`\`\`json\n${summaryJson}\n\`\`\`` },
    ]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });

    const result = await compaction.compact({
      messages: manyMessages(4),
    });

    expect(result.summary).toEqual(summary);
  });

  it("aborts with a clear error when the summary is not JSON", async () => {
    const provider = new FakeProvider([{ text: "not json" }]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });

    await expect(
      compaction.compact({ messages: manyMessages(4) }),
    ).rejects.toThrow(CompactionError);
    await expect(
      makeCompaction(new FakeProvider([{ text: "not json" }]), {
        keepMessages: 2,
      }).compact({ messages: manyMessages(4) }),
    ).rejects.toThrow(/not valid JSON/);
  });

  it("aborts with a clear error when the summary fails the schema", async () => {
    const provider = new FakeProvider([
      { text: JSON.stringify({ goal: "only a goal" }) },
    ]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });

    await expect(
      compaction.compact({ messages: manyMessages(4) }),
    ).rejects.toThrow(/failed validation/);
  });

  it("aborts with a clear error when the summary response is empty", async () => {
    const provider = new FakeProvider([{ text: "" }]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });

    await expect(
      compaction.compact({ messages: manyMessages(4) }),
    ).rejects.toThrow(/contained no text/);
  });

  it("returns the summary usage from the provider", async () => {
    const usage = {
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
    };
    const provider = new FakeProvider([{ text: summaryJson, usage }]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });

    const result = await compaction.compact({
      messages: manyMessages(4),
    });

    expect(result.usage).toEqual(usage);
  });

  it("labels estimated summary usage when the provider reports none", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });

    const result = await compaction.compact({
      messages: manyMessages(4),
    });

    expect(result.usage.source).toBe("estimated");
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    expect(result.usage.totalTokens).toBeGreaterThan(0);
  });

  it("injects the summary into the system prompt", () => {
    const composed = composeCompactedSystem("base instructions", summary);

    expect(composed).toContain("base instructions");
    expect(composed).toContain("Compaction summary");
    expect(composed).toContain(summary.goal);
    expect(composed).toContain("keep it additive");
    expect(composed).toContain("packages/core/src/loop.ts");
    expect(composed).toContain("write tests");
  });

  it("replaces an earlier compaction summary instead of appending another", () => {
    const first = composeCompactedSystem("base instructions", summary);
    const next: CompactionSummary = {
      ...summary,
      goal: "continue from the compacted context",
    };
    const composed = composeCompactedSystem(first, next);

    expect(composed.match(/## Compaction summary/g)).toHaveLength(1);
    expect(composed).toContain("base instructions");
    expect(composed).toContain("continue from the compacted context");
    expect(composed).not.toContain("finish the feature");
  });

  it("splits the base prompt from an existing compaction summary", () => {
    expect(splitCompactedSystem("base instructions")).toEqual({
      base: "base instructions",
    });
    expect(splitCompactedSystem(undefined)).toEqual({ base: "" });

    const composed = composeCompactedSystem("base instructions", summary);
    const split = splitCompactedSystem(composed);

    expect(split.base).toBe("base instructions");
    expect(split.summary).toContain("## Compaction summary");
    expect(split.summary).toContain(summary.goal);
  });
});
