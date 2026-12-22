import {
  type LLMProvider,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  type ProviderRequest,
  providerErrorCategoryFromStatus,
  type Usage,
} from "@mini-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { FakeProvider } from "../fake.js";
import { OpenAICompatibleProvider } from "../openai-compatible.js";
import {
  assertCapturedRequests,
  assertProviderError,
  assertProviderEvents,
  assertProviderRequests,
  assertProviderUsage,
  ContractAssertionError,
  type ContractScenario,
  collectProviderStream,
  type MockProviderServer,
  type ProviderContractScenario,
  runContractScenario,
  runContractScenarios,
  runProviderContractScenario,
  startMockProviderServer,
} from "./index.js";

const startedServers: MockProviderServer[] = [];

async function startServer(
  responses: Parameters<typeof startMockProviderServer>[0] = {},
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(responses);
  startedServers.push(server);
  return server;
}

afterEach(async () => {
  const servers = startedServers.splice(0);
  await Promise.all(servers.map((server) => server.close()));
});

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

function openAIProvider(
  server: MockProviderServer,
  options: { headers?: Record<string, string>; apiKey?: string } = {},
): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    baseURL: `${server.url}/v1`,
    apiKey: options.apiKey ?? "test-secret-key",
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
  });
}

function isProviderEvent(value: unknown): value is ProviderEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

/** Minimal custom adapter used to demonstrate the shared contract harness. */
class CustomSseAdapter implements LLMProvider {
  readonly name = "custom-sse";
  readonly requests: ProviderRequest[] = [];
  private readonly endpoint: string;
  private readonly apiKey: string;

