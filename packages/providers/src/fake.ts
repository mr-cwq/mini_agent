import { setTimeout as sleep } from "node:timers/promises";
import {
  type LLMProvider,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  type ProviderRequest,
  providerErrorCategoryFromStatus,
  type Usage,
} from "@mini-agent/core";

export interface FakeToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface FakeProviderError {
  message: string;
  category?: ProviderErrorCategory;
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  provider?: string;
  connection?: string;
  model?: string;
  requestId?: string;
  attempt?: number;
  detail?: string;
  knownSecrets?: readonly string[];
  cause?: unknown;
}

export interface FakeTurn {
  text?: string;
  toolCalls?: FakeToolCall[];
  usage?: Usage;
  error?: FakeProviderError;
  delayMs?: number;
}

/**
 * A scripted provider for tests. Each call to `stream` consumes the next turn.
 */
export class FakeProvider implements LLMProvider {
  readonly name = "fake";
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(private readonly turns: FakeTurn[]) {}

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);

    const turn: FakeTurn = this.turns[this.index] ?? {
      text: "(fake provider: no more scripted turns)",
    };
    this.index += 1;

    if (turn.delayMs !== undefined && turn.delayMs > 0) {
      await sleep(
        turn.delayMs,
        undefined,
        request.signal ? { signal: request.signal } : {},
      );
    }

    if (request.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    if (turn.error) {
      const error = turn.error;
      const category =
        error.category ??
        (error.status !== undefined
          ? providerErrorCategoryFromStatus(error.status, error.message)
          : undefined);
      throw new ProviderError(error.message, {
        ...(category !== undefined ? { category } : {}),
        retryable: error.retryable ?? false,
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.retryAfterMs !== undefined
          ? { retryAfterMs: error.retryAfterMs }
          : {}),
        provider: error.provider ?? this.name,
        ...(error.connection !== undefined
          ? { connection: error.connection }
          : {}),
        model: error.model ?? request.model,
        ...(error.requestId !== undefined
          ? { requestId: error.requestId }
          : {}),
        ...(error.attempt !== undefined ? { attempt: error.attempt } : {}),
        ...(error.detail !== undefined ? { detail: error.detail } : {}),
        ...(error.knownSecrets !== undefined
          ? { knownSecrets: error.knownSecrets }
          : {}),
        ...(error.cause !== undefined ? { cause: error.cause } : {}),
      });
    }

    if (turn.text) {
      yield { type: "text_delta", text: turn.text };
    }

    for (const [index, call] of (turn.toolCalls ?? []).entries()) {
      const args =
        typeof call.arguments === "string"
          ? call.arguments
          : JSON.stringify(call.arguments);

      yield {
        type: "tool_call_delta",
        index,
        id: call.id,
        name: call.name,
        argumentsDelta: args,
      };
      yield {
        type: "tool_call_end",
        index,
        id: call.id,
        name: call.name,
        arguments: args,
      };
    }

    if (turn.usage) {
      yield { type: "usage", usage: turn.usage };
    }

    yield {
      type: "done",
      finishReason: turn.toolCalls?.length ? "tool_calls" : "stop",
    };
  }
}
