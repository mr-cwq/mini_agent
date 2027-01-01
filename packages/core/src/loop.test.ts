import { createResilientProvider, FakeProvider } from "@mini-agent/providers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ApprovalRequest } from "./approval.js";
import { Compaction, type CompactionSummary } from "./compaction.js";
import { ProviderError } from "./errors.js";
import type { AgentEvent, ProviderEvent } from "./events.js";
import type { RunExecutionContext } from "./execution-context.js";
import { MAX_CITATIONS_PER_MESSAGE } from "./limits.js";
import { type AgentOptions, runAgent } from "./loop.js";
import {
  createPermissionPolicy,
  type PermissionPolicy,
} from "./permissions.js";
import type { LLMProvider, ProviderRequest } from "./provider.js";
import { projectMessagesForProvider } from "./provider-schemas.js";
import type { Tool } from "./tool.js";
import type { Citation, Message } from "./types.js";

const echoSchema = z.object({ value: z.string() });

const echoTool: Tool = {
  name: "echo",
  description: "Echo a value.",
  schema: echoSchema,
  readOnly: true,
  async execute(args) {
    const { value } = echoSchema.parse(args);
    return { content: `echo:${value}` };
  },
};

const writeTool: Tool = {
  name: "write_file",
  description: "Write a file.",
  schema: z.object({ path: z.string() }),
  readOnly: false,
  async prepare() {
    return {
      preview: { kind: "tool", summary: "write_file" },
      async execute() {
        return { content: "written" };
      },
    };
  },
};

const explodeTool: Tool = {
  name: "explode",
  description: "Always fails.",
  schema: z.object({}),
  readOnly: true,
  async execute() {
    throw new Error("boom");
  },
};

type OptionOverrides = Partial<RunExecutionContext> &
  Pick<
    Partial<AgentOptions>,
    | "tools"
    | "initialMessages"
    | "system"
    | "signal"
    | "onEvent"
    | "onMessage"
    | "onUsage"
    | "onTodoUpdated"
    | "approvalAttribution"
    | "onApprovalResolved"
    | "onCheckpointCreated"
    | "onCompaction"
  >;

function makeOptions(
  provider: LLMProvider,
  tools: Tool[],
  overrides: OptionOverrides = {},
): AgentOptions {
  const {
    tools: overrideTools,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
    ...executionOverrides
  } = overrides;

  return {
    execution: {
      provider,
      model: "test-model",
      permissions: createPermissionPolicy("plan"),
      workspaceRoot: process.cwd(),
      ...executionOverrides,
    },
    tools: overrideTools ?? tools,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
  };
}

type ScriptedTurn =
  { events: ProviderEvent[] } | { events: ProviderEvent[]; error: Error };

class ScriptedProvider implements LLMProvider {
  readonly name = "scripted";
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(
    private readonly script:
      | readonly ProviderEvent[]
      | readonly ScriptedTurn[]
      | ((request: ProviderRequest) => AsyncIterable<ProviderEvent>),
  ) {}

  get requestCount(): number {
    return this.requests.length;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    if (typeof this.script === "function") {
      yield* this.script(request);
      return;
    }
    if (isScriptedTurns(this.script)) {
      const turn = this.script[this.index];
      this.index += 1;
      if (!turn) {
        yield { type: "text_delta", text: "unexpected" };
        yield { type: "done", finishReason: "stop" };
        return;
      }
      for (const event of turn.events) {
        yield event;
      }
      if ("error" in turn) {
        throw turn.error;
      }
      return;
    }
    for (const event of this.script) {
      yield event;
    }
  }
}

function isScriptedTurns(
  script: readonly ProviderEvent[] | readonly ScriptedTurn[],
): script is readonly ScriptedTurn[] {
  return (
    script.length > 0 &&
    script.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        "events" in entry &&
        Array.isArray(entry.events),
    )
  );
}