  constructor(options: { baseURL: string; apiKey: string }) {
    this.endpoint = `${options.baseURL}/custom/stream`;
    this.apiKey = options.apiKey;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messageCount: request.messages.length,
        stream: true,
      }),
      signal: request.signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const category: ProviderErrorCategory = providerErrorCategoryFromStatus(
        response.status,
        body,
      );
      throw new ProviderError(`Custom provider HTTP ${response.status}`, {
        category,
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
        provider: this.name,
        model: request.model,
        attempt: 1,
        knownSecrets: [this.apiKey],
      });
    }
    if (!response.body) {
      throw new ProviderError("Custom provider returned no body.", {
        category: "protocol",
        provider: this.name,
        model: request.model,
      });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    try {
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trimEnd();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
          if (line === "" || line.startsWith(":")) {
            continue;
          }
          if (!line.startsWith("data:")) {
            continue;
          }
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            finished = true;
            break;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          if (isProviderEvent(parsed)) {
            yield parsed;
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}

describe("contract harness over FakeProvider", () => {
  it("asserts reasoning, citations, tool calls, detailed usage, finish metadata, and requests", async () => {
    const reasoningMetadata = [
      {
        adapter: "fake",
        model: "test-model",
        data: { signature: "reasoning-sig" },
      },
    ];
    const doneMetadata = [
      { adapter: "fake", model: "test-model", data: { finished: true } },
    ];
    const provider = new FakeProvider([
      {
        reasoning: {
          deltas: ["think ", "hard"],
          summary: "short summary",
          providerMetadata: reasoningMetadata,
        },
        text: "Hello world",
        citations: [
          {
            url: "https://example.com/doc",
            title: "Doc",
            startIndex: 0,
            endIndex: 5,
          },
        ],
        toolCalls: [
          { id: "call_1", name: "read_file", arguments: { path: "a.txt" } },
        ],
        usage: {
          inputTokens: 12,
          outputTokens: 8,
          totalTokens: 20,
          cacheReadInputTokens: 4,
          cacheWriteInputTokens: 2,
          reasoningTokens: 3,
          source: "provider",
        },
        finishReason: "tool_calls",
        rawFinishReason: "tool_calls",
        providerMetadata: doneMetadata,
      },
    ]);
    let callbackRuns = 0;
    const scenario: ContractScenario = {
      name: "fake extended turn",
      provider,
      request: baseRequest({
        tools: [
          {
            name: "read_file",
            description: "Read a file.",
            parameters: { type: "object" },
            readOnly: true,
          },
        ],
      }),
      expected: {
        eventTypes: [
          "reasoning_delta",
          "reasoning_delta",
          "reasoning_end",
          "text_delta",
          "citations",
          "tool_call_delta",
          "tool_call_end",
          "usage",
          "done",
        ],
        text: "Hello world",
        reasoning: "think hard",
        reasoningSummary: "short summary",
        citations: [
          {
            url: "https://example.com/doc",
            title: "Doc",
            startIndex: 0,
            endIndex: 5,
          },
        ],
        toolCalls: [
          {
            index: 0,
            id: "call_1",
            name: "read_file",
            arguments: { path: "a.txt" },
          },
        ],
        usage: {
          inputTokens: 12,
          outputTokens: 8,
          totalTokens: 20,
          cacheReadInputTokens: 4,
          cacheWriteInputTokens: 2,
          reasoningTokens: 3,
          source: "provider",
          exact: true,
        },
        finishReason: "tool_calls",
        rawFinishReason: "tool_calls",
        providerMetadata: doneMetadata,
        error: null,
        requests: {
          provider: [
            {
              model: "test-model",
              messages: [
                { role: "user", parts: [{ type: "text", text: "hello" }] },
              ],
              tools: [{ name: "read_file", readOnly: true }],
            },
          ],
        },
      },
      assert: (result) => {
        callbackRuns += 1;
        expect(result.result.events).toHaveLength(9);
        expect(result.providerRequests).toHaveLength(1);
      },
    };

    const result = await runContractScenario(scenario);
    expect(result.name).toBe("fake extended turn");
    expect(result.result.text).toBe("Hello world");
    expect(result.result.reasoning).toBe("think hard");
    expect(result.result.citations).toHaveLength(1);
    expect(result.result.toolCalls[0]).toMatchObject({
      id: "call_1",
      name: "read_file",
    });
    expect(result.result.finishReason).toBe("tool_calls");
    expect(result.result.failed).toBe(false);
    expect(result.providerRequests).toHaveLength(1);
    expect(result.capturedRequests).toBeUndefined();
    expect(callbackRuns).toBe(1);
    expect(provider.requests).toHaveLength(1);
  });

  it("asserts categorized FakeProvider errors through the runner and alias", async () => {
    const provider = new FakeProvider([
      {
        error: {
          message: "rate limited",
          status: 429,
          retryable: true,
          retryAfterMs: 1_500,
          requestId: "req_fake_1",
          attempt: 2,
          detail: "retry later",
        },
      },
    ]);

    const result = await runProviderContractScenario({
      name: "fake inferred rate limit",
      provider,
      request: baseRequest(),
      expected: {
        eventCount: 0,
        eventTypes: [],
        error: {
          category: "rate_limit",
          retryable: true,
          status: 429,
          retryAfterMs: 1_500,
          provider: "fake",
          model: "test-model",
          requestId: "req_fake_1",
          attempt: 2,
          message: "rate limited",
          messageIncludes: "rate",
          detail: "retry later",
          detailIncludes: "later",
        },
        requests: {
          provider: [{ model: "test-model" }],
        },
      },
    });

    expect(result.result.failed).toBe(true);
    expect(result.result.error).toBeInstanceOf(ProviderError);
    expect(result.result.events).toEqual([]);
    expect(result.providerRequests).toHaveLength(1);
  });

  it("runs multiple scenarios sequentially with runContractScenarios", async () => {
    const provider = new FakeProvider([
      { text: "one" },
      { text: "two", finishReason: "length", rawFinishReason: "max_tokens" },
    ]);
    const scenarios: readonly ProviderContractScenario[] = [
      {
        name: "first stream",
        provider,
        request: baseRequest(),
        expected: { text: "one", error: null, finishReason: "stop" },
      },
      {
        name: "second stream",
        provider,
        request: baseRequest({ model: "other-model" }),
        expected: {
          text: "two",
          error: null,
          finishReason: "length",
          rawFinishReason: "max_tokens",
          requests: { provider: [{ model: "other-model" }] },
        },
      },
    ];

    const results = await runContractScenarios(scenarios);
    expect(results.map((result) => result.name)).toEqual([
      "first stream",
      "second stream",
    ]);
    expect(results.map((result) => result.result.text)).toEqual(["one", "two"]);
    expect(results[1]?.providerRequests).toHaveLength(1);
  });
});

describe("contract harness over OpenAICompatibleProvider and mock HTTP server", () => {
  it("asserts fragmented CRLF SSE text, usage, finish reason, and HTTP request mapping", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            lineEnding: "\r\n",
            done: true,
            events: [
              { comment: "keep-alive" },
              { data: { choices: [{ delta: { content: "Hel" } }] } },
              { data: { choices: [{ delta: { content: "lo 🌍" } }] } },
              {
                data: {
                  choices: [{ delta: {}, finish_reason: "stop" }],
                  usage: {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    total_tokens: 15,
                    prompt_tokens_details: { cached_tokens: 4 },
                    completion_tokens_details: { reasoning_tokens: 2 },
                  },
                },
              },
            ],
          },
          fragmentSize: 11,
          chunkDelayMs: 1,
        },
      ],
    });
    const provider = openAIProvider(server, {
      headers: { "x-custom-header": "custom-value" },
    });

    const result = await runContractScenario({
      name: "openai-compatible text stream",
      provider,
      server,
      request: baseRequest({
        system: "You are helpful.",
        temperature: 0.2,
        maxOutputTokens: 64,
      }),
      expected: {
        eventTypes: ["text_delta", "text_delta", "usage", "done"],
        events: [
          { type: "text_delta", text: "Hel" },
          { type: "text_delta", text: "lo 🌍" },
          {
            type: "usage",
            usage: {
              inputTokens: 10,
              cacheReadInputTokens: 4,
              reasoningTokens: 2,
              source: "provider",
            },
          },
          { type: "done", finishReason: "stop", rawFinishReason: "stop" },
        ],
        text: "Hello 🌍",
        toolCalls: [],
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cacheReadInputTokens: 4,
          reasoningTokens: 2,
          source: "provider",
          exact: true,
        },
        finishReason: "stop",
        rawFinishReason: "stop",
        error: null,
        requests: {
          http: [
            {
              method: "POST",
              path: "/v1/chat/completions",
              url: "/v1/chat/completions",
              headers: {
                "content-type": /application\/json/,
                authorization: "Bearer test-secret-key",
                "x-custom-header": "custom-value",
              },
              json: {
                model: "test-model",
                stream: true,
                stream_options: { include_usage: true },
                temperature: 0.2,
                max_completion_tokens: 64,
                messages: [
                  { role: "system", content: "You are helpful." },
                  { role: "user", content: "hello" },
                ],
              },
              check: (request) => request.body.includes("test-model"),
            },
          ],
        },
      },
    });

    expect(result.result.text).toBe("Hello 🌍");
    expect(result.result.usage?.cacheReadInputTokens).toBe(4);
    expect(result.capturedRequests).toHaveLength(1);
    expect(result.providerRequests).toBeUndefined();
  });

  it("asserts fragmented tool-call streams and normalized finish reasons", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            lineEnding: "\r\n",
            done: true,
            events: [
              {
                data: {
                  choices: [{ delta: { content: "I'll read it." } }],
                },
              },
              {
                data: {
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "call_1",
                            function: {
                              name: "read_file",
                              arguments: '{"pa',
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                data: {
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            function: { arguments: 'th":"a.txt"}' },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                data: {
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 1,
                            id: "call_2",
                            function: { name: "list_dir", arguments: "{}" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                data: {
                  choices: [{ delta: {}, finish_reason: "tool_calls" }],
                  usage: {
                    prompt_tokens: 20,
                    completion_tokens: 10,
                    total_tokens: 30,
                  },
                },
              },
            ],
          },
          fragmentSize: 17,
          chunkDelayMs: 1,
        },
      ],
    });
    const provider = openAIProvider(server);
    const tools = [
      {
        name: "read_file",
        description: "Read a file.",
        parameters: { type: "object" as const },
        readOnly: true,
      },
      {
        name: "list_dir",
        description: "List a directory.",
        parameters: { type: "object" as const },
        readOnly: true,
      },
    ];

    const result = await runContractScenario({
      name: "openai-compatible tool stream",
      provider,
      server,
      request: baseRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "read a.txt" }] },
        ],
        tools,
      }),
      expected: {
        eventTypes: [
          "text_delta",
          "tool_call_delta",
          "tool_call_delta",
          "tool_call_delta",
          "tool_call_end",
          "tool_call_end",
          "usage",
          "done",
        ],
        text: "I'll read it.",
        toolCalls: [
          {
            index: 0,
            id: "call_1",
            name: "read_file",
            arguments: { path: "a.txt" },
          },
          { index: 1, id: "call_2", name: "list_dir", arguments: {} },
        ],
        usage: {
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
          source: "provider",
          exact: true,
        },
        finishReason: "tool_calls",
        rawFinishReason: "tool_calls",
        error: null,
        requests: {
          http: [
            {
              json: {
                model: "test-model",
                stream: true,
                tools: [
                  { type: "function", function: { name: "read_file" } },
                  { type: "function", function: { name: "list_dir" } },
                ],
              },
            },
          ],
        },
      },
    });

    expect(result.result.toolCalls).toHaveLength(2);
    expect(result.result.toolCalls[0]?.arguments).toBe('{"path":"a.txt"}');
    expect(result.capturedRequests).toHaveLength(1);
  });

  it("asserts HTTP error mapping, retry metadata, request ids, and request capture", async () => {
    const server = await startServer({
      responses: [
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "2",
            "x-request-id": "req_rate_1",
          },
          json: {
            error: {
              message: "slow down secret body marker",
              code: "rate_limit_exceeded",
            },
          },
        },
      ],
    });
    const provider = openAIProvider(server, { apiKey: "secret-rate-key" });

    const result = await runContractScenario({
      name: "openai-compatible rate limit",
      provider,
      server,
      request: baseRequest(),
      expected: {
        eventCount: 0,
        eventTypes: [],
        error: {
          category: "rate_limit",
          retryable: true,
          status: 429,
          retryAfterMs: 2_000,
          provider: "openai-compatible",
          model: "test-model",
          requestId: "req_rate_1",
          attempt: 1,
          message: /HTTP 429/,
          messageIncludes: "rate_limit",
          check: (error) =>
            error instanceof ProviderError &&
            !error.message.includes("secret body marker"),
        },
        requests: {
          http: [
            {
              method: "POST",
              path: "/v1/chat/completions",
              headers: {
                authorization: "Bearer secret-rate-key",
              },
              json: { model: "test-model", stream: true },
            },
          ],
        },
      },
    });

    expect(result.result.failed).toBe(true);
    expect(result.result.error).toBeInstanceOf(ProviderError);
    const error = result.result.error as ProviderError;
    expect(error.message).not.toContain("secret body marker");
    expect(result.capturedRequests).toHaveLength(1);
  });

  it("asserts normalized length finish reasons and raw finish reasons", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            done: true,
            events: [
              {
                data: {
                  choices: [
                    {
                      delta: { content: "cut off" },
                      finish_reason: "max_tokens",
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });
    const provider = openAIProvider(server);

    await runContractScenario({
      name: "openai-compatible length finish",
      provider,
      server,
      request: baseRequest(),
      expected: {
        eventTypes: ["text_delta", "done"],
        text: "cut off",
        finishReason: "length",
        rawFinishReason: "max_tokens",
        error: null,
        requests: { http: [{ path: "/v1/chat/completions" }] },
      },
    });
  });
});

