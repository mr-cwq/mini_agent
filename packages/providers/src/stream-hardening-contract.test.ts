import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import {
  type MockProviderServer,
  runProviderContractScenario,
  startMockProviderServer,
} from "./testing/index.js";

const servers: MockProviderServer[] = [];

async function startServer(
  options: Parameters<typeof startMockProviderServer>[0],
): Promise<MockProviderServer> {
  const server = await startMockProviderServer(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function providerFor(server: MockProviderServer): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    baseURL: `${server.url}/v1`,
    apiKey: "test-key",
  });
}

function baseRequest() {
  return {
    model: "test-model",
    messages: [
      {
        role: "user" as const,
        parts: [{ type: "text" as const, text: "hello" }],
      },
    ],
    tools: [],
  };
}

describe("adapter stream hardening through the shared contract runner", () => {
  it("asserts duplicate tool-call ids fail closed as protocol", async () => {
    const server = await startServer({
      responses: [
        {
          sse: {
            events: [
              {
                data: {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "call_dup",
                            function: { name: "first", arguments: "{}" },
                          },
                          {
                            index: 1,
                            id: "call_dup",
                            function: { name: "second", arguments: "{}" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });

    const result = await runProviderContractScenario({
      name: "openai-compatible duplicate tool-call ids",
      provider: providerFor(server),
      server,
      request: baseRequest(),
      expected: {
        eventCount: 0,
        eventTypes: [],
        error: {
          category: "protocol",
          retryable: false,
          provider: "openai-compatible",
          model: "test-model",
          message: /duplicate tool call id/i,
        },
      },
    });

    expect(result.result.failed).toBe(true);
  });

  it("asserts the 4 MiB output-text cap fails closed as protocol", async () => {
    const chunk = "a".repeat(1_000_000);
    const remainder = 4 * 1024 * 1024 - 4_000_000;
    const events = [
      ...[chunk, chunk, chunk, chunk].map((text) => ({
        data: { choices: [{ index: 0, delta: { content: text } }] },
      })),
      {
        data: {
          choices: [
            {
              index: 0,
              delta: { content: "b".repeat(remainder + 1) },
            },
          ],
        },
      },
    ];
    const server = await startServer({
      responses: [{ sse: { events } }],
    });

    const result = await runProviderContractScenario({
      name: "openai-compatible output text cap",
      provider: providerFor(server),
      server,
      request: baseRequest(),
      expected: {
        error: {
          category: "protocol",
          retryable: false,
          provider: "openai-compatible",
          model: "test-model",
          message: /output text/i,
        },
      },
    });

    expect(result.result.failed).toBe(true);
  });
});
