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
  estimateContextTokens,
  keepBoundary,
  MEDIA_TOKEN_ESTIMATES,
  splitCompactedSystem,
} from "./compaction.js";
import { CompactionError } from "./errors.js";
import type { ProviderEvent } from "./events.js";
import type { LLMProvider, ProviderRequest } from "./provider.js";
import type {
  AudioPart,
  DocumentPart,
  ImagePart,
  Message,
  ProviderMetadataEntry,
} from "./types.js";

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
  provider: LLMProvider,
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

class NamedFakeProvider implements LLMProvider {
  readonly requests: ProviderRequest[] = [];
  private readonly inner: FakeProvider;

  constructor(
    readonly name: string,
    turns: ConstructorParameters<typeof FakeProvider>[0],
  ) {
    this.inner = new FakeProvider(turns);
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    yield* this.inner.stream(request);
  }
}

class PreparingNamedFakeProvider implements LLMProvider {
  readonly requests: ProviderRequest[] = [];
  readonly preparedRequests: ProviderRequest[] = [];
  private readonly inner: FakeProvider;

  constructor(
    readonly name: string,
    turns: ConstructorParameters<typeof FakeProvider>[0],
    private readonly prepare: (request: ProviderRequest) => ProviderRequest,
  ) {
    this.inner = new FakeProvider(turns);
  }

  prepareRequest(request: ProviderRequest): ProviderRequest {
    this.preparedRequests.push(request);
    return this.prepare(request);
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    yield* this.inner.stream(request);
  }
}

function metadataEntry(
  adapter: string,
  model: string,
  marker: string,
): ProviderMetadataEntry {
  return { adapter, model, connection: adapter, data: { marker } };
}

function inlineSource(
  mediaType: string,
  payload: string,
): ImagePart["source"] & DocumentPart["source"] & AudioPart["source"] {
  return {
    type: "inline",
    base64: Buffer.from(payload, "utf8").toString("base64"),
    mediaType,
    bytes: Buffer.byteLength(payload, "utf8"),
  };
}

