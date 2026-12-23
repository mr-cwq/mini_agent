import {
  boundRawFinishReason,
  type FinishReason,
  type ProviderError,
  type ProviderEvent,
} from "@mini-agent/core";
import type { ProviderAttemptContext } from "../attempt.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import type {
  ProviderHttpResponse,
  ProviderHttpTransport,
} from "../transport/index.js";
import type { ProviderSseEvent } from "../transport/sse.js";
import { createAnthropicSseError } from "./errors.js";
import { mapAnthropicStopReason } from "./finish.js";
import {
  type AnthropicUsageSnapshot,
  anthropicUsageToUsage,
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
  mergeAnthropicUsage,
  parseAnthropicUsage,
} from "./usage.js";

export const MAX_ANTHROPIC_CONTENT_BLOCKS = 1024;
export const MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES = 4 * 1024 * 1024;

const UTF8_ENCODER = new TextEncoder();

export interface AnthropicStreamOptions {
  readonly transport: ProviderHttpTransport;
  readonly response: ProviderHttpResponse;
  readonly context: ProviderAttemptContext;
  readonly errorMetadata: ProviderTransportErrorMetadata;
  readonly adapterName?: string;
  readonly model?: string;
}

type AnthropicFail = (message: string) => ProviderError;

interface OpenTextBlockState {
  readonly kind: "text";
}

interface OpenToolUseBlockState {
  readonly kind: "tool_use";
  readonly index: number;
  readonly id: string;
  readonly name: string;
  arguments: string;
  argumentBytes: number;
  readonly hasNonEmptyInitialInput: boolean;
}

type OpenBlockState = OpenTextBlockState | OpenToolUseBlockState;

interface AnthropicBlockStartResult {
  readonly state: OpenBlockState;
  readonly events: readonly ProviderEvent[];
}

/** Content block handlers; later slices add thinking blocks here. */
interface AnthropicBlockHandler {
  start(
    block: JsonRecord,
    index: number,
    fail: AnthropicFail,
  ): AnthropicBlockStartResult;
  delta(
    state: OpenBlockState,
    delta: JsonRecord,
    fail: AnthropicFail,
  ): readonly ProviderEvent[];
  stop?(state: OpenBlockState, fail: AnthropicFail): readonly ProviderEvent[];
}

const TEXT_BLOCK_HANDLER: AnthropicBlockHandler = {
  start(block, _index, fail) {
    if (typeof block.text !== "string") {
      throw fail("Anthropic stream contained a malformed text content block.");
    }
    return {
      state: { kind: "text" },
      events:
        block.text === "" ? [] : [{ type: "text_delta", text: block.text }],
    };
  },
  delta(_state, delta, fail) {
    if (typeof delta.type !== "string" || delta.type === "") {
      throw fail("Anthropic stream contained a malformed content block delta.");
    }
    if (delta.type !== "text_delta") {
      throw fail(
        "Anthropic stream contained an unsupported content block delta type.",
      );
    }
    if (typeof delta.text !== "string") {
      throw fail("Anthropic stream contained a malformed text delta.");
    }
    return delta.text === "" ? [] : [{ type: "text_delta", text: delta.text }];
  },
};

