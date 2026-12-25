import type { ProviderEvent, ProviderRequest } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { FakeProvider } from "../fake.js";
import { ResilientProvider } from "./provider.js";
import {
  type ProviderAttemptObservation,
  ProviderExecutionRuntime,
} from "./runtime.js";

function request(): ProviderRequest {
  return {
    model: "model-a",
    messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
    tools: [],
  };
}

async function collect(
  iterable: AsyncIterable<ProviderEvent>,
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("ResilientProvider.streamObserved", () => {
  it("delivers per-call observations alongside the shared runtime observer", async () => {
    const runtimeObservations: ProviderAttemptObservation[] = [];
    const runtime = new ProviderExecutionRuntime({
      observer: {
        onAttempt(observation) {
          runtimeObservations.push(observation);
        },
      },
    });
    const provider = new ResilientProvider(
      new FakeProvider([{ text: "first" }, { text: "second" }]),
      { runtime, connection: "conn" },
    );
    const first: ProviderAttemptObservation[] = [];
    const second: ProviderAttemptObservation[] = [];

    await collect(
      provider.streamObserved(request(), {
        onAttempt(observation) {
          first.push(observation);
        },
      }),
    );
    await collect(
      provider.streamObserved(request(), {
        onAttempt(observation) {
          second.push(observation);
        },
      }),
    );

    expect(runtimeObservations).toHaveLength(2);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]).toMatchObject({
      connection: "conn",
      model: "model-a",
      outcome: "success",
      decision: "completed",
    });
    expect(second[0]).toMatchObject({
      connection: "conn",
      model: "model-a",
      outcome: "success",
      decision: "completed",
    });
    expect(first[0]).not.toBe(second[0]);
  });

  it("isolates observer failures from the provider stream", async () => {
    const provider = new ResilientProvider(
      new FakeProvider([{ text: "still works" }]),
      { connection: "conn" },
    );
    const events = await collect(
      provider.streamObserved(request(), {
        onAttempt() {
          throw new Error("observer failed");
        },
      }),
    );

    expect(events).toContainEqual({
      type: "text_delta",
      text: "still works",
    });
    expect(events.at(-1)).toEqual({
      type: "done",
      finishReason: "stop",
    });
  });
});