describe("custom adapter contract path", () => {
  it("runs a custom LLMProvider against the mock server through the same runner", async () => {
    const reasoningMetadata = [
      { adapter: "custom-sse", model: "custom-model", data: { opaque: 1 } },
    ];
    const doneMetadata = [
      { adapter: "custom-sse", model: "custom-model", data: { ended: true } },
    ];
    const events: ProviderEvent[] = [
      { type: "reasoning_delta", text: "plan " },
      { type: "reasoning_delta", text: "step" },
      {
        type: "reasoning_end",
        summary: "planned",
        providerMetadata: reasoningMetadata,
      },
      { type: "text_delta", text: "Done" },
      {
        type: "citations",
        citations: [{ url: "https://example.com/ref", title: "Ref" }],
      },
      {
        type: "usage",
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          totalTokens: 7,
          cacheWriteInputTokens: 2,
          source: "provider",
        },
      },
      {
        type: "done",
        finishReason: "stop",
        rawFinishReason: "stop",
        providerMetadata: doneMetadata,
      },
    ];
    const server = await startServer({
      responses: [
        {
          sse: {
            lineEnding: "\r\n",
            done: true,
            events: events.map((event) => ({ data: event })),
          },
          fragmentSize: 19,
          chunkDelayMs: 1,
        },
      ],
    });
    const provider = new CustomSseAdapter({
      baseURL: server.url,
      apiKey: "custom-secret",
    });

    const result = await runContractScenario({
      name: "custom adapter stream",
      provider,
      server,
      request: baseRequest({ model: "custom-model" }),
      expected: {
        eventTypes: events.map((event) => event.type),
        events,
        text: "Done",
        reasoning: "plan step",
        reasoningSummary: "planned",
        citations: [{ url: "https://example.com/ref", title: "Ref" }],
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          totalTokens: 7,
          cacheWriteInputTokens: 2,
          source: "provider",
          exact: true,
        },
        finishReason: "stop",
        rawFinishReason: "stop",
        providerMetadata: doneMetadata,
        error: null,
        requests: {
          http: [
            {
              method: "POST",
              path: "/custom/stream",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer custom-secret",
              },
              json: {
                model: "custom-model",
                messageCount: 1,
                stream: true,
              },
            },
          ],
          provider: [
            {
              model: "custom-model",
              messages: [
                { role: "user", parts: [{ type: "text", text: "hello" }] },
              ],
            },
          ],
        },
      },
      assert: (scenarioResult) => {
        expect(scenarioResult.result.reasoningSummaries).toEqual(["planned"]);
        expect(scenarioResult.capturedRequests).toHaveLength(1);
        expect(scenarioResult.providerRequests).toHaveLength(1);
      },
    });

    expect(result.result.events).toEqual(events);
    expect(result.result.text).toBe("Done");
    expect(provider.requests).toHaveLength(1);
  });

  it("runs custom adapter error mapping through the runner", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_custom" },
          json: { error: { message: "secret-body-marker" } },
        },
      ],
    });
    const provider = new CustomSseAdapter({
      baseURL: server.url,
      apiKey: "custom-key",
    });

    const result = await runContractScenario({
      name: "custom adapter authentication error",
      provider,
      server,
      request: baseRequest({ model: "custom-model" }),
      expected: {
        eventCount: 0,
        eventTypes: [],
        error: {
          category: "authentication",
          retryable: false,
          status: 401,
          provider: "custom-sse",
          model: "custom-model",
          message: "Custom provider HTTP 401",
          check: (error) =>
            error instanceof ProviderError &&
            !error.message.includes("secret-body-marker"),
        },
        requests: {
          http: [
            {
              path: "/custom/stream",
              headers: { authorization: "Bearer custom-key" },
              json: { model: "custom-model", messageCount: 1, stream: true },
            },
          ],
          provider: [{ model: "custom-model" }],
        },
      },
    });

    expect(result.result.error).toBeInstanceOf(ProviderError);
    expect((result.result.error as ProviderError).category).toBe(
      "authentication",
    );
  });
});