function compactRequestText(provider: LLMProvider): string {
  const request =
    provider instanceof FakeProvider
      ? provider.requests[0]
      : provider instanceof NamedFakeProvider
        ? provider.requests[0]
        : undefined;
  const part = request?.messages[0]?.parts[0];
  if (part?.type !== "text") {
    throw new Error("expected a text compaction request transcript");
  }
  return part.text;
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

  it("serializes only portable text and media placeholders for the compact model", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, { keepMessages: 1 });
    const imageBase64 = Buffer.from("png-bytes", "utf8").toString("base64");
    const documentBase64 = Buffer.from("pdf-bytes", "utf8").toString("base64");
    const audioBase64 = Buffer.from("wav-bytes", "utf8").toString("base64");
    const matching = (marker: string) =>
      metadataEntry("fake", "compact-model", marker);
    const foreign = (marker: string) =>
      metadataEntry("other-adapter", "other-model", marker);

    const messages: Message[] = [
      {
        role: "user",
        providerMetadata: [
          matching("message-meta-secret"),
          foreign("foreign-message-meta-secret"),
        ],
        parts: [
          {
            type: "text",
            text: "user question about docs",
            citations: [
              {
                url: "https://secret.example/citation-url",
                title: "Secret citation title",
                quote: "Secret quote text",
                startIndex: 0,
                endIndex: 4,
              },
            ],
            providerMetadata: [
              matching("part-meta-secret"),
              foreign("foreign-part-meta-secret"),
            ],
          },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [matching("assistant-message-meta-secret")],
        parts: [
          {
            type: "reasoning",
            text: "private reasoning text",
            summary: "private reasoning summary",
            providerMetadata: [matching("reasoning-meta-secret")],
          },
          {
            type: "text",
            text: "assistant answer",
            citations: [
              {
                url: "https://citation.example/source",
                title: "Citation Title",
                quote: "Citation Quote",
              },
            ],
          },
        ],
      },
      {
        role: "user",
        providerMetadata: [matching("media-message-meta-secret")],
        parts: [
          { type: "text", text: "look at these" },
          {
            type: "image",
            source: {
              type: "inline",
              base64: imageBase64,
              mediaType: "image/png",
              bytes: 9,
            },
            providerMetadata: [matching("image-meta-secret")],
          },
          {
            type: "document",
            source: {
              type: "inline",
              base64: documentBase64,
              mediaType: "application/pdf",
              bytes: 9,
            },
          },
          {
            type: "audio",
            source: {
              type: "inline",
              base64: audioBase64,
              mediaType: "audio/wav",
              bytes: 9,
            },
          },
          {
            type: "image",
            source: {
              type: "url",
              url: "https://media.example/secret-image.png?token=secret-token",
              mediaType: "image/png",
            },
          },
          {
            type: "document",
            source: {
              type: "fileId",
              fileId: "file-secret-id",
              mediaType: "application/pdf",
            },
          },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [matching("tool-call-message-meta-secret")],
        parts: [
          { type: "text", text: "calling tool" },
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: '{"path":"src/app.ts"}',
            providerMetadata: [matching("tool-call-meta-secret")],
          },
        ],
      },
      {
        role: "tool",
        providerMetadata: [matching("tool-message-meta-secret")],
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "tool output text",
            isError: false,
            attachments: [
              {
                type: "image",
                source: {
                  type: "inline",
                  base64: imageBase64,
                  mediaType: "image/png",
                  bytes: 9,
                },
                providerMetadata: [matching("attachment-meta-secret")],
              },
            ],
            providerMetadata: [matching("tool-result-meta-secret")],
          },
        ],
      },
      textMessage("user", "latest message"),
    ];

    const result = await compaction.compact({ messages });
    const text = compactRequestText(provider);

    expect(result.coveredCount).toBe(5);
    expect(text).toContain("USER:\nuser question about docs");
    expect(text).toContain("ASSISTANT:\nassistant answer");
    expect(text).toContain("calling tool");
    expect(text).toContain('[tool_call read_file {"path":"src/app.ts"}]');
    expect(text).toContain("[image image/png 9 bytes]");
    expect(text).toContain("[document application/pdf 9 bytes]");
    expect(text).toContain("[audio audio/wav 9 bytes]");
    expect(text).toContain("[image image/png]");
    expect(text).toContain("[document application/pdf]");
    expect(text).toContain(
      "[tool_result call_1] tool output text [image image/png 9 bytes]",
    );
    expect(text.match(/\[image image\/png 9 bytes\]/g)).toHaveLength(2);
    expect(text.indexOf("[tool_call read_file")).toBeLessThan(
      text.indexOf("[tool_result call_1]"),
    );

    const forbidden = [
      "private reasoning text",
      "private reasoning summary",
      imageBase64,
      documentBase64,
      audioBase64,
      "https://secret.example/citation-url",
      "Secret citation title",
      "Secret quote text",
      "https://citation.example/source",
      "Citation Title",
      "Citation Quote",
      "https://media.example/secret-image.png",
      "secret-token",
      "file-secret-id",
      "message-meta-secret",
      "foreign-message-meta-secret",
      "part-meta-secret",
      "foreign-part-meta-secret",
      "reasoning-meta-secret",
      "assistant-message-meta-secret",
      "image-meta-secret",
      "media-message-meta-secret",
      "tool-call-meta-secret",
      "tool-call-message-meta-secret",
      "attachment-meta-secret",
      "tool-result-meta-secret",
      "tool-message-meta-secret",
    ];
    for (const secret of forbidden) {
      expect(text).not.toContain(secret);
    }
  });

  it("omits reasoning-only parts and messages from the compaction transcript", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, { keepMessages: 1 });
    const messages: Message[] = [
      textMessage("user", "first"),
      {
        role: "assistant",
        parts: [{ type: "reasoning", text: "only reasoning" }],
      },
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "hidden reasoning" },
          { type: "text", text: "visible answer" },
        ],
      },
      textMessage("user", "latest"),
    ];

    await compaction.compact({ messages });
    const text = compactRequestText(provider);

    expect(text).toContain(
      "Conversation to compact:\nUSER:\nfirst\n\nASSISTANT:\nvisible answer",
    );
    expect(text).not.toContain("only reasoning");
    expect(text).not.toContain("hidden reasoning");
    expect(text).not.toContain("ASSISTANT:\n\n");
  });

  it("keeps legacy text and tool messages unchanged", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, { keepMessages: 2 });
    const messages: Message[] = [
      textMessage("user", "old"),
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
            content: "ok",
            isError: false,
          },
        ],
      },
    ];
    const snapshot = JSON.stringify(messages);

    const result = await compaction.compact({ messages });

    expect(result.keptMessages).toEqual(messages.slice(1));
    expect(JSON.stringify(messages)).toBe(snapshot);
    expect(compactRequestText(provider)).toContain("USER:\nold");
  });

  const foreignEntry = metadataEntry("other-adapter", "other-model", "foreign");

  function portabilityHistory(): Message[] {
    const boundMessage = metadataEntry(
      "fake",
      "compact-model",
      "bound-message",
    );
    const boundText = metadataEntry("fake", "compact-model", "bound-text");
    const boundReasoning = metadataEntry(
      "fake",
      "compact-model",
      "bound-reasoning",
    );
    return [
      textMessage("user", "old 0"),
      textMessage("user", "old 1"),
      {
        role: "assistant",
        providerMetadata: [boundMessage, foreignEntry],
        parts: [
          {
            type: "reasoning",
            text: "bound thinking",
            summary: "bound summary",
            providerMetadata: [boundReasoning, foreignEntry],
          },
          {
            type: "text",
            text: "bound answer",
            providerMetadata: [boundText, foreignEntry],
          },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [foreignEntry],
        parts: [
          {
            type: "reasoning",
            text: "foreign thinking",
            providerMetadata: [foreignEntry],
          },
          { type: "text", text: "portable after foreign reasoning" },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "unbound thinking",
            summary: "unbound summary",
          },
          { type: "text", text: "unbound portable answer" },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [foreignEntry],
        parts: [
          { type: "reasoning", text: "message-bound foreign thinking" },
          { type: "text", text: "answer after message foreign reasoning" },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [
          metadataEntry("fake", "compact-model", "bound-message"),
          foreignEntry,
        ],
        parts: [
          {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            arguments: '{"value":"x"}',
            providerMetadata: [
              metadataEntry("fake", "compact-model", "bound-text"),
              foreignEntry,
            ],
          },
        ],
      },
      {
        role: "tool",
        providerMetadata: [
          metadataEntry("fake", "compact-model", "bound-message"),
          foreignEntry,
        ],
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "echo:x",
            isError: false,
            attachments: [
              {
                type: "image",
                source: inlineSource("image/png", "png-bytes"),
                providerMetadata: [
                  metadataEntry("fake", "compact-model", "bound-text"),
                  foreignEntry,
                ],
              },
            ],
            providerMetadata: [
              metadataEntry("fake", "compact-model", "bound-text"),
              foreignEntry,
            ],
          },
        ],
      },
    ];
  }

  function expectedSameProviderHistory(): Message[] {
    const boundMessage = metadataEntry(
      "fake",
      "compact-model",
      "bound-message",
    );
    const boundText = metadataEntry("fake", "compact-model", "bound-text");
    const boundReasoning = metadataEntry(
      "fake",
      "compact-model",
      "bound-reasoning",
    );
    return [
      {
        role: "assistant",
        providerMetadata: [boundMessage],
        parts: [
          {
            type: "reasoning",
            text: "bound thinking",
            summary: "bound summary",
            providerMetadata: [boundReasoning],
          },
          {
            type: "text",
            text: "bound answer",
            providerMetadata: [boundText],
          },
        ],
      },
      {
        role: "assistant",
        parts: [{ type: "text", text: "portable after foreign reasoning" }],
      },
      {
        role: "assistant",
        parts: [{ type: "text", text: "unbound portable answer" }],
      },
      {
        role: "assistant",
        parts: [
          { type: "text", text: "answer after message foreign reasoning" },
        ],
      },
      {
        role: "assistant",
        providerMetadata: [boundMessage],
        parts: [
          {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            arguments: '{"value":"x"}',
            providerMetadata: [boundText],
          },
        ],
      },
      {
        role: "tool",
        providerMetadata: [boundMessage],
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "echo:x",
            isError: false,
            attachments: [
              {
                type: "image",
                source: inlineSource("image/png", "png-bytes"),
                providerMetadata: [boundText],
              },
            ],
            providerMetadata: [boundText],
          },
        ],
      },
    ];
  }

  function expectedForeignProviderHistory(): Message[] {
    return [
      {
        role: "assistant",
        parts: [{ type: "text", text: "bound answer" }],
      },
      {
        role: "assistant",
        parts: [{ type: "text", text: "portable after foreign reasoning" }],
      },
      {
        role: "assistant",
        parts: [{ type: "text", text: "unbound portable answer" }],
      },
      {
        role: "assistant",
        parts: [
          { type: "text", text: "answer after message foreign reasoning" },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            arguments: '{"value":"x"}',
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "echo:x",
            isError: false,
            attachments: [
              {
                type: "image",
                source: inlineSource("image/png", "png-bytes"),
              },
            ],
          },
        ],
      },
    ];
  }

  it("retains matching reasoning and metadata for the same compact adapter and model", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, { keepMessages: 6 });
    const messages = portabilityHistory();
    const snapshot = JSON.stringify(messages);

    const result = await compaction.compact({ messages });

    expect(result.coveredCount).toBe(2);
    expect(result.keptMessages).toEqual(expectedSameProviderHistory());
    expect(JSON.stringify(messages)).toBe(snapshot);

    const kept = JSON.stringify(result.keptMessages);
    expect(kept).not.toContain('"marker":"foreign"');
    expect(kept).not.toContain("unbound thinking");
    expect(kept).toContain('"marker":"bound-reasoning"');
    expect(result.keptMessages.at(-2)?.parts[0]).toMatchObject({
      type: "tool_call",
      id: "call_1",
    });
    expect(result.keptMessages.at(-1)?.parts[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "call_1",
    });
  });

  it("strips foreign reasoning and metadata when the compact model differs", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, {
      model: "other-model",
      keepMessages: 6,
    });
    const messages = portabilityHistory();
    const snapshot = JSON.stringify(messages);

    const result = await compaction.compact({ messages });

    expect(result.keptMessages).toEqual(expectedForeignProviderHistory());
    expect(JSON.stringify(messages)).toBe(snapshot);
    const kept = JSON.stringify(result.keptMessages);
    expect(kept).not.toContain("providerMetadata");
    expect(kept).not.toContain('"marker":"bound-');
    expect(kept).not.toContain('"marker":"foreign"');
  });

  it("strips foreign reasoning and metadata when the compact adapter differs", async () => {
    const provider = new NamedFakeProvider("other-adapter", [
      { text: summaryJson },
    ]);
    const compaction = makeCompaction(provider, { keepMessages: 6 });
    const messages = portabilityHistory();
    const snapshot = JSON.stringify(messages);

    const result = await compaction.compact({ messages });

    expect(provider.requests).toHaveLength(1);
    expect(result.keptMessages).toEqual(expectedForeignProviderHistory());
    expect(JSON.stringify(messages)).toBe(snapshot);
    const kept = JSON.stringify(result.keptMessages);
    expect(kept).not.toContain("providerMetadata");
  });

  it("delegates summary request preparation to the provider hook and keeps messages unprojected", async () => {
    const provider = new PreparingNamedFakeProvider(
      "gateway",
      [{ text: summaryJson }],
      (request) => ({
        ...request,
        model: "selected-model",
        messages: [
          { role: "user", parts: [{ type: "text", text: "prepared" }] },
        ],
      }),
    );
    const compaction = makeCompaction(provider, { keepMessages: 6 });
    const messages = portabilityHistory();

    const result = await compaction.compact({ messages });

    expect(provider.preparedRequests).toHaveLength(1);
    expect(provider.preparedRequests[0]?.model).toBe("compact-model");
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.model).toBe("selected-model");
    expect(provider.requests[0]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "prepared" }] },
    ]);
    // Hook providers own message projection, so compaction does not
    // pre-strip candidate-bound or foreign state before the hook sees it.
    expect(result.keptMessages).toEqual(messages.slice(2));
  });

  it("omits kept messages that consisted only of foreign reasoning", async () => {
    const provider = new FakeProvider([{ text: summaryJson }]);
    const compaction = makeCompaction(provider, {
      model: "other-model",
      keepMessages: 2,
    });
    const messages: Message[] = [
      textMessage("user", "old"),
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "foreign only",
            providerMetadata: [foreignEntry],
          },
        ],
      },
      textMessage("user", "latest"),
    ];

    const result = await compaction.compact({ messages });

    expect(result.keptMessages).toEqual([textMessage("user", "latest")]);
  });
});

