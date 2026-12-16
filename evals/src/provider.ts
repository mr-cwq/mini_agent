import {
  FakeProvider,
  type FakeToolCall,
  type FakeTurn,
} from "@mini-agent/providers";

/** Builds a provider from the turns a scenario expects the agent to consume. */
export function scriptedProvider(...turns: FakeTurn[]): FakeProvider {
  return new FakeProvider(turns);
}

export function textTurn(text: string): FakeTurn {
  return { text };
}

export function toolTurn(
  name: string,
  arguments_: unknown,
  id: string = name,
): FakeTurn {
  const call: FakeToolCall = { id, name, arguments: arguments_ };
  return { toolCalls: [call] };
}

/** A single assistant turn that requests several tool calls at once. */
export function toolCallsTurn(
  calls: Array<{ name: string; arguments: unknown; id?: string }>,
): FakeTurn {
  return {
    toolCalls: calls.map((call) => ({
      id: call.id ?? call.name,
      name: call.name,
      arguments: call.arguments,
    })),
  };
}

export function errorTurn(
  message: string,
  options: { retryable?: boolean; status?: number; retryAfterMs?: number } = {},
): FakeTurn {
  return {
    error: {
      message,
      retryable: options.retryable ?? false,
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.retryAfterMs !== undefined
        ? { retryAfterMs: options.retryAfterMs }
        : {}),
    },
  };
}

/** Makes a turn wait before emitting, for cancellation scenarios. */
export function delayedTurn(turn: FakeTurn, delayMs: number): FakeTurn {
  return { ...turn, delayMs };
}
