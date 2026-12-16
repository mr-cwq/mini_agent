import { ProviderError, type ProviderEvent } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  delayedTurn,
  errorTurn,
  scriptedProvider,
  textTurn,
  toolCallsTurn,
  toolTurn,
} from "./provider.ts";

function collect(
  provider: ReturnType<typeof scriptedProvider>,
): AsyncGenerator<ProviderEvent> {
  return provider.stream({
    model: "fake",
    messages: [],
    tools: [],
  }) as AsyncGenerator<ProviderEvent>;
}

async function eventsOf(
  provider: ReturnType<typeof scriptedProvider>,
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of collect(provider)) {
    events.push(event);
  }
  return events;
}

describe("scripted provider helpers", () => {
  it("streams a text turn to a stop", async () => {
    const events = await eventsOf(scriptedProvider(textTurn("hello")));

    expect(events).toEqual([
      { type: "text_delta", text: "hello" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("streams a tool call to a tool_calls finish", async () => {
    const events = await eventsOf(
      scriptedProvider(toolTurn("read_file", { path: "a.txt" }, "read-1")),
    );

    expect(events).toContainEqual({
      type: "tool_call_end",
      index: 0,
      id: "read-1",
      name: "read_file",
      arguments: JSON.stringify({ path: "a.txt" }),
    });
    expect(events.at(-1)).toEqual({
      type: "done",
      finishReason: "tool_calls",
    });
  });

  it("requests several tool calls in one turn", () => {
    expect(
      toolCallsTurn([
        { name: "read_file", arguments: { path: "a.txt" }, id: "a" },
        { name: "read_file", arguments: { path: "b.txt" }, id: "b" },
      ]),
    ).toEqual({
      toolCalls: [
        { id: "a", name: "read_file", arguments: { path: "a.txt" } },
        { id: "b", name: "read_file", arguments: { path: "b.txt" } },
      ],
    });
  });

  it("surfaces a retryable provider error", async () => {
    const provider = scriptedProvider(
      errorTurn("rate limited", { retryable: true }),
    );

    await expect(eventsOf(provider)).rejects.toBeInstanceOf(ProviderError);
  });

  it("adds a delay to a turn", () => {
    expect(delayedTurn(textTurn("wait"), 25)).toEqual({
      text: "wait",
      delayMs: 25,
    });
  });
});