describe("estimateContextTokens", () => {
  it("exports frozen fixed media token estimates", () => {
    expect(MEDIA_TOKEN_ESTIMATES).toEqual({
      image: 1600,
      document: 4000,
      audio: 1000,
    });
    expect(Object.isFrozen(MEDIA_TOKEN_ESTIMATES)).toBe(true);
  });

  it("estimates each media kind with its fixed token count", () => {
    const image: Message = {
      role: "user",
      parts: [
        {
          type: "image",
          source: {
            type: "inline",
            base64: "AAAA",
            mediaType: "image/png",
            bytes: 3,
          },
        },
      ],
    };
    const document: Message = {
      role: "user",
      parts: [
        {
          type: "document",
          source: {
            type: "inline",
            base64: "AAAA",
            mediaType: "application/pdf",
            bytes: 3,
          },
        },
      ],
    };
    const audio: Message = {
      role: "user",
      parts: [
        {
          type: "audio",
          source: {
            type: "fileId",
            fileId: "f".repeat(10_000),
            mediaType: "audio/mpeg",
          },
        },
      ],
    };

    expect(estimateContextTokens(undefined, [image])).toBe(1600);
    expect(estimateContextTokens(undefined, [document])).toBe(4000);
    expect(estimateContextTokens(undefined, [audio])).toBe(1000);
  });

  it("counts system, text, reasoning, and tool text with rounding", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "abcd", summary: "efgh" },
          {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            arguments: "{}",
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "c".repeat(1000),
            content: "ok",
            isError: true,
          },
        ],
      },
    ];

    // Reasoning 8 chars + tool call 6 chars + tool result 2 chars + system 4.
    expect(estimateContextTokens("1234", messages)).toBe(5);
    expect(
      estimateContextTokens(undefined, [textMessage("user", "abcde")]),
    ).toBe(2);
    expect(estimateContextTokens("abcd", [textMessage("user", "abcde")])).toBe(
      3,
    );
    expect(
      estimateContextTokens("abcdefgh", [textMessage("user", "abcd")]),
    ).toBe(3);
  });

  it("adds fixed media tokens to text tokens including tool-result attachments", () => {
    const messages: Message[] = [
      {
        role: "user",
        parts: [
          { type: "text", text: "abcd" },
          { type: "image", source: inlineSource("image/png", "png-bytes") },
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
            attachments: [
              {
                type: "document",
                source: {
                  type: "inline",
                  base64: "AAAA",
                  mediaType: "application/pdf",
                  bytes: 3,
                },
              },
              {
                type: "audio",
                source: {
                  type: "fileId",
                  fileId: "file_1",
                  mediaType: "audio/mpeg",
                },
              },
            ],
          },
        ],
      },
    ];

    // 4 + 7 text chars => ceil(11 / 4) = 3; 1600 + 4000 + 1000 media tokens.
    expect(estimateContextTokens(undefined, messages)).toBe(6603);
  });

  it("ignores base64 length, URLs, file ids, citations, and provider metadata", () => {
    const metadata: ProviderMetadataEntry[] = [
      {
        adapter: "adapter",
        model: "model",
        data: { blob: "m".repeat(100_000) },
      },
    ];
    const hugeUrl = `https://example.test/${"u".repeat(50_000)}`;
    const message: Message = {
      role: "assistant",
      providerMetadata: metadata,
      parts: [
        {
          type: "text",
          text: "abcd",
          citations: [
            {
              url: hugeUrl,
              title: "t".repeat(20_000),
              quote: "q".repeat(20_000),
            },
          ],
          providerMetadata: metadata,
        },
        {
          type: "image",
          source: {
            type: "inline",
            base64: "A".repeat(400_000),
            mediaType: "image/png",
            bytes: 300_000,
          },
          providerMetadata: metadata,
        },
        {
          type: "document",
          source: {
            type: "url",
            url: hugeUrl,
            mediaType: "application/pdf",
          },
        },
        {
          type: "audio",
          source: {
            type: "fileId",
            fileId: "f".repeat(50_000),
            mediaType: "audio/mpeg",
          },
        },
      ],
    };

    // Only the 4 text characters and the three fixed media estimates count.
    expect(estimateContextTokens(undefined, [message])).toBe(6601);
  });
});