const TOOL_USE_BLOCK_HANDLER: AnthropicBlockHandler = {
  start(block, index, fail) {
    const id = block.id;
    const name = block.name;
    if (typeof id !== "string" || id.trim() === "") {
      throw fail(
        "Anthropic stream contained a malformed tool_use content block id.",
      );
    }
    if (typeof name !== "string" || name.trim() === "") {
      throw fail(
        "Anthropic stream contained a malformed tool_use content block name.",
      );
    }
    if (!Object.hasOwn(block, "input") || !isJsonRecord(block.input)) {
      throw fail(
        "Anthropic stream contained a malformed tool_use content block input.",
      );
    }
    const input = block.input;
    // Anthropic normally starts tool_use with `input: {}` and streams the
    // object via input_json_delta. A non-empty initial input is treated as
    // complete deterministic arguments; later non-empty deltas conflict.
    const hasNonEmptyInitialInput = Object.keys(input).length > 0;
    let initialArguments: string | undefined;
    let argumentBytes = 0;
    if (hasNonEmptyInitialInput) {
      initialArguments = JSON.stringify(input);
      argumentBytes = UTF8_ENCODER.encode(initialArguments).byteLength;
      if (argumentBytes > MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES) {
        throw fail(
          `Anthropic stream exceeded the maximum accumulated tool call arguments of ${MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
        );
      }
    }
    const state: OpenToolUseBlockState = {
      kind: "tool_use",
      index,
      id,
      name,
      arguments: initialArguments ?? "",
      argumentBytes,
      hasNonEmptyInitialInput,
    };
    return {
      state,
      events: [
        {
          type: "tool_call_delta",
          index,
          id,
          name,
          ...(initialArguments !== undefined
            ? { argumentsDelta: initialArguments }
            : {}),
        },
      ],
    };
  },
  delta(state, delta, fail) {
    if (state.kind !== "tool_use") {
      throw fail(
        "Anthropic stream contained an unsupported content block delta.",
      );
    }
    if (typeof delta.type !== "string" || delta.type === "") {
      throw fail("Anthropic stream contained a malformed content block delta.");
    }
    if (delta.type !== "input_json_delta") {
      throw fail(
        "Anthropic stream contained an unsupported content block delta type.",
      );
    }
    if (typeof delta.partial_json !== "string") {
      throw fail(
        "Anthropic stream contained a malformed input_json_delta payload.",
      );
    }
    if (delta.partial_json === "") {
      return [];
    }
    if (state.hasNonEmptyInitialInput) {
      throw fail(
        "Anthropic stream supplied tool call argument deltas after a non-empty initial input.",
      );
    }
    const deltaBytes = UTF8_ENCODER.encode(delta.partial_json).byteLength;
    if (
      state.argumentBytes + deltaBytes >
      MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES
    ) {
      throw fail(
        `Anthropic stream exceeded the maximum accumulated tool call arguments of ${MAX_ANTHROPIC_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
      );
    }
    state.argumentBytes += deltaBytes;
    state.arguments += delta.partial_json;
    return [
      {
        type: "tool_call_delta",
        index: state.index,
        argumentsDelta: delta.partial_json,
      },
    ];
  },
  stop(state, fail) {
    if (state.kind !== "tool_use") {
      throw fail("Anthropic stream contained an unsupported content block.");
    }
    let assembled = state.arguments;
    if (!state.hasNonEmptyInitialInput && assembled === "") {
      assembled = "{}";
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(assembled);
    } catch {
      throw fail("Anthropic stream contained malformed tool call arguments.");
    }
    if (!isJsonRecord(parsed)) {
      throw fail(
        "Anthropic stream tool call arguments must decode to a JSON object.",
      );
    }
    return [
      {
        type: "tool_call_end",
        index: state.index,
        id: state.id,
        name: state.name,
        arguments: assembled,
      },
    ];
  },
};

const BLOCK_HANDLERS: Readonly<Record<string, AnthropicBlockHandler>> = {
  text: TEXT_BLOCK_HANDLER,
  tool_use: TOOL_USE_BLOCK_HANDLER,
};

const BLOCK_HANDLERS_BY_KIND: Readonly<
  Record<OpenBlockState["kind"], AnthropicBlockHandler>
> = {
  text: TEXT_BLOCK_HANDLER,
  tool_use: TOOL_USE_BLOCK_HANDLER,
};

type StreamPhase = "pre_start" | "streaming" | "delta" | "stopped";

/**
 * Parses an Anthropic Messages SSE stream into normalized provider events.
 * Malformed framing, unsupported event/content-block/delta types, type
 * mismatches, and invalid ordering fail closed as non-retryable protocol
 * errors. Tool-use blocks use the Anthropic content block index as the
 * normalized tool-call index so deltas and ends stay stable and ordered.
 * Usage is buffered and emitted before `done`.
 */
export async function* streamAnthropicMessages(
  options: AnthropicStreamOptions,
): AsyncGenerator<ProviderEvent> {
  const { transport, response, context, errorMetadata } = options;
  const fail: AnthropicFail = (message) =>
    createProtocolError(message, errorMetadata);

  let sawEvent = false;
  let sawMessageStart = false;
  let phase: StreamPhase = "pre_start";
  let nextBlockIndex = 0;
  const openBlocks = new Map<number, OpenBlockState>();
  let normalizedFinishReason: FinishReason | undefined;
  let rawFinishReason: string | undefined;
  let usageSnapshot: AnthropicUsageSnapshot | undefined;

  const applyStopReason = (raw: string): void => {
    const normalized = mapAnthropicStopReason(raw);
    if (
      normalizedFinishReason !== undefined &&
      normalizedFinishReason !== normalized
    ) {
      throw fail("Anthropic stream contained conflicting stop reasons.");
    }
    if (normalizedFinishReason === undefined) {
      normalizedFinishReason = normalized;
      rawFinishReason = raw;
    }
  };

  for await (const sseEvent of transport.streamSse(response, context)) {
    sawEvent = true;
    const payload = parseEventData(sseEvent, fail);
    const eventType = readEventType(payload, fail);
    if (sseEvent.event !== undefined && sseEvent.event !== eventType) {
      throw fail("Anthropic SSE event name did not match its JSON type.");
    }

    if (eventType === "ping") {
      continue;
    }
    if (phase === "stopped") {
      throw fail("Anthropic stream contained events after message_stop.");
    }
    if (eventType === "error") {
      throw parseStreamError(payload, errorMetadata, fail);
    }

    switch (eventType) {
      case "message_start": {
        if (phase !== "pre_start") {
          throw fail("Anthropic stream contained a duplicate message_start.");
        }
        const message = payload.message;
        if (!isJsonRecord(message)) {
          throw fail(
            "Anthropic stream message_start contained a malformed message.",
          );
        }
        if (Object.hasOwn(message, "usage") && message.usage !== undefined) {
          usageSnapshot = mergeAnthropicUsage(
            usageSnapshot,
            parseAnthropicUsage(message.usage, fail),
          );
        }
        sawMessageStart = true;
        phase = "streaming";
        break;
      }
      case "content_block_start": {
        requireStreamingPhase(phase, fail);
        const index = readBlockIndex(payload.index, fail);
        if (index !== nextBlockIndex) {
          throw fail("Anthropic stream started a content block out of order.");
        }
        if (nextBlockIndex >= MAX_ANTHROPIC_CONTENT_BLOCKS) {
          throw fail(
            `Anthropic stream exceeded the maximum of ${MAX_ANTHROPIC_CONTENT_BLOCKS} content blocks.`,
          );
        }
        const block = payload.content_block;
        if (!isJsonRecord(block)) {
          throw fail(
            "Anthropic stream contained a malformed content_block_start.",
          );
        }
        if (typeof block.type !== "string" || block.type === "") {
          throw fail("Anthropic stream contained a malformed content block.");
        }
        const handler = BLOCK_HANDLERS[block.type];
        if (handler === undefined) {
          throw fail(
            "Anthropic stream contained an unsupported content block type.",
          );
        }
        const started = handler.start(block, index, fail);
        openBlocks.set(index, started.state);
        nextBlockIndex += 1;
        for (const event of started.events) {
          yield event;
        }
        break;
      }
      case "content_block_delta": {
        requireStreamingPhase(phase, fail);
        const index = readBlockIndex(payload.index, fail);
        const state = openBlocks.get(index);
        if (state === undefined) {
          throw fail(
            "Anthropic stream contained a delta for a content block that is not open.",
          );
        }
        const delta = payload.delta;
        if (!isJsonRecord(delta)) {
          throw fail(
            "Anthropic stream contained a malformed content_block_delta.",
          );
        }
        const handler = BLOCK_HANDLERS_BY_KIND[state.kind];
        if (handler === undefined) {
          throw fail(
            "Anthropic stream contained an unsupported content block delta.",
          );
        }
        for (const event of handler.delta(state, delta, fail)) {
          yield event;
        }
        break;
      }
      case "content_block_stop": {
        requireStreamingPhase(phase, fail);
        const index = readBlockIndex(payload.index, fail);
        const state = openBlocks.get(index);
        if (state === undefined) {
          throw fail(
            "Anthropic stream stopped a content block that is not open.",
          );
        }
        const handler = BLOCK_HANDLERS_BY_KIND[state.kind];
        if (handler === undefined) {
          throw fail(
            "Anthropic stream contained an unsupported content block.",
          );
        }
        if (handler.stop !== undefined) {
          for (const event of handler.stop(state, fail)) {
            yield event;
          }
        }
        openBlocks.delete(index);
        break;
      }
      case "message_delta": {
        if (phase !== "streaming" && phase !== "delta") {
          throw fail(
            "Anthropic stream contained message_delta before message_start.",
          );
        }
        if (openBlocks.size > 0) {
          throw fail(
            "Anthropic stream contained message_delta with an open content block.",
          );
        }
        const delta = payload.delta;
        if (!isJsonRecord(delta)) {
          throw fail("Anthropic stream contained a malformed message_delta.");
        }
        if (
          Object.hasOwn(delta, "stop_reason") &&
          delta.stop_reason !== undefined &&
          delta.stop_reason !== null
        ) {
          if (typeof delta.stop_reason !== "string") {
            throw fail("Anthropic stream contained an invalid stop_reason.");
          }
          if (delta.stop_reason.trim() === "") {
            throw fail("Anthropic stream contained an invalid stop_reason.");
          }
          applyStopReason(delta.stop_reason);
        }
        if (
          Object.hasOwn(payload, "usage") &&
          payload.usage !== undefined &&
          payload.usage !== null
        ) {
          usageSnapshot = mergeAnthropicUsage(
            usageSnapshot,
            parseAnthropicUsage(payload.usage, fail),
          );
        }
        phase = "delta";
        break;
      }
      case "message_stop": {
        if (phase !== "streaming" && phase !== "delta") {
          throw fail(
            "Anthropic stream contained message_stop before message_start.",
          );
        }
        if (openBlocks.size > 0) {
          throw fail(
            "Anthropic stream contained message_stop with an open content block.",
          );
        }
        phase = "stopped";
        break;
      }
      default: {
        throw fail("Anthropic stream contained an unknown event type.");
      }
    }
  }

  if (!sawEvent) {
    throw fail("Provider stream ended without any SSE data events.");
  }
  if (!sawMessageStart) {
    throw fail("Provider stream ended without a message_start event.");
  }

  if (usageSnapshot !== undefined) {
    yield {
      type: "usage",
      usage: anthropicUsageToUsage(usageSnapshot, fail),
    };
  }

  const boundedRawFinishReason = boundRawFinishReason(rawFinishReason);
  yield {
    type: "done",
    finishReason:
      normalizedFinishReason ?? (phase === "stopped" ? null : "incomplete"),
    ...(boundedRawFinishReason === undefined
      ? {}
      : { rawFinishReason: boundedRawFinishReason }),
  };
}

function requireStreamingPhase(phase: StreamPhase, fail: AnthropicFail): void {
  if (phase === "pre_start") {
    throw fail("Anthropic stream event appeared before message_start.");
  }
  if (phase === "delta" || phase === "stopped") {
    throw fail(
      "Anthropic stream contained content block events after message_delta.",
    );
  }
}

function parseEventData(
  sseEvent: ProviderSseEvent,
  fail: AnthropicFail,
): JsonRecord {
  const data = sseEvent.data.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  if (!isJsonRecord(parsed)) {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  return parsed;
}

function readEventType(payload: JsonRecord, fail: AnthropicFail): string {
  const type = payload.type;
  if (typeof type !== "string" || type.trim() === "") {
    throw fail("Anthropic stream event is missing a valid type.");
  }
  return type;
}

function readBlockIndex(value: unknown, fail: AnthropicFail): number {
  if (!isNonNegativeSafeInteger(value)) {
    throw fail("Anthropic stream contained an invalid content block index.");
  }
  return value;
}

function parseStreamError(
  payload: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
  fail: AnthropicFail,
): ProviderError {
  const error = payload.error;
  if (!isJsonRecord(error)) {
    throw fail("Anthropic stream contained a malformed error event.");
  }
  const type = error.type;
  if (typeof type !== "string" || type.trim() === "") {
    throw fail("Anthropic stream error event is missing a valid type.");
  }
  let message = "";
  if (
    Object.hasOwn(error, "message") &&
    error.message !== undefined &&
    error.message !== null
  ) {
    if (typeof error.message !== "string") {
      throw fail("Anthropic stream error event contained an invalid message.");
    }
    message = error.message;
  }
  throw createAnthropicSseError(type, message, metadata);
}