describe("contract harness diagnostics", () => {
  it("reports ContractAssertionError naming the scenario and field", async () => {
    const provider = new FakeProvider([{ text: "actual answer" }]);

    let caught: unknown;
    try {
      await runContractScenario({
        name: "failing text scenario",
        provider,
        request: baseRequest(),
        expected: { text: "expected answer", error: null },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ContractAssertionError);
    const assertionError = caught as ContractAssertionError;
    expect(assertionError.scenario).toBe("failing text scenario");
    expect(assertionError.field).toBe("text");
    expect(assertionError.expected).toBe("expected answer");
    expect(assertionError.actual).toBe("actual answer");
    expect(assertionError.message).toContain("failing text scenario");
    expect(assertionError.message).toContain("text");
    expect(assertionError.message).toContain("expected answer");
    expect(assertionError.message).toContain("actual answer");
  });

  it("reports nested captured-request field paths through the runner", async () => {
    const server = await startServer({
      responses: [
        {
          status: 401,
          headers: { "x-request-id": "req_bad" },
          body: "denied",
        },
      ],
    });
    const provider = openAIProvider(server);

    let caught: unknown;
    try {
      await runContractScenario({
        name: "failing request scenario",
        provider,
        server,
        request: baseRequest(),
        expected: {
          error: { category: "authentication", status: 401 },
          requests: { http: [{ path: "/wrong/path" }] },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ContractAssertionError);
    const assertionError = caught as ContractAssertionError;
    expect(assertionError.scenario).toBe("failing request scenario");
    expect(assertionError.field).toBe("requests.http[0].path");
    expect(assertionError.expected).toBe("/wrong/path");
    expect(assertionError.actual).toBe("/v1/chat/completions");
  });

  it("wraps custom assertion failures with the scenario name", async () => {
    const provider = new FakeProvider([{ text: "ok" }]);
    let caught: unknown;
    try {
      await runContractScenario({
        name: "failing custom scenario",
        provider,
        request: baseRequest(),
        expected: { text: "ok", error: null },
        assert: () => {
          throw new Error("custom mismatch");
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ContractAssertionError);
    const assertionError = caught as ContractAssertionError;
    expect(assertionError.scenario).toBe("failing custom scenario");
    expect(assertionError.field).toBe("assert");
    expect(assertionError.message).toContain("custom mismatch");
  });
});

describe("standalone contract assertion helpers", () => {
  it("collects partial output when a provider throws mid-stream", async () => {
    const failure = new ProviderError("mid-stream failure", {
      category: "network",
      retryable: true,
    });
    const provider: LLMProvider = {
      name: "throwing",
      async *stream(): AsyncIterable<ProviderEvent> {
        yield { type: "reasoning_delta", text: "partial" };
        yield { type: "text_delta", text: "half" };
        throw failure;
      },
    };

    const result = await collectProviderStream(provider, baseRequest());
    expect(result.failed).toBe(true);
    expect(result.error).toBe(failure);
    expect(result.reasoning).toBe("partial");
    expect(result.text).toBe("half");
    expect(result.eventTypes).toEqual(["reasoning_delta", "text_delta"]);
    expect(result.done).toBeUndefined();
  });

  it("composes event and usage assertions with clear failures", () => {
    const events: ProviderEvent[] = [
      { type: "reasoning_delta", text: "r" },
      { type: "reasoning_end", summary: "s" },
      { type: "text_delta", text: "hi" },
      { type: "done", finishReason: "stop" },
    ];
    assertProviderEvents(events, [
      "reasoning_delta",
      "reasoning_end",
      "text_delta",
      "done",
    ]);
    assertProviderEvents(events, {
      eventCount: 4,
      eventTypes: ["reasoning_delta", "reasoning_end", "text_delta", "done"],
      events: [
        { type: "reasoning_delta", text: "r" },
        { type: "reasoning_end", summary: "s" },
        { type: "text_delta", text: "hi" },
        { type: "done", finishReason: "stop" },
      ],
    });

    let eventError: unknown;
    try {
      assertProviderEvents(events, ["text_delta"], {
        scenario: "event helper check",
      });
    } catch (error) {
      eventError = error;
    }
    expect(eventError).toBeInstanceOf(ContractAssertionError);
    expect((eventError as ContractAssertionError).scenario).toBe(
      "event helper check",
    );
    expect((eventError as ContractAssertionError).field).toBe("eventTypes");

    const usage: Usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 3,
      source: "provider",
    };
    assertProviderUsage(usage, { inputTokens: 10, cacheReadInputTokens: 3 });
    assertProviderUsage(usage, {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 3,
      source: "provider",
      exact: true,
    });

    let usageError: unknown;
    try {
      assertProviderUsage(
        usage,
        { reasoningTokens: 2 },
        { scenario: "usage helper check" },
      );
    } catch (error) {
      usageError = error;
    }
    expect(usageError).toBeInstanceOf(ContractAssertionError);
    expect((usageError as ContractAssertionError).field).toBe(
      "usage.reasoningTokens",
    );

    expect(() =>
      assertProviderUsage(usage, { inputTokens: 10, exact: true }),
    ).toThrow(/exact key set/);
  });

  it("composes error assertions including abort and plain error opt-outs", () => {
    const error = new ProviderError("slow down", {
      category: "rate_limit",
      retryable: true,
      status: 429,
      provider: "p",
      model: "m",
      requestId: "r",
      detail: "later",
    });
    assertProviderError(error, {
      category: "rate_limit",
      retryable: true,
      status: 429,
      message: /slow/,
      messageIncludes: "down",
      detail: "later",
      detailIncludes: "lat",
    });
    assertProviderError(undefined, null);
    assertProviderError(new Error("aborted"), {
      name: "Error",
      providerError: false,
      message: "aborted",
    });

    let categoryError: unknown;
    try {
      assertProviderError(
        error,
        { category: "quota" },
        { scenario: "error helper check" },
      );
    } catch (caught) {
      categoryError = caught;
    }
    expect(categoryError).toBeInstanceOf(ContractAssertionError);
    expect((categoryError as ContractAssertionError).field).toBe(
      "error.category",
    );

    expect(() =>
      assertProviderError(new Error("plain failure"), {
        message: "plain failure",
      }),
    ).toThrow(/ProviderError/);
    expect(() => assertProviderError(error, null)).toThrow(/expected no error/);
  });

  it("composes captured HTTP request and provider request assertions", async () => {
    const server = await startServer({
      responses: [{ body: "not sse" }],
    });
    const provider = openAIProvider(server, { apiKey: "helper-key" });
    await collectProviderStream(provider, baseRequest());

    assertCapturedRequests(server.requests, [
      {
        method: "POST",
        path: "/v1/chat/completions",
        headers: {
          authorization: "Bearer helper-key",
          "content-type": /json/,
        },
        json: { model: "test-model", stream: true },
        bodyContains: "test-model",
      },
    ]);

    let requestError: unknown;
    try {
      assertCapturedRequests(
        server.requests,
        [{ json: { model: "wrong-model" } }],
        { scenario: "request helper check" },
      );
    } catch (error) {
      requestError = error;
    }
    expect(requestError).toBeInstanceOf(ContractAssertionError);
    expect((requestError as ContractAssertionError).scenario).toBe(
      "request helper check",
    );
    expect((requestError as ContractAssertionError).field).toBe(
      "requests.http[0].json.model",
    );
    expect((requestError as ContractAssertionError).expected).toBe(
      "wrong-model",
    );
    expect((requestError as ContractAssertionError).actual).toBe("test-model");
    expect(() => assertCapturedRequests(undefined, [])).toThrow(/mock server/);

    const fake = new FakeProvider([{ text: "ok" }]);
    await collectProviderStream(fake, baseRequest());
    assertProviderRequests(fake.requests, [
      {
        model: "test-model",
        messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
        tools: [],
      },
    ]);

    let providerRequestError: unknown;
    try {
      assertProviderRequests(fake.requests, [{ model: "wrong-model" }], {
        scenario: "provider request helper check",
      });
    } catch (error) {
      providerRequestError = error;
    }
    expect(providerRequestError).toBeInstanceOf(ContractAssertionError);
    expect((providerRequestError as ContractAssertionError).field).toBe(
      "requests.provider[0].model",
    );
    expect(() => assertProviderRequests(undefined, [])).toThrow(/requests/);
  });
});
