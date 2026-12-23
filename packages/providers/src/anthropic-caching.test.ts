import {
  type CapabilityDescriptor,
  type ProviderBatchRequest,
  type ProviderEvent,
  type ProviderRequest,
  ProviderRequestError,
  type ToolDefinition,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTHROPIC_CACHE_TTL_1H_MS,
  ANTHROPIC_CACHE_TTL_5M_MS,
  ANTHROPIC_CAPABILITIES,
  AnthropicProvider,
  buildAnthropicBatchRequestBody,
  buildAnthropicRequestBody,
  createAnthropicRedactedThinkingMetadata,
  createAnthropicThinkingMetadata,
  MAX_ANTHROPIC_CACHE_BREAKPOINTS,
  parseAnthropicBatchResults,
  preflightAnthropicRequest,
  validateAnthropicCacheOptions,
} from "./anthropic.js";
import { normalizeProviderConfig } from "./config/normalize.js";
import { ProviderFactory } from "./provider-factory.js";
import {
  type MockProviderServer,
  type MockSseEvent,
  startMockProviderServer,
} from "./testing/mock-server.js";

const servers: MockProviderServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0] = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

function messageStart(usage?: Record<string, unknown>): MockSseEvent {
  return {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        ...(usage !== undefined ? { usage } : {}),
      },
    },
  };
}

function blockStart(
  index = 0,
  contentBlock: Record<string, unknown> = { type: "text", text: "" },
): MockSseEvent {
  return {
    event: "content_block_start",
    data: { type: "content_block_start", index, content_block: contentBlock },
  };
}

function textDelta(index: number, text: string): MockSseEvent {
  return {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text },
    },
  };
}

function blockStop(index = 0): MockSseEvent {
  return {
    event: "content_block_stop",
    data: { type: "content_block_stop", index },
  };
}

function messageDelta(
  stopReason: string | null,
  usage?: Record<string, unknown>,
): MockSseEvent {
  return {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      ...(usage !== undefined ? { usage } : {}),
    },
  };
}

function messageStop(): MockSseEvent {
  return { event: "message_stop", data: { type: "message_stop" } };
}

function okEvents(
  usage: Record<string, unknown> = { input_tokens: 1, output_tokens: 1 },
) {
  return [
    messageStart({ ...usage, output_tokens: 0 }),
    blockStart(),
    textDelta(0, "ok"),
    blockStop(),
    messageDelta("end_turn", { output_tokens: usage.output_tokens ?? 1 }),
    messageStop(),
  ];
}

const READ_FILE_TOOL: ToolDefinition = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  readOnly: true,
};

const LIST_FILES_TOOL: ToolDefinition = {
  name: "list_files",
  description: "List files.",
  parameters: {
    type: "object",
    properties: {},
  },
  readOnly: true,
};

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "claude-test",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    maxOutputTokens: 128,
    ...overrides,
  };
}

function preflightIssues(
  request: ProviderRequest,
  context: {
    adapterName?: string;
    capabilities?: CapabilityDescriptor;
  } = {},
): readonly { path: string; code: string; message?: string }[] {
  try {
    preflightAnthropicRequest(request, context);
    return [];
  } catch (error) {
    if (error instanceof ProviderRequestError) {
      return error.issues;
    }
    throw error;
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

function createProvider(
  server: MockProviderServer,
  options: { fetchImpl?: typeof fetch } = {},
): AnthropicProvider {
  return new AnthropicProvider({
    baseURL: server.url,
    apiKey: "test-api-key",
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl }
      : {}),
  });
}

async function collect(
  provider: AnthropicProvider,
  request: ProviderRequest,
): Promise<{ events: ProviderEvent[]; error?: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const event of provider.stream(request)) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

function configFor(baseURL: string) {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "anthropic",
          baseURL,
          apiKeyEnv: "PRIMARY_KEY",
        },
      },
      models: {
        main: { connection: "primary", model: "claude-batch" },
      },
    },
    { env: {} },
  ).config;
}

