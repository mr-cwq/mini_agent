import { setTimeout as sleep } from "node:timers/promises";
import {
  boundRawFinishReason,
  type CapabilityDescriptor,
  type Citation,
  createEmptyCapabilityDescriptor,
  type FinishReason,
  type LLMProvider,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  type ProviderMetadata,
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

/**
 * Scripted reasoning for a fake turn.
 *
 * When both `deltas` and `text` are provided, `deltas` wins and `text` is
 * ignored. `reasoning_end` is always emitted whenever a turn scripts reasoning.
 */
export interface FakeReasoning {
  /** Single reasoning delta; ignored when `deltas` is provided. */
  text?: string;
  /** Ordered reasoning deltas; takes precedence over `text`. */
  deltas?: readonly string[];
  /** Optional summary carried by `reasoning_end`. */
  summary?: string;
  /** Optional opaque metadata carried by `reasoning_end`. */
  providerMetadata?: ProviderMetadata;
}

export interface FakeTurn {
  /**
   * Reasoning emitted before text. A string emits one delta when non-empty;
   * an object emits each delta in order (see {@link FakeReasoning}).
   */
  reasoning?: string | FakeReasoning;
  text?: string;
  /** Citations emitted after text and before tool calls. */
  citations?: Citation[];
  toolCalls?: FakeToolCall[];
  usage?: Usage;
  finishReason?: FinishReason | null;
  rawFinishReason?: string;
  providerMetadata?: ProviderMetadata;
  error?: FakeProviderError;
  delayMs?: number;
}

export interface FakeProviderOptions {
  /** Adapter name reported by `name` and defaulted into scripted errors. */
  name?: string;
  /** Capability descriptor exposed as `capabilities`; defaults to {@link defaultFakeCapabilities}. */
  capabilities?: CapabilityDescriptor;
}

/** Sensible default capabilities for the scripted fake provider. */
export function defaultFakeCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.inputModalities.text = true;
  capabilities.reasoning.blocks = true;
  capabilities.reasoning.summaries = true;
  capabilities.citations = true;
  capabilities.tokenCounting.estimated = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.cacheWrite = true;
  capabilities.usageDetails.reasoningTokens = true;
  return capabilities;
}

/**
 * A scripted provider for tests. Each call to `stream` consumes the next turn.
 *
 * Emission order: delay/abort check -> scripted error -> reasoning deltas and
 * `reasoning_end` -> text -> citations -> tool call deltas/ends -> usage ->
 * done. Legacy turns (text/toolCalls/usage/error/delay only) emit the same
 * events as before.
 */
export class FakeProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor;
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(
    private readonly turns: FakeTurn[],
    options: FakeProviderOptions = {},
  ) {
    this.name = options.name ?? "fake";
    this.capabilities = options.capabilities ?? defaultFakeCapabilities();
  }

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

    if (turn.reasoning !== undefined) {
      yield* emitReasoning(turn.reasoning);
    }

    if (turn.text) {
      yield { type: "text_delta", text: turn.text };
    }

    if (turn.citations !== undefined) {
      yield { type: "citations", citations: [...turn.citations] };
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

    const finishReason: FinishReason | null =
      turn.finishReason !== undefined
        ? turn.finishReason
        : turn.toolCalls?.length
          ? "tool_calls"
          : "stop";
    const boundedRawFinishReason =
      turn.rawFinishReason === undefined
        ? undefined
        : boundRawFinishReason(turn.rawFinishReason);

    yield {
      type: "done",
      finishReason,
      ...(boundedRawFinishReason !== undefined
        ? { rawFinishReason: boundedRawFinishReason }
        : {}),
      ...(turn.providerMetadata !== undefined
        ? { providerMetadata: turn.providerMetadata }
        : {}),
    };
  }
}

function* emitReasoning(
  reasoning: string | FakeReasoning,
): Generator<ProviderEvent> {
  if (typeof reasoning === "string") {
    if (reasoning !== "") {
      yield { type: "reasoning_delta", text: reasoning };
    }
    yield { type: "reasoning_end" };
    return;
  }

  const deltas =
    reasoning.deltas ??
    (reasoning.text !== undefined && reasoning.text !== ""
      ? [reasoning.text]
      : []);
  for (const delta of deltas) {
    yield { type: "reasoning_delta", text: delta };
  }
  yield {
    type: "reasoning_end",
    ...(reasoning.summary !== undefined ? { summary: reasoning.summary } : {}),
    ...(reasoning.providerMetadata !== undefined
      ? { providerMetadata: reasoning.providerMetadata }
      : {}),
  };
}