describe("runAgent", () => {
  it("labels estimated fallback usage when the provider reports none", async () => {
    const provider = new FakeProvider([{ text: "done" }]);

    const result = await runAgent("go", makeOptions(provider, []));

    expect(result.usage).toEqual({
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      source: "estimated",
    });
  });

  it("counts reasoning text and fixed media tokens in estimated fallback usage", async () => {
    const provider = new FakeProvider([{ text: "done" }]);
    const initialMessages: Message[] = [
      {
        role: "user",
        parts: [
          { type: "text", text: "abcd" },
          {
            type: "image",
            source: {
              type: "inline",
              base64: "A".repeat(100_000),
              mediaType: "image/png",
              bytes: 75_000,
            },
          },
        ],
      },
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "efgh", summary: "ij" },
          { type: "text", text: "klmn" },
        ],
      },
    ];

    const result = await runAgent(
      "go",
      makeOptions(provider, [], {
        initialMessages,
        system: "1234",
      }),
    );

    // 4 system + 4 text + 6 reasoning + 4 text + 2 prompt = 20 chars => 5,
    // plus the fixed 1600-token image estimate and "done" => 1 output token.
    expect(result.usage).toEqual({
      inputTokens: 1605,
      outputTokens: 1,
      totalTokens: 1606,
      source: "estimated",
    });
  });

  it("counts reasoning text and ignores citations in estimated output usage", async () => {
    const provider = new FakeProvider([
      {
        reasoning: "think",
        text: "answer",
        citations: [
          {
            url: `https://example.test/${"u".repeat(2_000)}`,
            title: "Source",
          },
        ],
      },
    ]);

    const result = await runAgent("go", makeOptions(provider, []));

    // Input: "go" => ceil(2 / 4) = 1.
    // Output: reasoning "think" (5) + text "answer" (6) => ceil(11 / 4) = 3;
    // citation fields are not counted.
    expect(result.usage).toEqual({
      inputTokens: 1,
      outputTokens: 3,
      totalTokens: 4,
      source: "estimated",
    });
  });

  it("assembles reasoning, merged text, and tool calls in emission order", async () => {
    const reasoningMetadata = [
      {
        adapter: "test",
        model: "test-model",
        data: { signature: "sig_1" },
      },
    ];
    const messageMetadata = [
      { adapter: "test", model: "test-model", data: { turn: 1 } },
    ];
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "reasoning_delta", text: "think " },
          { type: "reasoning_delta", text: "more" },
          {
            type: "reasoning_end",
            summary: "brief",
            providerMetadata: reasoningMetadata,
          },
          { type: "text_delta", text: "Hel" },
          { type: "text_delta", text: "lo" },
          {
            type: "tool_call_delta",
            index: 1,
            id: "call_1",
            name: "echo",
            argumentsDelta: '{"value":"b"}',
          },
          {
            type: "tool_call_delta",
            index: 0,
            id: "call_0",
            name: "echo",
            argumentsDelta: '{"value":"a"}',
          },
          {
            type: "tool_call_end",
            index: 1,
            id: "call_1",
            name: "echo",
            arguments: '{"value":"b"}',
          },
          {
            type: "tool_call_end",
            index: 0,
            id: "call_0",
            name: "echo",
            arguments: '{"value":"a"}',
          },
          { type: "text_delta", text: "tail" },
          {
            type: "usage",
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          },
          {
            type: "done",
            finishReason: "tool_calls",
            rawFinishReason: "tool_calls",
            providerMetadata: messageMetadata,
          },
        ],
      },
      {
        events: [
          { type: "text_delta", text: "done" },
          {
            type: "usage",
            usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
          },
          { type: "done", finishReason: "stop" },
        ],
      },
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent(
      "go",
      makeOptions(provider, [echoTool], {
        onEvent: (event) => events.push(event),
      }),
    );

    const assistantMessages = result.messages.filter(
      (message) => message.role === "assistant",
    );
    expect(assistantMessages[0]).toEqual({
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          text: "think more",
          summary: "brief",
          providerMetadata: reasoningMetadata,
        },
        { type: "text", text: "Hello" },
        {
          type: "tool_call",
          id: "call_0",
          name: "echo",
          arguments: '{"value":"a"}',
        },
        {
          type: "tool_call",
          id: "call_1",
          name: "echo",
          arguments: '{"value":"b"}',
        },
        { type: "text", text: "tail" },
      ],
      providerMetadata: messageMetadata,
    });
    expect(assistantMessages[1]?.parts).toEqual([
      { type: "text", text: "done" },
    ]);

    const reasoningEvents = events.filter(
      (event) =>
        event.type === "reasoning_delta" || event.type === "reasoning_end",
    );
    expect(reasoningEvents).toEqual([
      { type: "reasoning_delta", text: "think " },
      { type: "reasoning_delta", text: "more" },
      { type: "reasoning_end", summary: "brief" },
    ]);
    for (const event of reasoningEvents) {
      expect(event).not.toHaveProperty("providerMetadata");
    }
    expect(JSON.stringify(reasoningEvents)).not.toContain("sig_1");
    expect(
      events
        .filter((event) => event.type === "text_delta")
        .map((event) => (event.type === "text_delta" ? event.text : "")),
    ).toEqual(["Hel", "lo", "tail", "done"]);

    const toolResults = result.messages
      .filter((message) => message.role === "tool")
      .flatMap((message) => message.parts);
    expect(toolResults).toMatchObject([
      {
        type: "tool_result",
        toolCallId: "call_0",
        content: "echo:a",
        isError: false,
      },
      {
        type: "tool_result",
        toolCallId: "call_1",
        content: "echo:b",
        isError: false,
      },
    ]);
  });

  it("keeps reasoning_end-only blocks separate from assistant text", async () => {
    const metadata = [
      { adapter: "test", model: "test-model", data: { signature: "sig_2" } },
    ];
    const provider = new ScriptedProvider([
      {
        events: [
          {
            type: "reasoning_end",
            summary: "only summary",
            providerMetadata: metadata,
          },
          { type: "text_delta", text: "answer" },
          { type: "done", finishReason: "stop" },
        ],
      },
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent(
      "go",
      makeOptions(provider, [], {
        onEvent: (event) => events.push(event),
      }),
    );

    expect(result.messages.at(-1)).toEqual({
      role: "assistant",
      parts: [
        {
          type: "reasoning",
          summary: "only summary",
          providerMetadata: metadata,
        },
        { type: "text", text: "answer" },
      ],
    });
    expect(
      events.filter(
        (event) =>
          event.type === "reasoning_delta" || event.type === "reasoning_end",
      ),
    ).toEqual([{ type: "reasoning_end", summary: "only summary" }]);
    expect(events.some((event) => event.type === "text_delta")).toBe(true);
  });

  it("strips foreign metadata and foreign reasoning before provider requests", async () => {
    const foreign = {
      adapter: "other-adapter",
      model: "other-model",
      data: { signature: "foreign" },
    };
    const provider = new ScriptedProvider([
      {
        events: [
          { type: "text_delta", text: "ok" },
          { type: "done", finishReason: "stop" },
        ],
      },
    ]);
    const initialMessages: Message[] = [
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "foreign thinking",
            providerMetadata: [foreign],
          },
          { type: "text", text: "portable", providerMetadata: [foreign] },
        ],
        providerMetadata: [foreign],
      },
      { role: "user", parts: [{ type: "text", text: "next" }] },
    ];

    await runAgent("go", makeOptions(provider, [], { initialMessages }));

    expect(provider.requests[0]?.messages).toEqual([
      {
        role: "assistant",
        parts: [{ type: "text", text: "portable" }],
      },
      { role: "user", parts: [{ type: "text", text: "next" }] },
      { role: "user", parts: [{ type: "text", text: "go" }] },
    ]);
  });

  it("delegates request preparation to a provider hook with unprojected messages", async () => {
    const candidateMetadata = {
      adapter: "candidate-adapter",
      model: "candidate-model",
      connection: "candidate-connection",
      data: { marker: "candidate" },
    };
    const foreignMetadata = {
      adapter: "other-adapter",
      model: "other-model",
      connection: "other-connection",
      data: { marker: "foreign" },
    };
    const preparedInputs: ProviderRequest[] = [];
    const streamedRequests: ProviderRequest[] = [];
    const provider: LLMProvider = {
      name: "gateway",
      prepareRequest(request) {
        preparedInputs.push(request);
        return {
          ...request,
          model: "candidate-model",
          messages: projectMessagesForProvider(request.messages, {
            adapter: "candidate-adapter",
            model: "candidate-model",
            connection: "candidate-connection",
          }),
        };
      },
      async *stream(request) {
        streamedRequests.push(request);
        yield { type: "text_delta", text: "ok" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const initialMessages: Message[] = [
      {
        role: "assistant",
        providerMetadata: [candidateMetadata, foreignMetadata],
        parts: [
          {
            type: "reasoning",
            text: "candidate thinking",
            providerMetadata: [candidateMetadata, foreignMetadata],
          },
          {
            type: "text",
            text: "portable",
            providerMetadata: [candidateMetadata, foreignMetadata],
          },
        ],
      },
    ];

    await runAgent("go", makeOptions(provider, [], { initialMessages }));

    expect(preparedInputs).toHaveLength(1);
    expect(preparedInputs[0]?.model).toBe("test-model");
    // The hook receives the logical messages before target projection so
    // candidate-bound reasoning and metadata can survive projection.
    expect(preparedInputs[0]?.messages).toEqual([
      ...initialMessages,
      { role: "user", parts: [{ type: "text", text: "go" }] },
    ]);
    expect(streamedRequests).toHaveLength(1);
    expect(streamedRequests[0]?.model).toBe("candidate-model");
    expect(streamedRequests[0]?.messages).toEqual([
      {
        role: "assistant",
        providerMetadata: [candidateMetadata],
        parts: [
          {
            type: "reasoning",
            text: "candidate thinking",
            providerMetadata: [candidateMetadata],
          },
          {
            type: "text",
            text: "portable",
            providerMetadata: [candidateMetadata],
          },
        ],
      },
      { role: "user", parts: [{ type: "text", text: "go" }] },
    ]);
  });

  it("does not retry after reasoning events through the resilient provider", async () => {
    const provider = new ScriptedProvider([
      {
        events: [{ type: "reasoning_delta", text: "thinking" }],
        error: new ProviderError("rate limited", {
          category: "rate_limit",
          retryable: true,
        }),
      },
      {
        events: [
          { type: "text_delta", text: "unexpected" },
          { type: "done", finishReason: "stop" },
        ],
      },
    ]);
    const wrapped = createResilientProvider(provider, {
      policy: {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });
    const events: AgentEvent[] = [];

    await expect(
      runAgent(
        "go",
        makeOptions(wrapped, [], {
          onEvent: (event) => events.push(event),
        }),
      ),
    ).rejects.toThrow("rate limited");

    expect(provider.requests).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.type === "reasoning_delta" && event.text === "thinking",
      ),
    ).toBe(true);
    expect(events.some((event) => event.type === "text_delta")).toBe(false);
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  it("pairs tool calls with results across multiple turns", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [{ id: "call_1", name: "echo", arguments: { value: "hi" } }],
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      },
      {
        text: "done",
        usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
      },
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent(
      "go",
      makeOptions(provider, [echoTool], {
        onEvent: (event) => events.push(event),
      }),
    );

    expect(result.reason).toBe("completed");
    expect(result.usage.totalTokens).toBe(18);

    const toolMessage = result.messages.find(
      (message) => message.role === "tool",
    );
    expect(toolMessage?.parts[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "call_1",
      content: "echo:hi",
      isError: false,
    });

    const lastMessage = result.messages.at(-1);
    expect(lastMessage?.role).toBe("assistant");
    expect(lastMessage?.parts[0]).toEqual({ type: "text", text: "done" });

    expect(
      events.some(
        (event) => event.type === "tool_result" && event.content === "echo:hi",
      ),
    ).toBe(true);
    expect(provider.requests).toHaveLength(2);
  });

  it("feeds tool failures back to the model", async () => {
    const provider = new FakeProvider([
      { toolCalls: [{ id: "call_1", name: "explode", arguments: {} }] },
      { text: "recovered" },
    ]);

    const result = await runAgent("go", makeOptions(provider, [explodeTool]));

    expect(result.reason).toBe("completed");
    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0];
    expect(toolPart).toMatchObject({ type: "tool_result", isError: true });
    expect((toolPart as { content: string }).content).toContain("boom");
  });

  it("returns an error result for malformed tool arguments", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [{ id: "call_1", name: "echo", arguments: "{not-json" }],
      },
      { text: "done" },
    ]);

    const result = await runAgent("go", makeOptions(provider, [echoTool]));

    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0];
    expect(toolPart).toMatchObject({ type: "tool_result", isError: true });
    expect((toolPart as { content: string }).content).toContain("Invalid JSON");
  });

  it("stops at maxSteps", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [{ id: "call_1", name: "echo", arguments: { value: "a" } }],
      },
      {
        toolCalls: [{ id: "call_2", name: "echo", arguments: { value: "b" } }],
      },
    ]);

    const result = await runAgent(
      "go",
      makeOptions(provider, [echoTool], { maxSteps: 2 }),
    );

    expect(result.reason).toBe("max_steps");
    expect(provider.requests).toHaveLength(2);
  });

  it("retries retryable provider errors through the resilient provider before output", async () => {
    const provider = new FakeProvider([
      {
        error: {
          message: "rate limited",
          retryable: true,
          status: 429,
        },
      },
      { text: "after retry" },
    ]);
    const wrapped = createResilientProvider(provider, {
      policy: {
        retry: { maxAttempts: 3, baseDelayMs: 0 },
        limits: { rateLimit: null },
      },
    });

    const result = await runAgent("go", makeOptions(wrapped, []));

    expect(result.reason).toBe("completed");
    expect(provider.requests).toHaveLength(2);
    expect(result.messages.at(-1)?.parts[0]).toEqual({
      type: "text",
      text: "after retry",
    });
  });

  it("propagates retryable provider errors without retrying in the core loop", async () => {
    const provider = new FakeProvider([
      {
        error: {
          message: "rate limited",
          retryable: true,
          status: 429,
        },
      },
      { text: "must not be reached" },
    ]);
    const events: AgentEvent[] = [];

    await expect(
      runAgent(
        "go",
        makeOptions(provider, [], {
          onEvent: (event) => events.push(event),
        }),
      ),
    ).rejects.toThrow("rate limited");

    expect(provider.requests).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "error" });
  });

  it("blocks writable tools in plan mode", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "call_1", name: "write_file", arguments: { path: "x" } },
        ],
      },
      { text: "done" },
    ]);

    const result = await runAgent("go", makeOptions(provider, [writeTool]));

    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0];
    expect(toolPart).toMatchObject({ type: "tool_result", isError: true });
    expect((toolPart as { content: string }).content).toMatch(/plan mode/);
  });

  it("continues from initial messages", async () => {
    const provider = new FakeProvider([{ text: "continued" }]);
    const initialMessages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "first" }] },
      { role: "assistant", parts: [{ type: "text", text: "answer" }] },
    ];

    const result = await runAgent(
      "second",
      makeOptions(provider, [], { initialMessages }),
    );

    expect(provider.requests[0]?.messages).toEqual([
      ...initialMessages,
      { role: "user", parts: [{ type: "text", text: "second" }] },
    ]);
    expect(result.messages.slice(0, initialMessages.length)).toEqual(
      initialMessages,
    );
    expect(result.messages.at(-1)?.parts[0]).toEqual({
      type: "text",
      text: "continued",
    });
  });

  it("compacts the context and emits a compaction event", async () => {
    const summary: CompactionSummary = {
      goal: "finish the feature",
      decisions: ["keep it additive"],
      files: ["packages/core/src/loop.ts"],
      pending: ["write tests"],
      errors: [],
    };
    const initialMessages: Message[] = [
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [
          { type: "text" as const, text: `old ${index} ${"x".repeat(1000)}` },
        ],
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [{ type: "text" as const, text: `recent ${index}` }],
      })),
    ];
    const provider = new FakeProvider([
      {
        text: JSON.stringify(summary),
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      },
      {
        text: "done",
        usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
      },
    ]);
    const compaction = new Compaction({
      provider,
      model: "compact-model",
      contextWindow: 1000,
      threshold: 0.8,
      keepMessages: 6,
    });
    const events: AgentEvent[] = [];
    const compacted: AgentEvent[] = [];

    const result = await runAgent(
      "go",
      makeOptions(provider, [], {
        initialMessages,
        system: "base system",
        compaction,
        onEvent: (event) => events.push(event),
        onCompaction: (event) => compacted.push(event),
      }),
    );

    const event = events.find((candidate) => candidate.type === "compaction");
    if (event?.type !== "compaction") {
      throw new Error("expected a compaction event");
    }

    expect(event.summary).toEqual(summary);
    expect(event.coveredCount).toBe(3);
    expect(event.keptMessages).toEqual([
      ...initialMessages.slice(3),
      { role: "user", parts: [{ type: "text", text: "go" }] },
    ]);
    expect(compacted).toEqual([event]);

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]?.model).toBe("compact-model");
    expect(provider.requests[0]?.tools).toEqual([]);
    expect(provider.requests[1]?.model).toBe("test-model");
    expect(provider.requests[1]?.messages).toEqual(event.keptMessages);
    expect(provider.requests[1]?.system).toContain("base system");
    expect(provider.requests[1]?.system).toContain(summary.goal);
    expect(result.system).toContain("base system");
    expect(result.system).toContain(summary.goal);

    expect(result.messages.slice(0, 6)).toEqual(event.keptMessages);
    expect(result.messages.at(-1)?.parts[0]).toEqual({
      type: "text",
      text: "done",
    });
    expect(result.usage.totalTokens).toBe(175);
  });

  it("compacts repeatedly as the context grows again", async () => {
    const firstSummary: CompactionSummary = {
      goal: "first",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    const secondSummary: CompactionSummary = {
      goal: "second",
      decisions: [],
      files: [],
      pending: [],
      errors: [],
    };
    const initialMessages: Message[] = [
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [
          { type: "text" as const, text: `old ${index} ${"x".repeat(1000)}` },
        ],
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [{ type: "text" as const, text: `recent ${index}` }],
      })),
    ];
    const provider = new FakeProvider([
      { text: JSON.stringify(firstSummary) },
      {
        toolCalls: [{ id: "call_1", name: "echo", arguments: { value: "hi" } }],
        usage: { inputTokens: 900, outputTokens: 5, totalTokens: 905 },
      },
      { text: JSON.stringify(secondSummary) },
      { text: "done" },
    ]);
    const compaction = new Compaction({
      provider,
      model: "compact-model",
      contextWindow: 1000,
      threshold: 0.8,
      keepMessages: 6,
    });
    const events: AgentEvent[] = [];

    const result = await runAgent(
      "go",
      makeOptions(provider, [echoTool], {
        initialMessages,
        compaction,
        onEvent: (event) => events.push(event),
      }),
    );

    const compactions = events.filter((event) => event.type === "compaction");
    expect(compactions).toHaveLength(2);
    const second = compactions[1];
    if (second?.type !== "compaction") {
      throw new Error("expected a second compaction event");
    }

    expect(second.summary).toEqual(secondSummary);
    expect(second.coveredCount).toBe(2);
    expect(second.keptMessages.at(-2)?.parts[0]).toMatchObject({
      type: "tool_call",
      id: "call_1",
    });
    expect(second.keptMessages.at(-1)?.role).toBe("tool");

    expect(provider.requests.map((request) => request.model)).toEqual([
      "compact-model",
      "test-model",
      "compact-model",
      "test-model",
    ]);
    expect(result.reason).toBe("completed");
  });

  it("aborts the run when the compaction summary is invalid", async () => {
    const initialMessages: Message[] = [
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [
          { type: "text" as const, text: `old ${index} ${"x".repeat(1000)}` },
        ],
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        role: "user" as const,
        parts: [{ type: "text" as const, text: `recent ${index}` }],
      })),
    ];
    const provider = new FakeProvider([
      { text: JSON.stringify({ goal: "missing fields" }) },
    ]);
    const compaction = new Compaction({
      provider,
      model: "compact-model",
      contextWindow: 1000,
      threshold: 0.8,
      keepMessages: 6,
    });
    const events: AgentEvent[] = [];

    await expect(
      runAgent(
        "go",
        makeOptions(provider, [], {
          initialMessages,
          compaction,
          onEvent: (event) => events.push(event),
        }),
      ),
    ).rejects.toThrow(/failed validation/);

    expect(provider.requests).toHaveLength(1);
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(events.some((event) => event.type === "compaction")).toBe(false);
  });

  it("cancels cleanly when the signal aborts", async () => {
    const provider = new FakeProvider([{ text: "late", delayMs: 10_000 }]);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25);

    try {
      const result = await runAgent(
        "go",
        makeOptions(provider, [], { signal: controller.signal }),
      );
      expect(result.reason).toBe("cancelled");
    } finally {
      clearTimeout(timer);
    }
  });

  it("ends the run after a terminal tool batch without calling the model again", async () => {
    const stopTool: Tool = {
      name: "stop",
      description: "Stop the run.",
      schema: z.object({}),
      readOnly: true,
      async execute() {
        return { content: "stopped", terminal: true };
      },
    };
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "call_stop", name: "stop", arguments: {} },
          { id: "call_echo", name: "echo", arguments: { value: "batched" } },
        ],
      },
      { text: "unreachable" },
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent(
      "go",
      makeOptions(provider, [stopTool, echoTool], {
        onEvent: (event) => events.push(event),
      }),
    );

    expect(result.reason).toBe("completed");
    expect(provider.requests).toHaveLength(1);
    const toolResults = result.messages
      .filter((message) => message.role === "tool")
      .flatMap((message) => message.parts);
    expect(toolResults).toEqual([
      {
        type: "tool_result",
        toolCallId: "call_stop",
        content: "stopped",
        isError: false,
      },
      {
        type: "tool_result",
        toolCallId: "call_echo",
        content: "echo:batched",
        isError: false,
      },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", reason: "completed" });
  });

  it("executes read-only tools without preparation and previews their summary", async () => {
    const requests: ApprovalRequest[] = [];
    const permissions: PermissionPolicy = {
      mode: "ask",
      evaluate() {
        return { outcome: "needs_approval" };
      },
    };
    const provider = new FakeProvider([
      {
        toolCalls: [{ id: "call_1", name: "echo", arguments: { value: "hi" } }],
      },
      { text: "done" },
    ]);

    const result = await runAgent(
      "go",
      makeOptions(provider, [echoTool], {
        permissions,
        approver: {
          async request(request) {
            requests.push(request);
            return { scope: "once" };
          },
        },
      }),
    );

    expect(result.reason).toBe("completed");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.preview).toEqual({ kind: "tool", summary: "echo" });
    const toolPart = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string; isError: boolean } | undefined;
    expect(toolPart).toMatchObject({ content: "echo:hi", isError: false });
  });

  describe("citations", () => {
    const first: Citation = {
      url: "https://example.test/a",
      title: "First",
      quote: "héllo",
      startIndex: 0,
      endIndex: 5,
    };
    const second: Citation = {
      url: "https://example.test/b",
      title: "Second",
      startIndex: 6,
      endIndex: 7,
    };

    it("emits citations in order and attaches them to assembled assistant text", async () => {
      const provider = new ScriptedProvider([
        { type: "text_delta", text: "héllo " },
        { type: "citations", citations: [first] },
        { type: "text_delta", text: "😀 world" },
        { type: "citations", citations: [second] },
        { type: "done", finishReason: "stop" },
      ]);
      const events: AgentEvent[] = [];

      const result = await runAgent(
        "go",
        makeOptions(provider, [], {
          onEvent: (event) => events.push(event),
        }),
      );

      const assistant = result.messages.at(-1);
      expect(assistant).toEqual({
        role: "assistant",
        parts: [
          {
            type: "text",
            text: "héllo 😀 world",
            citations: [first, second],
          },
        ],
      });
      expect(
        events
          .map((event) => event.type)
          .filter((type) => type === "text_delta" || type === "citations"),
      ).toEqual(["text_delta", "citations", "text_delta", "citations"]);
      expect(
        events.filter(
          (event): event is Extract<AgentEvent, { type: "citations" }> =>
            event.type === "citations",
        ),
      ).toEqual([
        { type: "citations", citations: [first] },
        { type: "citations", citations: [second] },
      ]);
    });

    it("attaches source-level citations without offsets deterministically", async () => {
      const source: Citation = {
        url: "https://example.test/source",
        title: "Source",
      };
      const provider = new ScriptedProvider([
        { type: "text_delta", text: "answer" },
        { type: "citations", citations: [source] },
        { type: "done", finishReason: "stop" },
      ]);

      const result = await runAgent("go", makeOptions(provider, []));

      expect(result.messages.at(-1)).toEqual({
        role: "assistant",
        parts: [{ type: "text", text: "answer", citations: [source] }],
      });
    });

    it("keeps citations when the provider emits no assistant text", async () => {
      const provider = new ScriptedProvider([
        { type: "citations", citations: [first] },
        { type: "done", finishReason: "stop" },
      ]);

      const result = await runAgent("go", makeOptions(provider, []));

      expect(result.messages.at(-1)).toEqual({
        role: "assistant",
        parts: [{ type: "text", text: "", citations: [first] }],
      });
    });

    it("attaches citations to the latest text block when reasoning interleaves", async () => {
      const provider = new ScriptedProvider([
        { type: "text_delta", text: "first" },
        { type: "reasoning_delta", text: "thinking" },
        { type: "reasoning_end" },
        { type: "text_delta", text: "second" },
        { type: "citations", citations: [second] },
        { type: "done", finishReason: "stop" },
      ]);

      const result = await runAgent("go", makeOptions(provider, []));

      expect(result.messages.at(-1)).toEqual({
        role: "assistant",
        parts: [
          { type: "text", text: "first" },
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "second", citations: [second] },
        ],
      });
    });

    it("caps accumulated citations per message at 256", async () => {
      const make = (count: number): Citation[] =>
        Array.from({ length: count }, (_, index) => ({
          title: `Citation ${index}`,
        }));
      const provider = new ScriptedProvider([
        { type: "text_delta", text: "answer" },
        { type: "citations", citations: make(150) },
        { type: "citations", citations: make(150) },
        { type: "done", finishReason: "stop" },
      ]);
      const events: AgentEvent[] = [];

      const result = await runAgent(
        "go",
        makeOptions(provider, [], {
          onEvent: (event) => events.push(event),
        }),
      );

      const textPart = result.messages.at(-1)?.parts[0];
      expect(textPart?.type).toBe("text");
      const citations = textPart?.type === "text" ? textPart.citations : [];
      expect(citations).toHaveLength(MAX_CITATIONS_PER_MESSAGE);
      expect(citations?.[0]?.title).toBe("Citation 0");
      expect(citations?.at(-1)?.title).toBe("Citation 105");

      const emitted = events.filter(
        (event): event is Extract<AgentEvent, { type: "citations" }> =>
          event.type === "citations",
      );
      expect(emitted.map((event) => event.citations.length)).toEqual([
        150,
        MAX_CITATIONS_PER_MESSAGE - 150,
      ]);
    });

    it("drops malformed citations during normalization", async () => {
      const provider = new ScriptedProvider([
        { type: "text_delta", text: "answer" },
        {
          type: "citations",
          citations: [
            { url: "https://example.test/ok" },
            { title: "\u001b[31mbad\u001b[0m" },
            { startIndex: -1 },
            { startIndex: 4, endIndex: 2 },
          ] as unknown as Citation[],
        },
        { type: "done", finishReason: "stop" },
      ]);
      const events: AgentEvent[] = [];

      const result = await runAgent(
        "go",
        makeOptions(provider, [], {
          onEvent: (event) => events.push(event),
        }),
      );

      expect(result.messages.at(-1)).toEqual({
        role: "assistant",
        parts: [
          {
            type: "text",
            text: "answer",
            citations: [{ url: "https://example.test/ok" }],
          },
        ],
      });
      expect(events.filter((event) => event.type === "citations")).toEqual([
        {
          type: "citations",
          citations: [{ url: "https://example.test/ok" }],
        },
      ]);
    });

    it("does not retry after citations through the resilient provider", async () => {
      const provider = new ScriptedProvider(async function* () {
        yield { type: "citations", citations: [first] } as const;
        throw new ProviderError("connection reset", {
          category: "network",
          retryable: true,
        });
      });
      const wrapped = createResilientProvider(provider, {
        policy: {
          retry: { maxAttempts: 3, baseDelayMs: 0 },
          limits: { rateLimit: null },
        },
      });

      await expect(runAgent("go", makeOptions(wrapped, []))).rejects.toThrow(
        /connection reset/,
      );
      expect(provider.requestCount).toBe(1);
    });
  });
});