describe("Anthropic prompt caching capabilities", () => {
  it("advertises explicit breakpoints only and exports the TTL contract", () => {
    expect(ANTHROPIC_CAPABILITIES.promptCaching).toEqual({
      auto: false,
      explicitBreakpoints: true,
    });
    expect(MAX_ANTHROPIC_CACHE_BREAKPOINTS).toBe(4);
    expect(ANTHROPIC_CACHE_TTL_5M_MS).toBe(300_000);
    expect(ANTHROPIC_CACHE_TTL_1H_MS).toBe(3_600_000);
    const provider = new AnthropicProvider({
      baseURL: "https://api.anthropic.com",
      apiKey: "secret",
    });
    expect(provider.capabilities?.promptCaching).toEqual({
      auto: false,
      explicitBreakpoints: true,
    });
  });
});

describe("Anthropic explicit prompt caching mapping", () => {
  it("maps system, tool, and message breakpoints with TTLs and compact-string normalization", () => {
    const request = baseRequest({
      system: "System prompt",
      messages: [
        { role: "user", parts: [{ type: "text", text: "first" }] },
        { role: "assistant", parts: [{ type: "text", text: "reply" }] },
        {
          role: "user",
          parts: [
            { type: "text", text: "look" },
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
        },
      ],
      tools: [READ_FILE_TOOL, LIST_FILES_TOOL],
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "system" },
          { target: "tool", index: 1, ttlMs: ANTHROPIC_CACHE_TTL_5M_MS },
          {
            target: "message",
            index: 0,
            ttlMs: ANTHROPIC_CACHE_TTL_1H_MS,
          },
          { target: "message", index: 2 },
        ],
      },
    });
    expect(preflightIssues(request)).toEqual([]);
    const body = buildAnthropicRequestBody(request);

    expect(body.system).toEqual([
      {
        type: "text",
        text: "System prompt",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(body.tools).toEqual([
      {
        name: "read_file",
        description: "Read a file.",
        input_schema: READ_FILE_TOOL.parameters,
      },
      {
        name: "list_files",
        description: "List files.",
        input_schema: LIST_FILES_TOOL.parameters,
        cache_control: { type: "ephemeral", ttl: "5m" },
      },
    ]);
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "first",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
      { role: "assistant", content: "reply" },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "AAAA",
            },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
    expect(body).not.toHaveProperty("cache");
    expect(body).not.toHaveProperty("cache_control");
  });

  it("skips thinking and redacted blocks and targets the last cacheable block", () => {
    const target = { adapter: "anthropic", model: "claude-test" };
    const thinkingMetadata = createAnthropicThinkingMetadata(target, "sig-1");
    const redactedMetadata = createAnthropicRedactedThinkingMetadata(
      target,
      "encrypted-1",
    );
    const request = baseRequest({
      messages: [
        { role: "user", parts: [{ type: "text", text: "question" }] },
        {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "hidden",
              providerMetadata: thinkingMetadata,
            },
            { type: "text", text: "visible" },
            {
              type: "reasoning",
              providerMetadata: redactedMetadata,
            },
          ],
        },
        {
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "hidden two",
              providerMetadata: thinkingMetadata,
            },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: '{"path":"a.ts"}',
            },
          ],
        },
      ],
      tools: [READ_FILE_TOOL],
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "message", index: 1 },
          { target: "message", index: 2 },
        ],
      },
    });
    expect(preflightIssues(request)).toEqual([]);
    const body = buildAnthropicRequestBody(request);
    expect(body.messages).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden", signature: "sig-1" },
          {
            type: "text",
            text: "visible",
            cache_control: { type: "ephemeral" },
          },
          { type: "redacted_thinking", data: "encrypted-1" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden two", signature: "sig-1" },
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: { path: "a.ts" },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  it("rejects messages with only thinking, redacted thinking, or no mapped content", () => {
    const target = { adapter: "anthropic", model: "claude-test" };
    const thinkingMetadata = createAnthropicThinkingMetadata(target, "sig-1");
    const redactedMetadata = createAnthropicRedactedThinkingMetadata(
      target,
      "encrypted-1",
    );
    const cases: ProviderRequest[] = [
      baseRequest({
        messages: [
          {
            role: "assistant",
            parts: [
              {
                type: "reasoning",
                text: "hidden",
                providerMetadata: thinkingMetadata,
              },
            ],
          },
        ],
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message", index: 0 }],
        },
      }),
      baseRequest({
        messages: [
          {
            role: "assistant",
            parts: [
              {
                type: "reasoning",
                providerMetadata: redactedMetadata,
              },
            ],
          },
        ],
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message", index: 0 }],
        },
      }),
      baseRequest({
        messages: [
          {
            role: "assistant",
            parts: [{ type: "reasoning", text: "unbound reasoning" }],
          },
        ],
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message", index: 0 }],
        },
      }),
    ];
    for (const request of cases) {
      const issues = preflightIssues(request);
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "cache.breakpoints.0.index",
            code: "invalid_cache",
          }),
        ]),
      );
    }
  });

  it("accepts four breakpoints and rejects five", () => {
    const messages = Array.from({ length: 5 }, (_, index) => ({
      role: "user" as const,
      parts: [{ type: "text" as const, text: `message ${index}` }],
    }));
    const breakpoints = Array.from({ length: 4 }, (_, index) => ({
      target: "message" as const,
      index,
    }));
    const four = baseRequest({
      messages,
      cache: { mode: "explicit", breakpoints },
    });
    expect(preflightIssues(four)).toEqual([]);
    const body = buildAnthropicRequestBody(four);
    const mappedMessages = body.messages as AnthropicMessageWire[];
    for (const [index, message] of mappedMessages.entries()) {
      if (index < 4) {
        expect(message.content).toEqual([
          {
            type: "text",
            text: `message ${index}`,
            cache_control: { type: "ephemeral" },
          },
        ]);
      } else {
        expect(message.content).toBe("message 4");
      }
    }

    const five = baseRequest({
      messages,
      cache: {
        mode: "explicit",
        breakpoints: [...breakpoints, { target: "message", index: 4 }],
      },
    });
    const issues = preflightIssues(five);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "cache.breakpoints",
          code: "invalid_cache",
        }),
      ]),
    );
  });

  it("rejects duplicate system, tool, and message targets", () => {
    const cases: Array<{
      name: string;
      request: ProviderRequest;
      path: string;
    }> = [
      {
        name: "system",
        request: baseRequest({
          system: "System",
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system" }, { target: "system" }],
          },
        }),
        path: "cache.breakpoints.1",
      },
      {
        name: "tool",
        request: baseRequest({
          tools: [READ_FILE_TOOL],
          cache: {
            mode: "explicit",
            breakpoints: [
              { target: "tool", index: 0 },
              { target: "tool", index: 0 },
            ],
          },
        }),
        path: "cache.breakpoints.1",
      },
      {
        name: "message",
        request: baseRequest({
          messages: [
            { role: "user", parts: [{ type: "text", text: "one" }] },
            { role: "assistant", parts: [{ type: "text", text: "two" }] },
          ],
          cache: {
            mode: "explicit",
            breakpoints: [
              { target: "message", index: 0 },
              { target: "message", index: 0 },
            ],
          },
        }),
        path: "cache.breakpoints.1",
      },
    ];
    for (const scenario of cases) {
      const issues = preflightIssues(scenario.request);
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === "invalid_cache",
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
    }
  });

  it("rejects unsupported TTL values with a path-named invalid_cache issue", () => {
    for (const ttlMs of [60_000, 0, "5m" as unknown as number]) {
      const request = baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "one" }] },
          { role: "assistant", parts: [{ type: "text", text: "two" }] },
        ],
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message", index: 0, ttlMs }],
        },
      });
      const issues = preflightIssues(request);
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "cache.breakpoints.0.ttlMs",
            code: "invalid_cache",
          }),
        ]),
      );
    }
  });

  it("rejects auto mode even if a caller supplies capabilities advertising it", () => {
    const autoRequest = baseRequest({ cache: { mode: "auto" } });
    const defaultIssues = preflightIssues(autoRequest);
    expect(defaultIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "cache",
          code: "unsupported_capability",
        }),
      ]),
    );
    expect(
      defaultIssues.filter(
        (issue) =>
          issue.path === "cache" && issue.code === "unsupported_capability",
      ),
    ).toHaveLength(1);
    expect(validateAnthropicCacheOptions(autoRequest)).toEqual([
      expect.objectContaining({
        path: "cache",
        code: "unsupported_capability",
      }),
    ]);

    const capabilities: CapabilityDescriptor = {
      ...ANTHROPIC_CAPABILITIES,
      promptCaching: { auto: true, explicitBreakpoints: true },
    };
    expect(preflightIssues(autoRequest, { capabilities })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "cache",
          code: "unsupported_capability",
        }),
      ]),
    );
  });

  it("sends no cache hints for omitted or off modes and rejects off with breakpoints", () => {
    const request = baseRequest({
      system: "System",
      tools: [READ_FILE_TOOL],
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    });
    for (const cache of [undefined, { mode: "off" as const }]) {
      const withMode = baseRequest({
        ...request,
        ...(cache !== undefined ? { cache } : {}),
      });
      expect(preflightIssues(withMode)).toEqual([]);
      const body = buildAnthropicRequestBody(withMode);
      expect(JSON.stringify(body)).not.toContain("cache_control");
      expect(body.system).toBe("System");
      expect(body.messages).toEqual([{ role: "user", content: "hello" }]);
    }
    const offWithBreakpoints = baseRequest({
      cache: {
        mode: "off",
        breakpoints: [{ target: "system" }],
      },
    });
    expect(preflightIssues(offWithBreakpoints)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "cache.breakpoints",
          code: "invalid_cache",
        }),
      ]),
    );
  });

  it("rejects a system breakpoint when the system prompt is missing or empty", () => {
    for (const system of [undefined, ""]) {
      const request = baseRequest({
        ...(system !== undefined ? { system } : {}),
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "system" }],
        },
      });
      const issues = preflightIssues(request);
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "cache.breakpoints.0.target",
            code: "invalid_cache",
          }),
        ]),
      );
    }
  });

  it("attaches a system breakpoint to the last text block when system is already blocks", () => {
    const request = baseRequest({
      system: [
        { type: "text", text: "stable" },
        { type: "text", text: "volatile" },
      ] as unknown as string,
      cache: {
        mode: "explicit",
        breakpoints: [{ target: "system" }],
      },
    });
    const body = buildAnthropicRequestBody(request);
    expect(body.system).toEqual([
      { type: "text", text: "stable" },
      {
        type: "text",
        text: "volatile",
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  it("maps merged consecutive tool messages to each source message's last cacheable block", () => {
    const assistantToolCalls = {
      role: "assistant" as const,
      parts: [
        {
          type: "tool_call" as const,
          id: "call_1",
          name: "read_file",
          arguments: '{"path":"a.ts"}',
        },
        {
          type: "tool_call" as const,
          id: "call_2",
          name: "read_file",
          arguments: '{"path":"b.ts"}',
        },
      ],
    };
    const toolMessages = [
      {
        role: "tool" as const,
        parts: [
          {
            type: "tool_result" as const,
            toolCallId: "call_1",
            content: "a",
            isError: false,
          },
        ],
      },
      {
        role: "tool" as const,
        parts: [
          {
            type: "tool_result" as const,
            toolCallId: "call_2",
            content: "b",
            isError: false,
          },
        ],
      },
    ];
    const bothRequest = baseRequest({
      messages: [
        { role: "user", parts: [{ type: "text", text: "question" }] },
        assistantToolCalls,
        ...toolMessages,
      ],
      tools: [READ_FILE_TOOL],
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "message", index: 2, ttlMs: ANTHROPIC_CACHE_TTL_5M_MS },
          { target: "message", index: 3, ttlMs: ANTHROPIC_CACHE_TTL_1H_MS },
        ],
      },
    });
    expect(preflightIssues(bothRequest)).toEqual([]);
    const bothBody = buildAnthropicRequestBody(bothRequest);
    expect(bothBody.messages).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_1",
            name: "read_file",
            input: { path: "a.ts" },
          },
          {
            type: "tool_use",
            id: "call_2",
            name: "read_file",
            input: { path: "b.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "a",
            is_error: false,
            cache_control: { type: "ephemeral", ttl: "5m" },
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            content: "b",
            is_error: false,
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
    ]);

    const firstOnlyRequest = baseRequest({
      messages: [
        { role: "user", parts: [{ type: "text", text: "question" }] },
        assistantToolCalls,
        ...toolMessages,
      ],
      tools: [READ_FILE_TOOL],
      cache: {
        mode: "explicit",
        breakpoints: [{ target: "message", index: 2 }],
      },
    });
    expect(preflightIssues(firstOnlyRequest)).toEqual([]);
    const firstOnlyBody = buildAnthropicRequestBody(firstOnlyRequest);
    const merged = (firstOnlyBody.messages as AnthropicMessageWire[])[2];
    expect(merged?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: "a",
        is_error: false,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "tool_result",
        tool_use_id: "call_2",
        content: "b",
        is_error: false,
      },
    ]);

    const duplicateMerged = baseRequest({
      messages: [
        { role: "user", parts: [{ type: "text", text: "question" }] },
        assistantToolCalls,
        ...toolMessages,
      ],
      tools: [READ_FILE_TOOL],
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "message", index: 2 },
          { target: "message", index: 2 },
        ],
      },
    });
    expect(preflightIssues(duplicateMerged)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "cache.breakpoints.1",
          code: "invalid_cache",
        }),
      ]),
    );
  });

  it("never overwrites an already attached cache_control in direct application", () => {
    const request = baseRequest({
      messages: [{ role: "user", parts: [{ type: "text", text: "one" }] }],
      cache: {
        mode: "explicit",
        breakpoints: [
          {
            target: "message",
            index: 0,
            ttlMs: ANTHROPIC_CACHE_TTL_5M_MS,
          },
          {
            target: "message",
            index: 0,
            ttlMs: ANTHROPIC_CACHE_TTL_1H_MS,
          },
        ],
      },
    });
    const body = buildAnthropicRequestBody(request);
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "one",
            cache_control: { type: "ephemeral", ttl: "5m" },
          },
        ],
      },
    ]);
  });

  it("does not mutate the caller request, schemas, or frozen inputs", () => {
    const request = deepFreeze(
      structuredClone(
        baseRequest({
          system: "System",
          messages: [
            { role: "user", parts: [{ type: "text", text: "one" }] },
            { role: "assistant", parts: [{ type: "text", text: "two" }] },
          ],
          tools: [READ_FILE_TOOL, LIST_FILES_TOOL],
          cache: {
            mode: "explicit",
            breakpoints: [
              { target: "system" },
              { target: "tool", index: 0 },
              { target: "message", index: 0 },
              { target: "message", index: 1 },
            ],
          },
        }),
      ),
    );
    expect(preflightIssues(request)).toEqual([]);
    const body = buildAnthropicRequestBody(request);
    expect(JSON.stringify(body)).toContain("cache_control");
    expect(request.system).toBe("System");
    expect(request.messages[0]).toEqual({
      role: "user",
      parts: [{ type: "text", text: "one" }],
    });
    expect(request.tools[0]?.parameters).toEqual(READ_FILE_TOOL.parameters);
    expect(JSON.stringify(request)).not.toContain("cache_control");
  });

  it("preserves path-named preflight failures before network I/O without leaking secrets", async () => {
    let fetchCalls = 0;
    const provider = new AnthropicProvider({
      baseURL: "https://api.example.com",
      apiKey: "secret-api-key-should-not-leak",
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      },
    });
    const target = { adapter: "anthropic", model: "claude-test" };
    const thinkingMetadata = createAnthropicThinkingMetadata(target, "sig-1");
    const messages = Array.from({ length: 5 }, (_, index) => ({
      role: "user" as const,
      parts: [{ type: "text" as const, text: `message ${index}` }],
    }));
    const cases: Array<{
      name: string;
      request: ProviderRequest;
      path: string;
      code: string;
    }> = [
      {
        name: "auto",
        request: baseRequest({ cache: { mode: "auto" } }),
        path: "cache",
        code: "unsupported_capability",
      },
      {
        name: "five breakpoints",
        request: baseRequest({
          messages,
          cache: {
            mode: "explicit",
            breakpoints: messages.map((_, index) => ({
              target: "message",
              index,
            })),
          },
        }),
        path: "cache.breakpoints",
        code: "invalid_cache",
      },
      {
        name: "duplicate system",
        request: baseRequest({
          system: "top-secret-system-prompt",
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system" }, { target: "system" }],
          },
        }),
        path: "cache.breakpoints.1",
        code: "invalid_cache",
      },
      {
        name: "unsupported ttl",
        request: baseRequest({
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "message", index: 0, ttlMs: 60_000 }],
          },
        }),
        path: "cache.breakpoints.0.ttlMs",
        code: "invalid_cache",
      },
      {
        name: "missing system",
        request: baseRequest({
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "system" }],
          },
        }),
        path: "cache.breakpoints.0.target",
        code: "invalid_cache",
      },
      {
        name: "thinking-only message",
        request: baseRequest({
          messages: [
            {
              role: "assistant",
              parts: [
                {
                  type: "reasoning",
                  text: "hidden",
                  providerMetadata: thinkingMetadata,
                },
              ],
            },
          ],
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "message", index: 0 }],
          },
        }),
        path: "cache.breakpoints.0.index",
        code: "invalid_cache",
      },
      {
        name: "tool out of range",
        request: baseRequest({
          tools: [],
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "tool", index: 0 }],
          },
        }),
        path: "cache.breakpoints.0.index",
        code: "invalid_cache",
      },
    ];
    for (const scenario of cases) {
      const result = await collect(provider, scenario.request);
      expect(result.error, scenario.name).toBeInstanceOf(ProviderRequestError);
      const issues = (result.error as ProviderRequestError).issues;
      expect(
        issues.some(
          (issue) =>
            issue.path === scenario.path && issue.code === scenario.code,
        ),
        `${scenario.name}: ${JSON.stringify(issues)}`,
      ).toBe(true);
      expect(String(result.error)).not.toContain("top-secret-system-prompt");
      expect(String(result.error)).not.toContain(
        "secret-api-key-should-not-leak",
      );
    }
    expect(fetchCalls).toBe(0);
  });

  it("reports malformed raw breakpoints as validation issues without throwing TypeError", () => {
    const request = baseRequest({
      cache: {
        mode: "explicit",
        breakpoints: [
          null,
          42,
          { target: "message", index: "bad" },
          { target: "tool", index: -1, ttlMs: "bad" },
        ],
      } as never,
    });
    const issues = preflightIssues(request);
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.length).toBeGreaterThan(0);
    expect(
      validateAnthropicCacheOptions(
        baseRequest({
          cache: { mode: "explicit", breakpoints: "bad" } as never,
        }),
      ),
    ).toEqual([]);
  });

  it("sends explicit cache_control in the AnthropicProvider request body", async () => {
    const server = await startServer({
      responses: [{ sse: { events: okEvents() } }],
    });
    const provider = createProvider(server);
    const request = baseRequest({
      system: "You are helpful.",
      messages: [
        { role: "user", parts: [{ type: "text", text: "hello" }] },
        { role: "assistant", parts: [{ type: "text", text: "hi" }] },
      ],
      tools: [READ_FILE_TOOL],
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "system" },
          { target: "tool", index: 0, ttlMs: ANTHROPIC_CACHE_TTL_5M_MS },
          { target: "message", index: 1, ttlMs: ANTHROPIC_CACHE_TTL_1H_MS },
        ],
      },
    });
    const result = await collect(provider, request);
    expect(result.error).toBeUndefined();
    expect(result.events).toContainEqual({
      type: "text_delta",
      text: "ok",
    });
    expect(server.requests).toHaveLength(1);
    const body = server.requests[0]?.json<Record<string, unknown>>() ?? {};
    expect(body.system).toEqual([
      {
        type: "text",
        text: "You are helpful.",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(body.tools).toEqual([
      {
        name: "read_file",
        description: "Read a file.",
        input_schema: READ_FILE_TOOL.parameters,
        cache_control: { type: "ephemeral", ttl: "5m" },
      },
    ]);
    expect(body.messages).toEqual([
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "hi",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
    ]);
  });

  it("maps batch item cache breakpoints and rejects invalid items before network I/O", async () => {
    const server = await startServer({
      defaultResponse: {
        json: {
          id: "msgbatch_1",
          type: "message_batch",
          processing_status: "in_progress",
          request_counts: {
            processing: 1,
            succeeded: 0,
            errored: 0,
            canceled: 0,
            expired: 0,
          },
          created_at: "2024-09-24T22:52:51.336Z",
          expires_at: "2024-09-25T22:52:51.336Z",
        },
      },
    });
    const factory = new ProviderFactory({
      config: configFor(server.url),
      env: { PRIMARY_KEY: "secret" },
    });
    const batchRequest: ProviderBatchRequest = {
      items: [
        {
          customId: "req-1",
          request: {
            system: "System",
            messages: [
              { role: "user", parts: [{ type: "text", text: "hello" }] },
              { role: "assistant", parts: [{ type: "text", text: "hi" }] },
            ],
            tools: [READ_FILE_TOOL],
            maxOutputTokens: 64,
            cache: {
              mode: "explicit",
              breakpoints: [
                { target: "system" },
                { target: "tool", index: 0 },
                { target: "message", index: 0 },
              ],
            },
          },
        },
      ],
    };
    await factory.submitBatch("main", batchRequest);
    expect(server.requests).toHaveLength(1);
    const submitted = server.requests[0]?.json<{
      requests: Array<{ custom_id: string; params: Record<string, unknown> }>;
    }>();
    const entry = submitted?.requests[0];
    expect(entry?.custom_id).toBe("req-1");
    expect(entry?.params).not.toHaveProperty("stream");
    expect(entry?.params.system).toEqual([
      { type: "text", text: "System", cache_control: { type: "ephemeral" } },
    ]);
    expect(entry?.params.tools).toEqual([
      {
        name: "read_file",
        description: "Read a file.",
        input_schema: READ_FILE_TOOL.parameters,
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(entry?.params.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "hello",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
      { role: "assistant", content: "hi" },
    ]);

    const invalidRequest: ProviderBatchRequest = {
      items: [
        {
          customId: "bad",
          request: {
            messages: [{ role: "user", parts: [{ type: "text", text: "x" }] }],
            tools: [],
            maxOutputTokens: 8,
            cache: { mode: "auto" },
          },
        },
      ],
    };
    expect(() =>
      buildAnthropicBatchRequestBody(invalidRequest, {
        model: "claude-batch",
      }),
    ).toThrow(ProviderRequestError);
    try {
      buildAnthropicBatchRequestBody(invalidRequest, {
        model: "claude-batch",
      });
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderRequestError);
      expect((error as ProviderRequestError).issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "items.0.request.cache",
            code: "unsupported_capability",
          }),
        ]),
      );
    }
    expect(server.requests).toHaveLength(1);
  });
});

