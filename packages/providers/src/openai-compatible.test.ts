import { ProviderError, type ProviderRequest } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

function sseBody(chunks: unknown[]): string {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n`);
  return `${lines.join("")}data: [DONE]\n`;
}

function streamFrom(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "read a.txt" }] }],
    tools: [],
    ...overrides,
  };
}

describe("OpenAICompatibleProvider", () => {
  it("parses streamed text and tool calls", async () => {
    const chunks = [
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "read_file", arguments: '{"pa' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: 'th":"a.txt"}' } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ];

    const urls: string[] = [];
    const requests: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      urls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      requests.push(init ?? {});
      return new Response(streamFrom(sseBody(chunks)), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1/",
      apiKey: "secret",
      fetchImpl,
    });

    const events: unknown[] = [];
    for await (const event of provider.stream(
      baseRequest({
        system: "You are helpful.",
        tools: [
          {
            name: "read_file",
            description: "Read a file.",
            parameters: { type: "object" },
            readOnly: true,
          },
        ],
      }),
    )) {
      events.push(event);
    }

    expect(urls[0]).toBe("https://api.example.com/v1/chat/completions");

    const body = JSON.parse(String(requests[0]?.body)) as {
      model: string;
      stream: boolean;
      messages: unknown[];
      tools: unknown[];
    };
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(true);
    expect(body.messages[0]).toEqual({
      role: "system",
      content: "You are helpful.",
    });
    expect(body.tools).toHaveLength(1);

    const headers = requests[0]?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer secret");

    const text = events
      .map((event) => {
        const typed = event as { type: string; text?: string };
        return typed.type === "text_delta" ? (typed.text ?? "") : "";
      })
      .join("");
    expect(text).toBe("Hello");

    const end = events.find(
      (event) => (event as { type: string }).type === "tool_call_end",
    ) as
      | {
          type: "tool_call_end";
          index: number;
          id: string;
          name: string;
          arguments: string;
        }
      | undefined;
    expect(end).toMatchObject({
      index: 0,
      id: "call_1",
      name: "read_file",
    });
    expect(JSON.parse(end?.arguments ?? "")).toEqual({ path: "a.txt" });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      finishReason: "tool_calls",
    });
  });

  it("marks rate limits as retryable", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "2" },
      });

    const provider = new OpenAICompatibleProvider({
      baseURL: "https://api.example.com/v1",
      apiKey: "secret",
      fetchImpl,
    });

    let caught: unknown;
    try {
      const events: unknown[] = [];
      for await (const event of provider.stream(baseRequest())) {
        events.push(event);
      }
      expect(events).toHaveLength(0);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      retryable: true,
      status: 429,
      retryAfterMs: 2_000,
    });
  });
});