interface AnthropicMessageWire {
  role: string;
  content: string | Array<Record<string, unknown>>;
}

describe("Anthropic explicit prompt caching usage", () => {
  it("normalizes cache creation breakdown fallback and cache reads from streaming usage", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({
                input_tokens: 100,
                output_tokens: 1,
                cache_read_input_tokens: 20,
                cache_creation: {
                  ephemeral_5m_input_tokens: 40,
                  ephemeral_1h_input_tokens: 10,
                },
                output_tokens_details: { thinking_tokens: 5 },
              }),
              blockStart(),
              textDelta(0, "hi"),
              blockStop(),
              messageDelta("end_turn", { output_tokens: 7 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const result = await collect(provider, baseRequest());
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([
      { type: "text_delta", text: "hi" },
      {
        type: "usage",
        usage: {
          inputTokens: 170,
          outputTokens: 7,
          totalTokens: 177,
          cacheReadInputTokens: 20,
          cacheWriteInputTokens: 50,
          reasoningTokens: 5,
          source: "provider",
        },
      },
      { type: "done", finishReason: "stop", rawFinishReason: "end_turn" },
    ]);
  });

  it("merges cumulative streaming cache fields without double counting", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({
                input_tokens: 10,
                output_tokens: 1,
                cache_creation_input_tokens: 2,
                cache_read_input_tokens: 3,
              }),
              blockStart(),
              textDelta(0, "hi"),
              blockStop(),
              messageDelta("end_turn", {
                input_tokens: 10,
                output_tokens: 4,
                cache_creation_input_tokens: 2,
                cache_read_input_tokens: 5,
              }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const result = await collect(provider, baseRequest());
    expect(result.error).toBeUndefined();
    const usage = result.events.find((event) => event.type === "usage");
    expect(usage).toEqual({
      type: "usage",
      usage: {
        inputTokens: 17,
        outputTokens: 4,
        totalTokens: 21,
        cacheReadInputTokens: 5,
        cacheWriteInputTokens: 2,
        source: "provider",
      },
    });
  });

  it("omits cache fields when streaming usage does not report them", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({ input_tokens: 10, output_tokens: 1 }),
              blockStart(),
              textDelta(0, "hi"),
              blockStop(),
              messageDelta("end_turn", { output_tokens: 3 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const result = await collect(provider, baseRequest());
    expect(result.error).toBeUndefined();
    const usage = result.events.find((event) => event.type === "usage");
    expect(usage).toEqual({
      type: "usage",
      usage: {
        inputTokens: 10,
        outputTokens: 3,
        totalTokens: 13,
        source: "provider",
      },
    });
    if (usage?.type === "usage") {
      expect(usage.usage).not.toHaveProperty("cacheReadInputTokens");
      expect(usage.usage).not.toHaveProperty("cacheWriteInputTokens");
    }
  });

  it("normalizes explicit cache usage from final batch results and preserves existing semantics", () => {
    const succeeded = (
      customId: string,
      text: string,
      usage?: Record<string, unknown>,
    ) =>
      JSON.stringify({
        custom_id: customId,
        result: {
          type: "succeeded",
          message: {
            id: `msg_${customId}`,
            type: "message",
            role: "assistant",
            content: [{ type: "text", text }],
            stop_reason: "end_turn",
            stop_sequence: null,
            ...(usage !== undefined ? { usage } : {}),
          },
        },
      });
    const lines = [
      succeeded("cache", "a", {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 6,
        cache_read_input_tokens: 4,
        output_tokens_details: { thinking_tokens: 2 },
      }),
      succeeded("plain", "b", { input_tokens: 8, output_tokens: 1 }),
      succeeded("breakdown", "c", {
        input_tokens: 8,
        output_tokens: 1,
        cache_read_input_tokens: 1,
        cache_creation: {
          ephemeral_5m_input_tokens: 3,
          ephemeral_1h_input_tokens: 2,
        },
      }),
    ].join("\n");
    const parsed = parseAnthropicBatchResults(lines, {
      provider: "anthropic",
      knownSecrets: [],
    });
    expect(parsed.results).toHaveLength(3);
    const usages = parsed.results.map((result) =>
      result.status === "succeeded" ? result.response.usage : undefined,
    );
    expect(usages[0]).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      totalTokens: 25,
      cacheReadInputTokens: 4,
      cacheWriteInputTokens: 6,
      reasoningTokens: 2,
      source: "provider",
    });
    expect(usages[1]).toEqual({
      inputTokens: 8,
      outputTokens: 1,
      totalTokens: 9,
      source: "provider",
    });
    expect(usages[1]).not.toHaveProperty("cacheReadInputTokens");
    expect(usages[1]).not.toHaveProperty("cacheWriteInputTokens");
    expect(usages[1]).not.toHaveProperty("reasoningTokens");
    expect(usages[2]).toEqual({
      inputTokens: 14,
      outputTokens: 1,
      totalTokens: 15,
      cacheReadInputTokens: 1,
      cacheWriteInputTokens: 5,
      source: "provider",
    });
  });

  it("removes nothing when only cache tokens are reported in streaming usage", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              messageStart({
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 12,
                cache_read_input_tokens: 8,
              }),
              blockStart(),
              textDelta(0, "cached"),
              blockStop(),
              messageDelta("end_turn", { output_tokens: 2 }),
              messageStop(),
            ],
          },
        },
      ],
    });
    const provider = createProvider(server);
    const result = await collect(provider, baseRequest());
    expect(result.error).toBeUndefined();
    expect(result.events).toContainEqual({
      type: "usage",
      usage: {
        inputTokens: 20,
        outputTokens: 2,
        totalTokens: 22,
        cacheReadInputTokens: 8,
        cacheWriteInputTokens: 12,
        source: "provider",
      },
    });
  });
});
